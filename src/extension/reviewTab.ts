import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { ChangedFile, Layer, stageState } from '../core/types';
import { fileState, hasWorkingFile } from './changesTree';
import { diffSides, layerSides } from './content';
import { ChangesModel, FileRef } from './model';
import { readSettings } from './settings';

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
 * shows no file list or file header besides the tab. A partially staged file opens, as `flatReview.partiallyStagedView`
 * says, in a multi-file diff editor with one block per layer, unstaged first, or one part at a time in a regular diff.
 * The editor toolbar commands act on this file through the `flatReview.reviewTab` and `flatReview.fileState` context keys.
 */
export class ReviewTab implements vscode.Disposable {
	private current: { repoPath: string; path: string; key: string } | undefined;
	/** Both sides of the review diff, or nothing when the review tab is a multi-file diff editor. */
	private sides: { original: string; modified: string } | undefined;
	/** The tab this instance opened; other tabs are never closed or treated as the review tab. */
	private tab: vscode.Tab | undefined;
	private stale = false;
	/** The part of a partially staged file shown when its parts are shown one at a time. */
	private part: Layer = 'unstaged';
	private requested: FileRef | undefined;
	private opening: Promise<void> | undefined;
	private readonly subscriptions: vscode.Disposable[];
	/** The context keys as last set, as JSON. */
	private readonly contextValues = new Map<string, string>();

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

	/** Shows the other part of the partially staged file in the review tab. */
	showPart(part: Layer): Promise<void> {
		this.part = part;
		return this.sync();
	}

	/** Opens the review tab again when the view setting changed what it should show. */
	viewChanged(): Promise<void> {
		return this.sync();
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
		if (this.current?.repoPath !== repoPath || this.current.path !== file.path) {
			this.part = 'unstaged';
		}
		const layers = this.shownLayers(file);
		// The key is taken from the layers chosen now: the view or the part may change while the tab opens.
		const key = JSON.stringify([blocksKey(file), layers]);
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
		this.current = { repoPath, path: file.path, key };
		this.stale = false;
		if (previous && previous !== this.tab) {
			await this.closeTab(previous);
		}
	}

	/** The layers the tab shows: both parts of a partially staged file unless they are shown one at a time. */
	private shownLayers(file: ChangedFile): Layer[] {
		const layers = presentLayers(file);
		if (layers.length === 2 && readSettings().partiallyStagedView === 'single') {
			return [this.part];
		}
		return layers;
	}

	/** Identifies what the tab shows; a change of the blocks, the view or the shown part opens the tab again. */
	private viewKey(file: ChangedFile): string {
		return JSON.stringify([blocksKey(file), this.shownLayers(file)]);
	}

	/** Opens one layer in a regular diff editor and returns its tab, found by both sides wherever the focus went. */
	private async openDiff({ repo, file }: FileRef, layer: Layer): Promise<{ tab: vscode.Tab; sides: { original: string; modified: string } } | undefined> {
		const { original, modified } = diffSides(repo.repo.path, file, layer);
		const sides = { original: original.toString(), modified: modified.toString() };
		// The title depends on the layer only: VS Code keeps the title of a diff it reopens with the same sides.
		const title = `${basename(file.path)}${layer === 'staged' ? ' — staged' : ''}`;
		await vscode.commands.executeCommand('vscode.diff', original, modified, title, { preview: false });
		const tab = [...openTabs()].find(
			(candidate) => candidate.input instanceof vscode.TabInputTextDiff && candidate.input.original.toString() === sides.original && candidate.input.modified.toString() === sides.modified,
		);
		return tab ? { tab, sides } : undefined;
	}

	/** Opens both layers as blocks of a multi-file diff editor and returns its tab, found by its title. */
	private async openBlocks({ repo, file }: FileRef, layers: Layer[]): Promise<{ tab: vscode.Tab; sides: undefined } | undefined> {
		const resources = layers.map((layer) => {
			// Absolute paths: with the working file's path on both sides, a block is not shown as a renamed file.
			const { original, modified } = layerSides(repo.repo.path, file, layer, true);
			return [vscode.Uri.file(join(repo.repo.path, file.path)), original, modified];
		});
		const title = basename(file.path);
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
			} else {
				this.stale = this.viewKey(ref.file) !== this.current.key;
				if (this.stale && this.isActive()) {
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
		const modified = active && this.sides ? vscode.Uri.parse(this.sides.modified) : undefined;
		// For a partially staged file the menu offers the other view: `blocks`, or the part shown on its own.
		const shown = active && stageState(ref.file) === 'partial' ? this.shownLayers(ref.file) : [];
		// A review without the working file on the right offers to open it: a diff that shows the index on the right, or
		// the blocks of a partially staged file. A diff with the working file on the right has the Git extension's button.
		const showsIndex = active && modified?.scheme !== 'file';
		const stagedDeletion = ref?.file.staged?.status === 'deleted';
		await Promise.all([
			this.setContext('flatReview.reviewTab', active),
			this.setContext('flatReview.fileState', active ? fileState(ref.file) : ''),
			this.setContext('flatReview.partialView', shown.length === 2 ? 'blocks' : (shown[0] ?? '')),
			// Editor actions can show in every editor group; the buttons are limited to the editor of the reviewed file.
			this.setContext('flatReview.reviewPaths', modified ? [modified.fsPath] : []),
			this.setContext('flatReview.canOpenWorkingFile', showsIndex && !stagedDeletion && hasWorkingFile(ref.file)),
		]);
	}

	/** Sets a context key only when its value changes: tab events come often, and each call crosses to the window. */
	private async setContext(key: string, value: unknown): Promise<void> {
		const json = JSON.stringify(value);
		if (this.contextValues.get(key) === json) {
			return;
		}
		this.contextValues.set(key, json);
		try {
			await vscode.commands.executeCommand('setContext', key, value);
		} catch (error) {
			// A value that did not reach VS Code is sent again next time, unless a newer value replaced it meanwhile.
			if (this.contextValues.get(key) === json) {
				this.contextValues.delete(key);
			}
			throw error;
		}
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}
}
