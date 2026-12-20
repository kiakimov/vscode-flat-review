import { join } from 'node:path';
import * as vscode from 'vscode';
import { runGit } from '../core/git';
import { ChangedFile, Layer } from '../core/types';

export const CONTENT_SCHEME = 'flat-review';

/** Git revision a content URI reads: the last commit, the index, or nothing for a side that does not exist. */
type Revision = 'HEAD' | 'index' | 'empty';

interface ContentQuery {
	repo: string;
	revision: Revision;
	path: string;
	/** Marks a diff opened on its own, so VS Code does not reuse it as the review tab or the other way round. */
	standalone?: true;
}

/** A read-only URI with the file at a revision; its path is the working file's path so labels and languages match. */
export function contentUri(repoPath: string, revision: Revision, path: string, standalone = false): vscode.Uri {
	const query: ContentQuery = standalone ? { repo: repoPath, revision, path, standalone: true } : { repo: repoPath, revision, path };
	return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: join(repoPath, path), query: JSON.stringify(query) });
}

/** Serves `git show HEAD:path` and `git show :path` for the left and right sides of the diffs. */
export class GitContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this.changed.event;

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const query = JSON.parse(uri.query) as ContentQuery;
		if (query.revision === 'empty') {
			return '';
		}
		const object = query.revision === 'HEAD' ? `HEAD:${query.path}` : `:${query.path}`;
		const result = await runGit(query.repo, ['show', object]);
		if (result.code !== 0) {
			// An empty document would look like every line was added or deleted; the editor shows the error instead.
			throw new Error(`Could not read ${query.path} from ${query.revision === 'HEAD' ? 'HEAD' : 'the index'}: ${result.stderr.trim()}`);
		}
		return result.stdout;
	}

	/** Reloads the open revision documents of the repositories that were read again, because staging changes the index. */
	refreshOpenDocuments(repoPaths: ReadonlySet<string>): void {
		for (const document of vscode.workspace.textDocuments) {
			if (document.uri.scheme === CONTENT_SCHEME && repoPaths.has((JSON.parse(document.uri.query) as ContentQuery).repo)) {
				this.changed.fire(document.uri);
			}
		}
	}

	dispose(): void {
		this.changed.dispose();
	}
}

/** The two sides of one layer of a file; a missing side marks an added or deleted file. */
export interface DiffSides {
	original: vscode.Uri | undefined;
	modified: vscode.Uri | undefined;
}

/** Staged is HEAD ↔ index, unstaged is index ↔ working tree; a missing side is the `empty` revision. */
export function diffSides(repoPath: string, file: ChangedFile, layer: Layer, standalone = false): { original: vscode.Uri; modified: vscode.Uri } {
	const { original, modified } = layerSides(repoPath, file, layer, standalone);
	const empty = contentUri(repoPath, 'empty', file.path, standalone);
	return { original: original ?? empty, modified: modified ?? empty };
}

/** The sides of a layer; a missing side marks an added or deleted file, as the multi-file diff editor expects. */
export function layerSides(repoPath: string, file: ChangedFile, layer: Layer, standalone = false): DiffSides {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change) {
		throw new Error(`${file.path} has no ${layer} change`);
	}
	if (layer === 'staged') {
		return {
			original: change.status === 'added' ? undefined : contentUri(repoPath, 'HEAD', change.oldPath ?? file.path, standalone),
			modified: change.status === 'deleted' ? undefined : contentUri(repoPath, 'index', file.path, standalone),
		};
	}
	return {
		original: file.untracked || change.status === 'added' ? undefined : contentUri(repoPath, 'index', file.path, standalone),
		modified: change.status === 'deleted' ? undefined : vscode.Uri.file(join(repoPath, file.path)),
	};
}
