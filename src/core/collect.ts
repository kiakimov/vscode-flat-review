import { lstat, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { excludeMatcher } from './exclude';
import { git } from './git';
import { mapLimited, PARALLEL_LIMIT } from './limit';
import { gitlinkPaths, parseRawNumstat, PathChange } from './patch';
import { hasStagedChange, hasUnstagedChange, isConflicted, isUntracked, parseStatus, StatusEntry } from './status';
import { ChangedFile, FileStatus, LayerChange, Repo, RepoChanges } from './types';

const UNTRACKED_SIZE_LIMIT = 512 * 1024;
// Git treats a file with a NUL byte in its first 8000 bytes as binary.
const BINARY_SNIFF_BYTES = 8000;
const NEWLINE = 0x0a;
const byPath = new Intl.Collator();
// Submodule content is reviewed in the submodule itself; the superproject shows only a moved submodule commit.
const IGNORE_DIRTY_SUBMODULES = '--ignore-submodules=dirty';
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', IGNORE_DIRTY_SUBMODULES, '--raw', '--numstat', '-z'];
const STATUS_LETTERS: Record<string, FileStatus> = { A: 'added', C: 'added', D: 'deleted', R: 'renamed' };

/** Settings that decide which changes are collected. */
export interface CollectOptions {
	excludes: string[];
	/** Counts every untracked file again instead of reusing the counts of files that did not change. */
	recount?: boolean;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function countLines(content: Buffer): number {
	let lines = 0;
	for (let index = content.indexOf(NEWLINE); index !== -1; index = content.indexOf(NEWLINE, index + 1)) {
		lines++;
	}
	return content.length > 0 && content[content.length - 1] !== NEWLINE ? lines + 1 : lines;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** A counted untracked file with what identifies its state: a write or a change of its permissions moves `ctime`. */
interface CountedFile {
	state: string;
	change: LayerChange;
}

/**
 * The counted untracked files of each repository from its last collection. Every save reads its repository again,
 * and an untracked file whose state did not change is not read again.
 */
const untrackedCounts = new Map<string, Map<string, CountedFile>>();

/**
 * Counts the lines of an untracked file as an addition, as `git diff --numstat` would, without starting a Git
 * process for every file. Large files and files with a NUL byte are binary; a symbolic link is its one-line target.
 * A file deleted since the status was read counts nothing; a file that cannot be read is marked unreadable.
 */
async function untrackedChange(repoPath: string, path: string, previous: Map<string, CountedFile> | undefined, counted: Map<string, CountedFile>): Promise<LayerChange> {
	const added: LayerChange = { status: 'added', binary: false, additions: 0, deletions: 0 };
	const fullPath = join(repoPath, path);
	try {
		const fileStat = await lstat(fullPath);
		if (fileStat.isSymbolicLink()) {
			return { ...added, additions: 1 };
		}
		if (!fileStat.isFile() || fileStat.size > UNTRACKED_SIZE_LIMIT) {
			return { ...added, binary: true };
		}
		const state = `${fileStat.ino}:${fileStat.size}:${fileStat.mtimeMs}:${fileStat.ctimeMs}`;
		const known = previous?.get(path);
		if (known?.state === state) {
			counted.set(path, known);
			return { ...known.change };
		}
		const content = await readFile(fullPath);
		const change = content.subarray(0, BINARY_SNIFF_BYTES).includes(0) ? { ...added, binary: true } : { ...added, additions: countLines(content) };
		counted.set(path, { state, change });
		return { ...change };
	} catch (error) {
		return isMissing(error) ? added : { ...added, unreadable: true };
	}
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
		const group = groups.get(entry.path);
		if (group) {
			group.push(entry);
		} else {
			groups.set(entry.path, [entry]);
		}
	}
	return [...groups.values()];
}

/** Collects the staged, unstaged and untracked changes of one repository. */
async function collectRepoChanges(repo: Repo, submodulePaths: string[], options: CollectOptions): Promise<RepoChanges> {
	const changes: RepoChanges = { repo, branch: '?', ahead: 0, behind: 0, files: [], excludedCount: 0 };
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
		// A submodule that is not initialized is not in the repository list; its commit change still shows its mode.
		const submodules = new Set([...submodulePaths, ...gitlinkPaths(stagedOutput), ...gitlinkPaths(unstagedOutput)]);
		const isExcluded = excludeMatcher(options.excludes);
		const included: StatusEntry[] = [];
		const excluded = new Set<string>();
		for (const entry of status.entries) {
			if (isExcluded(entry.path)) {
				excluded.add(entry.path);
			} else {
				included.push(entry);
			}
		}
		changes.excludedCount = excluded.size;
		const files = groupByPath(included).map((entries) => changedFile(entries, staged, unstaged, submodules));
		const previous = options.recount ? undefined : untrackedCounts.get(repo.path);
		const counted = new Map<string, CountedFile>();
		await mapLimited(files.filter((file) => file.untracked), PARALLEL_LIMIT, async (file) => {
			file.unstaged = await untrackedChange(repo.path, file.path, previous, counted);
		});
		untrackedCounts.set(repo.path, counted);
		// A conflicted file can be deleted from the working tree before the conflict is resolved.
		await mapLimited(files.filter((file) => file.conflicted), PARALLEL_LIMIT, async (file) => {
			if (!(await lstat(join(repo.path, file.path)).catch(() => undefined))) {
				file.unstaged = changeFromLetter('D', undefined);
			}
		});
		changes.files = files.sort((left, right) => byPath.compare(left.path, right.path));
	} catch (error) {
		changes.error = errorMessage(error);
	}
	return changes;
}

/**
 * Collects the changes of the repositories, or of the `only` ones when given; a repository that fails reports its
 * error and does not stop the others. The whole list is still needed to know which paths are submodules.
 */
export async function collectChanges(repos: Repo[], options: CollectOptions, only?: ReadonlySet<string>): Promise<RepoChanges[]> {
	// Git reports paths with `/` on every platform.
	const submodulesOf = (repo: Repo): string[] => repos.filter((child) => child.parent === repo.path).map((child) => relative(repo.path, child.path).split(sep).join('/'));
	const targets = only ? repos.filter((repo) => only.has(repo.path)) : repos;
	if (!only) {
		// A collection of every repository forgets the counts of repositories that are no longer listed.
		const listed = new Set(repos.map((repo) => repo.path));
		for (const repoPath of untrackedCounts.keys()) {
			if (!listed.has(repoPath)) {
				untrackedCounts.delete(repoPath);
			}
		}
	}
	return mapLimited(targets, PARALLEL_LIMIT, (repo) => collectRepoChanges(repo, submodulesOf(repo), options));
}
