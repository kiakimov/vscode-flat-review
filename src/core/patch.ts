import { FileStatus, LayerChange } from './types';

const RAW_STATUS: Record<string, FileStatus> = { A: 'added', C: 'added', D: 'deleted', R: 'renamed' };
const NUMSTAT_RECORD = /^(-|\d+)\t(-|\d+)\t(.*)$/s;

/** Line counts of one file from `git diff --numstat -z`. */
interface NumstatEntry {
	path: string;
	oldPath?: string;
	binary: boolean;
	additions: number;
	deletions: number;
}

/** A layer change together with the path it belongs to. */
export type PathChange = LayerChange & { path: string };

function readRawRecords(fields: string[]): { statuses: Map<string, FileStatus>; end: number } {
	const statuses = new Map<string, FileStatus>();
	let index = 0;
	while (index < fields.length && fields[index].startsWith(':')) {
		const letter = fields[index].trim().split(' ').pop()![0];
		const pathCount = letter === 'R' || letter === 'C' ? 2 : 1;
		statuses.set(fields[index + pathCount], RAW_STATUS[letter] ?? 'modified');
		index += 1 + pathCount;
	}
	return { statuses, end: index };
}

function readNumstatRecords(fields: string[], start: number): NumstatEntry[] {
	const entries: NumstatEntry[] = [];
	let index = start;
	while (index < fields.length) {
		const record = NUMSTAT_RECORD.exec(fields[index]);
		if (!record) {
			index++;
			continue;
		}
		const [, added, deleted, path] = record;
		const counts = { binary: added === '-', additions: Number(added) || 0, deletions: Number(deleted) || 0 };
		if (path === '') {
			entries.push({ path: fields[index + 2], oldPath: fields[index + 1], ...counts });
			index += 3;
		} else {
			entries.push({ path, ...counts });
			index += 1;
		}
	}
	return entries;
}

const GITLINK_MODE = '160000';

/** Paths whose raw record has a submodule commit on either side, initialized or not. */
export function gitlinkPaths(output: string): Set<string> {
	const fields = output.split('\0');
	const paths = new Set<string>();
	for (let index = 0; index < fields.length && fields[index].startsWith(':'); ) {
		const [oldMode, newMode, , , status] = fields[index].slice(1).split(' ');
		const pathCount = status?.startsWith('R') || status?.startsWith('C') ? 2 : 1;
		if (oldMode === GITLINK_MODE || newMode === GITLINK_MODE) {
			paths.add(fields[index + pathCount]);
		}
		index += 1 + pathCount;
	}
	return paths;
}

/** Parses `git diff --raw --numstat -z`: the raw records give the status, the numstat records the line counts. */
export function parseRawNumstat(output: string): PathChange[] {
	const fields = output.split('\0');
	const { statuses, end } = readRawRecords(fields);
	return readNumstatRecords(fields, end).map((entry) => {
		const status = statuses.get(entry.path) ?? 'modified';
		return { ...entry, oldPath: status === 'renamed' ? entry.oldPath : undefined, status };
	});
}
