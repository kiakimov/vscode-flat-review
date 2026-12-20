/** One changed path from `git status --porcelain=v1 -z`. */
export interface StatusEntry {
	/** Index status letter: the staged change. */
	x: string;
	/** Working tree status letter: the unstaged change. */
	y: string;
	path: string;
	/** Source of a rename or copy. */
	oldPath?: string;
}

/** Branch line of `git status --branch`. */
export interface BranchState {
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
}

/** Parsed `git status --porcelain=v1 -z --branch --untracked-files=all`. */
export interface RepoStatus {
	branch: BranchState;
	entries: StatusEntry[];
	/** Untracked folders that Git does not open, such as an embedded repository that is not a submodule. */
	opaqueFolders: string[];
}

export class StatusParseError extends Error {}

const DETACHED = '(detached)';

/** Reads `## main...origin/main [ahead 1, behind 2]`, `## No commits yet on main` and `## HEAD (no branch)`. */
export function parseBranchLine(line: string): BranchState {
	const text = line.replace(/^## /, '');
	const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(text);
	if (unborn) {
		return { branch: unborn[1], ahead: 0, behind: 0 };
	}
	if (text.startsWith('HEAD (no branch)')) {
		return { branch: DETACHED, ahead: 0, behind: 0 };
	}
	const match = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(text);
	if (!match) {
		return { branch: text, ahead: 0, behind: 0 };
	}
	const [, branch, upstream, tracking = ''] = match;
	const count = (word: string) => Number(new RegExp(`${word} (\\d+)`).exec(tracking)?.[1] ?? 0);
	return { branch, upstream, ahead: count('ahead'), behind: count('behind') };
}

/** NUL framing keeps spaces, newlines and rename sources in file names as they are. */
export function parseStatus(output: string): RepoStatus {
	if (output && !output.endsWith('\0')) {
		throw new StatusParseError('Incomplete Git status output.');
	}
	const records = output ? output.slice(0, -1).split('\0') : [];
	let branch: BranchState = { branch: DETACHED, ahead: 0, behind: 0 };
	const entries: StatusEntry[] = [];
	const opaqueFolders: string[] = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (record.startsWith('## ')) {
			branch = parseBranchLine(record);
			continue;
		}
		if (record.length < 4 || !/^[ MADRCTU?!]{2} /.test(record)) {
			throw new StatusParseError('Invalid Git status record.');
		}
		const [x, y] = record;
		const path = record.slice(3);
		if (x === '?' && y === '?' && path.endsWith('/')) {
			opaqueFolders.push(path.slice(0, -1));
			continue;
		}
		const hasSource = 'RC'.includes(x) || 'RC'.includes(y);
		const oldPath = hasSource ? records[++index] : undefined;
		if (hasSource && !oldPath) {
			throw new StatusParseError('Missing Git rename source.');
		}
		entries.push(oldPath ? { x, y, path, oldPath } : { x, y, path });
	}
	return { branch, entries, opaqueFolders };
}

export const isUntracked = (entry: StatusEntry): boolean => entry.x === '?' && entry.y === '?';

/** Unmerged paths: either side is `U`, or both sides added or both deleted. */
export const isConflicted = (entry: StatusEntry): boolean =>
	entry.x === 'U' || entry.y === 'U' || (entry.x === entry.y && (entry.x === 'A' || entry.x === 'D'));

export const hasStagedChange = (entry: StatusEntry): boolean => !isUntracked(entry) && entry.x !== ' ' && entry.x !== '!';

export const hasUnstagedChange = (entry: StatusEntry): boolean => isUntracked(entry) || (entry.y !== ' ' && entry.y !== '!');
