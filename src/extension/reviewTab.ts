import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { ChangedFile, Layer } from '../core/types';
import { fileState } from './changesTree';
import { contentUri, diffSides } from './content';
import { ChangesModel, FileRef } from './model';

/** Every review tab title starts with it, so the tab can be told apart from other multi-file diff tabs. */
export const REVIEW_TITLE_PREFIX = 'Flat Review: ';

const LAYER_ORDER: Layer[] = ['unstaged', 'staged'];

const presentLayers = (file: ChangedFile): Layer[] => LAYER_ORDER.filter((layer) => (layer === 'staged' ? file.staged : file.unstaged));

/** Identifies what the tab shows; when it changes, the tab is opened again with the new blocks. */
function blocksKey(file: ChangedFile): string {
	return JSON.stringify([file.staged, file.unstaged]);
}

const reviewTabs = (): vscode.Tab[] =>
	vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.label.startsWith(REVIEW_TITLE_PREFIX));

const isReviewTabActive = (): boolean => vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith(REVIEW_TITLE_PREFIX) === true;

/**
 * Keeps one multi-file diff tab with the selected file: one block per layer, unstaged first.
 * The editor toolbar commands act on this file through the `flatReview.reviewTab` and `flatReview.fileState` context keys.
 */
export class ReviewTab implements vscode.Disposable {
	private current: { repoPath: string; path: string; key: string } | undefined;
	private stale = false;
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

	async open(ref: FileRef): Promise<void> {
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
		const previous = reviewTabs();
		await vscode.commands.executeCommand('vscode.changes', `${REVIEW_TITLE_PREFIX}${basename(file.path)} — ${repo.repo.name}`, resources);
		this.current = { repoPath, path: file.path, key: blocksKey(file) };
		this.stale = false;
		await this.closeTabs(previous);
		await this.updateContext();
	}

	/** Opens the layer that can be edited, or the staged one, in a regular diff editor where line selection works. */
	async openSingleDiff(ref: FileRef): Promise<void> {
		const { repo, file } = ref;
		const layer: Layer = file.unstaged ? 'unstaged' : 'staged';
		const { original, modified } = diffSides(repo.repo.path, file, layer);
		const empty = contentUri(repo.repo.path, 'empty', file.path);
		await vscode.commands.executeCommand('vscode.diff', original ?? empty, modified ?? empty, `${basename(file.path)} (${layer})`, { preview: false });
	}

	private async sync(): Promise<void> {
		if (!this.current) {
			await this.updateContext();
			return;
		}
		const ref = this.currentRef();
		if (!ref || ref.file.conflicted) {
			this.current = undefined;
			await this.closeTabs(reviewTabs(), false);
		} else if (blocksKey(ref.file) !== this.current.key) {
			this.stale = true;
			if (isReviewTabActive()) {
				await this.open(ref);
				return;
			}
		}
		await this.updateContext();
	}

	private async onTabsChanged(): Promise<void> {
		if (this.current && reviewTabs().length === 0) {
			this.current = undefined;
		}
		const ref = this.currentRef();
		if (this.stale && ref && isReviewTabActive()) {
			await this.open(ref);
			return;
		}
		await this.updateContext();
	}

	/** Closes the given tabs that are still open; the active tab is kept when it is the one just opened. */
	private async closeTabs(tabs: vscode.Tab[], keepActive = true): Promise<void> {
		const open = new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));
		const active = vscode.window.tabGroups.activeTabGroup.activeTab;
		const closing = tabs.filter((tab) => open.has(tab) && !(keepActive && tab === active));
		if (closing.length > 0) {
			await vscode.window.tabGroups.close(closing, true);
		}
	}

	private async updateContext(): Promise<void> {
		const ref = this.currentRef();
		const active = ref !== undefined && isReviewTabActive();
		await vscode.commands.executeCommand('setContext', 'flatReview.reviewTab', active);
		await vscode.commands.executeCommand('setContext', 'flatReview.fileState', active ? fileState(ref.file) : '');
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}
}
