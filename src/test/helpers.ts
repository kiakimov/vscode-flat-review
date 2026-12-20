import * as assert from 'assert';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';

/** The parts of the tree nodes the tests read; the nodes come from the bundled extension, not from these sources. */
export interface TestNode {
	changes?: { repo: { name: string; path: string } };
	ref?: { file: { path: string; staged?: unknown; unstaged?: unknown; untracked: boolean } };
}

export async function activateExtension(): Promise<FlatReviewApi> {
	const extension = vscode.extensions.getExtension<FlatReviewApi>('kiakimov.flat-review');
	assert.ok(extension, 'the extension is not installed');
	const api = await extension.activate();
	// The extension loads the changes on its own when it starts; the tests only wait for that.
	await waitFor(() => api.model.loaded, 'the first load of the changes');
	return api;
}

export const repoNames = (api: FlatReviewApi): (string | undefined)[] => (api.tree.getChildren() as TestNode[]).map((node) => node.changes?.repo.name);

export function filesOf(api: FlatReviewApi, repoName: string): TestNode[] {
	const repo = (api.tree.getChildren() as TestNode[]).find((node) => node.changes?.repo.name === repoName);
	assert.ok(repo, `${repoName} is not listed; listed: ${repoNames(api).join(', ')}`);
	return api.tree.getChildren(repo as never) as TestNode[];
}

export function fileNode(api: FlatReviewApi, repoName: string, path: string): TestNode {
	const file = filesOf(api, repoName).find((node) => node.ref?.file.path === path);
	assert.ok(file, `${path} is not listed in ${repoName}`);
	return file;
}

/** Waits for an automatic refresh, which runs after a one-second debounce. */
export async function waitFor(condition: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			assert.fail(`Timed out: ${message}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/** Edits a document in the editor and saves it, as a user would, so the save event drives the refresh. */
export async function editAndSave(uri: vscode.Uri, text: string): Promise<void> {
	const document = await vscode.workspace.openTextDocument(uri);
	const edit = new vscode.WorkspaceEdit();
	edit.insert(uri, document.lineAt(document.lineCount - 1).range.end, text);
	assert.ok(await vscode.workspace.applyEdit(edit));
	assert.ok(await document.save());
}

/** Every open tab; each test starts with none, so only the review tab and what the test opened are counted. */
export const openTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((group) => group.tabs);

/** The active tab, when it is a regular diff editor; a multi-file diff editor has no public input type. */
export const activeTextDiff = (): vscode.TabInputTextDiff | undefined => {
	const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
	return input instanceof vscode.TabInputTextDiff ? input : undefined;
};

export const badgeOf = (api: FlatReviewApi): number | undefined => api.view.badge?.value;

export const totalFiles = (api: FlatReviewApi): number => api.model.changes.reduce((count, changes) => count + changes.files.length, 0);

/** Waits until no refresh happened for `quietMs`, e.g. while the Git extension still opens repositories after start. */
export async function waitForQuiet(api: FlatReviewApi, quietMs = 1_500, timeoutMs = 20_000): Promise<void> {
	let last = Date.now();
	const subscription = api.model.onDidChange(() => (last = Date.now()));
	try {
		await waitFor(() => Date.now() - last >= quietMs, 'refreshes settle', timeoutMs);
	} finally {
		subscription.dispose();
	}
}
