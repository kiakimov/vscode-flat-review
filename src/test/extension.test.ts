import * as assert from 'assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { contentUri } from '../extension/content';
import { run, write } from './gitFixture';
import { activateExtension, activeTextDiff, filesOf, fileNode as nodeOf, openTabs, repoNames, waitFor } from './helpers';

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

	/** Puts the partial staging of the fixture back for the other tests. */
	const restorePartial = async () => {
		write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree\n');
		run(superproject, 'add', 'partial.txt');
		write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree unstaged\n');
		await api.model.refresh();
	};

	test('keeps one review tab and stages its file from the editor toolbar', async () => {
		try {
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
			assert.deepStrictEqual(openTabs().length, 1, vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label)).join(', '));
			assert.strictEqual(api.reviewTab.currentRef()?.file.path, 'partial.txt');

			await vscode.commands.executeCommand('flatReview.stageFile', vscode.Uri.parse('multi-diff-editor:any'));
			assert.match(status(), /^M {2}partial\.txt$/m);
			assert.strictEqual(api.reviewTab.currentRef()?.file.staged !== undefined && api.reviewTab.currentRef()?.file.unstaged === undefined, true);
			assert.strictEqual(openTabs().length, 1);

			// The file is now staged only: the review shows the index against HEAD in a regular diff.
			const staged = activeTextDiff();
			assert.deepStrictEqual([staged?.original.scheme, staged?.modified.scheme], ['flat-review', 'flat-review']);
			assert.deepStrictEqual([JSON.parse(staged!.original.query).revision, JSON.parse(staged!.modified.query).revision], ['HEAD', 'index']);
			assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'partial.txt — staged');

			await vscode.commands.executeCommand('flatReview.unstageFile', staged!.modified);
			assert.match(status(), /^ M partial\.txt$/m);
		} finally {
			await restorePartial();
		}
	});

	test('ignores a toolbar command from an editor that is not the review tab', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		await vscode.commands.executeCommand('flatReview.stageFile', vscode.Uri.file(join(superproject, 'new-name.txt')));
		assert.match(status(), /^ M app\.txt$/m);
	});

	test('opens the working copy of a staged file from its review and from the tree', async () => {
		const workingFile = vscode.Uri.file(join(superproject, 'new-name.txt')).toString();
		const activeText = () => {
			const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
			return input instanceof vscode.TabInputText ? input.uri.toString() : undefined;
		};
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'new-name.txt'));
		assert.strictEqual(activeTextDiff()?.modified.scheme, 'flat-review');
		await vscode.commands.executeCommand('flatReview.openFile', activeTextDiff()!.modified);
		assert.strictEqual(activeText(), workingFile);

		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		await vscode.commands.executeCommand('flatReview.openFile', fileNode('superproject', 'new-name.txt'));
		assert.strictEqual(activeText(), workingFile);
	});

	test('names the staging state in the checkbox hint', () => {
		const checkboxOf = (path: string) => api.tree.getTreeItem(fileNode('superproject', path) as never).checkboxState as { state: vscode.TreeItemCheckboxState; tooltip: string };
		assert.deepStrictEqual(checkboxOf('new-name.txt'), { state: vscode.TreeItemCheckboxState.Checked, tooltip: 'Staged — click to unstage' });
		assert.deepStrictEqual(checkboxOf('app.txt'), { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: 'Unstaged — click to stage' });
		assert.deepStrictEqual(checkboxOf('partial.txt'), { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: 'Partially staged — click to stage the rest' });
	});

	test('offers Open File in the tree only for files with a working copy', () => {
		const contextOf = (path: string) => (api.tree.getTreeItem(fileNode('superproject', path) as never).contextValue ?? '');
		assert.match(contextOf('app.txt'), /\.openable/);
		assert.match(contextOf('new-name.txt'), /\.openable/);
		assert.doesNotMatch(contextOf('remove.txt'), /\.openable/);
	});

	test('shows a deleted file against an empty right side', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'remove.txt'));
		const diff = activeTextDiff();
		assert.deepStrictEqual([JSON.parse(diff!.original.query).revision, JSON.parse(diff!.modified.query).revision], ['HEAD', 'empty']);
		assert.strictEqual(api.reviewTab.activeRef()?.file.path, 'remove.txt');
	});

	test('opens a file changed in one layer in a regular diff editor with the working file on the right', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
		assert.strictEqual(activeTextDiff()?.modified.toString(), vscode.Uri.file(join(superproject, 'app.txt')).toString());
		assert.strictEqual(JSON.parse(activeTextDiff()!.original.query).revision, 'index');
		assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'app.txt');
	});

	test('opens a partially staged file as two blocks, or one part at a time from the editor menu', async () => {
		const label = () => vscode.window.tabGroups.activeTabGroup.activeTab?.label;
		const revisions = () => [JSON.parse(activeTextDiff()!.original.query).revision, activeTextDiff()!.modified.scheme === 'file' ? 'file' : JSON.parse(activeTextDiff()!.modified.query).revision];
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
		assert.strictEqual(activeTextDiff(), undefined);
		assert.ok(label()?.startsWith('partial.txt'), label());
		try {
			await vscode.commands.executeCommand('flatReview.showPartsOneAtATime');
			assert.strictEqual(vscode.workspace.getConfiguration('flatReview').get('partiallyStagedView'), 'single');
			assert.deepStrictEqual([label(), ...revisions()], ['partial.txt', 'index', 'file']);

			await vscode.commands.executeCommand('flatReview.showStagedPart', activeTextDiff()!.modified);
			assert.deepStrictEqual([label(), ...revisions()], ['partial.txt — staged', 'HEAD', 'index']);
			assert.strictEqual(openTabs().length, 1);

			await vscode.commands.executeCommand('flatReview.showUnstagedPart', activeTextDiff()!.modified);
			assert.deepStrictEqual(revisions(), ['index', 'file']);

			// Another partially staged file starts with its unstaged part again.
			await vscode.commands.executeCommand('flatReview.showStagedPart', activeTextDiff()!.modified);
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'app.txt'));
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
			assert.deepStrictEqual(revisions(), ['index', 'file']);

			await vscode.commands.executeCommand('flatReview.showPartsTogether', activeTextDiff()!.modified);
			assert.strictEqual(activeTextDiff(), undefined);
			assert.ok(label()?.startsWith('partial.txt'), label());
			assert.strictEqual(openTabs().length, 1);
		} finally {
			await vscode.workspace.getConfiguration('flatReview').update('partiallyStagedView', undefined, vscode.ConfigurationTarget.Global);
		}
	});

	const viewConfig = () => vscode.workspace.getConfiguration('flatReview');
	const resetView = async () => {
		await viewConfig().update('partiallyStagedView', undefined, vscode.ConfigurationTarget.Global);
		await viewConfig().update('partiallyStagedView', undefined, vscode.ConfigurationTarget.Workspace);
	};

	test('follows the view setting when it changes outside the menu', async () => {
		await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
		try {
			await viewConfig().update('partiallyStagedView', 'single', vscode.ConfigurationTarget.Global);
			await waitFor(() => activeTextDiff() !== undefined, 'the review shows one part');
			await api.reviewTab.idle();
			await viewConfig().update('partiallyStagedView', 'blocks', vscode.ConfigurationTarget.Global);
			await waitFor(() => activeTextDiff() === undefined, 'the review shows both parts');
			// The previous tab closes right after the new one opens.
			await api.reviewTab.idle();
			await waitFor(() => openTabs().length === 1, 'the previous review tab closes');
		} finally {
			await resetView();
		}
	});

	test('saves the view in the workspace when the workspace sets it', async () => {
		await viewConfig().update('partiallyStagedView', 'blocks', vscode.ConfigurationTarget.Workspace);
		try {
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
			await vscode.commands.executeCommand('flatReview.showPartsOneAtATime');
			const inspected = viewConfig().inspect('partiallyStagedView');
			assert.deepStrictEqual([inspected?.workspaceValue, inspected?.globalValue], ['single', undefined]);
			assert.notStrictEqual(activeTextDiff(), undefined);
		} finally {
			await resetView();
		}
	});

	test('shows the remaining part when the shown part of a file disappears', async () => {
		await viewConfig().update('partiallyStagedView', 'single', vscode.ConfigurationTarget.Global);
		try {
			await vscode.commands.executeCommand('flatReview.openReview', fileNode('superproject', 'partial.txt'));
			await vscode.commands.executeCommand('flatReview.showStagedPart');
			await vscode.commands.executeCommand('flatReview.unstageFile', activeTextDiff()!.modified);
			assert.strictEqual(activeTextDiff()?.modified.scheme, 'file');
			assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'partial.txt');
			assert.strictEqual(openTabs().length, 1);
		} finally {
			await resetView();
			await restorePartial();
		}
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
		await assert.rejects(Promise.resolve(vscode.workspace.fs.readFile(contentUri(superproject, 'index', 'missing.txt', 'staged'))), /Could not read missing\.txt/);
	});

	test('names a revision file by its path in the workspace, with folders for the breadcrumbs', async () => {
		const uri = contentUri(superproject, 'index', 'tests/test_app.txt', 'unstaged');
		assert.strictEqual(uri.path, '/tests/test_app.txt');
		const folder = uri.with({ path: '/tests' });
		assert.strictEqual((await vscode.workspace.fs.stat(folder)).type, vscode.FileType.Directory);
		assert.deepStrictEqual(await vscode.workspace.fs.readDirectory(folder), [['test_app.txt', vscode.FileType.File]]);
		assert.strictEqual((await vscode.workspace.fs.stat(uri)).type, vscode.FileType.File);
		// Another path with the same query names nothing.
		await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri.with({ path: '/tests/other.txt' }))), /EntryNotFound/);
		// A query with a revision this extension does not make names nothing either.
		const query = { ...JSON.parse(uri.query), revision: 'invalid' };
		await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri.with({ query: JSON.stringify(query) }))), /EntryNotFound/);
	});

	test('serves the bytes of a revision as they are, so VS Code decodes them as it does the working file', async () => {
		const bytes = Uint8Array.from([0xc0, 0xe1, 0x00, 0x0a]);
		writeFileSync(join(superproject, 'encoded.bin'), bytes);
		run(superproject, 'add', 'encoded.bin');
		try {
			assert.deepStrictEqual(await vscode.workspace.fs.readFile(contentUri(superproject, 'index', 'encoded.bin', 'staged')), bytes);
		} finally {
			run(superproject, 'rm', '-q', '-f', 'encoded.bin');
		}
	});

	test('reloads an open index side after a staged change that keeps the size', async () => {
		const appPath = join(superproject, 'app.txt');
		const index = await vscode.workspace.openTextDocument(contentUri(superproject, 'index', 'app.txt', 'unstaged'));
		assert.strictEqual(index.getText(), 'alpha\nbeta\n');
		write(appPath, 'alpha\nBETA\n');
		run(superproject, 'add', 'app.txt');
		try {
			await api.model.refresh();
			await waitFor(() => index.getText() === 'alpha\nBETA\n', 'the index side shows the staged content of the same size');
		} finally {
			run(superproject, 'reset', '-q', '--', 'app.txt');
			write(appPath, 'alpha\nbeta changed\ngamma\n');
			await api.model.refresh();
			await waitFor(() => index.getText() === 'alpha\nbeta\n', 'the index side shows the index again');
		}
	});

	test('reloads an open index side after the file is staged', async () => {
		const index = await vscode.workspace.openTextDocument(contentUri(superproject, 'index', 'app.txt', 'unstaged'));
		assert.strictEqual(index.getText(), 'alpha\nbeta\n');
		run(superproject, 'add', 'app.txt');
		try {
			await api.model.refresh();
			await waitFor(() => index.getText() === 'alpha\nbeta changed\ngamma\n', 'the index side shows the staged content');
		} finally {
			run(superproject, 'reset', '-q', '--', 'app.txt');
			await api.model.refresh();
		}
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
