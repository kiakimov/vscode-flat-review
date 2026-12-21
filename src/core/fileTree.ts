import { ChangedFile } from './types';

/** Paths with more folders than this are shortened in the list view, which has no room for the whole path. */
const MAX_FOLDER_SEGMENTS = 3;

const collator = new Intl.Collator(undefined, { numeric: true });

/** Compares names as the Explorer does: numbers by value, so `file2` comes before `file10`; `file02` and `file2` keep a fixed order. */
const compareNames = (left: string, right: string): number => collator.compare(left, right) || (left === right ? 0 : left < right ? -1 : 1);

/** A folder of the tree view; with compact folders, a chain of folders that hold only one folder is one entry. */
export interface FolderEntry {
	/** Shown name: one folder name, or `a/b/c` for a compacted chain. */
	name: string;
	/** Path relative to the repository; empty for the repository root. */
	path: string;
	folders: FolderEntry[];
	files: ChangedFile[];
}

/** Git separates path parts with `/` on every platform. */
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Groups the files by folder, with folders and files sorted by name as the Explorer sorts them. */
export function buildFileTree(files: readonly ChangedFile[], compact: boolean): FolderEntry {
	const root: FolderEntry = { name: '', path: '', folders: [], files: [] };
	// Folders by path, so a repository with many sibling folders is grouped in linear time.
	const byPath = new Map<string, FolderEntry>([['', root]]);
	for (const file of files) {
		const folders = file.path.split('/').slice(0, -1);
		let folder = root;
		for (const name of folders) {
			const path = folder.path ? `${folder.path}/${name}` : name;
			let child = byPath.get(path);
			if (!child) {
				child = { name, path, folders: [], files: [] };
				folder.folders.push(child);
				byPath.set(path, child);
			}
			folder = child;
		}
		folder.files.push(file);
	}
	return finish(root, compact);
}

function finish(folder: FolderEntry, compact: boolean): FolderEntry {
	let entry = folder;
	// The repository root is a row of its own, so only folders under it are compacted.
	while (compact && entry.path && entry.files.length === 0 && entry.folders.length === 1) {
		const [only] = entry.folders;
		entry = { name: `${entry.name}/${only.name}`, path: only.path, folders: only.folders, files: only.files };
	}
	return {
		...entry,
		folders: entry.folders.map((child) => finish(child, compact)).sort((left, right) => compareNames(left.name, right.name)),
		files: [...entry.files].sort((left, right) => compareNames(baseName(left.path), baseName(right.path))),
	};
}

/** Shortens a long folder path to its first folder and its last two: `src/…/billing/service`. */
export function shortenFolder(folder: string): string {
	const parts = folder.split('/');
	return parts.length <= MAX_FOLDER_SEGMENTS ? folder : [parts[0], '…', ...parts.slice(-(MAX_FOLDER_SEGMENTS - 1))].join('/');
}
