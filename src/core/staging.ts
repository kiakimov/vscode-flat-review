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
	return runChecked(repoPath, ['add', '-A', '--', file.path]);
}

/**
 * Moves the staged change of the file back to the working tree. The working file is not changed.
 * Without a commit Git resets the path to the empty tree, so a new file only leaves the index.
 */
export function unstageFile(repoPath: string, file: ChangedFile): Promise<void> {
	return runChecked(repoPath, ['reset', '--quiet', '--', ...stagedPaths(file)]);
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
