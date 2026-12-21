import * as vscode from 'vscode';
import { DEFAULT_SCAN_DEPTH } from '../core/types';

export const SECTION = 'flatReview';

/** User settings of Flat Review. */
export interface Settings {
	/** How many folders deep a workspace folder that is not a repository is searched. */
	scanDepth: number;
	/** Folder names the repository search does not enter. */
	scanExcludes: string[];
	/** Whether saves, file changes and Git operations refresh the changes. */
	autoRefresh: boolean;
	/** How a partially staged file opens: both parts as blocks of one editor, or one part at a time in a regular diff. */
	partiallyStagedView: PartiallyStagedView;
	/** Whether the Changes view lists the files of a repository or shows them in their folders. */
	viewMode: ViewMode;
	/** OpenCode model that generates commit messages, as `provider/model#variant`; empty for the OpenCode default. */
	commitMessageModel: string;
	/** Instructions for the model that generates commit messages. */
	commitMessagePrompt: string;
}

export type PartiallyStagedView = 'blocks' | 'single';
export const PARTIALLY_STAGED_VIEW = 'partiallyStagedView';

export type ViewMode = 'list' | 'tree';
export const VIEW_MODE = 'viewMode';

/** Whether the tree view joins folders that hold only one folder, as the Explorer does. */
export function compactFolders(): boolean {
	return vscode.workspace.getConfiguration('explorer').get<boolean>('compactFolders', true);
}

function stringSetting(config: vscode.WorkspaceConfiguration, key: string): string {
	const value = config.get<unknown>(key);
	return typeof value === 'string' ? value : '';
}

export function readSettings(): Settings {
	const config = vscode.workspace.getConfiguration(SECTION);
	return {
		scanDepth: config.get<number>('scanDepth', DEFAULT_SCAN_DEPTH),
		scanExcludes: config.get<string[]>('scanExcludes', []),
		autoRefresh: config.get<boolean>('autoRefresh', true),
		partiallyStagedView: config.get<PartiallyStagedView>(PARTIALLY_STAGED_VIEW, 'blocks') === 'single' ? 'single' : 'blocks',
		viewMode: config.get<ViewMode>(VIEW_MODE, 'list') === 'tree' ? 'tree' : 'list',
		// A hand-edited settings file can hold any JSON value here, so a value of another type counts as empty.
		commitMessageModel: stringSetting(config, 'commitMessage.model').trim(),
		commitMessagePrompt: stringSetting(config, 'commitMessage.prompt'),
	};
}
