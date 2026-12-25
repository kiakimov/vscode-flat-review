import { join } from 'node:path';
import * as vscode from 'vscode';
import { setGitBinary } from './core/git';
import { conflictedPaths, discardUnstaged, stageFile, stageFiles, unstageFile, unstageFiles } from './core/staging';
import { Layer, stageState } from './core/types';
import { CHANGES_VIEW_ID, ChangesNode, ChangesTreeProvider, checkboxFiles, FileNode, RepoNode } from './extension/changesTree';
import { ReviewComment, ReviewComments } from './extension/comments';
import { COMMIT_VIEW_ID, CommitPanel } from './extension/commitView';
import { CONTENT_SCHEME, GitRevisionFileSystem } from './extension/content';
import { ChangesModel, FileRef } from './extension/model';
import { ReviewTab } from './extension/reviewTab';
import { PARTIALLY_STAGED_VIEW, PartiallyStagedView, readSettings, SECTION, VIEW_MODE, ViewMode } from './extension/settings';
import { OpenCodeSink } from './extension/opencode';

const AUTO_REFRESH_DELAY_MS = 1_000;

/** Shown when a key is pressed in a HEAD or index side of a diff. */
const READ_ONLY_MESSAGE = new vscode.MarkdownString('This is the HEAD or index version of the file. Use **Open File** to edit the working copy.');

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
	comments: ReviewComments;
	/** What a click on the checkbox of a repository row does; a test cannot click a tree checkbox. */
	stageRepo(node: RepoNode, checked: boolean): Promise<void>;
}

export async function activate(context: vscode.ExtensionContext): Promise<FlatReviewApi> {
	const git = await gitApi();
	setGitBinary(git?.git.path);

	const log = vscode.window.createOutputChannel('Flat Review', { log: true });
	const model = new ChangesModel(log);
	const tree = new ChangesTreeProvider(model);
	const content = new GitRevisionFileSystem();
	const reviewTab = new ReviewTab(model);
	const view = vscode.window.createTreeView<ChangesNode>(CHANGES_VIEW_ID, { treeDataProvider: tree, manageCheckboxStateManually: true });
	tree.watchExpansion(view);
	context.subscriptions.push(log, model, tree, content, reviewTab, view, vscode.workspace.registerFileSystemProvider(CONTENT_SCHEME, content, { isCaseSensitive: true, isReadonly: READ_ONLY_MESSAGE }));
	const opencode = new OpenCodeSink();
	const comments = new ReviewComments(model, opencode, log);
	context.subscriptions.push(opencode, comments);
	const commitPanel = new CommitPanel(model, context.workspaceState, log, join(context.globalStorageUri.fsPath, 'opencode'));
	context.subscriptions.push(commitPanel, vscode.window.registerWebviewViewProvider(COMMIT_VIEW_ID, commitPanel));

	context.subscriptions.push(model.onDidChange(({ repoPaths }) => {
		content.refreshOpenDocuments(repoPaths);
		view.message = model.error ?? (model.loaded && model.changes.length === 0 ? 'No uncommitted changes.' : undefined);
		// The Activity Bar shows the number of changed files on the Flat Review icon, as it does for Source Control.
		const files = model.changes.reduce((count, changes) => count + changes.files.length, 0);
		view.badge = files > 0 ? { value: files, tooltip: `${files} changed ${files === 1 ? 'file' : 'files'}` } : undefined;
	}));

	const register = (command: string, callback: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(command, callback));

	/**
	 * A tree row passes its file. The editor toolbar passes its editor's resource; the review tab's file is used only
	 * when that resource belongs to the review tab, so a button in another editor group never acts on the review.
	 */
	const targetOf = (arg: unknown): FileRef | undefined => {
		if (arg instanceof FileNode) {
			return arg.ref;
		}
		if (arg instanceof vscode.Uri && !reviewTab.ownsEditorResource(arg)) {
			return undefined;
		}
		return reviewTab.activeRef();
	};

	/** Runs a Git action on one repository and reads that repository again, also after a failure. */
	const runGitAction = async (repoPath: string, action: () => Promise<void>): Promise<void> => {
		try {
			await action();
		} catch (error) {
			void vscode.window.showErrorMessage(`Flat Review: ${error instanceof Error ? error.message : String(error)}`);
		}
		await model.refresh({ repoPaths: model.repoPathsFor(repoPath) });
		await reviewTab.idle();
	};

	const stage = (ref: FileRef) => runGitAction(ref.repo.repo.path, () => stageFile(ref.repo.repo.path, ref.file));
	const unstage = (ref: FileRef) => runGitAction(ref.repo.repo.path, () => unstageFile(ref.repo.repo.path, ref.file));

	/**
	 * The repository checkbox stages or unstages every listed file of the repository but the conflicted ones. The index
	 * is asked for conflicts too: staging or unstaging a path would drop a conflict that the list does not show yet.
	 */
	const stageRepo = async (node: RepoNode, checked: boolean): Promise<void> => {
		const repoPath = node.changes.repo.path;
		const changes = model.changes.find((candidate) => candidate.repo.path === repoPath);
		if (!changes) {
			await model.refresh({ repoPaths: model.repoPathsFor(repoPath) });
			return;
		}
		const listed = checkboxFiles(changes);
		await runGitAction(repoPath, async () => {
			const conflicts = await conflictedPaths(repoPath);
			const files = listed.filter((file) => !conflicts.has(file.path) && (checked ? stageState(file) !== 'staged' : file.staged !== undefined));
			const skipped = changes.files.filter((file) => file.conflicted || conflicts.has(file.path)).length;
			if (skipped > 0) {
				const count = skipped === 1 ? '1 conflicted file' : `${skipped} conflicted files`;
				void vscode.window.showWarningMessage(`Flat Review: ${count} in ${changes.repo.name} left as is. Stage each one after you resolve it.`);
			}
			await (checked ? stageFiles(repoPath, files) : unstageFiles(repoPath, files));
		});
	};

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

	/** Opens the working copy, which a staged file's review shows only as its read-only index version. */
	const openWorkingFile = ({ repo, file }: FileRef) =>
		vscode.commands.executeCommand('vscode.open', vscode.Uri.file(join(repo.repo.path, file.path)), { preview: false });

	register('flatReview.refresh', () => model.refresh(true));
	// An always disabled button with no icon: the gap between the Flat Review buttons and the built-in ones. Its title
	// is a zero-width space, because VS Code shows the title as the tooltip and refuses an empty or blank title.
	register('flatReview.toolbarGap', () => undefined);
	register('flatReview.commentOnFile', withTarget((ref) => comments.commentOnFile(ref)));
	register('flatReview.addComment', (reply: vscode.CommentReply) => comments.add(reply));
	register('flatReview.cancelNewComment', (reply: vscode.CommentReply) => reply.thread.dispose());
	register('flatReview.editComment', (comment: ReviewComment) => comments.edit(comment));
	register('flatReview.saveComment', (comment: ReviewComment) => comments.save(comment));
	register('flatReview.cancelEditComment', (comment: ReviewComment) => comments.cancelEdit(comment));
	register('flatReview.deleteComment', (comment: ReviewComment) => comments.delete(comment));
	register('flatReview.openFile', withTarget(openWorkingFile));
	register('flatReview.openReview', withTarget((ref) => reviewTab.open(ref)));
	register('flatReview.stageFile', withTarget(stage));
	register('flatReview.unstageFile', withTarget(unstage));
	register('flatReview.discardFile', withTarget(discard));
	/** A value set for the workspace wins over the user settings, so a menu choice is saved where it is set already. */
	const saveSetting = async (key: string, value: string) => {
		const config = vscode.workspace.getConfiguration(SECTION);
		const target = config.inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
		await config.update(key, value, target);
	};
	/** Saves the view so it stays for the next partially staged files, and shows it at once. */
	const setPartiallyStagedView = async (view: PartiallyStagedView) => {
		await saveSetting(PARTIALLY_STAGED_VIEW, view);
		await reviewTab.viewChanged();
		await reviewTab.idle();
	};
	const showPart = async (part: Layer) => {
		await reviewTab.showPart(part);
		await reviewTab.idle();
	};
	register('flatReview.showPartsOneAtATime', withTarget(() => setPartiallyStagedView('single')));
	register('flatReview.showPartsTogether', withTarget(() => setPartiallyStagedView('blocks')));
	register('flatReview.showStagedPart', withTarget(() => showPart('staged')));
	register('flatReview.showUnstagedPart', withTarget(() => showPart('unstaged')));
	register('flatReview.viewAsTree', () => saveSetting(VIEW_MODE, 'tree' satisfies ViewMode));
	register('flatReview.viewAsList', () => saveSetting(VIEW_MODE, 'list' satisfies ViewMode));
	register('flatReview.collapseAll', () => tree.setAllExpanded(false));
	register('flatReview.expandAll', () => tree.setAllExpanded(true));
	register('flatReview.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`));
	register('flatReview.showCommit', () => commitPanel.show());
	register('flatReview.hideCommit', () => commitPanel.hide());
	register('flatReview.toggleCommit', () => commitPanel.toggle());
	// Without a request, as from a key binding, the command opens the Commit section to write the message.
	register('flatReview.commit', async (request?: unknown) => {
		if (!request) {
			return commitPanel.show();
		}
		try {
			return await commitPanel.commit(request);
		} catch (error) {
			void vscode.window.showErrorMessage(`Flat Review: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	});

	context.subscriptions.push(view.onDidChangeCheckboxState(async (event) => {
		for (const [node, state] of event.items) {
			const checked = state === vscode.TreeItemCheckboxState.Checked;
			if (node instanceof FileNode) {
				await (checked ? stage(node.ref) : unstage(node.ref));
			} else if (node instanceof RepoNode) {
				await stageRepo(node, checked);
			}
		}
	}));

	let refreshTimer: NodeJS.Timeout | undefined;
	let autoRefreshWasOn = readSettings().autoRefresh;
	let queuedRescan = false;
	/** Repositories waiting for the debounced refresh; `undefined` means all of them. */
	let queuedRepos: Set<string> | undefined = new Set();
	const cancelScheduledRefresh = () => {
		clearTimeout(refreshTimer);
		queuedRescan = false;
		queuedRepos = new Set();
	};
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
			cancelScheduledRefresh();
			void model.refresh(next);
		}, AUTO_REFRESH_DELAY_MS);
	};
	/** A file event refreshes only the repositories of its files; files outside every repository change nothing. */
	const refreshFiles = (uris: readonly vscode.Uri[]) => {
		const files = uris.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath);
		const repoPaths = files.flatMap((path) => model.repoPathsFor(path));
		if (repoPaths.length > 0) {
			scheduleRefresh({ repoPaths });
		}
	};
	/** Deleting or renaming a folder with repositories in it, or a repository itself, changes the repository list. */
	const refreshMovedFiles = (uris: readonly vscode.Uri[]) => {
		if (uris.some((uri) => uri.scheme === 'file' && model.hasRepoWithin(uri.fsPath))) {
			scheduleRefresh({ rescan: true });
			return;
		}
		refreshFiles(uris);
	};
	/** A Git extension repository outside every known repository is read with all the others. */
	const refreshRepository = (repository: GitRepositoryApi) => {
		const repoPaths = model.repoPathsFor(repository.rootUri.fsPath);
		scheduleRefresh(repoPaths.length > 0 ? { repoPaths } : {});
	};
	/** One state listener per Git extension repository; a closed repository's listener is disposed. */
	const repositoryListeners = new Map<string, vscode.Disposable>();
	const watchRepository = (repository: GitRepositoryApi) => {
		const root = repository.rootUri.toString();
		repositoryListeners.get(root)?.dispose();
		repositoryListeners.set(root, repository.state.onDidChange(() => refreshRepository(repository)));
	};
	const unwatchRepository = (repository: GitRepositoryApi) => {
		const root = repository.rootUri.toString();
		repositoryListeners.get(root)?.dispose();
		repositoryListeners.delete(root);
	};
	context.subscriptions.push(
		{ dispose: () => clearTimeout(refreshTimer) },
		{ dispose: () => repositoryListeners.forEach((listener) => listener.dispose()) },
		vscode.workspace.onDidSaveTextDocument((document) => refreshFiles([document.uri])),
		vscode.workspace.onDidCreateFiles((event) => refreshFiles(event.files)),
		vscode.workspace.onDidDeleteFiles((event) => refreshMovedFiles(event.files)),
		vscode.workspace.onDidRenameFiles((event) => refreshMovedFiles(event.files.flatMap((file) => [file.oldUri, file.newUri]))),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${SECTION}.${PARTIALLY_STAGED_VIEW}`)) {
				void reviewTab.viewChanged();
			}
			const { autoRefresh } = readSettings();
			if (!autoRefresh) {
				cancelScheduledRefresh();
			}
			// Turning automatic refresh on again catches up with what changed while it was off; besides that, only the
			// settings that decide what is listed read the repositories again.
			const caughtUp = autoRefresh && !autoRefreshWasOn;
			autoRefreshWasOn = autoRefresh;
			if (caughtUp || ['scanDepth', 'scanExcludes'].some((key) => event.affectsConfiguration(`${SECTION}.${key}`))) {
				void model.refresh(true);
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => void model.refresh(true)),
	);
	if (git) {
		git.repositories.forEach(watchRepository);
		// A cloned repository or an initialized submodule appears in the Git extension first. At startup the Git
		// extension also opens the repositories that are already listed; those are only read again.
		context.subscriptions.push(
			git.onDidOpenRepository((repository) => {
				watchRepository(repository);
				const root = repository.rootUri.fsPath;
				scheduleRefresh(model.isRepoRoot(root) ? { repoPaths: model.repoPathsFor(root) } : { rescan: true });
			}),
			git.onDidCloseRepository((repository) => {
				unwatchRepository(repository);
				scheduleRefresh({ rescan: true });
			}),
		);
	}

	void model.refresh(true);
	return { model, tree, reviewTab, view, comments, stageRepo };
}

