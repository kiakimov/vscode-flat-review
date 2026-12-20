import { stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { matchesExclude } from './exclude';
import { git, runGit } from './git';
import { parseNumstat, parseRawNumstat, PathChange } from './patch';
import { hasStagedChange, hasUnstagedChange, isConflicted, isUntracked, parseStatus, StatusEntry } from './status';
import { ChangedFile, FileStatus, LayerChange, Repo, RepoChanges } from './types';

const UNTRACKED_SIZE_LIMIT = 512 * 1024;
const PARALLEL_LIMIT = 8;
// Submodule content is reviewed in the submodule itself; the superproject shows only a moved submodule commit.
const IGNORE_DIRTY_SUBMODULES = '--ignore-submodules=dirty';
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', IGNORE_DIRTY_SUBMODULES, '--raw', '--numstat', '-z'];
const STATUS_LETTERS: Record<string, FileStatus> = { A: 'added', C: 'added', D: 'deleted', R: 'renamed' };

/** Settings that decide which changes are collected. */
export interface CollectOptions {
	excludes: string[];
}

export async function mapLimited<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await map(items[index]);
		}
	});
	await Promise.all(workers);
	return results;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function isLargeFile(path: string): Promise<boolean> {
	const fileStat = await stat(path).catch(() => undefined);
	return fileStat?.isFile() === true && fileStat.size > UNTRACKED_SIZE_LIMIT;
}

/** Counts the lines of an untracked file as an addition; large files are treated as binary. */
async function untrackedChange(repoPath: string, path: string): Promise<LayerChange> {
	const added: LayerChange = { status: 'added', binary: true, additions: 0, deletions: 0 };
	if (await isLargeFile(join(repoPath, path))) {
		return added;
	}
	// The `./` prefix keeps a file named `-` from being read as standard input.
	const result = await runGit(repoPath, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--numstat', '-z', '--', '/dev/null', `./${path}`]);
	const entry = parseNumstat(result.stdout)[0];
	return entry ? { ...added, binary: entry.binary, additions: entry.additions, deletions: entry.deletions } : added;
}

/** Used when Git reports a change in the status but no line counts, as for a mode change. */
function changeFromLetter(letter: string, oldPath: string | undefined): LayerChange {
	const status = STATUS_LETTERS[letter] ?? 'modified';
	return { status, oldPath: status === 'renamed' ? oldPath : undefined, binary: false, additions: 0, deletions: 0 };
}

const withoutPath = ({ path: _path, ...change }: PathChange): LayerChange => change;

/**
 * Builds one file from its status entries. Git reports a path twice when its staged deletion is followed by an
 * untracked file of the same name (`D  f` and `?? f`): the two become the staged and unstaged layers of one file.
 */
function changedFile(entries: StatusEntry[], staged: Map<string, PathChange>, unstaged: Map<string, PathChange>, submodules: Set<string>): ChangedFile {
	const tracked = entries.find((entry) => !isUntracked(entry));
	const path = entries[0].path;
	const file: ChangedFile = {
		path,
		untracked: entries.some(isUntracked),
		conflicted: tracked !== undefined && isConflicted(tracked),
		submodule: submodules.has(path),
	};
	if (file.conflicted) {
		file.unstaged = changeFromLetter('M', undefined);
		return file;
	}
	if (tracked && hasStagedChange(tracked)) {
		const counted = staged.get(path);
		file.staged = counted ? withoutPath(counted) : changeFromLetter(tracked.x, tracked.oldPath);
	}
	if (tracked && hasUnstagedChange(tracked) && !file.untracked) {
		const counted = unstaged.get(path);
		file.unstaged = counted ? withoutPath(counted) : changeFromLetter(tracked.y, undefined);
	}
	return file;
}

function groupByPath(entries: StatusEntry[]): StatusEntry[][] {
	const groups = new Map<string, StatusEntry[]>();
	for (const entry of entries) {
		groups.set(entry.path, [...(groups.get(entry.path) ?? []), entry]);
	}
	return [...groups.values()];
}

/** Collects the staged, unstaged and untracked changes of one repository. */
export async function collectRepoChanges(repo: Repo, submodulePaths: string[], options: CollectOptions): Promise<RepoChanges> {
	const changes: RepoChanges = { repo, branch: '?', ahead: 0, behind: 0, files: [], excluded: [] };
	try {
		const [statusOutput, stagedOutput, unstagedOutput] = await Promise.all([
			git(repo.path, 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', IGNORE_DIRTY_SUBMODULES),
			git(repo.path, 'diff', '--cached', '-M', ...DIFF_FLAGS),
			git(repo.path, 'diff', ...DIFF_FLAGS),
		]);
		const status = parseStatus(statusOutput);
		Object.assign(changes, status.branch);
		const staged = new Map(parseRawNumstat(stagedOutput).map((change) => [change.path, change]));
		const unstaged = new Map(parseRawNumstat(unstagedOutput).map((change) => [change.path, change]));
		const submodules = new Set(submodulePaths);
		const included = status.entries.filter((entry) => !matchesExclude(entry.path, options.excludes));
		changes.excluded = [...new Set(status.entries.filter((entry) => matchesExclude(entry.path, options.excludes)).map((entry) => entry.path))].sort();
		const files = groupByPath(included).map((entries) => changedFile(entries, staged, unstaged, submodules));
		await mapLimited(files.filter((file) => file.untracked), PARALLEL_LIMIT, async (file) => {
			file.unstaged = await untrackedChange(repo.path, file.path);
		});
		changes.files = files.sort((left, right) => left.path.localeCompare(right.path));
	} catch (error) {
		changes.error = errorMessage(error);
	}
	return changes;
}

/** Collects the changes of every repository; a repository that fails reports its error and does not stop the others. */
export async function collectChanges(repos: Repo[], options: CollectOptions): Promise<RepoChanges[]> {
	const submodulesOf = (repo: Repo): string[] => repos.filter((child) => child.parent === repo.path).map((child) => relative(repo.path, child.path));
	return mapLimited(repos, PARALLEL_LIMIT, (repo) => collectRepoChanges(repo, submodulesOf(repo), options));
}
