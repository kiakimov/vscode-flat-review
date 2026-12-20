import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { ChangedFile, Layer } from '../core/types';
import { fileState } from './changesTree';
import { contentUri, diffSides } from './content';
import { ChangesModel, FileRef } from './model';

/** Every review tab title starts with it; the prefix only helps to recognize the tab right after it opens. */
export const REVIEW_TITLE_PREFIX = 'Flat Review: ';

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
 * Keeps one multi-file diff tab with the selected file: one block per layer, unstaged first.
 * The editor toolbar commands act on this file through the `flatReview.reviewTab` and `flatReview.fileState` context keys.
 */
export class ReviewTab implements vscode.Disposable {
	private current: { repoPath: string; path: string; key: string } | undefined;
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

	/** Opens the layer that can be edited, or the staged one, in a regular diff editor where line selection works. */
	async openSingleDiff(ref: FileRef): Promise<void> {
		const { repo, file } = ref;
		const layer: Layer = file.unstaged ? 'unstaged' : 'staged';
		const { original, modified } = diffSides(repo.repo.path, file, layer);
		const empty = contentUri(repo.repo.path, 'empty', file.path);
		await vscode.commands.executeCommand('vscode.diff', original ?? empty, modified ?? empty, `${basename(file.path)} (${layer})`, { preview: false });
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
		const resources = presentLayers(file).map((layer) => {
			const { original, modified } = diffSides(repoPath, file, layer);
			return [vscode.Uri.file(join(repoPath, file.path)), original, modified];
		});
		const previous = this.liveTab();
		await vscode.commands.executeCommand('vscode.changes', `${REVIEW_TITLE_PREFIX}${basename(file.path)} — ${repo.repo.name}`, resources);
		const active = vscode.window.tabGroups.activeTabGroup.activeTab;
		this.tab = active?.label.startsWith(REVIEW_TITLE_PREFIX) ? active : undefined;
		this.current = { repoPath, path: file.path, key: blocksKey(file) };
		this.stale = false;
		if (previous && previous !== this.tab) {
			await this.closeTab(previous);
		}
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
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}
}
