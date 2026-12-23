import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { DiffSide, excerpt, hunkSpans, LayerDiff, readLayerDiff } from '../core/hunks';
import { Layer, LayerChange } from '../core/types';
import { CONTENT_SCHEME, contentQuery, diffSides, layerSides, opensAsBlocks } from './content';
import { ChangesModel, FileRef } from './model';
import { ReviewCommentInput, ReviewCommentSink } from './opencode';

export const COMMENT_CONTROLLER_ID = 'flatReview.comments';

/** The diff and side a document shows, which a review comment on it belongs to. */
interface CommentTarget {
	ref: FileRef;
	layer: Layer;
	side: DiffSide;
}

/**
 * The file, diff and side a comment belongs to, found again in the model after each refresh. The URI of a thread may
 * not name the file: a comment on a submodule's commit is on the submodule's folder, which is a repository itself.
 */
interface TargetKey {
	repo: string;
	path: string;
	layer: Layer;
	side: DiffSide;
}

const keyOf = ({ ref, layer, side }: CommentTarget): TargetKey => ({ repo: ref.repo.repo.path, path: ref.file.path, layer, side });

/** A comment on the whole file is on the side the file still has: the old one for a deleted file. */
const fileSide = (change: LayerChange): DiffSide => (change.status === 'deleted' ? 'old' : 'new');

/** The only comment of a thread, with the input OpenCode received, so a changed text replaces it in the chat draft. */
export class ReviewComment implements vscode.Comment {
	body: string;
	mode = vscode.CommentMode.Preview;
	readonly author = { name: 'Review comment' };
	readonly contextValue = 'flatReview.comment';
	label: string | undefined;
	/** The text of the last version OpenCode accepted; the chat draft holds it until OpenCode accepts another one. */
	accepted: string | undefined;
	/** OpenCode calls for the comment run in order, so an older call never answers after a newer one. */
	queue: Promise<void> = Promise.resolve();

	constructor(
		/** What OpenCode gets; `comment` is the saved text, which Cancel puts back in the editor. */
		public input: ReviewCommentInput,
		readonly thread: vscode.CommentThread,
		/** The diff of the layer when the comment was made; another diff makes the comment outdated. */
		readonly snapshot: string,
		readonly target: TargetKey,
	) {
		this.body = input.comment;
	}

	/** The text that the editor of the comment holds now. */
	get text(): string {
		return typeof this.body === 'string' ? this.body : (this.body as vscode.MarkdownString).value;
	}
}

/**
 * Review comments on the lines of the diffs. Each comment goes to the OpenCode chat draft at once and is never sent from
 * here. A comment leaves the diff when OpenCode sends or drops it, when it is deleted, or when its diff changes.
 * Comments live only in this window, as the drafts of the original Flat Review did.
 */
export class ReviewComments implements vscode.Disposable {
	readonly controller: vscode.CommentController;
	private readonly comments = new Map<string, ReviewComment>();
	/** The diff of each file layer, or nothing when it could not be read; a refresh of a repository drops it. */
	private readonly diffs = new Map<string, Promise<LayerDiff | undefined>>();
	private readonly rangeProvider: vscode.CommentingRangeProvider = { provideCommentingRanges: (document) => this.commentingRanges(document) };
	private sinkSubscription: vscode.Disposable;
	private readonly modelSubscription: vscode.Disposable;
	private readonly extensionsSubscription: vscode.Disposable;
	/** The check of the comments after the latest refresh. */
	private updating: Promise<void> = Promise.resolve();
	/** Asks for what a comment on the whole file needs; the extension tests answer instead of the user. */
	ask = {
		layer: async (path: string): Promise<Layer | undefined> => {
			const parts = [
				{ label: 'Unstaged part', layer: 'unstaged' as const },
				{ label: 'Staged part', layer: 'staged' as const },
			];
			return (await vscode.window.showQuickPick(parts, { placeHolder: `Which part of ${path} does the comment belong to?` }))?.layer;
		},
		text: (path: string): Thenable<string | undefined> =>
			vscode.window.showInputBox({ prompt: `Comment on ${path} for the agent`, placeHolder: 'The comment goes to the OpenCode chat draft; it is not sent.' }),
	};

	constructor(
		private readonly model: ChangesModel,
		private sink: ReviewCommentSink,
		private readonly log: vscode.LogOutputChannel,
	) {
		this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'Flat Review');
		this.controller.options = { prompt: 'Comment for the agent', placeHolder: 'The comment goes to the OpenCode chat draft; it is not sent.' };
		this.controller.commentingRangeProvider = this.rangeProvider;
		this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
		this.modelSubscription = model.onDidChange(({ repoPaths }) => {
			this.updating = this.modelChanged(repoPaths);
		});
		this.extensionsSubscription = vscode.extensions.onDidChange(() => this.updateContext());
		this.updateContext();
	}

	/** Comments are offered only when they can go somewhere; the editors ask for their commenting ranges again. */
	private updateContext(): void {
		void vscode.commands.executeCommand('setContext', 'flatReview.canComment', this.sink.available());
		this.controller.commentingRangeProvider = this.rangeProvider;
	}

	/** Replaces where the comments go; the extension tests use a fake instead of OpenCode. */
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

	/** Settles when the comments were checked after the latest refresh and every OpenCode call for them has finished. */
	async idle(): Promise<void> {
		await this.updating;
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
		if (!query) {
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
		const read = target && (await this.currentDiff(target));
		if (!target || !read) {
			return { enableFileComments: false, ranges: [] };
		}
		const ranges = hunkSpans(read.diff.hunks, target.side).map((span) => new vscode.Range(span.start - 1, 0, span.end - 1, 0));
		return { enableFileComments: true, ranges };
	}

	/**
	 * Makes a comment on the whole file from a tree row or the review tab. It asks for the text instead of opening the
	 * comment box of an editor, because a binary file, a submodule or the missing side of a deleted file has no text
	 * editor, and the active editor may show another file.
	 */
	async commentOnFile(ref: FileRef): Promise<void> {
		if (!this.sink.available()) {
			void vscode.window.showWarningMessage('Flat Review: review comments go to the OpenCode chat; install the OpenCode VS Code extension (kiakimov.opencode) first.');
			return;
		}
		const { file } = ref;
		const layer = file.staged && file.unstaged ? await this.ask.layer(file.path) : file.unstaged ? 'unstaged' : 'staged';
		const text = layer && (await this.ask.text(file.path));
		if (!layer || !text?.trim()) {
			return;
		}
		// The thread is on the right side of the layer's diff, as a comment box at the top of the file would be: the URI the
		// review tab shows. A block of a partially staged file has absolute paths, and no right side when the file is
		// deleted in that part; then the thread is on its left side, the one the block shows.
		const blocks = opensAsBlocks(file) ? layerSides(ref.repo.repo.path, file, layer, true) : undefined;
		const modified = blocks ? (blocks.modified ?? blocks.original!) : diffSides(ref.repo.repo.path, file, layer).modified;
		const thread = this.controller.createCommentThread(modified, new vscode.Range(0, 0, 0, 0), []);
		thread.range = undefined;
		await this.add({ thread, text }, { ref, layer, side: fileSide(file[layer]!) });
		if (!this.all().some((comment) => comment.thread === thread)) {
			thread.dispose();
		}
	}

	/** Makes the comment of a new thread and puts it in the chat draft; a thread of Comment on File knows its file. */
	async add({ thread, text }: vscode.CommentReply, known?: CommentTarget): Promise<void> {
		if (!text.trim()) {
			return;
		}
		const target = known ?? this.target(thread.uri);
		// A comment on the whole file needs no document: a binary file or a missing side has no text to open.
		const [document, read] = target ? await Promise.all([thread.range ? vscode.workspace.openTextDocument(thread.uri) : undefined, this.currentDiff(target)]) : [];
		// The file may have changed while its diff was read; the target and the diff are checked again after that.
		const latest = target && this.resolve(keyOf(target));
		if (!target || !read || !latest || !this.isCurrent(latest, read.pending)) {
			void vscode.window.showWarningMessage('Flat Review: this file is no longer part of a change. Open the diff again.');
			return;
		}
		const { ref, layer, side } = latest;
		const path = join(ref.repo.repo.path, ref.file.path);
		const base = { repository: ref.repo.repo.path, path, relativePath: vscode.workspace.asRelativePath(path), source: layer, comment: text };
		if (!thread.range || !document) {
			const input = { ...base, id: newId(), side: fileSide(ref.file[layer]!), lineRanges: [], excerpt: '' };
			await this.start(input, thread, read.diff.snapshot, `${layerTitle(layer)} change, whole file`, keyOf(latest));
			return;
		}
		const spans = hunkSpans(read.diff.hunks, side);
		const inHunk = (line: number) => spans.some((hunk) => line >= hunk.start && line <= hunk.end);
		// A selection of whole lines ends at the start of the next line, which is not selected. VS Code also clips a
		// selection to the start of the last line of a hunk, so that line stays: it is usually an unchanged context line.
		const { start, end } = thread.range;
		const endsBeforeLine = end.character === 0 && end.line > start.line && !spans.some((hunk) => hunk.end === end.line + 1);
		const span = { start: start.line + 1, end: end.line + (endsBeforeLine ? 0 : 1) };
		if (span.end > document.lineCount || !inHunk(span.start) || !inHunk(span.end)) {
			void vscode.window.showWarningMessage('Flat Review: comment the lines of a change; the selection starts or ends outside of it.');
			return;
		}
		const lineAt = (line: number) => (line <= document.lineCount ? document.lineAt(line - 1).text : undefined);
		const lineRanges = [{ startLine: span.start, endLine: span.end }];
		const input = { ...base, id: newId(), side, lineRanges, excerpt: excerpt(read.diff.hunks, side, span, lineAt) };
		await this.start(input, thread, read.diff.snapshot, `${layerTitle(layer)} change, ${side} side`, keyOf(latest));
	}

	/** Shows the comment as the only one of its thread and puts it in the chat draft. */
	private start(input: ReviewCommentInput, thread: vscode.CommentThread, snapshot: string, label: string, target: TargetKey): Promise<void> {
		const comment = new ReviewComment(input, thread, snapshot, target);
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

	/** Deletes the comment here and, once its pending OpenCode calls end, from the chat draft; a sent message keeps it. */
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
				problem = result.accepted.includes(input.id) ? undefined : (result.rejected.find((item) => item.id === input.id)?.reason ?? 'OpenCode did not accept it.');
			} catch (error) {
				problem = messageOf(error);
			}
			if (problem === undefined) {
				comment.accepted = input.comment;
			}
			if (this.comments.get(input.id) !== comment) {
				// Deleted while OpenCode was answering: the removal queued after this call takes the comment out again.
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

	private diffKey({ ref, layer }: CommentTarget): string {
		return JSON.stringify([ref.repo.repo.path, layer, ref.file.path]);
	}

	private diffOf(target: CommentTarget): Promise<LayerDiff | undefined> {
		const key = this.diffKey(target);
		let diff = this.diffs.get(key);
		if (!diff) {
			const { ref, layer } = target;
			// The patch is decoded as the editor decodes the working file, so quotes keep the text in other encodings.
			const decode = (bytes: Uint8Array) => vscode.workspace.decode(bytes, { uri: vscode.Uri.file(join(ref.repo.repo.path, ref.file.path)) });
			const pending: Promise<LayerDiff | undefined> = readLayerDiff(ref.repo.repo.path, ref.file, layer, decode).catch((error: unknown) => {
				this.log.warn(`Could not read the diff of ${ref.file.path}: ${messageOf(error)}`);
				// A refresh may have started a newer read already; only this failed read leaves.
				if (this.diffs.get(key) === pending) {
					this.diffs.delete(key);
				}
				return undefined;
			});
			diff = pending;
			this.diffs.set(key, diff);
		}
		return diff;
	}

	/** Whether no refresh dropped the diff that a read gave, so it is still the diff of the model. */
	private isCurrent(target: CommentTarget, pending: Promise<LayerDiff | undefined>): boolean {
		return this.diffs.get(this.diffKey(target)) === pending;
	}

	/**
	 * The diff as the model has it now. A refresh during the read makes it find the file in the model again, as the
	 * refresh may have changed it, for example an untracked file that was staged, and read the diff again.
	 */
	private async currentDiff(target: CommentTarget): Promise<{ diff: LayerDiff; pending: Promise<LayerDiff | undefined> } | undefined> {
		// The target may come from before a dialog or a refresh; the model has the file as it is now.
		let current = this.resolve(keyOf(target));
		for (let attempt = 0; attempt < 3 && current; attempt++) {
			const pending = this.diffOf(current);
			const diff = await pending;
			if (!diff) {
				return undefined;
			}
			if (this.isCurrent(current, pending)) {
				return { diff, pending };
			}
			current = this.resolve(keyOf(current));
		}
		return undefined;
	}

	/** The file of a comment in the model now, while it still has the comment's layer. */
	private resolve({ repo, path, layer, side }: TargetKey): CommentTarget | undefined {
		const ref = this.model.find(repo, path);
		return ref?.file[layer] ? { ref, layer, side } : undefined;
	}

	/**
	 * Drops the diffs of the repositories read again, lets the editors ask for their commenting ranges again, and takes
	 * the comments whose diff is gone or changed out of the diffs. A repository that could not be read keeps them.
	 */
	private async modelChanged(repoPaths: ReadonlySet<string>): Promise<void> {
		for (const key of this.diffs.keys()) {
			if (repoPaths.has((JSON.parse(key) as string[])[0])) {
				this.diffs.delete(key);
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
				// A repository that was not read keeps its comments, unless it is no longer listed: then it has no
				// changes or is gone, and so are the comments' diffs. A repository that could not be read keeps them.
				const listed = this.model.changes.find((changes) => changes.repo.path === repository);
				if ((listed && !repoPaths.has(repository)) || listed?.error) {
					return;
				}
				const target = this.resolve(comment.target);
				const read = target && (await this.currentDiff(target));
				if (target && !read) {
					return;
				}
				if (this.comments.get(id) === comment && (!read || read.diff.snapshot !== comment.snapshot)) {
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
