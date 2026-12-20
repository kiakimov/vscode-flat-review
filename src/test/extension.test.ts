import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { contentUri, GitContentProvider } from '../extension/content';
import { run, write } from './gitFixture';
import { activateExtension, activeTextDiff, filesOf, fileNode as nodeOf, openTabs, repoNames } from './helpers';

const superproject = process.env.FLAT_REVIEW_TEST_SUPERPROJECT!;

const status = (): string => run(superproject, 'status', '--porcelain=v1', '--', 'app.txt', 'partial.txt').trimEnd();

suite('extension', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;

	const fileNode = (repoName: string, path: string) => nodeOf(api, repoName, path);

	suiteSetup(async () => {
		api = await activateExtension();
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('lists only the changed repositories, with excluded paths hidden', () => {
		assert.deepStrictEqual(repoNames(api), ['superproject', 'libs/library']);
		const files = filesOf(api, 'superproject').map((node) => node.ref?.file.path);
		assert.ok(files.includes('partial.txt'));
		assert.ok(!files.some((path) => path?.startsWith('.vscode/')), files.join(', '));
	});

	test('shows the number of changed files on the view badge', () => {
		const files = api.model.changes.reduce((count, changes) => count + changes.files.length, 0);
		assert.ok(files > 0);
		assert.strictEqual(api.view.badge?.value, files);
	});

	test('stages and unstages a file from its tree row', async () => {
		await vscode.commands.executeCommand('flatReview.stageFile', fileNode('superproject', 'app.txt'));
		assert.match(status(), /^M {2}app\.txt$/m);
		await vscode.commands.executeCommand('flatReview.unstageFile', fileNode('superproject', 'app.txt'));
		assert.match(status(), /^ M app\.txt$/m);
	});

	test('keeps one review tab and stages its file from the editor toolbar', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
		assert.deepStrictEqual(openTabs().length, 1, vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label)).join(', '));
		assert.strictEqual(api.reviewTab.currentRef()?.file.path, 'partial.txt');

		await vscode.commands.executeCommand('flatReview.stageFile', vscode.Uri.parse('multi-diff-editor:any'));
		assert.match(status(), /^M {2}partial\.txt$/m);
		assert.strictEqual(api.reviewTab.currentRef()?.file.staged !== undefined && api.reviewTab.currentRef()?.file.unstaged === undefined, true);
		assert.strictEqual(openTabs().length, 1);

		try {
			await vscode.commands.executeCommand('flatReview.unstageFile');
			assert.match(status(), /^ M partial\.txt$/m);
		} finally {
			// Put the partial staging of the fixture back for the other tests.
			write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree\n');
			run(superproject, 'add', 'partial.txt');
			write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree unstaged\n');
			await api.model.refresh();
		}
	});

	test('opens a file changed in one layer in a regular diff editor with the working file on the right', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		assert.strictEqual(activeTextDiff()?.modified.fsPath, join(superproject, 'app.txt'));
		assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'app.txt — superproject');
	});

	test('opens a partially staged file as two blocks, and its unstaged layer as a single diff', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
		assert.strictEqual(activeTextDiff(), undefined);
		assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.label.startsWith('partial.txt — superproject'));
		await vscode.commands.executeCommand('flatReview.openSingleDiff');
		assert.strictEqual(activeTextDiff()?.modified.fsPath, join(superproject, 'partial.txt'));
	});

	test('keeps the same review tab when an edit changes only the line counts', async () => {
		const path = join(superproject, 'app.txt');
		const original = readFileSync(path, 'utf8');
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
		try {
			write(path, `${original}one more line\n`);
			await api.model.refresh();
			assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab, tab);
			assert.strictEqual(openTabs().length, 1);
		} finally {
			write(path, original);
			await api.model.refresh();
		}
	});

	test('reports a revision that cannot be read instead of showing an empty side', async () => {
		const provider = new GitContentProvider();
		await assert.rejects(Promise.resolve(provider.provideTextDocumentContent(contentUri(superproject, 'index', 'missing.txt'))), /Could not read missing\.txt/);
		provider.dispose();
	});

	test('maps a file to its repository and the superprojects above it', () => {
		const library = join(superproject, 'libs', 'library');
		assert.deepStrictEqual(api.model.repoPathsFor(join(library, 'lib.txt')), [library, superproject]);
		assert.deepStrictEqual(api.model.repoPathsFor(join(superproject, 'app.txt')), [superproject]);
		assert.deepStrictEqual(api.model.repoPathsFor('/somewhere/else.txt'), []);
	});

	test('reads only the requested repository and keeps the others', async () => {
		const library = join(superproject, 'libs', 'library');
		const before = api.model.changes.find((changes) => changes.repo.path === superproject);
		const read = new Promise<ReadonlySet<string>>((resolve) => {
			const subscription = api.model.onDidChange(({ repoPaths }) => {
				subscription.dispose();
				resolve(repoPaths);
			});
		});
		await api.model.refresh({ repoPaths: [library] });
		assert.deepStrictEqual([...(await read)], [library]);
		assert.strictEqual(api.model.changes.find((changes) => changes.repo.path === superproject), before);
	});

	test('tells a known repository root from other paths', () => {
		assert.ok(api.model.isRepoRoot(superproject));
		assert.ok(api.model.isRepoRoot(join(superproject, 'libs', 'library')));
		assert.ok(!api.model.isRepoRoot(join(superproject, 'libs')));
	});

	test('knows when a deleted or renamed folder holds a repository', () => {
		assert.ok(api.model.hasRepoWithin(join(superproject, 'libs')));
		assert.ok(api.model.hasRepoWithin(superproject));
		assert.ok(!api.model.hasRepoWithin(join(superproject, 'notes')));
	});

	test('merges refresh requests made while a refresh runs', async () => {
		const library = join(superproject, 'libs', 'library');
		const reads: string[][] = [];
		const subscription = api.model.onDidChange(({ repoPaths }) => reads.push([...repoPaths].sort()));
		try {
			await Promise.all([
				api.model.refresh({ repoPaths: [library] }),
				api.model.refresh({ repoPaths: [superproject] }),
				api.model.refresh({ repoPaths: [library] }),
			]);
			assert.deepStrictEqual(reads, [[library], [library, superproject].sort()]);
			reads.length = 0;
			await Promise.all([api.model.refresh({ repoPaths: [library] }), api.model.refresh(), api.model.refresh({ repoPaths: [library] })]);
			assert.deepStrictEqual(reads, [[library], [library, superproject].sort()]);
		} finally {
			subscription.dispose();
		}
	});
});
