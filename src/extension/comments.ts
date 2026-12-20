import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { DiffSide, excerpt, Hunk, hunkSpans, readHunks } from '../core/hunks';
import { ChangedFile, Layer } from '../core/types';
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

/** A conflict or a submodule has no line diff to comment on. */
const hasLineDiff = (file: ChangedFile): boolean => !file.conflicted && !file.submodule;

/** The only comment of a thread, with the input Varro received, so a changed text replaces it in the chat draft. */
export class ReviewComment implements vscode.Comment {
	body: string;
	mode = vscode.CommentMode.Preview;
	readonly author = { name: 'Review comment' };
	readonly contextValue = 'flatReview.comment';
	label: string | undefined;
	/** Whether the Varro chat draft holds the comment, so Delete removes it there too. */
	inChat = false;
	/** The text before an edit started; Cancel puts it back. */
	private saved: string;

	constructor(
		public input: ReviewCommentInput,
		readonly thread: vscode.CommentThread,
	) {
		this.body = input.comment;
		this.saved = input.comment;
	}

	/** The text that the editor of the comment holds now. */
	get text(): string {
		return typeof this.body === 'string' ? this.body : (this.body as vscode.MarkdownString).value;
	}

	keepText(): void {
		this.saved = this.text;
	}

	restoreText(): void {
		this.body = this.saved;
	}
}

/**
 * Review comments on the lines of the diffs. Each comment goes to the Varro chat draft at once and is never sent from
 * here. A comment leaves the diff when Varro sends or drops it, when it is deleted, or when its diff no longer exists.
 * Comments live only in this window, as the drafts of the original Flat Review did.
 */
export class ReviewComments implements vscode.Disposable {
	readonly controller: vscode.CommentController;
	private readonly comments = new Map<string, ReviewComment>();
	/** Hunks of each file layer; a refresh of a repository drops the hunks of its files. */
	private readonly hunks = new Map<string, Promise<Hunk[]>>();
	private sinkSubscription: vscode.Disposable;
	private readonly modelSubscription: vscode.Disposable;

	constructor(
		private readonly model: ChangesModel,
		private sink: ReviewCommentSink,
		private readonly log: vscode.LogOutputChannel,
	) {
		this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'Flat Review');
		this.controller.options = { prompt: 'Comment for the agent', placeHolder: 'The comment goes to the Varro chat draft; it is not sent.' };
		this.controller.commentingRangeProvider = { provideCommentingRanges: (document) => this.commentingRanges(document) };
		this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
		this.modelSubscription = model.onDidChange(({ repoPaths }) => this.modelChanged(repoPaths));
	}

	/** Replaces where the comments go; the extension tests use a fake instead of Varro. */
	useSink(sink: ReviewCommentSink): void {
		this.sinkSubscription.dispose();
		this.sink = sink;
		this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
	}

	/** The comments in the diffs now. */
	all(): ReviewComment[] {
		return [...this.comments.values()];
	}

	/** The diff and side of a document, when it is a side of a current change with a line diff. */
	target(uri: vscode.Uri): CommentTarget | undefined {
		if (uri.scheme === 'file') {
			const ref = this.model.findPath(uri.fsPath);
			return ref?.file.unstaged && ref.file.unstaged.status !== 'deleted' && hasLineDiff(ref.file) ? { ref, layer: 'unstaged', side: 'new' } : undefined;
		}
		if (uri.scheme !== CONTENT_SCHEME) {
			return undefined;
		}
		const query = contentQuery(uri);
		if (query.revision === 'empty' || !query.layer) {
			return undefined;
		}
		const repo = this.model.changes.find((changes) => changes.repo.path === query.repo);
		// The HEAD side of a staged rename reads the old path.
		const file = repo?.files.find((candidate) => (query.revision === 'HEAD' ? (candidate.staged?.oldPath ?? candidate.path) : candidate.path) === query.path);
		if (!repo || !file?.[query.layer] || !hasLineDiff(file)) {
			return undefined;
		}
		const side: DiffSide = query.revision === 'HEAD' || query.layer === 'unstaged' ? 'old' : 'new';
		return { ref: { repo, file }, layer: query.layer, side };
	}

	/** The hunks of a document's diff, with their context lines, take comments. */
	async commentingRanges(document: vscode.TextDocument): Promise<vscode.Range[]> {
		const target = this.sink.available() ? this.target(document.uri) : undefined;
		if (!target) {
			return [];
		}
		const spans = hunkSpans(await this.hunksOf(target), target.side);
		return spans.map((span) => new vscode.Range(span.start - 1, 0, span.end - 1, 0));
	}

	/** Makes the comment of a new thread and puts it in the chat draft. */
	async add({ thread, text }: vscode.CommentReply): Promise<void> {
		if (!text.trim()) {
			return;
		}
		const target = this.target(thread.uri);
		if (!target || !thread.range) {
			void vscode.window.showWarningMessage('Flat Review: these lines are no longer part of a change. Open the diff again.');
			return;
		}
		const { ref, layer, side } = target;
		const span = { start: thread.range.start.line + 1, end: thread.range.end.line + 1 };
		const [document, hunks] = await Promise.all([vscode.workspace.openTextDocument(thread.uri), this.hunksOf(target)]);
		const lineAt = (line: number) => (line <= document.lineCount ? document.lineAt(line - 1).text : undefined);
		const path = join(ref.repo.repo.path, ref.file.path);
		const input: ReviewCommentInput = {
			id: `flat-review:${randomUUID()}`,
			repository: ref.repo.repo.path,
			path,
			relativePath: vscode.workspace.asRelativePath(path),
			side,
			source: layer,
			lineRanges: [{ startLine: span.start, endLine: span.end }],
			excerpt: excerpt(hunks, side, span, lineAt),
			comment: text,
		};
		const comment = new ReviewComment(input, thread);
		this.comments.set(input.id, comment);
		thread.comments = [comment];
		thread.canReply = false;
		thread.label = `${layer === 'staged' ? 'Staged' : 'Unstaged'} change, ${side} side`;
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
		await this.send(comment);
	}

	edit(comment: ReviewComment): void {
		comment.mode = vscode.CommentMode.Editing;
		this.show(comment);
	}

	/** Saves the edited text and replaces the comment in the chat draft with it. */
	async save(comment: ReviewComment): Promise<void> {
		if (!comment.text.trim()) {
			void vscode.window.showWarningMessage('Flat Review: a review comment needs text. Delete the comment instead.');
			return;
		}
		comment.keepText();
		comment.input = { ...comment.input, comment: comment.text };
		comment.mode = vscode.CommentMode.Preview;
		this.show(comment);
		await this.send(comment);
	}

	cancelEdit(comment: ReviewComment): void {
		comment.restoreText();
		comment.mode = vscode.CommentMode.Preview;
		this.show(comment);
	}

	/** Deletes the comment here and from the chat draft; a sent message keeps it. */
	async delete(comment: ReviewComment): Promise<void> {
		this.forget(comment.input.id);
		if (!comment.inChat) {
			return;
		}
		try {
			await this.sink.remove([comment.input.id]);
		} catch (error) {
			void vscode.window.showErrorMessage(`Flat Review: could not remove the comment from the chat draft: ${messageOf(error)}`);
		}
	}

	private async send(comment: ReviewComment): Promise<void> {
		const { id } = comment.input;
		let problem: string | undefined;
		try {
			const result = await this.sink.add([comment.input]);
			problem = result.accepted.includes(id) ? undefined : (result.rejected.find((item) => item.id === id)?.reason ?? 'Varro did not accept it.');
		} catch (error) {
			problem = messageOf(error);
		}
		if (this.comments.get(id) !== comment) {
			// Deleted, sent or dropped while Varro was answering.
			return;
		}
		comment.inChat ||= problem === undefined;
		comment.label = problem === undefined ? 'In chat draft' : 'Not in chat';
		this.show(comment);
		if (problem !== undefined) {
			void vscode.window.showWarningMessage(`Flat Review: the comment is not in the chat draft: ${problem} Edit and save it to try again.`);
		}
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

	private hunksOf({ ref, layer }: CommentTarget): Promise<Hunk[]> {
		const key = JSON.stringify([ref.repo.repo.path, layer, ref.file.path]);
		let hunks = this.hunks.get(key);
		if (!hunks) {
			hunks = readHunks(ref.repo.repo.path, ref.file, layer).catch((error: unknown) => {
				this.log.warn(`Could not read the diff of ${ref.file.path}: ${messageOf(error)}`);
				this.hunks.delete(key);
				return [];
			});
			this.hunks.set(key, hunks);
		}
		return hunks;
	}

	/** Drops the hunks of the repositories read again and the comments whose diff is gone. */
	private modelChanged(repoPaths: ReadonlySet<string>): void {
		for (const key of this.hunks.keys()) {
			if (repoPaths.has((JSON.parse(key) as string[])[0])) {
				this.hunks.delete(key);
			}
		}
		for (const comment of this.all()) {
			if (!this.target(comment.thread.uri)) {
				this.forget(comment.input.id);
			}
		}
	}

	dispose(): void {
		this.sinkSubscription.dispose();
		this.modelSubscription.dispose();
		this.controller.dispose();
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
