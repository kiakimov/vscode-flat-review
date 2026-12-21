import { relative, sep } from 'node:path';
import { runGit } from './git';

/** A repository to commit, with its superproject when it is a submodule. */
export interface CommitTarget {
	path: string;
	parent?: string;
}

/** What a commit did in one repository. */
export interface CommitResult {
	path: string;
	/** Why the commit failed, as Git or a hook wrote it; without it the commit was made. */
	error?: string;
	/** The superproject had the submodule staged, and now has the new commit of the submodule staged. */
	pointerUpdated?: boolean;
	/** Why the staged submodule in the superproject could not be moved to the new commit. */
	pointerError?: string;
}

/** The commit message: the summary, and the description as its body when there is one. */
export interface CommitMessage {
	summary: string;
	description?: string;
}

/** What a failed Git call wrote, whole, so the log shows every line of it. */
const failure = (result: { code: number; stdout: string; stderr: string }, command: string): string =>
	result.stderr.trim() || result.stdout.trim() || `git ${command} exited with ${result.code}`;

/**
 * Commits the staged changes of each repository at its current HEAD, one repository after another, so a failure in
 * one does not stop the others. Submodules go before their superprojects: when a superproject has the submodule
 * staged, it is staged again at the new commit, so the superproject records the commit just made.
 */
export async function commitRepos(targets: CommitTarget[], message: CommitMessage): Promise<CommitResult[]> {
	const summary = message.summary.trim();
	if (!summary) {
		throw new Error('The commit summary is empty');
	}
	const description = message.description?.trim();
	const args = ['commit', '--quiet', '-m', summary, ...(description ? ['-m', description] : [])];

	// A submodule's path is longer than its superproject's, so the longer paths go first.
	const ordered = [...targets].sort((a, b) => b.path.length - a.path.length);
	const results: CommitResult[] = [];
	for (const target of ordered) {
		const committed = await runGit(target.path, args);
		if (committed.code !== 0) {
			results.push({ path: target.path, error: failure(committed, 'commit') });
			continue;
		}
		results.push({ path: target.path, ...(target.parent ? await moveStagedPointer(target.parent, target.path) : {}) });
	}
	return results;
}

/**
 * Stages the submodule's new commit in the superproject, but only when the superproject has a staged commit of the
 * submodule: one resolved index entry of the submodule that differs from HEAD. A conflict or a staged removal of the
 * submodule is left as it is, because staging the path again would resolve the conflict or undo the removal.
 */
async function moveStagedPointer(parent: string, submodule: string): Promise<Pick<CommitResult, 'pointerUpdated' | 'pointerError'>> {
	const path = relative(parent, submodule).split(sep).join('/');
	const index = await runGit(parent, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path]);
	if (index.code !== 0) {
		return { pointerError: failure(index, 'ls-files') };
	}
	const entries = index.stdout.split('\0').filter(Boolean);
	const entry = entries.length === 1 ? /^160000 ([0-9a-f]+) 0\t([\s\S]*)$/.exec(entries[0]) : null;
	if (!entry || entry[2] !== path) {
		return {};
	}
	// Without the submodule in HEAD, as after it was just added, its index entry is a staged change.
	const head = await runGit(parent, ['rev-parse', '--quiet', '--verify', `HEAD:${path}`]);
	if (head.code === 0 && head.stdout.trim() === entry[1]) {
		return {};
	}
	const added = await runGit(parent, ['--literal-pathspecs', 'add', '--', path]);
	return added.code === 0 ? { pointerUpdated: true } : { pointerError: failure(added, 'add') };
}
