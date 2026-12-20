import * as vscode from 'vscode';
import { setGitBinary } from './core/git';

interface GitApi {
	git: { path: string };
}

/** Uses the Git binary that the built-in Git extension found, so both run the same Git. */
async function gitApi(): Promise<GitApi | undefined> {
	try {
		const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
		return extension ? (await extension.activate()).getAPI(1) : undefined;
	} catch {
		return undefined;
	}
}

export async function activate(): Promise<void> {
	setGitBinary((await gitApi())?.git.path);
}

export function deactivate(): void {}
