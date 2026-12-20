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
	state: { onDidChange: vscode.Event<void> };
}

interface GitApi {
	git: { path: string };
	repositories: GitRepositoryApi[];
	onDidOpenRepository: vscode.Event<GitRepositoryApi>;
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

	context.subscriptions.push(model.onDidChange(() => {
		content.refreshOpenDocuments();
		view.message = model.error ?? (model.loaded && model.changes.length === 0 ? 'No uncommitted changes.' : undefined);
	}));

	const register = (command: string, callback: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(command, callback));

	/** A tree row passes its file; the editor toolbar passes the editor's resource, so the review tab's file is used. */
	const targetOf = (arg: unknown): FileRef | undefined => (arg instanceof FileNode ? arg.ref : reviewTab.currentRef());

	const runGitAction = async (action: () => Promise<void>): Promise<void> => {
		try {
			await action();
		} catch (error) {
			void vscode.window.showErrorMessage(`Flat Review: ${error instanceof Error ? error.message : String(error)}`);
		}
		await model.refresh();
	};

	const stage = (ref: FileRef) => runGitAction(() => stageFile(ref.repo.repo.path, ref.file));
	const unstage = (ref: FileRef) => runGitAction(() => unstageFile(ref.repo.repo.path, ref.file));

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
		await runGitAction(() =>
			file.untracked
				? Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.file(join(repo.repo.path, file.path)), { useTrash: true }))
				: discardUnstaged(repo.repo.path, file),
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

	context.subscriptions.push(view.onDidChangeCheckboxState(async (event) => {
		for (const [node, state] of event.items) {
			if (node instanceof FileNode) {
				await (state === vscode.TreeItemCheckboxState.Checked ? stage(node.ref) : unstage(node.ref));
			}
		}
	}));

	let refreshTimer: NodeJS.Timeout | undefined;
	const scheduleRefresh = () => {
		if (!readSettings().autoRefresh) {
			return;
		}
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => void model.refresh(), AUTO_REFRESH_DELAY_MS);
	};
	context.subscriptions.push(
		{ dispose: () => clearTimeout(refreshTimer) },
		vscode.workspace.onDidSaveTextDocument(scheduleRefresh),
		vscode.workspace.onDidCreateFiles(scheduleRefresh),
		vscode.workspace.onDidDeleteFiles(scheduleRefresh),
		vscode.workspace.onDidRenameFiles(scheduleRefresh),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(SECTION)) {
				void model.refresh(true);
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => void model.refresh(true)),
	);
	if (git) {
		for (const repository of git.repositories) {
			context.subscriptions.push(repository.state.onDidChange(scheduleRefresh));
		}
		context.subscriptions.push(git.onDidOpenRepository((repository) => context.subscriptions.push(repository.state.onDidChange(scheduleRefresh))));
	}

	void model.refresh(true);
	return { model, tree, reviewTab };
}

export function deactivate(): void {}
