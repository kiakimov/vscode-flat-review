import * as assert from 'assert';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { run, write } from './gitFixture';
import { activateExtension, badgeOf, editAndSave, fileNode, filesOf, repoNames, reviewTabs, waitFor } from './helpers';

// The workspace is one repository without submodules.
const repo = process.env.FLAT_REVIEW_TEST_REPO!;

const statusOf = (path: string): string => run(repo, 'status', '--porcelain=v1', '--untracked-files=all', '--', path).trimEnd();

suite('single repository', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;

	suiteSetup(async () => {
		api = await activateExtension();
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('lists the repository with every kind of change', () => {
		assert.deepStrictEqual(repoNames(api), ['service']);
		const files = filesOf(api, 'service').map((node) => {
			const file = node.ref!.file;
			return [file.path, file.staged !== undefined, file.unstaged !== undefined, file.untracked];
		});
		assert.deepStrictEqual(files, [
			['modified.txt', false, true, false],
			['partial.txt', true, true, false],
			['src/new.txt', false, true, true],
			['staged.txt', true, false, false],
		]);
		assert.strictEqual(badgeOf(api), 4);
	});

	test('stages an untracked file and unstages it from the review tab', async () => {
		await vscode.commands.executeCommand('flatReview.stageFile', fileNode(api, 'service', 'src/new.txt'));
		assert.strictEqual(statusOf('src/new.txt'), 'A  src/new.txt');
		await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'service', 'src/new.txt'));
		await vscode.commands.executeCommand('flatReview.unstageFile');
		assert.strictEqual(statusOf('src/new.txt'), '?? src/new.txt');
	});

	test('stages the rest of a partial file from the review tab and keeps one tab', async () => {
		try {
			await vscode.commands.executeCommand('flatReview.openReview', fileNode(api, 'service', 'partial.txt'));
			await vscode.commands.executeCommand('flatReview.stageFile');
			assert.strictEqual(statusOf('partial.txt'), 'M  partial.txt');
			assert.strictEqual(reviewTabs().length, 1);
			assert.strictEqual(api.reviewTab.activeRef()?.file.path, 'partial.txt');
			await vscode.commands.executeCommand('flatReview.unstageFile');
			assert.strictEqual(statusOf('partial.txt'), ' M partial.txt');
		} finally {
			// Put the partial staging of the fixture back for the other tests.
			write(join(repo, 'partial.txt'), 'one\ntwo staged\n');
			run(repo, 'add', 'partial.txt');
			write(join(repo, 'partial.txt'), 'one\ntwo staged\nthree unstaged\n');
			await vscode.commands.executeCommand('flatReview.refresh');
		}
	});

	test('a save of a changed file updates its line counts', async () => {
		// The repository path comes from the model: Git may write it differently from the fixture on Windows.
		const repoPath = api.model.changes[0].repo.path;
		const additions = () => api.model.find(repoPath, 'modified.txt')?.file.unstaged?.additions;
		const before = additions();
		assert.strictEqual(before, 1);
		await editAndSave(vscode.Uri.file(join(repo, 'modified.txt')), 'another line\n');
		await waitFor(() => additions() === 2, 'the counts change after the save');
	});
});
