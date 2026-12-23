import * as vscode from 'vscode';

// The types below are copied from the OpenCode contract, src/shared/review-comments.ts in kiakimov.opencode.

/** One review comment that Flat Review attaches to the OpenCode composer. */
export interface ReviewCommentInput {
	/** Stable identifier assigned by Flat Review; unique within one VS Code window. */
	id: string;
	/** Absolute path of the repository root. */
	repository: string;
	/** Absolute path of the file in the working tree. */
	path: string;
	/** Path relative to the workspace folder, for display. */
	relativePath: string;
	/** Diff side of the lines: `old` is HEAD or index, `new` is index or working tree. */
	side: 'old' | 'new';
	/** Diff the comment belongs to: unstaged (index to working tree) or staged (HEAD to index). */
	source: 'unstaged' | 'staged';
	/** 1-based inclusive line ranges on the given side; an empty array makes a comment on the whole file. */
	lineRanges: Array<{ startLine: number; endLine: number }>;
	/** Commented diff lines with `+`, `-` or space markers. */
	excerpt: string;
	/** Comment text entered by the user. */
	comment: string;
}

/** Result of `opencode.chat.addReviewComments`. */
export interface AddReviewCommentsResult {
	accepted: string[];
	rejected: Array<{ id: string; reason: string }>;
}

/** What happened to review comments that left the draft. */
export interface ReviewCommentsChange {
	ids: string[];
	/** `sent`: OpenCode accepted a prompt with them; `removed`: they left the draft unsent. */
	state: 'sent' | 'removed';
}

/** Public API that OpenCode's `activate()` returns to other extensions; the event is a `vscode.Event`. */
export interface OpenCodeApi {
	readonly apiVersion: 1;
	readonly onDidChangeReviewComments: vscode.Event<ReviewCommentsChange>;
}

export const OPENCODE_EXTENSION_ID = 'kiakimov.opencode';

/** Where review comments go: the OpenCode chat draft. Tests replace it with a fake. */
export interface ReviewCommentSink {
	/** Whether comments can be made at all; without OpenCode the diff offers no comments. */
	available(): boolean;
	add(items: ReviewCommentInput[]): Promise<AddReviewCommentsResult>;
	remove(ids: string[]): Promise<void>;
	readonly onDidChange: vscode.Event<ReviewCommentsChange>;
}

/** Sends review comments to OpenCode through its commands and reports what OpenCode did with them. */
export class OpenCodeSink implements ReviewCommentSink, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<ReviewCommentsChange>();
	readonly onDidChange = this.changed.event;
	private subscription: vscode.Disposable | undefined;

	available(): boolean {
		return vscode.extensions.getExtension(OPENCODE_EXTENSION_ID) !== undefined;
	}

	async add(items: ReviewCommentInput[]): Promise<AddReviewCommentsResult> {
		await this.connect();
		return vscode.commands.executeCommand<AddReviewCommentsResult>('opencode.chat.addReviewComments', items);
	}

	async remove(ids: string[]): Promise<void> {
		await this.connect();
		await vscode.commands.executeCommand('opencode.chat.removeReviewComments', ids);
	}

	/** Activates OpenCode and listens to its events once; OpenCode reports only comments added after it activated. */
	private async connect(): Promise<void> {
		if (this.subscription) {
			return;
		}
		const extension = vscode.extensions.getExtension<OpenCodeApi>(OPENCODE_EXTENSION_ID);
		if (!extension) {
			throw new Error('OpenCode is not installed; review comments go to its chat.');
		}
		const api = await extension.activate();
		if (api?.apiVersion !== 1) {
			throw new Error('This OpenCode version does not support review comments.');
		}
		this.subscription ??= api.onDidChangeReviewComments((change) => this.changed.fire(change));
	}

	dispose(): void {
		this.subscription?.dispose();
		this.changed.dispose();
	}
}
