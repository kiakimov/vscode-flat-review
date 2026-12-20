import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { DiffSide, excerpt, Hunk, hunkSpans, readHunks } from '../core/hunks';
import { Layer, LayerChange } from '../core/types';
import { CONTENT_SCHEME, contentQuery } from './content';
import { ChangesModel, FileRef } from './model';
import { ReviewCommentInput, ReviewCommentSink } from './varro';

export const COMMENT_CONTROLLER_ID = 'flatReview.comments';

/** The diff and side a document shows, which a review comment on it belongs to. */
interface CommentTarget {
	ref: FileRef;
	layer: Layer;
	side: DiffSide;
}

/** A comment on the whole file is on the side the file still has: the old one for a deleted file. */
const fileSide = (change: LayerChange): DiffSide => (change.status === 'deleted' ? 'old' : 'new');

/** The only comment of a thread, with the input Varro received, so a changed text replaces it in the chat draft. */
export class ReviewComment implements vscode.Comment {
	body: string;
	mode = vscode.CommentMode.Preview;
	readonly author = { name: 'Review comment' };
	readonly contextValue = 'flatReview.comment';
	label: string | undefined;
	/** The text of the last version Varro accepted; the chat draft holds it until Varro accepts another one. */
	accepted: string | undefined;
	/** Varro calls for the comment run in order, so an older call never answers after a newer one. */
	queue: Promise<void> = Promise.resolve();

	constructor(
		/** What Varro gets; `comment` is the saved text, which Cancel puts back in the editor. */
		public input: ReviewCommentInput,
		readonly thread: vscode.CommentThread,
		/** The diff of the layer when the comment was made; another diff makes the comment outdated. */
		readonly snapshot: string,
	) {
		this.body = input.comment;
	}

	/** The text that the editor of the comment holds now. */
	get text(): string {
		return typeof this.body === 'string' ? this.body : (this.body as vscode.MarkdownString).value;
	}
}

/**
 * Review comments on the lines of the diffs. Each comment goes to the Varro chat draft at once and is never sent from
 * here. A comment leaves the diff when Varro sends or drops it, when it is deleted, or when its diff changes.
 * Comments live only in this window, as the drafts of the original Flat Review did.
 */
export class ReviewComments implements vscode.Disposable {
	readonly controller: vscode.CommentController;
	private readonly comments = new Map<string, ReviewComment>();
	/** Hunks of each file layer, or nothing when they could not be read; a refresh of a repository drops them. */
	private readonly hunks = new Map<string, Promise<Hunk[] | undefined>>();
	private readonly rangeProvider: vscode.CommentingRangeProvider = { provideCommentingRanges: (document) => this.commentingRanges(document) };
	private sinkSubscription: vscode.Disposable;
	private readonly modelSubscription: vscode.Disposable;
	private readonly extensionsSubscription: vscode.Disposable;

	constructor(
		private readonly model: ChangesModel,
		private sink: ReviewCommentSink,
		private readonly log: vscode.LogOutputChannel,
	) {
		this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'Flat Review');
		this.controller.options = { prompt: 'Comment for the agent', placeHolder: 'The comment goes to the Varro chat draft; it is not sent.' };
		this.controller.commentingRangeProvider = this.rangeProvider;
		this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
		this.modelSubscription = model.onDidChange(({ repoPaths }) => void this.modelChanged(repoPaths));
		this.extensionsSubscription = vscode.extensions.onDidChange(() => this.updateContext());
		this.updateContext();
	}

	/** The Comment on File buttons show only when comments can go somewhere. */
	private updateContext(): void {
		void vscode.commands.executeCommand('setContext', 'flatReview.canComment', this.sink.available());
	}

	/** Replaces where the comments go; the extension tests use a fake instead of Varro. */
	useSink(sink: ReviewCommentSink): void {
		this.sinkSubscription.dispose();
		this.sink = sink;
		this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
		this.updateContext();
	}

	/** The comments in the diffs now. */
	all(): ReviewComment[] {
		return [...this.comments.values()];
	}

	/** Settles when every Varro call that was started for the comments has finished. */
	async idle(): Promise<void> {
		await Promise.all(this.all().map((comment) => comment.queue));
	}

	/**
	 * The diff and side of a document, when it is a side of a current change. The empty side of an added or deleted
	 * file and a file without a line diff, such as a binary file or a submodule, take comments on the whole file only.
	 */
	target(uri: vscode.Uri): CommentTarget | undefined {
		if (uri.scheme === 'file') {
			const ref = this.model.findPath(uri.fsPath);
			return ref?.file.unstaged && ref.file.unstaged.status !== 'deleted' ? { ref, layer: 'unstaged', side: 'new' } : undefined;
		}
		if (uri.scheme !== CONTENT_SCHEME) {
			return undefined;
		}
		const query = contentQuery(uri);
		if (!query.layer) {
			return undefined;
		}
		const { layer } = query;
		const repo = this.model.changes.find((changes) => changes.repo.path === query.repo);
		// The HEAD side of a staged rename reads the old path, which a new untracked file can have too.
		const file = repo?.files.find((candidate) =>
			query.revision === 'HEAD'
				? candidate.staged !== undefined && candidate.staged.status !== 'added' && (candidate.staged.oldPath ?? candidate.path) === query.path
				: candidate[layer] !== undefined && candidate.path === query.path,
		);
		if (!repo || !file) {
			return undefined;
		}
		// The empty side is the right one of a deleted file and the left one of an added file.
		const empty = query.revision === 'empty' && (file[layer]?.status === 'deleted' ? 'new' : 'old');
		const side: DiffSide = empty || (query.revision === 'HEAD' || layer === 'unstaged' ? 'old' : 'new');
		return { ref: { repo, file }, layer, side };
	}

	/** The hunks of a document's diff, with their context lines, take comments, and so does the whole file. */
	async commentingRanges(document: vscode.TextDocument): Promise<vscode.CommentingRanges> {
		const target = this.sink.available() ? this.target(document.uri) : undefined;
		const hunks = target && (await this.currentHunks(target));
		if (!target || !hunks) {
			return { enableFileComments: false, ranges: [] };
		}
		// A range ends at the end of its last line: VS Code clips a selection to it, and a clipped end at the start of a
		// line would leave that line out.
		const lastLine = document.lineCount - 1;
		const ranges = hunkSpans(hunks.hunks, target.side)
			.filter((span) => span.start - 1 <= lastLine)
			.map((span) => new vscode.Range(new vscode.Position(span.start - 1, 0), document.lineAt(Math.min(span.end - 1, lastLine)).range.end));
		return { enableFileComments: true, ranges };
	}

	/** Makes the comment of a new thread and puts it in the chat draft. */
	async add({ thread, text }: vscode.CommentReply): Promise<void> {
		if (!text.trim()) {
			return;
		}
		const target = this.target(thread.uri);
		const [document, read] = target ? await Promise.all([vscode.workspace.openTextDocument(thread.uri), this.currentHunks(target)]) : [];
		// The file may have changed while its diff was read; the target and the hunks are checked again after that.
		const latest = this.target(thread.uri);
		if (!target || !document || !read || !latest || latest.layer !== target.layer || latest.ref.file.path !== target.ref.file.path || !this.isCurrent(latest, read.pending)) {
			void vscode.window.showWarningMessage('Flat Review: this file is no longer part of a change. Open the diff again.');
			return;
		}
		const { ref, layer, side } = latest;
		const path = join(ref.repo.repo.path, ref.file.path);
		const base = { repository: ref.repo.repo.path, path, relativePath: vscode.workspace.asRelativePath(path), source: layer, comment: text };
		if (!thread.range) {
			const input = { ...base, id: newId(), side: fileSide(ref.file[layer]!), lineRanges: [], excerpt: '' };
			await this.start(input, thread, JSON.stringify(read.hunks), `${layerTitle(layer)} change, whole file`);
			return;
		}
		// A selection of whole lines ends at the start of the next line, which is not selected.
		const { start, end } = thread.range;
		const span = { start: start.line + 1, end: end.line + (end.character === 0 && end.line > start.line ? 0 : 1) };
		const spans = hunkSpans(read.hunks, side);
		const inHunk = (line: number) => spans.some((hunk) => line >= hunk.start && line <= hunk.end);
		if (span.end > document.lineCount || !inHunk(span.start) || !inHunk(span.end)) {
			void vscode.window.showWarningMessage('Flat Review: comment the lines of a change; the selection starts or ends outside of it.');
			return;
		}
		const lineAt = (line: number) => (line <= document.lineCount ? document.lineAt(line - 1).text : undefined);
		const lineRanges = [{ startLine: span.start, endLine: span.end }];
		const input = { ...base, id: newId(), side, lineRanges, excerpt: excerpt(read.hunks, side, span, lineAt) };
		await this.start(input, thread, JSON.stringify(read.hunks), `${layerTitle(layer)} change, ${side} side`);
	}

	/** Shows the comment as the only one of its thread and puts it in the chat draft. */
	private start(input: ReviewCommentInput, thread: vscode.CommentThread, snapshot: string, label: string): Promise<void> {
		const comment = new ReviewComment(input, thread, snapshot);
		this.comments.set(input.id, comment);
		thread.comments = [comment];
		thread.canReply = false;
		thread.label = label;
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
		return this.send(comment);
	}

	edit(comment: ReviewComment): void {
		comment.mode = vscode.CommentMode.Editing;
		this.show(comment);
	}

	/** Saves the edited text and replaces the comment in the chat draft with it. */
	async save(comment: ReviewComment): Promise<void> {
		if (this.comments.get(comment.input.id) !== comment) {
			return;
		}
		if (!comment.text.trim()) {
			void vscode.window.showWarningMessage('Flat Review: a review comment needs text. Delete the comment instead.');
			return;
		}
		comment.input = { ...comment.input, comment: comment.text };
		comment.mode = vscode.CommentMode.Preview;
		this.show(comment);
		await this.send(comment);
	}

	cancelEdit(comment: ReviewComment): void {
		comment.body = comment.input.comment;
		comment.mode = vscode.CommentMode.Preview;
		this.show(comment);
	}

	/** Deletes the comment here and, once its pending Varro calls end, from the chat draft; a sent message keeps it. */
	delete(comment: ReviewComment): Promise<void> {
		if (this.comments.get(comment.input.id) !== comment) {
			return comment.queue;
		}
		this.forget(comment.input.id);
		return this.enqueue(comment, async () => {
			if (comment.accepted === undefined) {
				return;
			}
			try {
				await this.sink.remove([comment.input.id]);
			} catch (error) {
				void vscode.window.showErrorMessage(`Flat Review: could not remove the comment from the chat draft: ${messageOf(error)}`);
			}
		});
	}

	/** Puts the saved text in the chat draft after the earlier calls for the comment. */
	private send(comment: ReviewComment): Promise<void> {
		return this.enqueue(comment, async () => {
			if (this.comments.get(comment.input.id) !== comment) {
				// Deleted, sent or outdated before its turn.
				return;
			}
			const { input } = comment;
			let problem: string | undefined;
			try {
				const result = await this.sink.add([input]);
				problem = result.accepted.includes(input.id) ? undefined : (result.rejected.find((item) => item.id === input.id)?.reason ?? 'Varro did not accept it.');
			} catch (error) {
				problem = messageOf(error);
			}
			if (problem === undefined) {
				comment.accepted = input.comment;
			}
			if (this.comments.get(input.id) !== comment) {
				// Deleted while Varro was answering: the removal queued after this call takes the comment out again.
				return;
			}
			const previous = comment.accepted !== undefined && comment.accepted !== input.comment;
			comment.label = problem === undefined ? 'In chat draft' : previous ? 'Previous version in chat draft' : 'Not in chat';
			this.show(comment);
			if (problem !== undefined) {
				const where = previous ? 'The chat draft keeps the previous version of the comment' : 'The comment is not in the chat draft';
				void vscode.window.showWarningMessage(`Flat Review: ${where}: ${problem} Edit and save it to try again.`);
			}
		});
	}

	private enqueue(comment: ReviewComment, call: () => Promise<void>): Promise<void> {
		comment.queue = comment.queue.then(call).catch((error: unknown) => this.log.error(`Review comment ${comment.input.id}: ${messageOf(error)}`));
		return comment.queue;
	}

	/** Shows the changed comment; a thread updates only when its comments are set again. */
	private show(comment: ReviewComment): void {
		if (this.comments.get(comment.input.id) === comment) {
			comment.thread.comments = [comment];
		}
	}

	/** Removes a comment from the diff only; the chat draft keeps what it holds. */
	private forget(id: string): void {
		const comment = this.comments.get(id);
		if (comment) {
			this.comments.delete(id);
			comment.thread.dispose();
		}
	}

	private hunksKey({ ref, layer }: CommentTarget): string {
		return JSON.stringify([ref.repo.repo.path, layer, ref.file.path]);
	}

	private hunksOf(target: CommentTarget): Promise<Hunk[] | undefined> {
		const key = this.hunksKey(target);
		let hunks = this.hunks.get(key);
		if (!hunks) {
			const { ref, layer } = target;
			hunks = readHunks(ref.repo.repo.path, ref.file, layer).catch((error: unknown) => {
				this.log.warn(`Could not read the diff of ${ref.file.path}: ${messageOf(error)}`);
				this.hunks.delete(key);
				return undefined;
			});
			this.hunks.set(key, hunks);
		}
		return hunks;
	}

	/** Whether no refresh dropped the hunks that a read gave, so they are still the diff of the model. */
	private isCurrent(target: CommentTarget, pending: Promise<Hunk[] | undefined>): boolean {
		return this.hunks.get(this.hunksKey(target)) === pending;
	}

	/** The hunks of the diff as the model has it now; a refresh during the read makes it read them again. */
	private async currentHunks(target: CommentTarget): Promise<{ hunks: Hunk[]; pending: Promise<Hunk[] | undefined> } | undefined> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const pending = this.hunksOf(target);
			const hunks = await pending;
			if (!hunks) {
				return undefined;
			}
			if (this.isCurrent(target, pending)) {
				return { hunks, pending };
			}
		}
		return undefined;
	}

	/**
	 * Drops the hunks of the repositories read again, lets the editors ask for their commenting ranges again, and takes
	 * the comments whose diff is gone or changed out of the diffs. A repository that could not be read keeps them.
	 */
	private async modelChanged(repoPaths: ReadonlySet<string>): Promise<void> {
		for (const key of this.hunks.keys()) {
			if (repoPaths.has((JSON.parse(key) as string[])[0])) {
				this.hunks.delete(key);
			}
		}
		// Setting the provider again is how an extension tells VS Code that the ranges changed.
		this.controller.commentingRangeProvider = this.rangeProvider;
		if (this.model.error) {
			return;
		}
		await Promise.all(
			this.all().map(async (comment) => {
				const { repository, id } = comment.input;
				if (!repoPaths.has(repository) || this.model.changes.some((changes) => changes.repo.path === repository && changes.error)) {
					return;
				}
				const target = this.target(comment.thread.uri);
				const hunks = target && (await this.currentHunks(target));
				if (target && !hunks) {
					return;
				}
				if (this.comments.get(id) === comment && (!hunks || JSON.stringify(hunks.hunks) !== comment.snapshot)) {
					this.forget(id);
				}
			}),
		);
	}

	dispose(): void {
		this.sinkSubscription.dispose();
		this.modelSubscription.dispose();
		this.extensionsSubscription.dispose();
		this.controller.dispose();
	}
}

const newId = (): string => `flat-review:${randomUUID()}`;
const layerTitle = (layer: Layer): string => (layer === 'staged' ? 'Staged' : 'Unstaged');

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
