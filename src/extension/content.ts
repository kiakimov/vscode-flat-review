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
}

/**
 * A read-only URI with the file at a revision. Its path is the file's path relative to the workspace, as VS Code shows
 * the working file: breadcrumbs, labels and the language follow it. Git reads the repository and path in the query.
 */
export function contentUri(repoPath: string, revision: Revision, path: string, layer: Layer): vscode.Uri {
	const query: ContentQuery = { repo: repoPath, revision, path, layer };
	return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: displayPath(query), query: JSON.stringify(query) });
}

/** The query of a content URI. */
export function contentQuery(uri: vscode.Uri): ContentQuery {
	return JSON.parse(uri.query) as ContentQuery;
}

/** The path of a revision file relative to the workspace, or its absolute path outside of it, always with `/`. */
function displayPath({ repo, path }: ContentQuery): string {
	const shown = vscode.workspace.asRelativePath(join(repo, path)).split(sep).join('/');
	return shown.startsWith('/') ? shown : `/${shown}`;
}

/** The query of a content URI, or a file-not-found error for a URI this file system did not make. */
function queryOf(uri: vscode.Uri): ContentQuery {
	try {
		return contentQuery(uri);
	} catch {
		throw vscode.FileSystemError.FileNotFound(uri);
	}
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
	/** Content that `stat` read for the `readFile` that follows it; a refresh drops it. */
	private readonly contents = new Map<string, Promise<Uint8Array>>();

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => undefined);
	}

	async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const query = queryOf(uri);
		if (isFolderOf(uri, query)) {
			return { type: vscode.FileType.Directory, ctime: 0, mtime: this.mtime, size: 0 };
		}
		const content = await this.content(uri, query);
		return { type: vscode.FileType.File, ctime: 0, mtime: this.mtime, size: content.byteLength };
	}

	readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const query = queryOf(uri);
		if (isFolderOf(uri, query)) {
			throw vscode.FileSystemError.FileIsADirectory(uri);
		}
		const content = this.content(uri, query);
		this.contents.delete(uri.toString());
		return content;
	}

	readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
		const query = queryOf(uri);
		if (!isFolderOf(uri, query)) {
			throw vscode.FileSystemError.FileNotADirectory(uri);
		}
		const rest = displayPath(query).slice(uri.path.endsWith('/') ? uri.path.length : uri.path.length + 1);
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

	/** Reloads the open revision documents of the repositories that were read again, because staging changes the index. */
	refreshOpenDocuments(repoPaths: ReadonlySet<string>): void {
		// Two refreshes in one millisecond must still change the time.
		this.mtime = Math.max(Date.now(), this.mtime + 1);
		this.contents.clear();
		const changes = vscode.workspace.textDocuments
			.filter((document) => document.uri.scheme === CONTENT_SCHEME && repoPaths.has(contentQuery(document.uri).repo))
			.map((document) => ({ type: vscode.FileChangeType.Changed, uri: document.uri }));
		if (changes.length > 0) {
			this.changed.fire(changes);
		}
	}

	private content(uri: vscode.Uri, query: ContentQuery): Promise<Uint8Array> {
		const key = uri.toString();
		let content = this.contents.get(key);
		if (!content) {
			content = readRevision(query);
			this.contents.set(key, content);
			content.catch(() => this.contents.delete(key));
		}
		return content;
	}

	dispose(): void {
		this.changed.dispose();
	}
}

/** Whether the URI is a folder of the revision file's path rather than the file itself. */
function isFolderOf(uri: vscode.Uri, query: ContentQuery): boolean {
	const folder = uri.path.endsWith('/') ? uri.path : `${uri.path}/`;
	return displayPath(query).startsWith(folder);
}

async function readRevision(query: ContentQuery): Promise<Uint8Array> {
	if (query.revision === 'empty') {
		return new Uint8Array();
	}
	const object = query.revision === 'HEAD' ? `HEAD:${query.path}` : `:${query.path}`;
	const result = await runGitBytes(query.repo, ['show', object]);
	if (result.code !== 0) {
		// An empty document would look like every line was added or deleted; the editor shows the error instead.
		throw vscode.FileSystemError.FileNotFound(`Could not read ${query.path} from ${query.revision === 'HEAD' ? 'HEAD' : 'the index'}: ${result.stderr.trim()}`);
	}
	return new Uint8Array(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength);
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
