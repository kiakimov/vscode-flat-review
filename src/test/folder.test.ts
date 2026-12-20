import * as assert from 'assert';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { commitAll, run, write } from './gitFixture';
import { activateExtension, badgeOf, editAndSave, fileNode, filesOf, repoNames, reviewTabs, totalFiles, waitFor, waitForQuiet } from './helpers';

// The workspace is a folder that is not a repository, with the repositories app, tools and notes/nested/repo3.
// Only app.txt in app is changed; every test leaves the repositories in that state.
const workspace = process.env.FLAT_REVIEW_TEST_WORKSPACE!;
const app = join(workspace, 'app');
const tools = join(workspace, 'tools');

const statusOf = (repo: string): string => run(repo, 'status', '--porcelain=v1').trimEnd();

suite('folder of repositories', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;

	/** Changes tools/tool.txt for one test and lists it. */
	const changeTools = async () => {
		write(join(tools, 'tool.txt'), 'tool\nchanged\n');
		await vscode.commands.executeCommand('flatReview.refresh');
	};

	suiteSetup(async () => {
		api = await activateExtension();
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		run(tools, 'reset', '-q', '--hard');
		run(tools, 'clean', '-q', '-fd');
		await vscode.commands.executeCommand('flatReview.refresh');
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
		const toolsPath = api.model.changes.find((changes) => changes.repo.name === 'tools')?.repo.path;
		assert.deepStrictEqual(repoNames(api), ['app', 'tools']);
		assert.ok(reads.length > 0 && reads.every((paths) => paths.length === 1 && paths[0] === toolsPath), JSON.stringify(reads));
		assert.strictEqual(badgeOf(api), totalFiles(api));
		assert.strictEqual(badgeOf(api), 2);
	});

	test('stages and unstages in one repository without touching the index of the other', async () => {
		write(join(app, 'staged.txt'), 'staged in app\n');
		run(app, 'add', 'staged.txt');
		try {
			await changeTools();
			const appStatus = statusOf(app);
			await vscode.commands.executeCommand('flatReview.stageFile', fileNode(api, 'tools', 'tool.txt'));
			assert.strictEqual(statusOf(tools), 'M  tool.txt');
			assert.strictEqual(statusOf(app), appStatus);

			await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'tools', 'tool.txt'));
			assert.strictEqual(reviewTabs().length, 1);
			assert.strictEqual(api.reviewTab.activeRef()?.repo.repo.name, 'tools');
			await vscode.commands.executeCommand('flatReview.unstageFile');
			assert.strictEqual(statusOf(tools), ' M tool.txt');
			assert.strictEqual(statusOf(app), appStatus);
		} finally {
			run(app, 'rm', '-q', '-f', 'staged.txt');
		}
	});

	test('switches the review tab between files of different repositories', async () => {
		await changeTools();
		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'tools', 'tool.txt'));
		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'app', 'app.txt'));
		await api.reviewTab.idle();
		assert.strictEqual(reviewTabs().length, 1);
		assert.strictEqual(api.reviewTab.activeRef()?.repo.repo.name, 'app');
	});

	test('Refresh finds a cloned repository, and deleting its folder removes it', async () => {
		const cloned = join(workspace, 'cloned');
		run(workspace, 'clone', '-q', tools, cloned);
		try {
			write(join(cloned, 'clone.txt'), 'new file\n');
			await vscode.commands.executeCommand('flatReview.refresh');
			assert.ok(repoNames(api).includes('cloned'), repoNames(api).join(', '));

			const edit = new vscode.WorkspaceEdit();
			edit.deleteFile(vscode.Uri.file(cloned), { recursive: true });
			assert.ok(await vscode.workspace.applyEdit(edit));
			await waitFor(() => !repoNames(api).includes('cloned'), 'the deleted repository leaves the list');
			assert.strictEqual(api.model.repoPathsFor(join(cloned, 'clone.txt')).length, 0);
		} finally {
			rmSync(cloned, { recursive: true, force: true });
		}
	});

	test('a commit leaves the committed repository out of the list', async () => {
		await changeTools();
		assert.ok(repoNames(api).includes('tools'));
		const toolsHead = run(tools, 'rev-parse', 'HEAD').trim();
		try {
			commitAll(tools, 'tools: changed');
			await vscode.commands.executeCommand('flatReview.refresh');
			assert.deepStrictEqual(repoNames(api), ['app']);
			assert.strictEqual(badgeOf(api), 1);
		} finally {
			run(tools, 'reset', '-q', '--hard', toolsHead);
		}
	});
});
