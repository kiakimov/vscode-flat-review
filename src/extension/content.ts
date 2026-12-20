import { join, sep } from 'node:path';
import * as vscode from 'vscode';
import { runGitBytes } from '../core/git';
import { ChangedFile, Layer } from '../core/types';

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
 */
export function contentUri(repoPath: string, revision: Revision, path: string, layer: Layer): vscode.Uri {
	const query: ContentQuery = { repo: repoPath, revision, path, layer, shown: displayPath(repoPath, path) };
	return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: query.shown, query: JSON.stringify(query) });
}

/** The query of a content URI. */
export function contentQuery(uri: vscode.Uri): ContentQuery {
	return JSON.parse(uri.query) as ContentQuery;
}

/** The path of a revision file relative to the workspace, or its absolute path outside of it, always with `/`. */
function displayPath(repo: string, path: string): string {
	const shown = vscode.workspace.asRelativePath(join(repo, path)).split(sep).join('/');
	return shown.startsWith('/') ? shown : `/${shown}`;
}

/** The query of a content URI, or a file-not-found error for a URI this file system did not make. */
function queryOf(uri: vscode.Uri): ContentQuery {
	let query: Partial<ContentQuery> | undefined;
	try {
		query = contentQuery(uri);
	} catch {
		query = undefined;
	}
	// A tab restored from an earlier version of Flat Review has a query without some of these fields.
	if (typeof query?.repo !== 'string' || typeof query.path !== 'string' || typeof query.shown !== 'string' || !query.revision || !query.layer) {
		throw vscode.FileSystemError.FileNotFound(uri);
	}
	return query as ContentQuery;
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
		this.served.set(uri.toString(), uri);
		return (await this.readConsistently(() => readRevision(query))).value;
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
		const changed = [...new Map([...this.served, ...open]).values()].filter((uri) => repoPaths.has(repoOf(uri) ?? ''));
		// A closed file needs no more events; a read that is still running adds its file again.
		for (const key of this.served.keys()) {
			if (!open.has(key)) {
				this.served.delete(key);
			}
		}
		if (changed.length > 0) {
			this.changed.fire(changed.map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
		}
	}

	/** Reads with the time of the state it read: a refresh during the read makes it read again, at most twice. */
	private async readConsistently<T>(read: () => Promise<T>): Promise<{ value: T; mtime: number }> {
		for (let attempt = 0; ; attempt++) {
			const { generation, mtime } = this;
			const value = await read();
			if (generation === this.generation || attempt === 2) {
				return { value, mtime };
			}
		}
	}

	dispose(): void {
		this.changed.dispose();
	}
}

/** The repository of a content URI, or nothing for a URI whose query cannot be read. */
function repoOf(uri: vscode.Uri): string | undefined {
	try {
		return contentQuery(uri).repo;
	} catch {
		return undefined;
	}
}

/** Whether the URI names the revision file, a folder of its path, or nothing. */
function kindOf(uri: vscode.Uri, query: ContentQuery): 'file' | 'folder' {
	if (uri.path === query.shown) {
		return 'file';
	}
	if (query.shown.startsWith(uri.path.endsWith('/') ? uri.path : `${uri.path}/`)) {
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

/**
 * Git that ran and failed did not find the revision; Git that could not run or gave too much output leaves the file
 * unavailable for now, so VS Code does not treat it as deleted. An empty document would look like every line was added
 * or deleted, so the editor shows the error instead.
 */
function readError(query: ContentQuery, result: { code: number; stderr: string }): vscode.FileSystemError {
	const message = `Could not read ${query.path} from ${query.revision === 'HEAD' ? 'HEAD' : 'the index'}: ${result.stderr.trim()}`;
	return result.code > 0 ? vscode.FileSystemError.FileNotFound(message) : vscode.FileSystemError.Unavailable(message);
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

/** The sides of a layer; a missing side marks an added or deleted file, as the multi-file diff editor expects. */
export function layerSides(repoPath: string, file: ChangedFile, layer: Layer): DiffSides {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change) {
		throw new Error(`${file.path} has no ${layer} change`);
	}
	if (layer === 'staged') {
		return {
			original: change.status === 'added' ? undefined : contentUri(repoPath, 'HEAD', change.oldPath ?? file.path, layer),
			modified: change.status === 'deleted' ? undefined : contentUri(repoPath, 'index', file.path, layer),
		};
	}
	return {
		original: file.untracked || change.status === 'added' ? undefined : contentUri(repoPath, 'index', file.path, layer),
		modified: change.status === 'deleted' ? undefined : vscode.Uri.file(join(repoPath, file.path)),
	};
}
