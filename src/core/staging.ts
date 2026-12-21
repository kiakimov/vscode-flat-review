import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { runGit } from './git';
import { ChangedFile } from './types';

/** A Git command that changed nothing because it failed or was refused; the message explains why. */
export class StagingError extends Error {}

async function runChecked(repoPath: string, args: string[]): Promise<void> {
	const result = await runGit(repoPath, ['--literal-pathspecs', ...args]);
	if (result.code !== 0) {
		throw new StagingError(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
	}
}

/** Paths a staged change covers: a staged rename also removed its old path from the index. */
function stagedPaths(file: ChangedFile): string[] {
	return file.staged?.oldPath ? [file.path, file.staged.oldPath] : [file.path];
}

/** Stages every remaining change of the file, a deletion included. The working file is not changed. */
export function stageFile(repoPath: string, file: ChangedFile): Promise<void> {
	return stageFiles(repoPath, [file]);
}

/**
 * Moves the staged change of the file back to the working tree. The working file is not changed.
 * Without a commit Git resets the path to the empty tree, so a new file only leaves the index.
 */
export function unstageFile(repoPath: string, file: ChangedFile): Promise<void> {
	return unstageFiles(repoPath, [file]);
}

/** Total length of the paths in one Git call, under the Windows command line limit of 32767 characters. */
const MAX_PATHS_LENGTH = 24_000;

/** Splits paths into groups short enough for one command line; a longer single path gets a group of its own. */
export function pathChunks(paths: string[], maxLength = MAX_PATHS_LENGTH): string[][] {
	const chunks: string[][] = [];
	let current: string[] = [];
	let length = 0;
	for (const path of paths) {
		if (current.length > 0 && length + path.length + 1 > maxLength) {
			chunks.push(current);
			current = [];
			length = 0;
		}
		current.push(path);
		length += path.length + 1;
	}
	if (current.length > 0) {
		chunks.push(current);
	}
	return chunks;
}

/** Stages every remaining change of the files, with as few Git calls as the command line allows. */
export async function stageFiles(repoPath: string, files: ChangedFile[]): Promise<void> {
	for (const paths of pathChunks(files.map((file) => file.path))) {
		await runChecked(repoPath, ['add', '-A', '--', ...paths]);
	}
}

/** Paths with a merge conflict in the index now; a merge after the last refresh can add some to the listed changes. */
export async function conflictedPaths(repoPath: string): Promise<Set<string>> {
	const result = await runGit(repoPath, ['ls-files', '--unmerged', '-z']);
	if (result.code !== 0) {
		throw new StagingError(result.stderr.trim() || `git ls-files exited with ${result.code}`);
	}
	return new Set(result.stdout.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)));
}

/** Moves the staged changes of the files back to the working tree, with as few Git calls as possible. */
export async function unstageFiles(repoPath: string, files: ChangedFile[]): Promise<void> {
	for (const paths of pathChunks(files.flatMap(stagedPaths))) {
		await runChecked(repoPath, ['reset', '--quiet', '--', ...paths]);
	}
}

/**
 * Refuses a restore that would make Git remove a folder in the file's place: Git deletes such a folder with
 * everything in it, untracked files included, and nothing goes to the trash.
 */
async function assertRestorable(repoPath: string, path: string): Promise<void> {
	const parts = path.split('/');
	for (let index = 1; index < parts.length; index++) {
		const parent = parts.slice(0, index).join('/');
		const parentStat = await lstat(join(repoPath, parent)).catch(() => undefined);
		if (parentStat && !parentStat.isDirectory()) {
			throw new StagingError(`${parent} is no longer a folder; restoring ${path} would remove it`);
		}
	}
	const target = await lstat(join(repoPath, path)).catch(() => undefined);
	if (target?.isDirectory()) {
		throw new StagingError(`${path} is now a folder; restoring the file would remove the folder with its contents`);
	}
}

/**
 * Restores the working file from the index, dropping its unstaged change and keeping the staged one.
 * Untracked files are not handled here: the extension moves them to the trash.
 */
export async function discardUnstaged(repoPath: string, file: ChangedFile): Promise<void> {
	if (file.untracked || file.submodule || file.conflicted) {
		throw new StagingError(`${file.path} has no index version to restore`);
	}
	await assertRestorable(repoPath, file.path);
	await runChecked(repoPath, ['checkout', '--', file.path]);
}
