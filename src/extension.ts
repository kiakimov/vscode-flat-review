import { join } from 'node:path';
import * as vscode from 'vscode';
import { setGitBinary } from './core/git';
import { discardUnstaged, stageFile, unstageFile } from './core/staging';
import { stageState } from './core/types';
import { CHANGES_VIEW_ID, ChangesNode, ChangesTreeProvider, FileNode } from './extension/changesTree';
import { CONTENT_SCHEME, GitContentProvider } from './extension/content';
import { ChangesModel, FileRef } from './extension/model';
import { ReviewTab } from './extension/reviewTab';
import { readSettings, SECTION } from './extension/settings';

const AUTO_REFRESH_DELAY_MS = 1_000;

interface GitRepositoryApi {
	rootUri: vscode.Uri;
	state: { onDidChange: vscode.Event<void> };
}

interface GitApi {
	git: { path: string };
	repositories: GitRepositoryApi[];
	onDidOpenRepository: vscode.Event<GitRepositoryApi>;
	onDidCloseRepository: vscode.Event<GitRepositoryApi>;
}

/** The built-in Git extension gives the Git binary to use and tells when a repository changes. */
async function gitApi(): Promise<GitApi | undefined> {
	try {
		const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
		return extension ? (await extension.activate()).getAPI(1) : undefined;
	} catch {
		return undefined;
	}
}

/** Objects that the extension tests use to check the state of the views. */
export interface FlatReviewApi {
	model: ChangesModel;
	tree: ChangesTreeProvider;
	reviewTab: ReviewTab;
	view: vscode.TreeView<ChangesNode>;
}

export async function activate(context: vscode.ExtensionContext): Promise<FlatReviewApi> {
	const git = await gitApi();
	setGitBinary(git?.git.path);

	const log = vscode.window.createOutputChannel('Flat Review', { log: true });
	const model = new ChangesModel(log);
	const tree = new ChangesTreeProvider(model);
	const content = new GitContentProvider();
	const reviewTab = new ReviewTab(model);
	const view = vscode.window.createTreeView<ChangesNode>(CHANGES_VIEW_ID, { treeDataProvider: tree, manageCheckboxStateManually: true });
	context.subscriptions.push(log, model, tree, content, reviewTab, view, vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, content));

	context.subscriptions.push(model.onDidChange(({ repoPaths }) => {
		content.refreshOpenDocuments(repoPaths);
		view.message = model.error ?? (model.loaded && model.changes.length === 0 ? 'No uncommitted changes.' : undefined);
		// The Activity Bar shows the number of changed files on the Flat Review icon, as it does for Source Control.
		const files = model.changes.reduce((count, changes) => count + changes.files.length, 0);
		view.badge = files > 0 ? { value: files, tooltip: `${files} changed ${files === 1 ? 'file' : 'files'}` } : undefined;
	}));

	const register = (command: string, callback: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(command, callback));

	/** A tree row passes its file; the editor toolbar passes the editor's resource, so the review tab's file is used. */
	const targetOf = (arg: unknown): FileRef | undefined => (arg instanceof FileNode ? arg.ref : reviewTab.activeRef());

	/** Runs Git actions one after another, then reads their repositories again once, also after a failure. */
	const runGitActions = async (actions: { repoPath: string; run: () => Promise<void> }[]): Promise<void> => {
		if (actions.length === 0) {
			return;
		}
		for (const action of actions) {
			try {
				await action.run();
			} catch (error) {
				void vscode.window.showErrorMessage(`Flat Review: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		await model.refresh({ repoPaths: actions.flatMap((action) => model.repoPathsFor(action.repoPath)) });
	};
	const runGitAction = (repoPath: string, run: () => Promise<void>) => runGitActions([{ repoPath, run }]);

	const stageAction = (ref: FileRef) => ({ repoPath: ref.repo.repo.path, run: () => stageFile(ref.repo.repo.path, ref.file) });
	const unstageAction = (ref: FileRef) => ({ repoPath: ref.repo.repo.path, run: () => unstageFile(ref.repo.repo.path, ref.file) });
	const stage = (ref: FileRef) => runGitActions([stageAction(ref)]);
	const unstage = (ref: FileRef) => runGitActions([unstageAction(ref)]);

	/** What a discard decision depends on; if it changes while the confirmation is open, the discard is cancelled. */
	const discardKey = (file: FileRef['file']): string => JSON.stringify([file.untracked, file.conflicted, file.submodule, file.staged?.status, file.unstaged?.status]);

	const discard = async (ref: FileRef): Promise<void> => {
		const { repo, file } = ref;
		if (!file.unstaged) {
			return;
		}
		const keepsStaged = stageState(file) === 'partial' ? ' The staged part is kept.' : '';
		const message = file.untracked
			? `Delete the untracked file ${file.path}? It is moved to the trash.`
			: `Discard the unstaged changes in ${file.path}?${keepsStaged} This cannot be undone.`;
		const confirm = file.untracked ? 'Delete File' : 'Discard Changes';
		if ((await vscode.window.showWarningMessage(message, { modal: true }, confirm)) !== confirm) {
			return;
		}
		await model.refresh({ repoPaths: [repo.repo.path] });
		const latest = model.find(repo.repo.path, file.path);
		if (!latest || discardKey(latest.file) !== discardKey(file)) {
			void vscode.window.showWarningMessage(`Flat Review: ${file.path} changed while the confirmation was open. Nothing was discarded; review it again.`);
			return;
		}
		await runGitAction(repo.repo.path, () =>
			latest.file.untracked
				? Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.file(join(repo.repo.path, file.path)), { useTrash: true }))
				: discardUnstaged(repo.repo.path, latest.file),
		);
	};

	const withTarget = (action: (ref: FileRef) => unknown) => (arg: unknown) => {
		const ref = targetOf(arg);
		return ref ? action(ref) : undefined;
	};

	register('flatReview.refresh', () => model.refresh(true));
	register('flatReview.openReview', withTarget((ref) => reviewTab.open(ref)));
	register('flatReview.stageFile', withTarget(stage));
	register('flatReview.unstageFile', withTarget(unstage));
	register('flatReview.discardFile', withTarget(discard));
	register('flatReview.openSingleDiff', withTarget((ref) => reviewTab.openSingleDiff(ref)));
	register('flatReview.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`));

	// Several checked rows are staged one after another and read again once.
	context.subscriptions.push(view.onDidChangeCheckboxState((event) =>
		runGitActions(event.items.flatMap(([node, state]) =>
			node instanceof FileNode ? [state === vscode.TreeItemCheckboxState.Checked ? stageAction(node.ref) : unstageAction(node.ref)] : [],
		)),
	));

	let refreshTimer: NodeJS.Timeout | undefined;
	let queuedRescan = false;
	/** Repositories waiting for the debounced refresh; `undefined` means all of them. */
	let queuedRepos: Set<string> | undefined = new Set();
	/** Debounces automatic refreshes of the given repositories, of all of them, or with a new repository search. */
	const scheduleRefresh = (request: { rescan?: boolean; repoPaths?: string[] }) => {
		if (!readSettings().autoRefresh) {
			return;
		}
		queuedRescan ||= request.rescan ?? false;
		if (!request.repoPaths) {
			queuedRepos = undefined;
		} else {
			request.repoPaths.forEach((path) => queuedRepos?.add(path));
		}
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => {
			const next = { rescan: queuedRescan, repoPaths: queuedRepos };
			queuedRescan = false;
			queuedRepos = new Set();
			void model.refresh(next);
		}, AUTO_REFRESH_DELAY_MS);
	};
	/** A file event refreshes only the repositories of its files; files outside every repository change nothing. */
	const refreshFiles = (uris: readonly vscode.Uri[]) => {
		const repoPaths = uris.filter((uri) => uri.scheme === 'file').flatMap((uri) => model.repoPathsFor(uri.fsPath));
		if (repoPaths.length > 0) {
			scheduleRefresh({ repoPaths });
		}
	};
	/** A repository the Git extension knows but the search did not find is read with all the others. */
	const refreshRepository = (repository: GitRepositoryApi) => {
		const repoPaths = model.repoPathsFor(repository.rootUri.fsPath);
		scheduleRefresh(repoPaths[0] === repository.rootUri.fsPath ? { repoPaths } : {});
	};
	const watchRepository = (repository: GitRepositoryApi) => repository.state.onDidChange(() => refreshRepository(repository));
	context.subscriptions.push(
		{ dispose: () => clearTimeout(refreshTimer) },
		vscode.workspace.onDidSaveTextDocument((document) => refreshFiles([document.uri])),
		vscode.workspace.onDidCreateFiles((event) => refreshFiles(event.files)),
		vscode.workspace.onDidDeleteFiles((event) => refreshFiles(event.files)),
		vscode.workspace.onDidRenameFiles((event) => refreshFiles(event.files.flatMap((file) => [file.oldUri, file.newUri]))),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(SECTION)) {
				void model.refresh(true);
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => void model.refresh(true)),
	);
	if (git) {
		for (const repository of git.repositories) {
			context.subscriptions.push(watchRepository(repository));
		}
		// A cloned repository or an initialized submodule appears in the Git extension first.
		context.subscriptions.push(
			git.onDidOpenRepository((repository) => {
				context.subscriptions.push(watchRepository(repository));
				scheduleRefresh({ rescan: true });
			}),
			git.onDidCloseRepository(() => scheduleRefresh({ rescan: true })),
		);
	}

	void model.refresh(true);
	return { model, tree, reviewTab, view };
}

