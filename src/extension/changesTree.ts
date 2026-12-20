import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { additionsOf, ChangedFile, deletionsOf, LayerChange, RepoChanges, stageState } from '../core/types';
import { ChangesModel, FileRef } from './model';

export const CHANGES_VIEW_ID = 'flatReview.changes';

/** A repository row of the Changes view. */
export class RepoNode {
	constructor(readonly changes: RepoChanges) {}
}

/** A changed file row of the Changes view. */
export class FileNode {
	constructor(readonly ref: FileRef) {}
}

export type ChangesNode = RepoNode | FileNode;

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

function fileDescription(file: ChangedFile): string {
	const folder = dirname(file.path);
	const location = folder === '.' ? '' : `${folder}  `;
	const parts = [statusLetter(file)];
	if (file.staged && file.unstaged) {
		parts.push(`staged ${counts(file.staged)}`, `unstaged ${counts(file.unstaged)}`);
	} else {
		const change = file.staged ?? file.unstaged;
		parts.push(change ? counts(change) : '');
	}
	return `${location}${parts.filter(Boolean).join(' · ')}`;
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
	if (changes.excludedCount > 0) {
		lines.push(`Hidden by exclude patterns: ${changes.excludedCount}`);
	}
	if (changes.error) {
		lines.push(`$(warning) ${changes.error}`);
	}
	return new vscode.MarkdownString(lines.join('\n\n'), true);
}

/** Lists the changed repositories and, under each, its changed files with their staging checkbox. */
export class ChangesTreeProvider implements vscode.TreeDataProvider<ChangesNode>, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly subscription: vscode.Disposable;

	constructor(private readonly model: ChangesModel) {
		this.subscription = model.onDidChange(() => this.changed.fire());
	}

	getChildren(node?: ChangesNode): ChangesNode[] {
		if (!node) {
			return this.model.changes.map((changes) => new RepoNode(changes));
		}
		if (node instanceof RepoNode) {
			return node.changes.files.map((file) => new FileNode({ repo: node.changes, file }));
		}
		return [];
	}

	getTreeItem(node: ChangesNode): vscode.TreeItem {
		if (node instanceof RepoNode) {
			const item = new vscode.TreeItem(node.changes.repo.name, vscode.TreeItemCollapsibleState.Expanded);
			item.id = `repo:${node.changes.repo.path}`;
			item.description = repoDescription(node.changes);
			item.tooltip = repoTooltip(node.changes);
			item.iconPath = new vscode.ThemeIcon(node.changes.error ? 'warning' : node.changes.repo.parent ? 'file-submodule' : 'repo');
			item.contextValue = 'repo';
			return item;
		}
		const { repo, file } = node.ref;
		const item = new vscode.TreeItem(basename(file.path), vscode.TreeItemCollapsibleState.None);
		item.id = `file:${repo.repo.path}:${file.path}`;
		item.resourceUri = vscode.Uri.file(join(repo.repo.path, file.path));
		item.description = fileDescription(file);
		item.tooltip = fileTooltip(file);
		item.checkboxState = stagingCheckbox(file);
		item.contextValue = `file.${fileState(file)}${file.untracked ? '.untracked' : ''}${hasWorkingFile(file) ? '.openable' : ''}`;
		item.command = { command: 'flatReview.openReview', title: 'Open Changes', arguments: [node] };
		return item;
	}

	dispose(): void {
		this.subscription.dispose();
		this.changed.dispose();
	}
}
