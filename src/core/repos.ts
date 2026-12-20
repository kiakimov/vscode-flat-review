import { existsSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gitOptional, runGit } from './git';
import { mapLimited, PARALLEL_LIMIT } from './limit';
import { DEFAULT_SCAN_DEPTH, Repo } from './types';

const ALWAYS_SKIPPED_FOLDERS = new Set(['.git', 'node_modules']);

/** Limits of the repository search in a folder that is not a repository itself. */
export interface ScanOptions {
	scanDepth?: number;
	scanExcludes?: string[];
}

export class NoRepositoryError extends Error {}

/**
 * Finds the folder the repositories are searched from, as a real path: the outermost superproject of a repository,
 * or the folder itself when it is not in a repository or is ignored by the repository it is in.
 */
export async function findScanRoot(start: string): Promise<string> {
	if (!existsSync(resolve(start))) {
		throw new NoRepositoryError(`${resolve(start)} does not exist`);
	}
	// Git reports real paths, so the folder is used by its real path too and every repository path has one form.
	const absolute = await realpath(resolve(start));
	const toplevel = await runGit(absolute, ['rev-parse', '--show-toplevel']);
	if (toplevel.code !== 0) {
		return absolute;
	}
	let current = toplevel.stdout.trim();
	if (current !== absolute && (await runGit(current, ['check-ignore', '-q', '--', absolute])).code === 0) {
		return absolute;
	}
	for (;;) {
		const superproject = (await gitOptional(current, 'rev-parse', '--show-superproject-working-tree')).trim();
		if (!superproject) {
			return current;
		}
		current = superproject;
	}
}

/** Reads the submodule paths; NUL output keeps spaces in submodule names and paths intact. */
async function readSubmodulePaths(repoPath: string): Promise<string[]> {
	if (!existsSync(join(repoPath, '.gitmodules'))) {
		return [];
	}
	const entries = await gitOptional(repoPath, 'config', '-f', '.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$');
	return entries
		.split('\0')
		.filter((record) => record.includes('\n'))
		.map((record) => record.slice(record.indexOf('\n') + 1))
		.sort((left, right) => left.localeCompare(right));
}

const isRepository = (path: string): boolean => existsSync(join(path, '.git'));

function nameFor(scanRoot: string, path: string): string {
	return relative(scanRoot, path) || basename(scanRoot);
}

async function findRepositoryFolders(root: string, depth: number, excludes: Set<string>): Promise<string[]> {
	if (isRepository(root)) {
		return [root];
	}
	if (depth === 0) {
		return [];
	}
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const folders = entries
		.filter((entry) => entry.isDirectory() && !ALWAYS_SKIPPED_FOLDERS.has(entry.name) && !excludes.has(entry.name))
		.map((entry) => entry.name)
		.sort();
	const found = await Promise.all(folders.map((name) => findRepositoryFolders(join(root, name), depth - 1, excludes)));
	return found.flat();
}

interface GitDirs {
	gitDir: string;
	commonDir: string;
}

async function gitDirsOf(path: string): Promise<GitDirs> {
	const [gitDir, commonDir] = (await gitOptional(path, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).trim().split('\n');
	return { gitDir: gitDir ?? '', commonDir: commonDir ?? '' };
}

const isLinkedWorktree = (dirs: GitDirs): boolean => dirs.gitDir !== '' && dirs.gitDir !== dirs.commonDir;

/** A submodule path from `.gitmodules` counts only when it resolves strictly inside its superproject. */
async function isInside(parentPath: string, childPath: string): Promise<boolean> {
	const [parent, child] = await Promise.all([realpath(parentPath).catch(() => ''), realpath(childPath).catch(() => '')]);
	const fromParent = parent && child ? relative(parent, child) : '';
	return fromParent !== '' && !fromParent.startsWith(`..${sep}`) && fromParent !== '..' && !isAbsolute(fromParent);
}

async function submoduleRepos(scanRoot: string, parent: Repo, visited: Set<string>): Promise<Repo[]> {
	const candidates = (await readSubmodulePaths(parent.path)).map((path) => join(parent.path, path));
	const inside = await Promise.all(candidates.map(async (path) => isRepository(path) && (await isInside(parent.path, path))));
	const paths = candidates.filter((path, index) => inside[index] && !visited.has(path));
	paths.forEach((path) => visited.add(path));
	const nested = await Promise.all(
		paths.map(async (path): Promise<Repo[]> => {
			const repo: Repo = { name: nameFor(scanRoot, path), path, parent: parent.path };
			return [repo, ...(await submoduleRepos(scanRoot, repo, visited))];
		}),
	);
	return nested.flat();
}

/**
 * Lists the repositories under the scan root with their initialized submodules, nested ones included.
 * A linked worktree of a repository that is also found is left out, so one checkout is not listed twice.
 */
export async function listRepos(scanRoot: string, options: ScanOptions = {}): Promise<Repo[]> {
	const folders = await findRepositoryFolders(scanRoot, options.scanDepth ?? DEFAULT_SCAN_DEPTH, new Set(options.scanExcludes ?? []));
	const topLevel = folders.map((path): Repo => ({ name: nameFor(scanRoot, path), path }));
	const visited = new Set(folders);
	const groups = await Promise.all(topLevel.map(async (repo) => [repo, ...(await submoduleRepos(scanRoot, repo, visited))]));
	const dirs = new Map(await mapLimited(groups.flat(), PARALLEL_LIMIT, async (repo) => [repo.path, await gitDirsOf(repo.path)] as const));
	const mainCommonDirs = new Set([...dirs.values()].filter((entry) => !isLinkedWorktree(entry)).map((entry) => entry.commonDir));
	const worktreeOfFoundRepo = (repo: Repo): boolean => isLinkedWorktree(dirs.get(repo.path)!) && mainCommonDirs.has(dirs.get(repo.path)!.commonDir);
	return groups.filter(([first]) => !worktreeOfFoundRepo(first)).flat();
}

/** Repositories of the workspace folders and the folders that could not be searched. */
export interface WorkspaceRepos {
	repos: Repo[];
	errors: string[];
}

/** Lists the repositories of several start folders once each; a folder that fails does not hide the others. */
export async function listWorkspaceRepos(starts: string[], options: ScanOptions = {}): Promise<WorkspaceRepos> {
	const results = await Promise.allSettled(starts.map(async (start) => listRepos(await findScanRoot(start), options)));
	const listed = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
	const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []));
	return { repos: [...new Map(listed.map((repo) => [repo.path, repo])).values()], errors };
}
