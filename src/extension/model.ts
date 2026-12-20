import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { collectChanges } from '../core/collect';
import { isWithin, PathAlias, toRepoPath } from '../core/paths';
import { listWorkspaceRepos } from '../core/repos';
import { ChangedFile, Repo, RepoChanges } from '../core/types';
import { readSettings } from './settings';

/** A changed file together with the repository it belongs to. */
export interface FileRef {
	repo: RepoChanges;
	file: ChangedFile;
}

/** Which repositories a refresh read again. */
export interface ModelChange {
	repoPaths: ReadonlySet<string>;
}

/** What to read again: everything, everything after a new repository search, or some repositories. */
export interface RefreshRequest {
	rescan?: boolean;
	/** Paths of the repositories to read; without them every repository is read. */
	repoPaths?: Iterable<string>;
}

/**
 * Latest changes of the workspace repositories. Refreshes run one at a time; a request made during a refresh
 * queues one more, and its promise settles only after a refresh that started after the request.
 */
export class ChangesModel implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<ModelChange>();
	readonly onDidChange = this.changed.event;

	private repos: Repo[] | undefined;
	/** Workspace folders reached through a link, mapped to the real paths the repository list uses. */
	private aliases: PathAlias[] = [];
	private readonly latest = new Map<string, RepoChanges>();
	private loop: Promise<void> | undefined;
	private queued = false;
	private queuedRescan = false;
	/** Repositories queued for reading; `undefined` means all of them. */
	private queuedRepos: Set<string> | undefined = new Set();

	/** Repositories that have changes or could not be read, in the order they were found. */
	changes: RepoChanges[] = [];
	/** Why some or all workspace folders could not be searched for repositories. */
	error: string | undefined;
	loaded = false;

	constructor(private readonly log: vscode.LogOutputChannel) {}

	/** Reads the changes again; `true` also searches the workspace for repositories again. */
	refresh(request: RefreshRequest | boolean = {}): Promise<void> {
		const { rescan = false, repoPaths } = typeof request === 'boolean' ? { rescan: request } : request;
		this.queued = true;
		this.queuedRescan ||= rescan;
		if (!repoPaths || rescan) {
			this.queuedRepos = undefined;
		} else if (this.queuedRepos) {
			for (const path of repoPaths) {
				this.queuedRepos.add(path);
			}
		}
		this.loop ??= this.drain();
		return this.loop;
	}

	find(repoPath: string, path: string): FileRef | undefined {
		const repo = this.changes.find((candidate) => candidate.repo.path === repoPath);
		const file = repo?.files.find((candidate) => candidate.path === path);
		return repo && file ? { repo, file } : undefined;
	}

	/**
	 * The innermost known repository that contains the path, with its superprojects, which can see its commits move.
	 * The path may come from VS Code through a linked workspace folder.
	 */
	repoPathsFor(path: string): string[] {
		const repoPath = toRepoPath(path, this.aliases);
		const owner = (this.repos ?? [])
			.filter((repo) => isWithin(repo.path, repoPath))
			.reduce<Repo | undefined>((best, repo) => (!best || repo.path.length > best.path.length ? repo : best), undefined);
		const chain: string[] = [];
		for (let repo = owner; repo; repo = repo.parent ? this.repos?.find((candidate) => candidate.path === repo!.parent) : undefined) {
			chain.push(repo.path);
		}
		return chain;
	}

	/** The changed file at an absolute path in the working tree of its innermost repository. */
	findPath(path: string): FileRef | undefined {
		const [repoPath] = this.repoPathsFor(path);
		if (repoPath === undefined) {
			return undefined;
		}
		const relativePath = relative(repoPath, toRepoPath(path, this.aliases)).split(sep).join('/');
		const repo = this.changes.find((candidate) => candidate.repo.path === repoPath);
		const file = repo?.files.find((candidate) => (process.platform === 'win32' ? candidate.path.toLowerCase() === relativePath.toLowerCase() : candidate.path === relativePath));
		return repo && file ? { repo, file } : undefined;
	}

	/** Whether the path is the root of a known repository. */
	isRepoRoot(path: string): boolean {
		const repoPath = toRepoPath(path, this.aliases);
		return (this.repos ?? []).some((repo) => isWithin(repo.path, repoPath) && isWithin(repoPath, repo.path));
	}

	/** Whether a known repository is at the path or inside it, so deleting or renaming the path changes the list. */
	hasRepoWithin(path: string): boolean {
		const repoPath = toRepoPath(path, this.aliases);
		return (this.repos ?? []).some((repo) => isWithin(repoPath, repo.path));
	}

	private async drain(): Promise<void> {
		try {
			while (this.queued) {
				const rescan = this.queuedRescan;
				const repoPaths = this.queuedRepos;
				this.queued = false;
				this.queuedRescan = false;
				this.queuedRepos = new Set();
				await this.collect(rescan, repoPaths);
			}
		} finally {
			this.loop = undefined;
		}
	}

	private async collect(rescan: boolean, only: Set<string> | undefined): Promise<void> {
		const settings = readSettings();
		let read: Set<string>;
		try {
			if (rescan || !this.repos) {
				const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
				const found = await listWorkspaceRepos(folders, { scanDepth: settings.scanDepth, scanExcludes: settings.scanExcludes });
				this.aliases = await linkedFolders(folders);
				this.repos = found.repos;
				this.error = found.errors.length > 0 ? `Could not search: ${found.errors.join('; ')}` : undefined;
				for (const error of found.errors) {
					this.log.error(`Could not search for repositories: ${error}`);
				}
				only = undefined;
			}
			// A new repository search, as the Refresh command does, also counts every untracked file again.
			const collected = await collectChanges(this.repos, { excludes: settings.excludes, recount: rescan }, only);
			if (!only) {
				this.latest.clear();
			}
			for (const result of collected) {
				this.latest.set(result.repo.path, result);
				if (result.error) {
					this.log.warn(`${result.repo.path}: ${result.error}`);
				}
			}
			read = new Set(collected.map((result) => result.repo.path));
			this.changes = this.repos.flatMap((repo) => {
				const result = this.latest.get(repo.path);
				return result && (result.files.length > 0 || result.error) ? [result] : [];
			});
		} catch (error) {
			read = new Set(this.changes.map((result) => result.repo.path));
			this.changes = [];
			this.latest.clear();
			this.error = error instanceof Error ? error.message : String(error);
			this.log.error(`Could not read the changes: ${this.error}`);
		}
		this.loaded = true;
		this.changed.fire({ repoPaths: read });
	}

	dispose(): void {
		this.changed.dispose();
	}
}

/** Git reports real paths, so workspace folders opened through a link need a translation for VS Code events. */
async function linkedFolders(folders: string[]): Promise<PathAlias[]> {
	const real = await Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)));
	return folders.flatMap((folder, index) => (real[index] !== folder ? [{ from: folder, to: real[index] }] : []));
}
