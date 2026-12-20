/** How many folders deep a folder that is not a repository is searched for repositories. */
export const DEFAULT_SCAN_DEPTH = 3;

/** A repository found under the scan root. */
export interface Repo {
	/** Path relative to the scan root, or the scan root's folder name for the root itself. */
	name: string;
	/** Absolute path of the working tree. */
	path: string;
	/** Absolute path of the superproject when the repository is a submodule. */
	parent?: string;
}

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** Side of the Git index a change is on: staged is HEAD ↔ index, unstaged is index ↔ working tree. */
export type Layer = 'staged' | 'unstaged';

/** Change of one file in one layer. */
export interface LayerChange {
	status: FileStatus;
	/** Path before a rename, relative to the repository. */
	oldPath?: string;
	binary: boolean;
	additions: number;
	deletions: number;
	/** The file could not be read, so its line counts are unknown. */
	unreadable?: boolean;
}

/** A changed file with its staged and unstaged parts; at least one part is present. */
export interface ChangedFile {
	/** Path relative to the repository. */
	path: string;
	staged?: LayerChange;
	unstaged?: LayerChange;
	/** The file is not in the index yet; its change is unstaged. */
	untracked: boolean;
	/** The file has a merge conflict; its layers cannot be told apart. */
	conflicted: boolean;
	/** The path is a submodule of the repository; its own changes are listed under the submodule. */
	submodule: boolean;
}

/** Changes of one repository and where its branch stands against its upstream. */
export interface RepoChanges {
	repo: Repo;
	/** Current branch, or `(detached)`. */
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
	files: ChangedFile[];
	/** How many changed paths the exclude patterns hide. */
	excludedCount: number;
	/** Why the changes of the repository could not be read. */
	error?: string;
}

/** Whether a file is fully staged, not staged at all, or staged in part. */
export type StageState = 'staged' | 'unstaged' | 'partial';

export function stageState(file: ChangedFile): StageState {
	if (file.staged && file.unstaged) {
		return 'partial';
	}
	return file.staged ? 'staged' : 'unstaged';
}

const sum = (files: ChangedFile[], count: (change: LayerChange) => number): number =>
	files.reduce((total, file) => total + (file.staged ? count(file.staged) : 0) + (file.unstaged ? count(file.unstaged) : 0), 0);

export const additionsOf = (files: ChangedFile[]): number => sum(files, (change) => change.additions);
export const deletionsOf = (files: ChangedFile[]): number => sum(files, (change) => change.deletions);
