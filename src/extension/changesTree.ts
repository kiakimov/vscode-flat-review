import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { buildFileTree, FolderEntry, shortenFolder } from '../core/fileTree';
import { additionsOf, ChangedFile, deletionsOf, LayerChange, RepoChanges, stageState } from '../core/types';
import { ChangesModel, FileRef } from './model';
import { compactFolders, readSettings, SECTION, VIEW_MODE, ViewMode } from './settings';

export const CHANGES_VIEW_ID = 'flatReview.changes';

/** A repository row of the Changes view. */
export class RepoNode {
	constructor(readonly changes: RepoChanges) {}
}

/** A changed file row of the Changes view. */
export class FileNode {
	constructor(readonly ref: FileRef) {}
}

/** A folder row of the Changes view in the tree mode. */
export class FolderNode {
	constructor(
		readonly repo: RepoChanges,
		readonly folder: FolderEntry,
	) {}
}

export type ChangesNode = RepoNode | FolderNode | FileNode;

/** The context key that picks the view mode button in the view title. */
const VIEW_MODE_CONTEXT = 'flatReview.viewMode';

const STATUS_LETTERS = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const;

/** Whether the file has a working copy to open: it is not deleted from the working tree and not a submodule folder. */
export function hasWorkingFile(file: ChangedFile): boolean {
	const deleted = (file.unstaged ?? file.staged)?.status === 'deleted';
	return !deleted && !file.submodule;
}

/** Review state of a file as the menus see it in `viewItem` and `flatReview.fileState`. */
export function fileState(file: ChangedFile): string {
	if (file.conflicted) {
		return 'conflicted';
	}
	if (file.submodule) {
		return `submodule-${stageState(file)}`;
	}
	return stageState(file);
}

function statusLetter(file: ChangedFile): string {
	if (file.conflicted) {
		return '!';
	}
	if (file.untracked) {
		return 'U';
	}
	const change = file.unstaged ?? file.staged;
	return change ? STATUS_LETTERS[change.status] : '';
}

function counts(change: LayerChange): string {
	if (change.unreadable) {
		return 'unreadable';
	}
	return change.binary ? 'binary' : `+${change.additions} −${change.deletions}`;
}

/**
 * The status and line counts come first, so a narrow view cuts off the folder instead of them. The tree mode shows
 * the folder as rows, and the list mode shows it shortened; the tooltip has the whole path.
 */
function fileDescription(file: ChangedFile, mode: ViewMode): string {
	const parts = [statusLetter(file)];
	if (file.staged && file.unstaged) {
		parts.push(`staged ${counts(file.staged)}`, `unstaged ${counts(file.unstaged)}`);
	} else {
		const change = file.staged ?? file.unstaged;
		parts.push(change ? counts(change) : '');
	}
	const folder = dirname(file.path);
	if (mode === 'list' && folder !== '.') {
		parts.push(shortenFolder(folder));
	}
	return parts.filter(Boolean).join(' · ');
}

const CHECKBOX_TOOLTIPS = {
	staged: 'Staged — click to unstage',
	unstaged: 'Unstaged — click to stage',
	partial: 'Partially staged — click to stage the rest',
} as const;

/** The staging checkbox, with a hint that names the staging state instead of the default "Checked" or "Unchecked". */
function stagingCheckbox(file: ChangedFile): { state: vscode.TreeItemCheckboxState; tooltip: string } {
	const state = stageState(file);
	return {
		state: state === 'staged' ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
		tooltip: CHECKBOX_TOOLTIPS[state],
	};
}

/**
 * Files the repository checkbox stages and unstages. A conflicted file is left out: staging it would mark its conflict
 * as resolved without a look at it.
 */
export function checkboxFiles(changes: RepoChanges): ChangedFile[] {
	return changes.files.filter((file) => !file.conflicted);
}

/** Checked when every listed file is staged; a tree checkbox has no third state, so the hint gives the count. */
function repoCheckbox(changes: RepoChanges): { state: vscode.TreeItemCheckboxState; tooltip: string } | undefined {
	const files = checkboxFiles(changes);
	if (changes.error || files.length === 0) {
		return undefined;
	}
	const staged = files.filter((file) => stageState(file) === 'staged').length;
	const skipped = files.length < changes.files.length ? '; conflicted files are skipped' : '';
	if (staged === files.length) {
		return { state: vscode.TreeItemCheckboxState.Checked, tooltip: `All ${files.length} staged — click to unstage all${skipped}` };
	}
	const tooltip = staged === 0 ? `Nothing staged — click to stage all ${files.length}` : `${staged} of ${files.length} staged — click to stage the rest`;
	return { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: `${tooltip}${skipped}` };
}

function fileTooltip(file: ChangedFile): vscode.MarkdownString {
	const lines = [`**${file.path}**`];
	if (file.conflicted) {
		lines.push('Merge conflict');
	}
	if (file.submodule) {
		lines.push('Submodule commit changed');
	}
	if (file.staged) {
		lines.push(`Staged: ${file.staged.status}${file.staged.oldPath ? ` from ${file.staged.oldPath}` : ''}, ${counts(file.staged)}`);
	}
	if (file.unstaged) {
		lines.push(`${file.untracked ? 'Untracked' : 'Unstaged'}: ${file.unstaged.status}, ${counts(file.unstaged)}`);
	}
	return new vscode.MarkdownString(lines.join('\n\n'));
}

function repoDescription(changes: RepoChanges): string {
	const tracking = `${changes.ahead ? ` ↑${changes.ahead}` : ''}${changes.behind ? ` ↓${changes.behind}` : ''}`;
	if (changes.error) {
		return `${changes.branch}${tracking} · error`;
	}
	return `${changes.branch}${tracking} · ${changes.files.length} files +${additionsOf(changes.files)} −${deletionsOf(changes.files)}`;
}

function repoTooltip(changes: RepoChanges): vscode.MarkdownString {
	const lines = [`**${changes.repo.name}**`, changes.repo.path, `Branch: ${changes.branch}${changes.upstream ? ` → ${changes.upstream}` : ''}`];
	if (changes.error) {
		lines.push(`$(warning) ${changes.error}`);
	}
	return new vscode.MarkdownString(lines.join('\n\n'), true);
}

/**
 * Lists the changed repositories and, under each, its changed files with their staging checkbox: in one list, or in
 * their folders in the tree mode.
 */
export class ChangesTreeProvider implements vscode.TreeDataProvider<ChangesNode>, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly subscriptions: vscode.Disposable[];
	private mode = readSettings().viewMode;
	private compact = compactFolders();

	constructor(private readonly model: ChangesModel) {
		void this.updateContext();
		this.subscriptions = [
			model.onDidChange(() => this.changed.fire()),
			// Only the layout changes, so the rows are built again without reading the repositories.
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(`${SECTION}.${VIEW_MODE}`) || event.affectsConfiguration('explorer.compactFolders')) {
					this.mode = readSettings().viewMode;
					this.compact = compactFolders();
					void this.updateContext();
					this.changed.fire();
				}
			}),
		];
	}

	private updateContext(): Thenable<unknown> {
		return vscode.commands.executeCommand('setContext', VIEW_MODE_CONTEXT, this.mode);
	}

	getChildren(node?: ChangesNode): ChangesNode[] {
		if (!node) {
			return this.model.changes.map((changes) => new RepoNode(changes));
		}
		if (node instanceof RepoNode) {
			if (this.mode === 'list') {
				return node.changes.files.map((file) => new FileNode({ repo: node.changes, file }));
			}
			return this.folderChildren(node.changes, buildFileTree(node.changes.files, this.compact));
		}
		if (node instanceof FolderNode) {
			return this.folderChildren(node.repo, node.folder);
		}
		return [];
	}

	/** Folders first, then files, as the Explorer lists them. */
	private folderChildren(repo: RepoChanges, folder: FolderEntry): ChangesNode[] {
		return [...folder.folders.map((child) => new FolderNode(repo, child)), ...folder.files.map((file) => new FileNode({ repo, file }))];
	}

	getTreeItem(node: ChangesNode): vscode.TreeItem {
		if (node instanceof FolderNode) {
			const item = new vscode.TreeItem(node.folder.name, vscode.TreeItemCollapsibleState.Expanded);
			item.id = `folder:${JSON.stringify([node.repo.repo.path, node.folder.path])}`;
			item.resourceUri = vscode.Uri.file(join(node.repo.repo.path, node.folder.path));
			item.iconPath = vscode.ThemeIcon.Folder;
			item.tooltip = node.folder.path;
			item.contextValue = 'folder';
			return item;
		}
		if (node instanceof RepoNode) {
			const item = new vscode.TreeItem(node.changes.repo.name, vscode.TreeItemCollapsibleState.Expanded);
			item.id = `repo:${node.changes.repo.path}`;
			item.description = repoDescription(node.changes);
			item.tooltip = repoTooltip(node.changes);
			item.iconPath = new vscode.ThemeIcon(node.changes.error ? 'warning' : node.changes.repo.parent ? 'file-submodule' : 'repo');
			item.checkboxState = repoCheckbox(node.changes);
			item.contextValue = 'repo';
			return item;
		}
		const { repo, file } = node.ref;
		const item = new vscode.TreeItem(basename(file.path), vscode.TreeItemCollapsibleState.None);
		// Both paths may contain `:`, so they are joined in a form that keeps two different pairs apart.
		item.id = `file:${JSON.stringify([repo.repo.path, file.path])}`;
		item.resourceUri = vscode.Uri.file(join(repo.repo.path, file.path));
		item.description = fileDescription(file, this.mode);
		item.tooltip = fileTooltip(file);
		item.checkboxState = stagingCheckbox(file);
		item.contextValue = `file.${fileState(file)}${file.untracked ? '.untracked' : ''}${hasWorkingFile(file) ? '.openable' : ''}`;
		item.command = { command: 'flatReview.openReview', title: 'Open Changes', arguments: [node] };
		return item;
	}

	dispose(): void {
		this.subscriptions.forEach((subscription) => subscription.dispose());
		this.changed.dispose();
	}
}
