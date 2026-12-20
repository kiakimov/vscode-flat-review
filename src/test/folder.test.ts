import * as assert from 'assert';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { commitAll, run, write } from './gitFixture';
import { activateExtension, badgeOf, editAndSave, fileNode, filesOf, repoNames, reviewTabs, totalFiles, waitFor, waitForQuiet } from './helpers';

// The workspace is a folder that is not a repository, with the repositories app, tools and notes/nested/repo3.
const workspace = process.env.FLAT_REVIEW_TEST_WORKSPACE!;
const app = join(workspace, 'app');
const tools = join(workspace, 'tools');

const statusOf = (repo: string): string => run(repo, 'status', '--porcelain=v1').trimEnd();

suite('folder of repositories', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;

	suiteSetup(async () => {
		api = await activateExtension();
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('lists only the changed repository of the folder', () => {
		assert.deepStrictEqual(repoNames(api), ['app']);
		assert.deepStrictEqual(filesOf(api, 'app').map((node) => node.ref?.file.path), ['app.txt']);
		assert.strictEqual(badgeOf(api), 1);
	});

	test('a save in another repository adds that repository and reads only it', async () => {
		await waitForQuiet(api);
		const reads: string[][] = [];
		const subscription = api.model.onDidChange(({ repoPaths }) => reads.push([...repoPaths]));
		try {
			await editAndSave(vscode.Uri.file(join(tools, 'tool.txt')), 'saved line\n');
			await waitFor(() => repoNames(api).includes('tools'), 'tools appears after the save');
		} finally {
			subscription.dispose();
		}
		assert.deepStrictEqual(repoNames(api), ['app', 'tools']);
		assert.ok(reads.every((paths) => paths.length === 1 && paths[0] === tools), JSON.stringify(reads));
		assert.strictEqual(badgeOf(api), totalFiles(api));
		assert.strictEqual(badgeOf(api), 2);
	});

	test('stages and unstages in one repository without touching the other', async () => {
		const appStatus = statusOf(app);
		await vscode.commands.executeCommand('flatReview.stageFile', fileNode(api, 'tools', 'tool.txt'));
		assert.strictEqual(statusOf(tools), 'M  tool.txt');
		assert.strictEqual(statusOf(app), appStatus);

		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'tools', 'tool.txt'));
		assert.strictEqual(reviewTabs().length, 1);
		assert.strictEqual(api.reviewTab.activeRef()?.repo.repo.path, tools);
		await vscode.commands.executeCommand('flatReview.unstageFile');
		assert.strictEqual(statusOf(tools), ' M tool.txt');
	});

	test('switches the review tab between files of different repositories', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'tools', 'tool.txt'));
		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'app', 'app.txt'));
		assert.strictEqual(reviewTabs().length, 1);
		assert.strictEqual(api.reviewTab.activeRef()?.repo.repo.path, app);
	});

	test('Refresh finds a repository cloned into the folder', async () => {
		const cloned = join(workspace, 'cloned');
		run(workspace, 'clone', '-q', tools, cloned);
		write(join(cloned, 'clone.txt'), 'new file\n');
		await vscode.commands.executeCommand('flatReview.refresh');
		assert.ok(repoNames(api).includes('cloned'), repoNames(api).join(', '));
	});

	test('deleting a repository folder removes it from the list', async () => {
		const cloned = join(workspace, 'cloned');
		const edit = new vscode.WorkspaceEdit();
		edit.deleteFile(vscode.Uri.file(cloned), { recursive: true });
		assert.ok(await vscode.workspace.applyEdit(edit));
		await waitFor(() => !repoNames(api).includes('cloned'), 'the deleted repository leaves the list');
		assert.strictEqual(api.model.repoPathsFor(join(cloned, 'clone.txt')).length, 0);
	});

	test('a commit in one repository updates only that repository', async () => {
		commitAll(tools, 'tools: saved line');
		await vscode.commands.executeCommand('flatReview.refresh');
		assert.deepStrictEqual(repoNames(api), ['app']);
		assert.strictEqual(badgeOf(api), 1);
	});
});
