import * as assert from 'assert';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import { commitAll, run, write } from './gitFixture';
import { activateExtension, badgeOf, editAndSave, fileNode, filesOf, repoNames, openTabs, TestNode, totalFiles, waitFor, waitForQuiet } from './helpers';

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
			assert.strictEqual(openTabs().length, 1);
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
		assert.strictEqual(openTabs().length, 1);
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

	const repoNode = (name: string): TestNode => {
		const node = (api.tree.getChildren() as TestNode[]).find((candidate) => candidate.changes?.repo.name === name);
		assert.ok(node, `${name} is not listed`);
		return node;
	};
	const repoCheckbox = (name: string) => api.tree.getTreeItem(repoNode(name) as never).checkboxState as { state: vscode.TreeItemCheckboxState; tooltip: string };

	test('the repository checkbox stages and unstages every listed file of the repository', async () => {
		write(join(tools, 'new.txt'), 'new\n');
		await changeTools();
		assert.deepStrictEqual(repoCheckbox('tools'), { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: 'Nothing staged — click to stage all 2' });

		await api.stageRepo(repoNode('tools') as never, true);
		assert.strictEqual(statusOf(tools), 'A  new.txt\nM  tool.txt');
		assert.deepStrictEqual(repoCheckbox('tools'), { state: vscode.TreeItemCheckboxState.Checked, tooltip: 'All 2 staged — click to unstage all' });

		run(tools, 'reset', '-q', '--', 'new.txt');
		await vscode.commands.executeCommand('flatReview.refresh');
		assert.deepStrictEqual(repoCheckbox('tools'), { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: '1 of 2 staged — click to stage the rest' });

		await api.stageRepo(repoNode('tools') as never, true);
		await api.stageRepo(repoNode('tools') as never, false);
		assert.strictEqual(statusOf(tools), ' M tool.txt\n?? new.txt');
	});

	test('the repository checkbox leaves alone a file that a merge made conflicted after the last refresh', async () => {
		const config = () => vscode.workspace.getConfiguration('flatReview');
		const head = run(tools, 'rev-parse', 'HEAD').trim();
		// Without automatic refreshes the list keeps showing tool.txt as a plain change after the merge.
		await config().update('autoRefresh', false, vscode.ConfigurationTarget.Global);
		try {
			run(tools, 'checkout', '-q', '-b', 'theirs');
			write(join(tools, 'tool.txt'), 'theirs\n');
			commitAll(tools, 'theirs');
			run(tools, 'checkout', '-q', 'main');
			await changeTools();
			commitAll(tools, 'ours');
			assert.throws(() => run(tools, 'merge', '-q', 'theirs'));

			await api.stageRepo(repoNode('tools') as never, true);
			assert.notStrictEqual(run(tools, 'ls-files', '--unmerged', '--', 'tool.txt'), '');
		} finally {
			run(tools, 'reset', '-q', '--hard', head);
			run(tools, 'branch', '-q', '-D', 'theirs');
			await config().update('autoRefresh', undefined, vscode.ConfigurationTarget.Global);
		}
	});

	/** The commit command runs Git without the fixture's identity, so the repositories get their own. */
	const setIdentity = (repo: string) => {
		run(repo, 'config', 'user.name', 'Flat Review Test');
		run(repo, 'config', 'user.email', 'test@example.com');
		run(repo, 'config', 'commit.gpgsign', 'false');
	};

	/** Stages a new file in app and the change of tools, runs the body, then puts both repositories back. */
	const withStagedRepos = async (body: () => Promise<void>) => {
		const heads = [app, tools].map((repo) => run(repo, 'rev-parse', 'HEAD').trim());
		[app, tools].forEach(setIdentity);
		write(join(app, 'staged.txt'), 'staged in app\n');
		run(app, 'add', 'staged.txt');
		write(join(tools, 'tool.txt'), 'tool\nchanged\n');
		run(tools, 'add', 'tool.txt');
		await vscode.commands.executeCommand('flatReview.refresh');
		try {
			await body();
		} finally {
			// A mixed reset keeps the working files, so app.txt stays changed; the new file goes away.
			run(app, 'reset', '-q', heads[0]);
			rmSync(join(app, 'staged.txt'), { force: true });
			run(tools, 'reset', '-q', '--hard', heads[1]);
		}
	};

	const messageOf = (repo: string) => run(repo, 'log', '-1', '--format=%B').trimEnd();

	test('commits the staged changes of every repository with one message', async () => {
		await withStagedRepos(async () => {
			const outcome = (await vscode.commands.executeCommand('flatReview.commit', { summary: 'feat: both', description: 'One message for both.' })) as { committed: string[]; failed: string[] };
			assert.deepStrictEqual([outcome.committed.length, outcome.failed], [2, []]);
			assert.strictEqual(messageOf(app), 'feat: both\n\nOne message for both.');
			assert.strictEqual(messageOf(tools), 'feat: both\n\nOne message for both.');
			// Only the staged file was committed: app.txt is still changed, and tools has nothing left.
			assert.strictEqual(statusOf(app), ' M app.txt');
			assert.deepStrictEqual(repoNames(api), ['app']);
		});
	});

	test('leaves an excluded repository out of the commit, with its changes staged', async () => {
		await withStagedRepos(async () => {
			const toolsHead = run(tools, 'rev-parse', 'HEAD').trim();
			const outcome = (await vscode.commands.executeCommand('flatReview.commit', { summary: 'feat: app only', excluded: [tools] })) as { committed: string[] };
			assert.deepStrictEqual(outcome.committed, [app]);
			assert.strictEqual(messageOf(app), 'feat: app only');
			assert.strictEqual(run(tools, 'rev-parse', 'HEAD').trim(), toolsHead);
			assert.strictEqual(statusOf(tools), 'M  tool.txt');
		});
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
