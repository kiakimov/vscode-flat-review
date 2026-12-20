import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { gitOptional, runGit } from './git';
import { DEFAULT_SCAN_DEPTH, Repo } from './types';

const ALWAYS_SKIPPED_FOLDERS = new Set(['.git', 'node_modules']);

/** Limits of the repository search in a folder that is not a repository itself. */
export interface ScanOptions {
	scanDepth?: number;
	scanExcludes?: string[];
}

export class NoRepositoryError extends Error {}

/**
 * Finds the folder the repositories are searched from: the outermost superproject of a repository,
 * or the folder itself when it is not in a repository or is ignored by the repository it is in.
 */
export async function findScanRoot(start: string): Promise<string> {
	const absolute = resolve(start);
	if (!existsSync(absolute)) {
		throw new NoRepositoryError(`${absolute} does not exist`);
	}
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

async function readSubmodulePaths(repoPath: string): Promise<string[]> {
	if (!existsSync(join(repoPath, '.gitmodules'))) {
		return [];
	}
	const entries = await gitOptional(repoPath, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$');
	return entries
		.split('\n')
		.filter(Boolean)
		.map((line) => line.slice(line.indexOf(' ') + 1))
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

async function submoduleRepos(scanRoot: string, parent: Repo): Promise<Repo[]> {
	const paths = (await readSubmodulePaths(parent.path)).map((path) => join(parent.path, path)).filter(isRepository);
	const nested = await Promise.all(
		paths.map(async (path): Promise<Repo[]> => {
			const repo: Repo = { name: nameFor(scanRoot, path), path, parent: parent.path };
			return [repo, ...(await submoduleRepos(scanRoot, repo))];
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
	const groups = await Promise.all(topLevel.map(async (repo) => [repo, ...(await submoduleRepos(scanRoot, repo))]));
	const dirs = new Map(await Promise.all(groups.flat().map(async (repo) => [repo.path, await gitDirsOf(repo.path)] as const)));
	const mainCommonDirs = new Set([...dirs.values()].filter((entry) => !isLinkedWorktree(entry)).map((entry) => entry.commonDir));
	const worktreeOfFoundRepo = (repo: Repo): boolean => isLinkedWorktree(dirs.get(repo.path)!) && mainCommonDirs.has(dirs.get(repo.path)!.commonDir);
	return groups.filter(([first]) => !worktreeOfFoundRepo(first)).flat();
}

/** Lists the repositories of several start folders once each, in the order they were found. */
export async function listWorkspaceRepos(starts: string[], options: ScanOptions = {}): Promise<Repo[]> {
	const roots = [...new Set(await Promise.all(starts.map(findScanRoot)))];
	const listed = (await Promise.all(roots.map((root) => listRepos(root, options)))).flat();
	return [...new Map(listed.map((repo) => [repo.path, repo])).values()];
}
