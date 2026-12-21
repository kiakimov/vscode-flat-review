import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { CommitResult, commitRepos } from '../core/commit';
import { generateCommitMessage } from '../core/commitMessage';
import { RepoChanges } from '../core/types';
import { ChangesModel } from './model';
import { readSettings } from './settings';

export const COMMIT_VIEW_ID = 'flatReview.commit';

/** The context key that shows the Commit section under the Changes view. */
const VISIBLE_CONTEXT = 'flatReview.commitVisible';

/** The workspace state key of the commit message being written, so it survives a closed section or a reload. */
const DRAFT_KEY = 'flatReview.commitDraft';

/** A commit of the staged changes of every repository that has some, except the left out ones. */
export interface CommitRequest {
	summary: string;
	description?: string;
	/** Paths of the repositories to leave out of the commit. */
	excluded?: string[];
}

/** Which repositories a commit request committed and which failed, by path. */
export interface CommitOutcome {
	committed: string[];
	failed: string[];
	/** Nothing was committed: the request was empty, refused or cancelled. */
	cancelled?: boolean;
}

/** The commit message being written. */
interface Draft {
	summary: string;
	description: string;
}

/** A repository with staged changes as its chip in the Commit section shows it. */
interface RepoChip {
	path: string;
	name: string;
	branch: string;
	/** Number of listed files with a staged change. */
	staged: number;
	detached: boolean;
	excluded: boolean;
}

const CANCELLED: CommitOutcome = { committed: [], failed: [], cancelled: true };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** A request whose fields have the types it declares; a command can be run with any arguments. */
function isCommitRequest(value: unknown): value is CommitRequest {
	return (
		isRecord(value) &&
		typeof value.summary === 'string' &&
		(value.description === undefined || typeof value.description === 'string') &&
		(value.excluded === undefined || (Array.isArray(value.excluded) && value.excluded.every((path) => typeof path === 'string')))
	);
}

const firstLine = (text: string): string => text.split('\n')[0];

/**
 * The Commit section under the Changes view: a summary, a description and a chip for each repository with staged
 * changes. One click commits the staged changes of the included repositories with the same message.
 */
export class CommitPanel implements vscode.WebviewViewProvider, vscode.Disposable {
	private view: vscode.WebviewView | undefined;
	/** Repositories left out of the commit until the section closes. */
	private readonly excluded = new Set<string>();
	private busy = false;
	/** Stops the running generation of the message; set only while one runs. */
	private generation: AbortController | undefined;
	private readonly subscriptions: vscode.Disposable[];

	constructor(
		private readonly model: ChangesModel,
		private readonly state: vscode.Memento,
		private readonly log: vscode.LogOutputChannel,
		/** Folder OpenCode runs in to generate a message; it holds the configuration of the message agent. */
		private readonly opencodeHome: string,
	) {
		this.subscriptions = [model.onDidChange(() => this.postState())];
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = { enableScripts: true, localResourceRoots: [] };
		view.webview.html = commitHtml();
		const listener = view.webview.onDidReceiveMessage((message: unknown) => this.receive(message));
		// VS Code disposes the section when it is hidden, also from its own context menu; collapsing keeps it.
		view.onDidDispose(() => {
			listener.dispose();
			if (this.view === view) {
				this.view = undefined;
				this.excluded.clear();
				this.generation?.abort();
			}
		});
	}

	/** Shows the section and puts the cursor in the summary. */
	async show(): Promise<void> {
		await vscode.commands.executeCommand('setContext', VISIBLE_CONTEXT, true);
		await vscode.commands.executeCommand(`${COMMIT_VIEW_ID}.focus`);
		void this.view?.webview.postMessage({ type: 'focus' });
	}

	/**
	 * Hides the section; the message stays as a draft, the left out repositories are included again, and a running
	 * generation stops.
	 */
	async hide(): Promise<void> {
		this.excluded.clear();
		this.generation?.abort();
		await vscode.commands.executeCommand('setContext', VISIBLE_CONTEXT, false);
	}

	/** The toolbar button: hides the section when it is shown, and shows it otherwise, also when it is collapsed. */
	toggle(): Promise<void> {
		return this.view?.visible ? this.hide() : this.show();
	}

	/**
	 * Generates the summary and the description for the staged changes of the included repositories with OpenCode and
	 * puts them in the section. The repositories are read again first, so the message covers what is staged now.
	 */
	async generate(): Promise<Draft | undefined> {
		if (this.busy || this.generation) {
			return undefined;
		}
		const controller = new AbortController();
		this.generation = controller;
		// The chips as they were at the click; closing the section clears the exclusions while the generation runs.
		const excluded = new Set(this.excluded);
		this.postState();
		try {
			await this.model.refresh();
			if (controller.signal.aborted) {
				return undefined;
			}
			const sources = this.stagedRepos()
				.filter((changes) => !excluded.has(changes.repo.path))
				.map(({ repo }) => ({ name: repo.name, path: repo.path }));
			if (sources.length === 0) {
				void vscode.window.showWarningMessage('Flat Review: nothing is staged in the included repositories.');
				return undefined;
			}
			const { commitMessageModel, commitMessagePrompt } = readSettings();
			const draft = await vscode.window.withProgress({ location: { viewId: COMMIT_VIEW_ID }, title: 'Generating' }, () =>
				generateCommitMessage(sources, commitMessagePrompt, { model: commitMessageModel || undefined, home: this.opencodeHome, signal: controller.signal }),
			);
			if (controller.signal.aborted) {
				return undefined;
			}
			await this.state.update(DRAFT_KEY, draft);
			void this.view?.webview.postMessage({ type: 'draft', ...draft });
			return draft;
		} catch (error) {
			if (!controller.signal.aborted) {
				const text = error instanceof Error ? error.message : String(error);
				this.log.error(`Could not generate the commit message: ${text}`);
				const show = 'Show Output';
				void Promise.resolve(vscode.window.showErrorMessage(`Flat Review: could not generate the commit message. ${firstLine(text)}`, show)).then((answer) =>
					answer === show ? this.log.show() : undefined,
				);
			}
			return undefined;
		} finally {
			if (this.generation === controller) {
				this.generation = undefined;
			}
			this.postState();
		}
	}

	/**
	 * Commits the staged changes of each repository that has some, except the excluded ones. The repositories are read
	 * again first, so the commit covers what is staged now. A commit at a detached HEAD needs a confirmation.
	 */
	async commit(request: unknown): Promise<CommitOutcome> {
		if (this.busy || this.generation) {
			return CANCELLED;
		}
		if (!isCommitRequest(request)) {
			void vscode.window.showErrorMessage('Flat Review: the commit request is not valid.');
			return CANCELLED;
		}
		if (!request.summary.trim()) {
			void vscode.window.showWarningMessage('Flat Review: type a commit summary first.');
			return CANCELLED;
		}
		this.busy = true;
		this.postState();
		try {
			await this.model.refresh();
			const excluded = new Set(request.excluded ?? []);
			const targets = this.stagedRepos().filter((changes) => !excluded.has(changes.repo.path));
			if (targets.length === 0) {
				void vscode.window.showWarningMessage('Flat Review: nothing is staged in the included repositories.');
				return CANCELLED;
			}
			const detached = targets.filter((changes) => changes.branch === '(detached)');
			if (detached.length > 0) {
				const confirm = 'Commit Anyway';
				const names = detached.map((changes) => changes.repo.name).join(', ');
				const answer = await vscode.window.showWarningMessage(`${names}: HEAD is detached. A commit there is on no branch.`, { modal: true }, confirm);
				if (answer !== confirm) {
					return CANCELLED;
				}
			}
			const results = await vscode.window.withProgress({ location: { viewId: COMMIT_VIEW_ID }, title: 'Committing' }, () =>
				commitRepos(targets.map(({ repo }) => ({ path: repo.path, parent: repo.parent })), request),
			);
			await this.model.refresh();
			const outcome = this.report(targets, results);
			if (results.every((result) => !result.error && !result.pointerError)) {
				// The draft is cleared only when it is the message just committed, not a newer one.
				const draft = this.state.get<Draft>(DRAFT_KEY);
				if (!draft || (draft.summary === request.summary && draft.description === (request.description ?? ''))) {
					await this.state.update(DRAFT_KEY, undefined);
					void this.view?.webview.postMessage({ type: 'draft', summary: '', description: '' });
				}
				await this.hide();
			}
			return outcome;
		} finally {
			this.busy = false;
			this.postState();
		}
	}

	/** Writes every result to the log and shows a short summary; a failure offers the log. */
	private report(targets: RepoChanges[], results: CommitResult[]): CommitOutcome {
		const nameOf = (path: string) => targets.find((changes) => changes.repo.path === path)?.repo.name ?? path;
		const committed = results.filter((result) => !result.error);
		const failed = results.filter((result) => result.error);
		for (const result of results) {
			if (result.error) {
				this.log.error(`Commit failed in ${result.path}:\n${result.error}`);
			} else {
				this.log.info(`Committed ${result.path}`);
			}
			if (result.pointerUpdated) {
				this.log.info(`Staged the new commit of ${result.path} in its superproject`);
			}
			if (result.pointerError) {
				this.log.warn(`Could not stage the new commit of ${result.path} in its superproject: ${result.pointerError}`);
			}
		}
		const pointerErrors = results.filter((result) => result.pointerError);
		if (failed.length > 0 || pointerErrors.length > 0) {
			const problems = [
				...failed.map((result) => `${nameOf(result.path)}: ${firstLine(result.error!)}`),
				...pointerErrors.map((result) => `${nameOf(result.path)}: could not stage its new commit in the superproject`),
			];
			const show = 'Show Output';
			const text = `Flat Review: committed ${committed.length} of ${results.length}. ${problems.join('; ')}`;
			const shown = failed.length > 0 ? vscode.window.showErrorMessage(text, show) : vscode.window.showWarningMessage(text, show);
			void Promise.resolve(shown).then((answer) => (answer === show ? this.log.show() : undefined));
		} else {
			void vscode.window.showInformationMessage(`Flat Review: committed ${committed.map((result) => nameOf(result.path)).join(', ')}.`);
		}
		return { committed: committed.map((result) => result.path), failed: failed.map((result) => result.path) };
	}

	private stagedRepos(): RepoChanges[] {
		return this.model.changes.filter((changes) => !changes.error && changes.files.some((file) => file.staged));
	}

	/** Handles a message of the section's script; a message without the expected fields is ignored. */
	private receive(message: unknown): void {
		if (!isRecord(message)) {
			return;
		}
		const { type, summary, description, path } = message;
		if (type === 'ready') {
			void this.view?.webview.postMessage({ type: 'draft', ...this.state.get<Draft>(DRAFT_KEY, { summary: '', description: '' }) });
			this.postState();
		} else if (type === 'draft' && typeof summary === 'string' && typeof description === 'string') {
			void this.state.update(DRAFT_KEY, { summary, description } satisfies Draft);
		} else if (type === 'toggle' && typeof path === 'string' && !this.busy && !this.generation) {
			if (!this.excluded.delete(path)) {
				this.excluded.add(path);
			}
			this.postState();
		} else if (type === 'commit' && typeof summary === 'string' && typeof description === 'string') {
			void vscode.commands.executeCommand('flatReview.commit', { summary, description, excluded: [...this.excluded] } satisfies CommitRequest);
		} else if (type === 'generate') {
			void this.generate();
		} else if (type === 'cancelGenerate') {
			this.generation?.abort();
		}
	}

	private postState(): void {
		if (!this.view) {
			return;
		}
		const repos = this.stagedRepos().map(
			(changes): RepoChip => ({
				path: changes.repo.path,
				name: changes.repo.name,
				branch: changes.branch,
				staged: changes.files.filter((file) => file.staged).length,
				detached: changes.branch === '(detached)',
				excluded: this.excluded.has(changes.repo.path),
			}),
		);
		void this.view.webview.postMessage({ type: 'state', repos, busy: this.busy, generating: this.generation !== undefined });
	}

	dispose(): void {
		this.generation?.abort();
		this.subscriptions.forEach((subscription) => subscription.dispose());
	}
}

/** The section's page: colors and fonts come from the theme, and only the page's own style and script may run. */
function commitHtml(): string {
	const nonce = randomBytes(16).toString('base64');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
	body { padding: 6px 12px 8px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
	.chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
	.chip { display: inline-flex; align-items: center; max-width: 100%; box-sizing: border-box; padding: 0 0 0 7px; border: 1px solid transparent; border-radius: 9px; font-family: inherit; font-size: 11px; line-height: 16px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
	.chip .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.chip .count { margin-left: 4px; opacity: 0.75; }
	.chip .warning { margin-right: 3px; }
	.chip .remove { padding: 0 6px 0 4px; border: none; border-radius: 0 9px 9px 0; background: none; color: inherit; font: inherit; cursor: pointer; }
	.chip .remove:hover { background: var(--vscode-toolbar-hoverBackground); }
	.chip.excluded { padding-right: 7px; border-color: var(--vscode-disabledForeground); border-style: dashed; background: transparent; color: var(--vscode-disabledForeground); text-decoration: line-through; cursor: pointer; }
	.chip.excluded:hover { color: var(--vscode-foreground); }
	.chip button:disabled { cursor: default; }
	button:focus-visible, input:focus, textarea:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
	.empty { margin-bottom: 6px; color: var(--vscode-descriptionForeground); }
	input, textarea { display: block; width: 100%; box-sizing: border-box; margin-bottom: 6px; padding: 4px 6px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); font-family: inherit; font-size: inherit; }
	textarea { min-height: 4em; resize: vertical; }
	::placeholder { color: var(--vscode-input-placeholderForeground); }
	.actions { display: flex; gap: 6px; }
	.actions button { padding: 4px 8px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; font-family: inherit; font-size: inherit; white-space: nowrap; cursor: pointer; }
	.actions button:disabled { opacity: 0.5; cursor: default; }
	.commit { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
	.commit:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
	.generate { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
	.generate:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
</style>
</head>
<body>
<div id="chips" class="chips"></div>
<div id="empty" class="empty" hidden>Nothing is staged. Check files in Changes to stage them.</div>
<input id="summary" type="text" placeholder="Summary" aria-label="Commit summary">
<textarea id="description" placeholder="Description (optional)" aria-label="Commit description"></textarea>
<div class="actions">
	<button id="generate" class="generate" disabled>✨ Generate</button>
	<button id="commit" class="commit" disabled>Commit</button>
</div>
<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();
	const chips = document.getElementById('chips');
	const empty = document.getElementById('empty');
	const summary = document.getElementById('summary');
	const description = document.getElementById('description');
	const generate = document.getElementById('generate');
	const commit = document.getElementById('commit');
	let repos = [];
	let busy = false;
	let generating = false;

	const plural = (count, one, many) => count + ' ' + (count === 1 ? one : many);

	function update() {
		const included = repos.filter((repo) => !repo.excluded);
		const files = included.reduce((total, repo) => total + repo.staged, 0);
		// The message and the chips stay as they are while a commit or a generation runs, so it covers what they show.
		const locked = busy || generating;
		summary.readOnly = locked;
		description.readOnly = locked;
		chips.querySelectorAll('button').forEach((button) => (button.disabled = locked));
		generate.disabled = busy || (!generating && included.length === 0);
		generate.textContent = generating ? 'Cancel' : '✨ Generate';
		generate.title = generating ? 'Stop generating the message' : 'Write the summary and the description with OpenCode';
		commit.disabled = locked || included.length === 0 || summary.value.trim() === '';
		commit.textContent = busy ? 'Committing…' : generating ? 'Generating…' : included.length === 0 ? 'Commit' : 'Commit ' + plural(files, 'file', 'files') + ' in ' + plural(included.length, 'repository', 'repositories');
	}

	function element(tag, className, text) {
		const node = document.createElement(tag);
		node.className = className;
		if (text !== undefined) {
			node.textContent = text;
		}
		return node;
	}

	function chip(repo) {
		const title = repo.path + '\\nBranch: ' + repo.branch + (repo.detached ? '\\nDetached HEAD: the commit is on no branch' : '');
		if (repo.excluded) {
			const button = element('button', 'chip excluded', repo.name);
			button.title = title + '\\nLeft out — click to include it in the commit';
			button.addEventListener('click', () => vscode.postMessage({ type: 'toggle', path: repo.path }));
			return button;
		}
		const node = element('span', 'chip');
		node.title = title;
		if (repo.detached) {
			node.append(element('span', 'warning', '⚠'));
		}
		node.append(element('span', 'name', repo.name), element('span', 'count', String(repo.staged)));
		const remove = element('button', 'remove', '×');
		remove.title = 'Leave out of the commit';
		remove.setAttribute('aria-label', 'Leave ' + repo.name + ' out of the commit');
		remove.addEventListener('click', () => vscode.postMessage({ type: 'toggle', path: repo.path }));
		node.append(remove);
		return node;
	}

	function render() {
		chips.replaceChildren(...repos.map(chip));
		empty.hidden = repos.length > 0;
		update();
	}

	const saveDraft = () => vscode.postMessage({ type: 'draft', summary: summary.value, description: description.value });

	function submit() {
		if (!commit.disabled) {
			vscode.postMessage({ type: 'commit', summary: summary.value, description: description.value });
		}
	}

	summary.addEventListener('input', () => {
		update();
		saveDraft();
	});
	description.addEventListener('input', saveDraft);
	commit.addEventListener('click', submit);
	generate.addEventListener('click', () => vscode.postMessage({ type: generating ? 'cancelGenerate' : 'generate' }));
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			submit();
		}
	});
	window.addEventListener('message', ({ data }) => {
		if (data.type === 'state') {
			repos = data.repos;
			busy = data.busy === true;
			generating = data.generating === true;
			render();
		} else if (data.type === 'draft') {
			summary.value = data.summary;
			description.value = data.description;
			update();
		} else if (data.type === 'focus') {
			summary.focus();
		}
	});
	vscode.postMessage({ type: 'ready' });
	summary.focus();
</script>
</body>
</html>`;
}
