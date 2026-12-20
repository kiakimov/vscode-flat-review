import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { ChangedFile, Layer } from '../core/types';
import { fileState } from './changesTree';
import { diffSides, layerSides } from './content';
import { ChangesModel, FileRef } from './model';

const LAYER_ORDER: Layer[] = ['unstaged', 'staged'];

const presentLayers = (file: ChangedFile): Layer[] => LAYER_ORDER.filter((layer) => (layer === 'staged' ? file.staged : file.unstaged));

/**
 * Identifies the blocks the tab shows and their sides. Line counts are left out: an edit changes the content,
 * which the documents update on their own, and must not reopen the tab and lose the scroll position.
 */
function blocksKey(file: ChangedFile): string {
	const side = (layer: Layer) => {
		const change = layer === 'staged' ? file.staged : file.unstaged;
		return [layer, change?.status, change?.oldPath];
	};
	return JSON.stringify([file.untracked, ...presentLayers(file).map(side)]);
}

const openTabs = (): Set<vscode.Tab> => new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));

/**
 * Keeps one review tab with the selected file. A file changed in one layer opens in a regular diff editor, which
 * shows no file list or file header besides the tab; a partially staged file opens in a multi-file diff editor with
 * one block per layer, unstaged first.
 * The editor toolbar commands act on this file through the `flatReview.reviewTab` and `flatReview.fileState` context keys.
 */
export class ReviewTab implements vscode.Disposable {
	private current: { repoPath: string; path: string; key: string } | undefined;
	/** Both sides of the review diff, or nothing when the review tab is a multi-file diff editor. */
	private sides: { original: string; modified: string } | undefined;
	/** The tab this instance opened; other tabs are never closed or treated as the review tab. */
	private tab: vscode.Tab | undefined;
	private stale = false;
	private requested: FileRef | undefined;
	private opening: Promise<void> | undefined;
	private readonly subscriptions: vscode.Disposable[];

	constructor(private readonly model: ChangesModel) {
		this.subscriptions = [
			model.onDidChange(() => void this.sync()),
			vscode.window.tabGroups.onDidChangeTabs(() => void this.onTabsChanged()),
			vscode.window.tabGroups.onDidChangeTabGroups(() => void this.onTabsChanged()),
		];
	}

	/** The file the review tab shows, with its latest changes. */
	currentRef(): FileRef | undefined {
		return this.current ? this.model.find(this.current.repoPath, this.current.path) : undefined;
	}

	/** The review tab's file when that tab is the active one; editor toolbar commands act only on it. */
	activeRef(): FileRef | undefined {
		return this.isActive() ? this.currentRef() : undefined;
	}

	/** Settles when no review tab is opening, so a command finishes only after the tab shows its result. */
	async idle(): Promise<void> {
		while (this.opening) {
			await this.opening;
		}
	}

	/** Opens the file; while a tab is opening, only the last request is opened after it. */
	open(ref: FileRef): Promise<void> {
		this.requested = ref;
		this.opening ??= this.drainRequests();
		return this.opening;
	}

	/** Opens the unstaged layer of a partially staged file in its own diff editor, where line selection works. */
	async openSingleDiff(ref: FileRef): Promise<void> {
		const { repo, file } = ref;
		const layer: Layer = file.unstaged ? 'unstaged' : 'staged';
		const { original, modified } = diffSides(repo.repo.path, file, layer, true);
		await vscode.commands.executeCommand('vscode.diff', original, modified, `${basename(file.path)} (${layer})`, { preview: false });
	}

	/**
	 * Whether an editor toolbar command came from the review tab: a regular diff passes its right side; a multi-file
	 * diff passes a source that only the multi-file diff editor knows, so only its kind can be checked.
	 */
	ownsEditorResource(resource: vscode.Uri): boolean {
		if (!this.isActive()) {
			return false;
		}
		return this.sides ? resource.toString() === this.sides.modified : this.tab?.input === undefined || !(this.tab.input instanceof vscode.TabInputTextDiff);
	}

	private async drainRequests(): Promise<void> {
		try {
			while (this.requested) {
				const ref = this.requested;
				this.requested = undefined;
				await this.show(ref);
			}
		} finally {
			this.opening = undefined;
		}
		// Changes that arrived while the tab was opening are checked now.
		await this.sync();
	}

	private async show(ref: FileRef): Promise<void> {
		const { repo, file } = ref;
		const repoPath = repo.repo.path;
		if (file.conflicted) {
			await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(join(repoPath, file.path)));
			return;
		}
		if (file.submodule) {
			void vscode.window.showInformationMessage(`Flat Review: ${file.path} points to another submodule commit. Its file changes are listed under the submodule.`);
			return;
		}
		const layers = presentLayers(file);
		const previous = this.liveTab();
		const opened = layers.length === 1 ? await this.openDiff(ref, layers[0]) : await this.openBlocks(ref, layers);
		if (!opened) {
			// A tab that cannot be recognized, such as a special editor for images, is left to the user and not managed.
			this.tab = undefined;
			this.current = undefined;
			this.sides = undefined;
			return;
		}
		this.tab = opened.tab;
		this.sides = opened.sides;
		this.current = { repoPath, path: file.path, key: blocksKey(file) };
		this.stale = false;
		if (previous && previous !== this.tab) {
			await this.closeTab(previous);
		}
	}

	/** Opens one layer in a regular diff editor and returns its tab, found by both sides wherever the focus went. */
	private async openDiff({ repo, file }: FileRef, layer: Layer): Promise<{ tab: vscode.Tab; sides: { original: string; modified: string } } | undefined> {
		const { original, modified } = diffSides(repo.repo.path, file, layer);
		const sides = { original: original.toString(), modified: modified.toString() };
		const title = `${basename(file.path)}${layer === 'staged' ? ' (staged)' : ''} — ${repo.repo.name}`;
		await vscode.commands.executeCommand('vscode.diff', original, modified, title, { preview: false });
		const tab = [...openTabs()].find(
			(candidate) => candidate.input instanceof vscode.TabInputTextDiff && candidate.input.original.toString() === sides.original && candidate.input.modified.toString() === sides.modified,
		);
		return tab ? { tab, sides } : undefined;
	}

	/** Opens both layers as blocks of a multi-file diff editor and returns its tab, found by its title. */
	private async openBlocks({ repo, file }: FileRef, layers: Layer[]): Promise<{ tab: vscode.Tab; sides: undefined } | undefined> {
		const resources = layers.map((layer) => {
			const { original, modified } = layerSides(repo.repo.path, file, layer);
			return [vscode.Uri.file(join(repo.repo.path, file.path)), original, modified];
		});
		const title = `${basename(file.path)} — ${repo.repo.name}`;
		await vscode.commands.executeCommand('vscode.changes', title, resources);
		const active = vscode.window.tabGroups.activeTabGroup.activeTab;
		return active?.label.startsWith(title) ? { tab: active, sides: undefined } : undefined;
	}

	private liveTab(): vscode.Tab | undefined {
		return this.tab && openTabs().has(this.tab) ? this.tab : undefined;
	}

	private isActive(): boolean {
		const tab = this.liveTab();
		return tab !== undefined && vscode.window.tabGroups.activeTabGroup.activeTab === tab;
	}

	private async closeTab(tab: vscode.Tab): Promise<void> {
		if (openTabs().has(tab) && !(await vscode.window.tabGroups.close(tab, true))) {
			void vscode.window.showWarningMessage('Flat Review: the previous review tab could not be closed.');
		}
	}

	private async sync(): Promise<void> {
		if (this.opening) {
			return;
		}
		if (this.current) {
			const ref = this.currentRef();
			if (!ref || ref.file.conflicted) {
				const tab = this.liveTab();
				this.current = undefined;
				this.tab = undefined;
				this.sides = undefined;
				if (tab) {
					await this.closeTab(tab);
				}
			} else if (blocksKey(ref.file) !== this.current.key) {
				this.stale = true;
				if (this.isActive()) {
					await this.open(ref);
					return;
				}
			}
		}
		await this.updateContext();
	}

	private async onTabsChanged(): Promise<void> {
		// Opening a tab fires these events itself; the opening run updates the state when it ends.
		if (this.opening) {
			return;
		}
		if (this.current && !this.liveTab()) {
			this.current = undefined;
			this.tab = undefined;
			this.sides = undefined;
		}
		const ref = this.currentRef();
		if (this.stale && ref && this.isActive()) {
			await this.open(ref);
			return;
		}
		await this.updateContext();
	}

	private async updateContext(): Promise<void> {
		const ref = this.currentRef();
		const active = ref !== undefined && this.isActive();
		await vscode.commands.executeCommand('setContext', 'flatReview.reviewTab', active);
		await vscode.commands.executeCommand('setContext', 'flatReview.fileState', active ? fileState(ref.file) : '');
		// Editor actions can show in every editor group; the buttons are limited to the editor of the reviewed file.
		await vscode.commands.executeCommand('setContext', 'flatReview.reviewPaths', active && this.sides ? [vscode.Uri.parse(this.sides.modified).fsPath] : []);
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}
}
