import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { contentUri, GitContentProvider } from '../extension/content';
import { run, write } from './gitFixture';

const superproject = process.env.FLAT_REVIEW_TEST_SUPERPROJECT!;
const REVIEW_PREFIX = 'Flat Review: ';

interface Node {
	changes?: { repo: { name: string } };
	ref?: { file: { path: string } };
}

const status = (): string => run(superproject, 'status', '--porcelain=v1', '--', 'app.txt', 'partial.txt').trimEnd();
const reviewTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.label.startsWith(REVIEW_PREFIX));

suite('extension', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;

	const fileNode = (repoName: string, path: string): Node => {
		const repo = (api.tree.getChildren() as Node[]).find((node) => node.changes?.repo.name === repoName);
		assert.ok(repo, `${repoName} is not listed`);
		const file = (api.tree.getChildren(repo as never) as Node[]).find((node) => node.ref?.file.path === path);
		assert.ok(file, `${path} is not listed in ${repoName}`);
		return file;
	};

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension<FlatReviewApi>('kiakimov.flat-review');
		assert.ok(extension);
		api = await extension.activate();
		await api.model.refresh(true);
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('lists only the changed repositories, with excluded paths hidden', () => {
		const repos = (api.tree.getChildren() as Node[]).map((node) => node.changes?.repo.name);
		assert.deepStrictEqual(repos, ['superproject', 'libs/library']);
		const files = (api.tree.getChildren(api.tree.getChildren()[0]) as Node[]).map((node) => node.ref?.file.path);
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
		assert.deepStrictEqual(reviewTabs().length, 1, vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label)).join(', '));
		assert.strictEqual(api.reviewTab.currentRef()?.file.path, 'partial.txt');

		await vscode.commands.executeCommand('flatReview.stageFile', vscode.Uri.parse('multi-diff-editor:any'));
		assert.match(status(), /^M {2}partial\.txt$/m);
		assert.strictEqual(api.reviewTab.currentRef()?.file.staged !== undefined && api.reviewTab.currentRef()?.file.unstaged === undefined, true);
		assert.strictEqual(reviewTabs().length, 1);

		await vscode.commands.executeCommand('flatReview.unstageFile');
		assert.match(status(), /^ M partial\.txt$/m);
	});

	test('opens the editable layer as a single diff', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		await vscode.commands.executeCommand('flatReview.openSingleDiff');
		assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'app.txt (unstaged)');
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
			assert.strictEqual(reviewTabs().length, 1);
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
