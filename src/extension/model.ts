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

/**
 * Latest changes of the workspace repositories. Refreshes run one at a time; a request made during a refresh
 * queues one more, and its promise settles only after a refresh that started after the request.
 */
export class ChangesModel implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	private repos: Repo[] | undefined;
	private loop: Promise<void> | undefined;
	private queued = false;
	private queuedRescan = false;

	/** Repositories that have changes or could not be read. */
	changes: RepoChanges[] = [];
	/** Why some or all workspace folders could not be searched for repositories. */
	error: string | undefined;
	loaded = false;

	constructor(private readonly log: vscode.LogOutputChannel) {}

	/** Reads the changes again; `rescan` also searches the workspace for repositories again. */
	refresh(rescan = false): Promise<void> {
		this.queued = true;
		this.queuedRescan ||= rescan;
		this.loop ??= this.drain();
		return this.loop;
	}

	find(repoPath: string, path: string): FileRef | undefined {
		const repo = this.changes.find((candidate) => candidate.repo.path === repoPath);
		const file = repo?.files.find((candidate) => candidate.path === path);
		return repo && file ? { repo, file } : undefined;
	}

	private async drain(): Promise<void> {
		try {
			while (this.queued) {
				const rescan = this.queuedRescan;
				this.queued = false;
				this.queuedRescan = false;
				await this.collect(rescan);
			}
		} finally {
			this.loop = undefined;
		}
	}

	private async collect(rescan: boolean): Promise<void> {
		const settings = readSettings();
		try {
			if (rescan || !this.repos) {
				const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
				const found = await listWorkspaceRepos(folders, { scanDepth: settings.scanDepth, scanExcludes: settings.scanExcludes });
				this.repos = found.repos;
				this.error = found.errors.length > 0 ? `Could not search: ${found.errors.join('; ')}` : undefined;
				for (const error of found.errors) {
					this.log.error(`Could not search for repositories: ${error}`);
				}
			}
			const collected = await collectChanges(this.repos, { excludes: settings.excludes });
			for (const failed of collected.filter((repo) => repo.error)) {
				this.log.warn(`${failed.repo.path}: ${failed.error}`);
			}
			this.changes = collected.filter((repo) => repo.files.length > 0 || repo.error);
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
