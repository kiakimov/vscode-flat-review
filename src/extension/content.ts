import { join, sep } from 'node:path';
import * as vscode from 'vscode';
import { runGitBytes } from '../core/git';
import { driveCase, sameUriPath } from '../core/paths';
import { ChangedFile, Layer, stageState } from '../core/types';
import { readSettings } from './settings';

export const CONTENT_SCHEME = 'flat-review';

/** Git revision a content URI reads: the last commit, the index, or nothing for a side that does not exist. */
type Revision = 'HEAD' | 'index' | 'empty';

export interface ContentQuery {
	repo: string;
	revision: Revision;
	path: string;
	/**
	 * The layer whose diff shows the URI. The index is a side of both layers; with the layer they are two documents,
	 * so a review comment on the index knows its diff and side.
	 */
	layer: Layer;
	/** The URI path, kept so a later change of the workspace folders does not change what the URI names. */
	shown: string;
}

/**
 * A read-only URI with the file at a revision. Its path is the file's path relative to the workspace, as VS Code shows
 * the working file: breadcrumbs, labels and the language follow it. Git reads the repository and path in the query.
 * `absolute`: the working file's own path instead, for the multi-file diff editor. It marks a file as renamed when its
 * two sides have different paths, and a block of a partially staged file compares a revision with the working file.
 */
export function contentUri(repoPath: string, revision: Revision, path: string, layer: Layer, absolute = false): vscode.Uri {
	const shown = absolute ? vscode.Uri.file(join(repoPath, path)).path : displayPath(repoPath, path);
	const query: ContentQuery = { repo: repoPath, revision, path, layer, shown };
	return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: query.shown, query: JSON.stringify(query) });
}

const REVISIONS: readonly string[] = ['HEAD', 'index', 'empty'];
const LAYERS: readonly string[] = ['staged', 'unstaged'];

/**
 * The query of a content URI, or nothing for a query this extension did not make, such as one of a tab restored from
 * an earlier version of Flat Review without some of the fields.
 */
export function contentQuery(uri: vscode.Uri): ContentQuery | undefined {
	let query: Partial<Record<keyof ContentQuery, unknown>>;
	try {
		query = JSON.parse(uri.query) as typeof query;
	} catch {
		return undefined;
	}
	const { repo, revision, path, layer, shown } = query ?? {};
	const valid =
		typeof repo === 'string' &&
		typeof path === 'string' &&
		typeof shown === 'string' &&
		typeof revision === 'string' &&
		REVISIONS.includes(revision) &&
		typeof layer === 'string' &&
		LAYERS.includes(layer);
	return valid ? (query as ContentQuery) : undefined;
}

/** The path of a revision file relative to the workspace, or its absolute path outside of it, always with `/`. */
function displayPath(repo: string, path: string): string {
	const shown = vscode.workspace.asRelativePath(join(repo, path)).split(sep).join('/');
	return shown.startsWith('/') ? shown : `/${shown}`;
}

/** The query of a content URI, or a file-not-found error for a URI this file system did not make. */
function queryOf(uri: vscode.Uri): ContentQuery {
	const query = contentQuery(uri);
	if (!query) {
		throw vscode.FileSystemError.FileNotFound(uri);
	}
	return query;
}

/**
 * Serves the HEAD and index versions of files, `git show HEAD:path` and `git show :path`, as a read-only file system.
 * A file system, rather than a text content provider, gives the diff sides breadcrumbs, and leaves the decoding of the
 * bytes to VS Code, as for the working file: an encoding other than UTF-8 or a binary file then compares correctly.
 *
 * The folders of a URI's path exist only so breadcrumbs can show them; each holds the next part of the path.
 */
export class GitRevisionFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile = this.changed.event;
	/**
	 * The modification time of every revision file. VS Code reloads a file only when its time or size changes, so a
	 * refresh moves it forward; a staged change can keep the size.
	 */
	private mtime = Date.now();
	/** Counts the refreshes; a read that a refresh overtook reads again, as Git may have read the old index. */
	private generation = 0;
	/** Files read since the last refresh, also those whose document is still opening and not yet listed as open. */
	private readonly served = new Map<string, vscode.Uri>();
	/** How many reads of each file are running; a refresh keeps such a file among the served ones. */
	private readonly reading = new Map<string, number>();

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => undefined);
	}

	async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const query = queryOf(uri);
		if (kindOf(uri, query) === 'folder') {
			return { type: vscode.FileType.Directory, ctime: 0, mtime: this.mtime, size: 0 };
		}
		const { value: size, mtime } = await this.readConsistently(() => revisionSize(query));
		return { type: vscode.FileType.File, ctime: 0, mtime, size };
	}

	async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const query = queryOf(uri);
		if (kindOf(uri, query) === 'folder') {
			throw vscode.FileSystemError.FileIsADirectory(uri);
		}
		const key = uri.toString();
		this.served.set(key, uri);
		this.reading.set(key, (this.reading.get(key) ?? 0) + 1);
		try {
			return (await this.readConsistently(() => readRevision(query))).value;
		} finally {
			const count = (this.reading.get(key) ?? 1) - 1;
			if (count > 0) {
				this.reading.set(key, count);
			} else {
				this.reading.delete(key);
			}
		}
	}

	readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
		const query = queryOf(uri);
		if (kindOf(uri, query) !== 'folder') {
			throw vscode.FileSystemError.FileNotADirectory(uri);
		}
		const rest = query.shown.slice(uri.path.endsWith('/') ? uri.path.length : uri.path.length + 1);
		const [name] = rest.split('/');
		return [[name, rest.includes('/') ? vscode.FileType.Directory : vscode.FileType.File]];
	}

	createDirectory(): never {
		throw vscode.FileSystemError.NoPermissions('HEAD and the index are read-only here.');
	}

	writeFile(): never {
		throw vscode.FileSystemError.NoPermissions('HEAD and the index are read-only here.');
	}

	delete(): never {
		throw vscode.FileSystemError.NoPermissions('HEAD and the index are read-only here.');
	}

	rename(): never {
		throw vscode.FileSystemError.NoPermissions('HEAD and the index are read-only here.');
	}

	/** Reloads the revision files of the repositories that were read again, because staging changes the index. */
	refreshOpenDocuments(repoPaths: ReadonlySet<string>): void {
		// Two refreshes in one millisecond must still change the time.
		this.mtime = Math.max(Date.now(), this.mtime + 1);
		this.generation++;
		const open = new Map(vscode.workspace.textDocuments.filter((document) => document.uri.scheme === CONTENT_SCHEME).map((document) => [document.uri.toString(), document.uri]));
		const changed = [...new Map([...this.served, ...open]).values()].filter((uri) => repoPaths.has(contentQuery(uri)?.repo ?? ''));
		// A closed file needs no more events; a file whose read is still running is not open yet and stays.
		for (const key of this.served.keys()) {
			if (!open.has(key) && !this.reading.has(key)) {
				this.served.delete(key);
			}
		}
		if (changed.length > 0) {
			this.changed.fire(changed.map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
		}
	}

	/**
	 * Reads with the time of the state it read. A refresh during the read, also one during a failed read, makes it read
	 * again: Git may have read the old index. A file that keeps changing is unavailable rather than shown out of date.
	 */
	private async readConsistently<T>(read: () => Promise<T>): Promise<{ value: T; mtime: number }> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const { generation, mtime } = this;
			let result: { value: T } | { error: unknown };
			try {
				result = { value: await read() };
			} catch (error) {
				result = { error };
			}
			if (generation === this.generation) {
				if ('error' in result) {
					throw result.error;
				}
				return { value: result.value, mtime };
			}
		}
		throw vscode.FileSystemError.Unavailable('The index changed while Flat Review read it; open the diff again.');
	}

	dispose(): void {
		this.changed.dispose();
	}
}

/** Whether the URI names the revision file, a folder of its path, or nothing. */
function kindOf(uri: vscode.Uri, query: ContentQuery): 'file' | 'folder' {
	if (sameUriPath(uri.path, query.shown)) {
		return 'file';
	}
	const folder = driveCase(uri.path);
	if (driveCase(query.shown).startsWith(folder.endsWith('/') ? folder : `${folder}/`)) {
		return 'folder';
	}
	throw vscode.FileSystemError.FileNotFound(uri);
}

/** The Git object of a revision file. */
const objectOf = (query: ContentQuery): string => (query.revision === 'HEAD' ? `HEAD:${query.path}` : `:${query.path}`);

async function revisionSize(query: ContentQuery): Promise<number> {
	if (query.revision === 'empty') {
		return 0;
	}
	const result = await runGitBytes(query.repo, ['cat-file', '-s', objectOf(query)]);
	if (result.code !== 0) {
		throw readError(query, result);
	}
	return Number(result.stdout.toString('utf8').trim());
}

async function readRevision(query: ContentQuery): Promise<Uint8Array> {
	if (query.revision === 'empty') {
		return new Uint8Array();
	}
	const result = await runGitBytes(query.repo, ['show', objectOf(query)]);
	if (result.code !== 0) {
		throw readError(query, result);
	}
	return new Uint8Array(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength);
}

/** What Git prints, in its English messages, when the revision has no such file or there is no commit yet. */
const MISSING_OBJECT = /does not exist|exists on disk, but not in|invalid object name|not a valid object name|bad revision/i;

/**
 * A revision that does not have the file is not found. Any other failure, such as Git that could not run, too much
 * output or a damaged repository, leaves the file unavailable for now, so VS Code does not treat it as deleted. An
 * empty document would look like every line was added or deleted, so the editor shows the error instead.
 */
function readError(query: ContentQuery, result: { code: number; stderr: string }): vscode.FileSystemError {
	const message = `Could not read ${query.path} from ${query.revision === 'HEAD' ? 'HEAD' : 'the index'}: ${result.stderr.trim()}`;
	return result.code > 0 && MISSING_OBJECT.test(result.stderr) ? vscode.FileSystemError.FileNotFound(message) : vscode.FileSystemError.Unavailable(message);
}

/** The two sides of one layer of a file; a missing side marks an added or deleted file. */
export interface DiffSides {
	original: vscode.Uri | undefined;
	modified: vscode.Uri | undefined;
}

/** Staged is HEAD ↔ index, unstaged is index ↔ working tree; a missing side is the `empty` revision. */
export function diffSides(repoPath: string, file: ChangedFile, layer: Layer): { original: vscode.Uri; modified: vscode.Uri } {
	const { original, modified } = layerSides(repoPath, file, layer);
	const empty = contentUri(repoPath, 'empty', file.path, layer);
	return { original: original ?? empty, modified: modified ?? empty };
}

/**
 * Whether a file opens as blocks of the multi-file diff editor: a partially staged file with both parts shown together.
 * Its revision sides then carry absolute paths (see `contentUri`).
 */
export function opensAsBlocks(file: ChangedFile): boolean {
	return stageState(file) === 'partial' && readSettings().partiallyStagedView !== 'single';
}

/**
 * The sides of a layer; a missing side marks an added or deleted file, as the multi-file diff editor expects. `absolute`:
 * for the multi-file diff editor, revision sides with the working file's path (see `contentUri`).
 */
export function layerSides(repoPath: string, file: ChangedFile, layer: Layer, absolute = false): DiffSides {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change) {
		throw new Error(`${file.path} has no ${layer} change`);
	}
	if (layer === 'staged') {
		return {
			original: change.status === 'added' ? undefined : contentUri(repoPath, 'HEAD', change.oldPath ?? file.path, layer, absolute),
			modified: change.status === 'deleted' ? undefined : contentUri(repoPath, 'index', file.path, layer, absolute),
		};
	}
	return {
		original: file.untracked || change.status === 'added' ? undefined : contentUri(repoPath, 'index', file.path, layer, absolute),
		modified: change.status === 'deleted' ? undefined : vscode.Uri.file(join(repoPath, file.path)),
	};
}
