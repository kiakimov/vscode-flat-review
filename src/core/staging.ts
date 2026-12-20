import { runGit } from './git';
import { ChangedFile } from './types';

/** A Git command that changed nothing because it failed; the message comes from Git. */
export class StagingError extends Error {}

async function runChecked(repoPath: string, args: string[]): Promise<void> {
	const result = await runGit(repoPath, ['--literal-pathspecs', ...args]);
	if (result.code !== 0) {
		throw new StagingError(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
	}
}

async function hasHead(repoPath: string): Promise<boolean> {
	return (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0;
}

/** Paths a staged change covers: a staged rename also removed its old path from the index. */
function stagedPaths(file: ChangedFile): string[] {
	return file.staged?.oldPath ? [file.path, file.staged.oldPath] : [file.path];
}

/** Stages every remaining change of the file, a deletion included. The working file is not changed. */
export function stageFile(repoPath: string, file: ChangedFile): Promise<void> {
	return runChecked(repoPath, ['add', '-A', '--', file.path]);
}

/** Moves the staged change of the file back to the working tree. The working file is not changed. */
export async function unstageFile(repoPath: string, file: ChangedFile): Promise<void> {
	if (await hasHead(repoPath)) {
		await runChecked(repoPath, ['reset', '--quiet', '--', ...stagedPaths(file)]);
		return;
	}
	// Without a commit there is nothing to reset to: the staged file is removed from the index only.
	await runChecked(repoPath, ['rm', '--cached', '--quiet', '-r', '--', ...stagedPaths(file)]);
}

/**
 * Restores the working file from the index, dropping its unstaged change and keeping the staged one.
 * Untracked files are not handled here: the extension moves them to the trash.
 */
export async function discardUnstaged(repoPath: string, file: ChangedFile): Promise<void> {
	if (file.untracked) {
		throw new StagingError(`${file.path} is untracked; it has no version in the index to restore`);
	}
	await runChecked(repoPath, ['checkout', '--', file.path]);
}
