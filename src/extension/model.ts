import * as vscode from 'vscode';
import { collectChanges } from '../core/collect';
import { listWorkspaceRepos } from '../core/repos';
import { ChangedFile, Repo, RepoChanges } from '../core/types';
import { readSettings } from './settings';

/** A changed file together with the repository it belongs to. */
export interface FileRef {
	repo: RepoChanges;
	file: ChangedFile;
}

/** Latest changes of the workspace repositories; one refresh runs at a time and requests during it are merged. */
export class ChangesModel implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	private repos: Repo[] | undefined;
	private running: Promise<void> | undefined;
	private pending: { rescan: boolean } | undefined;

	/** Repositories that have changes or could not be read. */
	changes: RepoChanges[] = [];
	/** Why the repositories could not be listed. */
	error: string | undefined;
	loaded = false;

	constructor(private readonly log: vscode.LogOutputChannel) {}

	/** Reads the changes again; `rescan` also searches the workspace for repositories again. */
	refresh(rescan = false): Promise<void> {
		if (this.running) {
			this.pending = { rescan: rescan || (this.pending?.rescan ?? false) };
			return this.running;
		}
		this.running = this.collect(rescan).finally(() => {
			this.running = undefined;
			const next = this.pending;
			this.pending = undefined;
			if (next) {
				void this.refresh(next.rescan);
			}
		});
		return this.running;
	}

	find(repoPath: string, path: string): FileRef | undefined {
		const repo = this.changes.find((candidate) => candidate.repo.path === repoPath);
		const file = repo?.files.find((candidate) => candidate.path === path);
		return repo && file ? { repo, file } : undefined;
	}

	private async collect(rescan: boolean): Promise<void> {
		const settings = readSettings();
		try {
			if (rescan || !this.repos) {
				const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
				this.repos = await listWorkspaceRepos(folders, { scanDepth: settings.scanDepth, scanExcludes: settings.scanExcludes });
			}
			const collected = await collectChanges(this.repos, { excludes: settings.excludes });
			for (const failed of collected.filter((repo) => repo.error)) {
				this.log.warn(`${failed.repo.path}: ${failed.error}`);
			}
			this.changes = collected.filter((repo) => repo.files.length > 0 || repo.error);
			this.error = undefined;
		} catch (error) {
			this.changes = [];
			this.error = error instanceof Error ? error.message : String(error);
			this.log.error(`Could not read the changes: ${this.error}`);
		}
		this.loaded = true;
		this.changed.fire();
	}

	dispose(): void {
		this.changed.dispose();
	}
}
