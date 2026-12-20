import { normalize, sep } from 'node:path';

/** A workspace folder as VS Code reports it, and the real path Git reports for the same folder through a link. */
export interface PathAlias {
	from: string;
	to: string;
}

/** Windows paths differ in separators and letter case without naming different files. */
const comparable = (path: string): string => {
	const normalized = normalize(path);
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

/** Whether `path` is `root` itself or a path inside it. */
export function isWithin(root: string, path: string): boolean {
	const rootKey = comparable(root);
	const pathKey = comparable(path);
	return pathKey === rootKey || pathKey.startsWith(rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`);
}

/** Rewrites a path under a linked workspace folder into the real path that Git and the repository list use. */
export function toRepoPath(path: string, aliases: readonly PathAlias[]): string {
	const normalized = normalize(path);
	const alias = aliases.find((candidate) => isWithin(candidate.from, normalized));
	return alias ? `${normalize(alias.to)}${normalized.slice(normalize(alias.from).length)}` : normalized;
}
