import * as assert from 'assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectChanges } from '../core/collect';
import { commitRepos } from '../core/commit';
import { buildPrompt, generateCommitMessage, MESSAGE_AGENT, parseMessage, prepareHome, readRunOutput, runOpencode, stagedDiff } from '../core/commitMessage';
import { buildFileTree, FolderEntry, shortenFolder } from '../core/fileTree';
import { addedFileHunks, excerpt, hunkSpans, parseHunks, readLayerDiff } from '../core/hunks';
import { gitlinkPaths, parseRawNumstat } from '../core/patch';
import { isWithin, sameUriPath, toRepoPath } from '../core/paths';
import { findScanRoot, listRepos, listWorkspaceRepos } from '../core/repos';
import { discardUnstaged, pathChunks, stageFile, stageFiles, StagingError, unstageFile, unstageFiles } from '../core/staging';
import { parseBranchLine, parseStatus } from '../core/status';
import { ChangedFile, Layer, RepoChanges, stageState } from '../core/types';
import { commitAll, createFixture, createFolderFixture, Fixture, FolderFixture, run, write } from './gitFixture';

const fileOf = (changes: RepoChanges, path: string): ChangedFile => {
	const file = changes.files.find((candidate) => candidate.path === path);
	assert.ok(file, `${path} is not in ${changes.files.map((candidate) => candidate.path).join(', ')}`);
	return file;
};

suite('core: parsing', () => {
	test('parseRawNumstat reads status, renames, binary files and paths as they are', () => {
		const output = [
			':000000 100644 0000000 76d4bb8 A', 'added.txt',
			':100644 100644 badc806 29a070e M', 'bin.dat',
			':100644 100644 0fdf397 e0318ee R083', 'old.txt', 'new 日\t.txt',
			'1\t0\tadded.txt',
			'-\t-\tbin.dat',
			'1\t1\t', 'old.txt', 'new 日\t.txt',
			'',
		].join('\0');
		assert.deepStrictEqual(parseRawNumstat(output).map((file) => [file.path, file.oldPath, file.status, file.binary, file.additions, file.deletions]), [
			['added.txt', undefined, 'added', false, 1, 0],
			['bin.dat', undefined, 'modified', true, 0, 0],
			['new 日\t.txt', 'old.txt', 'renamed', false, 1, 1],
		]);
	});

	test('gitlinkPaths finds submodule commits in raw records', () => {
		const output = [':160000 160000 aaa bbb M', 'libs/sub', ':100644 100644 ccc ddd M', 'file.txt', ':000000 160000 000 eee A', 'new sub', '1\t1\tlibs/sub', ''].join('\0');
		assert.deepStrictEqual([...gitlinkPaths(output)], ['libs/sub', 'new sub']);
	});

	test('parseStatus reads the branch, rename sources and untracked files, and skips untracked folders', () => {
		const output = ['## main...origin/main [ahead 2, behind 1]', 'MM a.txt', 'R  new\nname.txt', 'old.txt', '?? notes/x.txt', '?? embedded/', 'UU conflict.txt', ''].join('\0');
		const status = parseStatus(output);
		assert.deepStrictEqual(status.branch, { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
		assert.deepStrictEqual(status.entries, [
			{ x: 'M', y: 'M', path: 'a.txt' },
			{ x: 'R', y: ' ', path: 'new\nname.txt', oldPath: 'old.txt' },
			{ x: '?', y: '?', path: 'notes/x.txt' },
			{ x: 'U', y: 'U', path: 'conflict.txt' },
		]);
	});

	test('parseStatus refuses truncated output', () => {
		assert.throws(() => parseStatus('## main\0 M a.txt'), /Incomplete/);
	});

	test('parseBranchLine reads unborn, detached and gone upstream branches', () => {
		assert.deepStrictEqual(parseBranchLine('## No commits yet on main'), { branch: 'main', ahead: 0, behind: 0 });
		assert.deepStrictEqual(parseBranchLine('## HEAD (no branch)'), { branch: '(detached)', ahead: 0, behind: 0 });
		assert.deepStrictEqual(parseBranchLine('## topic...origin/topic [gone]'), { branch: 'topic', upstream: 'origin/topic', ahead: 0, behind: 0 });
		assert.deepStrictEqual(parseBranchLine('## local'), { branch: 'local', upstream: undefined, ahead: 0, behind: 0 });
	});

	test('isWithin and toRepoPath compare whole path parts and translate linked folders', () => {
		assert.ok(isWithin('/work/repo', '/work/repo'));
		assert.ok(isWithin('/work/repo', '/work/repo/src/a.ts'));
		assert.ok(!isWithin('/work/repo', '/work/repo-other/a.ts'));
		assert.ok(isWithin('/work/repo/', '/work/repo/a.ts'));
		assert.strictEqual(toRepoPath('/var/project/src/a.ts', [{ from: '/var/project', to: '/private/var/project' }]), '/private/var/project/src/a.ts');
		assert.strictEqual(toRepoPath('/other/a.ts', [{ from: '/var/project', to: '/private/var/project' }]), '/other/a.ts');
	});

});

suite('core: URI paths', () => {
	test('a drive letter in either case names the same path, nothing else does', () => {
		assert.ok(sameUriPath('/C:/repo/src/a.ts', '/c:/repo/src/a.ts'));
		assert.ok(sameUriPath('/Users/me/a.ts', '/Users/me/a.ts'));
		assert.ok(!sameUriPath('/C:/Repo/a.ts', '/c:/repo/a.ts'), 'only the drive letter');
		assert.ok(!sameUriPath('/c:/repo/a.ts', '/c:/repo/b.ts'));
	});
});

suite('core: file tree', () => {
	const file = (path: string): ChangedFile => ({ path, unstaged: { status: 'modified', binary: false, additions: 1, deletions: 0 }, untracked: false, conflicted: false, submodule: false });
	/** The tree as nested `[name, files, folders]`, so a test reads it in one line. */
	type Shape = [string, string[], Shape[]];
	const shape = (folder: FolderEntry): Shape => [folder.name, folder.files.map((entry) => entry.path), folder.folders.map(shape)];

	test('buildFileTree puts files in their folders, folders and files sorted by name', () => {
		const tree = buildFileTree([file('z.txt'), file('b/two.txt'), file('a.txt'), file('b/one.txt'), file('a/x.txt')], true);
		assert.deepStrictEqual(shape(tree), ['', ['a.txt', 'z.txt'], [['a', ['a/x.txt'], []], ['b', ['b/one.txt', 'b/two.txt'], []]]]);
	});

	test('buildFileTree sorts numbers in names by value, as the Explorer does', () => {
		const tree = buildFileTree([file('file10.ts'), file('file2.ts'), file('file02.ts'), file('v10/a.ts'), file('v9/a.ts')], true);
		assert.deepStrictEqual(shape(tree), ['', ['file02.ts', 'file2.ts', 'file10.ts'], [['v9', ['v9/a.ts'], []], ['v10', ['v10/a.ts'], []]]]);
	});

	test('buildFileTree joins folders that hold only one folder, but not the repository root', () => {
		const tree = buildFileTree([file('src/main/java/App.java'), file('src/main/java/util/Io.java'), file('src/test/AppTest.java')], true);
		assert.deepStrictEqual(shape(tree), ['', [], [['src', [], [
			['main/java', ['src/main/java/App.java'], [['util', ['src/main/java/util/Io.java'], []]]],
			['test', ['src/test/AppTest.java'], []],
		]]]]);
		assert.strictEqual(tree.folders[0].folders[0].path, 'src/main/java');

		const single = buildFileTree([file('a/b/c/d.txt')], true);
		assert.deepStrictEqual(shape(single), ['', [], [['a/b/c', ['a/b/c/d.txt'], []]]]);
	});

	test('buildFileTree keeps every folder when compact folders are off, and lists a submodule as a file', () => {
		const tree = buildFileTree([file('a/b/c.txt'), { ...file('libs/library'), submodule: true }], false);
		assert.deepStrictEqual(shape(tree), ['', [], [['a', [], [['b', ['a/b/c.txt'], []]]], ['libs', ['libs/library'], []]]]);
	});

	test('shortenFolder keeps up to three folders and shortens longer paths in the middle', () => {
		assert.strictEqual(shortenFolder('src'), 'src');
		assert.strictEqual(shortenFolder('src/main/java'), 'src/main/java');
		assert.strictEqual(shortenFolder('src/main/java/com'), 'src/…/java/com');
		assert.strictEqual(shortenFolder('src/main/java/com/rollo/billing/service'), 'src/…/billing/service');
	});
});

suite('core: collecting changes', function () {
	this.timeout(60_000);
	let fixture: Fixture;

	suiteSetup(() => {
		fixture = createFixture();
	});

	suiteTeardown(() => {
		rmSync(fixture.base, { recursive: true, force: true });
	});

	test('finds the superproject from inside a submodule and lists the submodule', async () => {
		assert.strictEqual(await findScanRoot(fixture.library), fixture.superproject);
		const repos = await listRepos(fixture.superproject);
		assert.deepStrictEqual(repos.map((repo) => [repo.name, repo.parent]), [['superproject', undefined], ['libs/library', fixture.superproject]]);
	});

	test('leaves out a linked worktree of a repository that is also found', async () => {
		const repos = await listRepos(fixture.base);
		assert.ok(repos.every((repo) => repo.path !== fixture.worktree), repos.map((repo) => repo.name).join(', '));
	});

	test('splits staged, unstaged, partial, renamed, deleted and untracked changes', async () => {
		const [superproject] = await collectChanges(await listRepos(fixture.superproject));
		assert.strictEqual(superproject.error, undefined);
		assert.strictEqual(superproject.branch, 'main');

		const app = fileOf(superproject, 'app.txt');
		assert.strictEqual(stageState(app), 'unstaged');
		assert.deepStrictEqual([app.unstaged?.additions, app.unstaged?.deletions], [2, 1]);

		const partial = fileOf(superproject, 'partial.txt');
		assert.strictEqual(stageState(partial), 'partial');
		assert.deepStrictEqual([partial.staged?.additions, partial.staged?.deletions, partial.unstaged?.additions, partial.unstaged?.deletions], [1, 1, 1, 1]);

		const renamed = fileOf(superproject, 'new-name.txt');
		assert.deepStrictEqual([stageState(renamed), renamed.staged?.status, renamed.staged?.oldPath], ['staged', 'renamed', 'old-name.txt']);

		const removed = fileOf(superproject, 'remove.txt');
		assert.deepStrictEqual([stageState(removed), removed.staged?.status, removed.staged?.deletions], ['staged', 'deleted', 1]);

		const untracked = fileOf(superproject, 'notes/日本語 file.txt');
		assert.deepStrictEqual([untracked.untracked, stageState(untracked), untracked.unstaged?.status, untracked.unstaged?.additions], [true, 'unstaged', 'added', 2]);
	});

	test('lists a dirty submodule in the submodule only', async () => {
		const [superproject, library] = await collectChanges(await listRepos(fixture.superproject));
		assert.ok(superproject.files.every((file) => file.path !== 'libs/library'));
		assert.deepStrictEqual(library.files.map((file) => [file.path, stageState(file), file.unstaged?.additions]), [['lib.txt', 'unstaged', 1]]);
	});

	test('marks a moved submodule commit as a submodule change', async () => {
		run(fixture.library, 'commit', '-q', '-am', 'library: three');
		try {
			const [superproject] = await collectChanges(await listRepos(fixture.superproject));
			const submodule = fileOf(superproject, 'libs/library');
			assert.deepStrictEqual([submodule.submodule, stageState(submodule)], [true, 'unstaged']);
		} finally {
			run(fixture.library, 'reset', '-q', '--soft', 'HEAD~1');
		}
	});

	test('leaves out the untracked files Git ignores, but lists a changed tracked file that matches an ignore pattern', async () => {
		const ignoreFile = join(fixture.superproject, '.git', 'info', 'exclude');
		const before = readFileSync(ignoreFile, 'utf8');
		write(join(fixture.superproject, 'build.log'), 'ignored\n');
		write(ignoreFile, `${before}*.log\ntests/\n`);
		try {
			const [superproject] = await collectChanges(await listRepos(fixture.superproject));
			const paths = superproject.files.map((file) => file.path);
			assert.ok(!paths.includes('build.log'), paths.join(', '));
			assert.ok(paths.includes('tests/test_app.txt'), paths.join(', '));
		} finally {
			write(ignoreFile, before);
			rmSync(join(fixture.superproject, 'build.log'));
		}
	});

	test('reports a repository that cannot be read without stopping the others', async () => {
		const missing = join(fixture.base, 'missing');
		const changes = await collectChanges([{ name: 'missing', path: missing }, ...(await listRepos(fixture.superproject))]);
		assert.ok(changes[0].error);
		assert.strictEqual(changes[1].error, undefined);
	});

	test('reads a repository without commits', async () => {
		const fresh = join(fixture.base, 'fresh');
		mkdirSync(fresh);
		run(fresh, 'init', '-q', '-b', 'main');
		write(join(fresh, 'staged.txt'), 'staged\n');
		run(fresh, 'add', 'staged.txt');
		const [changes] = await collectChanges([{ name: 'fresh', path: fresh }]);
		assert.strictEqual(changes.error, undefined);
		assert.strictEqual(changes.branch, 'main');
		assert.deepStrictEqual(changes.files.map((file) => [file.path, stageState(file), file.staged?.status]), [['staged.txt', 'staged', 'added']]);
	});
});

suite('core: folder of repositories', function () {
	this.timeout(60_000);
	let fixture: FolderFixture;

	suiteSetup(() => {
		fixture = createFolderFixture();
	});

	suiteTeardown(() => {
		rmSync(fixture.base, { recursive: true, force: true });
	});

	test('finds every repository under the folder, but not under node_modules', async () => {
		const { repos } = await listWorkspaceRepos([fixture.workspace]);
		assert.deepStrictEqual(repos.map((repo) => repo.name), ['app', 'notes/nested/repo3', 'tools']);
	});

	test('respects the scan depth and the scan excludes', async () => {
		assert.deepStrictEqual((await listRepos(fixture.workspace, { scanDepth: 1 })).map((repo) => repo.name), ['app', 'tools']);
		assert.deepStrictEqual((await listRepos(fixture.workspace, { scanExcludes: ['notes'] })).map((repo) => repo.name), ['app', 'tools']);
	});

	test('lists the repositories of a folder opened through a link by their real paths', async () => {
		const link = join(fixture.base, 'workspace-link');
		symlinkSync(fixture.workspace, link, 'dir');
		try {
			const { repos } = await listWorkspaceRepos([link]);
			assert.deepStrictEqual(repos.map((repo) => repo.path), [fixture.app, fixture.nested, fixture.tools]);
		} finally {
			rmSync(link);
		}
	});

	test('keeps the repositories of the other folders when one folder cannot be searched', async () => {
		const { repos, errors } = await listWorkspaceRepos([join(fixture.base, 'missing'), fixture.workspace]);
		assert.deepStrictEqual(repos.map((repo) => repo.name), ['app', 'notes/nested/repo3', 'tools']);
		assert.strictEqual(errors.length, 1);
	});

	test('ignores submodule paths that point at the repository itself or outside it', async () => {
		write(join(fixture.tools, '.gitmodules'), '[submodule "self"]\n\tpath = .\n[submodule "up"]\n\tpath = ../app\n');
		try {
			assert.deepStrictEqual((await listRepos(fixture.tools)).map((repo) => repo.path), [fixture.tools]);
		} finally {
			rmSync(join(fixture.tools, '.gitmodules'));
		}
	});

	test('collects only the repositories with changes as changed', async () => {
		const changes = await collectChanges((await listWorkspaceRepos([fixture.workspace])).repos);
		assert.deepStrictEqual(changes.filter((repo) => repo.files.length > 0).map((repo) => repo.repo.name), ['app']);
	});
});

suite('core: staging', function () {
	this.timeout(60_000);
	let base: string;
	let repo: string;

	const changesOf = async (): Promise<RepoChanges> => (await collectChanges([{ name: 'repo', path: repo }]))[0];

	setup(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-staging-')));
		repo = join(base, 'repo');
		mkdirSync(repo);
		run(repo, 'init', '-q', '-b', 'main');
		write(join(repo, 'a.txt'), 'one\n');
		write(join(repo, 'old.txt'), 'old\n');
		commitAll(repo, 'first');
	});

	teardown(() => {
		rmSync(base, { recursive: true, force: true });
	});

	test('stages and unstages a partial file without touching the working file', async () => {
		write(join(repo, 'a.txt'), 'one\ntwo\n');
		run(repo, 'add', 'a.txt');
		write(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
		await stageFile(repo, fileOf(await changesOf(), 'a.txt'));
		assert.strictEqual(stageState(fileOf(await changesOf(), 'a.txt')), 'staged');
		await unstageFile(repo, fileOf(await changesOf(), 'a.txt'));
		assert.strictEqual(stageState(fileOf(await changesOf(), 'a.txt')), 'unstaged');
		assert.strictEqual(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
	});

	test('unstages both paths of a staged rename', async () => {
		run(repo, 'mv', 'old.txt', 'new.txt');
		await unstageFile(repo, fileOf(await changesOf(), 'new.txt'));
		const files = (await changesOf()).files.map((file) => [file.path, stageState(file), file.untracked]);
		assert.deepStrictEqual(files, [['new.txt', 'unstaged', true], ['old.txt', 'unstaged', false]]);
	});

	test('discards the unstaged part and keeps the staged part', async () => {
		write(join(repo, 'a.txt'), 'one\nstaged\n');
		run(repo, 'add', 'a.txt');
		write(join(repo, 'a.txt'), 'one\nstaged\nunstaged\n');
		await discardUnstaged(repo, fileOf(await changesOf(), 'a.txt'));
		assert.strictEqual(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\nstaged\n');
		assert.strictEqual(stageState(fileOf(await changesOf(), 'a.txt')), 'staged');
	});

	test('shows a staged deletion and the untracked file of the same path as one file', async () => {
		run(repo, 'rm', '--cached', '-q', 'a.txt');
		const files = (await changesOf()).files.filter((file) => file.path === 'a.txt');
		assert.deepStrictEqual(files.map((file) => [stageState(file), file.staged?.status, file.unstaged?.status, file.untracked]), [['partial', 'deleted', 'added', true]]);
		await unstageFile(repo, files[0]);
		assert.deepStrictEqual((await changesOf()).files, []);
	});

	test('counts untracked lines like git diff: no final newline, empty and binary', async () => {
		write(join(repo, 'no-newline.txt'), 'one\ntwo');
		write(join(repo, 'empty.txt'), '');
		writeFileSync(join(repo, 'data.bin'), Buffer.from([0x61, 0x00, 0x0a]));
		const changes = await changesOf();
		const counts = (path: string) => [fileOf(changes, path).unstaged?.binary, fileOf(changes, path).unstaged?.additions];
		assert.deepStrictEqual([counts('no-newline.txt'), counts('empty.txt'), counts('data.bin')], [[false, 2], [false, 0], [true, 0]]);
	});

	test('counts an untracked symbolic link as its one-line target', async function () {
		try {
			symlinkSync('a.txt', join(repo, 'link'));
		} catch (error) {
			// Windows creates links only with Developer Mode or the right privilege.
			if ((error as NodeJS.ErrnoException).code === 'EPERM') {
				this.skip();
			}
			throw error;
		}
		const link = fileOf(await changesOf(), 'link').unstaged;
		assert.deepStrictEqual([link?.binary, link?.additions], [false, 1]);
	});

	test('marks an untracked file that cannot be read instead of calling it binary', async function () {
		if (process.platform === 'win32' || process.getuid?.() === 0) {
			this.skip();
		}
		write(join(repo, 'secret.txt'), 'secret\n');
		chmodSync(join(repo, 'secret.txt'), 0o000);
		try {
			const secret = fileOf(await changesOf(), 'secret.txt').unstaged;
			assert.deepStrictEqual([secret?.unreadable, secret?.binary], [true, false]);
		} finally {
			chmodSync(join(repo, 'secret.txt'), 0o644);
		}
	});

	test('counts an untracked file named "-" without reading standard input', async () => {
		write(join(repo, '-'), 'dash\n');
		assert.deepStrictEqual(fileOf(await changesOf(), '-').unstaged?.additions, 1);
	});

	test('refuses to discard a deleted file whose path is now a folder, and keeps the folder', async () => {
		rmSync(join(repo, 'a.txt'));
		write(join(repo, 'a.txt', 'precious.txt'), 'keep\n');
		await assert.rejects(discardUnstaged(repo, fileOf(await changesOf(), 'a.txt')), StagingError);
		assert.strictEqual(readFileSync(join(repo, 'a.txt', 'precious.txt'), 'utf8'), 'keep\n');
	});

	test('refuses to discard a file whose folder is now a file, and keeps that file', async () => {
		write(join(repo, 'dir', 'b.txt'), 'b\n');
		commitAll(repo, 'second');
		rmSync(join(repo, 'dir'), { recursive: true });
		write(join(repo, 'dir'), 'precious\n');
		await assert.rejects(discardUnstaged(repo, { path: 'dir/b.txt', unstaged: { status: 'deleted', binary: false, additions: 0, deletions: 1 }, untracked: false, conflicted: false, submodule: false }), StagingError);
		assert.strictEqual(readFileSync(join(repo, 'dir'), 'utf8'), 'precious\n');
	});

	test('finds a submodule with spaces in its name and path', async () => {
		const upstream = join(base, 'upstream');
		mkdirSync(upstream);
		run(upstream, 'init', '-q', '-b', 'main');
		write(join(upstream, 'u.txt'), 'u\n');
		commitAll(upstream, 'upstream');
		run(repo, 'submodule', 'add', '-q', '--name', 'my library', upstream, 'vendor/my lib');
		assert.deepStrictEqual((await listRepos(repo)).map((found) => found.name), ['repo', 'vendor/my lib']);
	});

	test('marks a staged commit of a submodule that is no longer initialized as a submodule change', async () => {
		const upstream = join(base, 'upstream');
		mkdirSync(upstream);
		run(upstream, 'init', '-q', '-b', 'main');
		write(join(upstream, 'u.txt'), 'u\n');
		commitAll(upstream, 'upstream');
		run(repo, 'submodule', 'add', '-q', upstream, 'sub');
		commitAll(repo, 'add sub');
		write(join(repo, 'sub', 'u.txt'), 'u\nchanged\n');
		commitAll(join(repo, 'sub'), 'sub: changed');
		run(repo, 'add', 'sub');
		run(repo, 'submodule', 'deinit', '-q', '-f', 'sub');
		const sub = fileOf(await changesOf(), 'sub');
		assert.deepStrictEqual([sub.submodule, stageState(sub)], [true, 'staged']);
	});

	test('marks a conflicted file deleted from the working tree as deleted', async () => {
		run(repo, 'checkout', '-q', '-b', 'other');
		write(join(repo, 'a.txt'), 'other\n');
		commitAll(repo, 'other');
		run(repo, 'checkout', '-q', 'main');
		write(join(repo, 'a.txt'), 'main\n');
		commitAll(repo, 'main');
		assert.throws(() => run(repo, 'merge', '-q', 'other'));
		rmSync(join(repo, 'a.txt'));
		const conflicted = fileOf(await changesOf(), 'a.txt');
		assert.deepStrictEqual([conflicted.conflicted, conflicted.unstaged?.status], [true, 'deleted']);
	});

	test('counts an untracked file again after a write that keeps its size and time', async () => {
		const path = join(repo, 'notes.txt');
		write(path, 'abc\n');
		assert.strictEqual(fileOf(await changesOf(), 'notes.txt').unstaged?.additions, 1);
		const { atime, mtime } = statSync(path);
		write(path, 'a\nb\n');
		utimesSync(path, atime, mtime);
		assert.strictEqual(fileOf(await changesOf(), 'notes.txt').unstaged?.additions, 2);
	});

	test('refuses to discard an untracked file', async () => {
		write(join(repo, 'new.txt'), 'new\n');
		await assert.rejects(discardUnstaged(repo, fileOf(await changesOf(), 'new.txt')), StagingError);
	});

	test('unstages a partially staged file in a repository without commits', async () => {
		const fresh = join(base, 'fresh');
		mkdirSync(fresh);
		run(fresh, 'init', '-q', '-b', 'main');
		write(join(fresh, 'x.txt'), 'x\n');
		run(fresh, 'add', 'x.txt');
		write(join(fresh, 'x.txt'), 'x\ny\n');
		const [changes] = await collectChanges([{ name: 'fresh', path: fresh }]);
		await unstageFile(fresh, fileOf(changes, 'x.txt'));
		const [after] = await collectChanges([{ name: 'fresh', path: fresh }]);
		assert.deepStrictEqual(after.files.map((file) => [file.path, file.untracked]), [['x.txt', true]]);
	});

	test('stages and unstages several files in one call, both paths of a rename included', async () => {
		write(join(repo, 'a.txt'), 'one\ntwo\n');
		write(join(repo, 'new.txt'), 'new\n');
		run(repo, 'mv', 'old.txt', 'moved.txt');
		await stageFiles(repo, (await changesOf()).files);
		assert.deepStrictEqual((await changesOf()).files.map((file) => [file.path, stageState(file)]), [['a.txt', 'staged'], ['moved.txt', 'staged'], ['new.txt', 'staged']]);
		await unstageFiles(repo, (await changesOf()).files);
		const files = (await changesOf()).files.map((file) => [file.path, stageState(file), file.untracked]);
		assert.deepStrictEqual(files, [['a.txt', 'unstaged', false], ['moved.txt', 'unstaged', true], ['new.txt', 'unstaged', true], ['old.txt', 'unstaged', false]]);
	});

	test('pathChunks keeps each group under the length limit and gives a longer path its own group', () => {
		assert.deepStrictEqual(pathChunks(['aaa', 'bb', 'c'], 7), [['aaa', 'bb'], ['c']]);
		assert.deepStrictEqual(pathChunks(['x'.repeat(10), 'y'], 5), [['x'.repeat(10)], ['y']]);
		assert.deepStrictEqual(pathChunks([]), []);
	});
});

suite('core: commit', function () {
	this.timeout(60_000);
	let base: string;

	/** Git in the code under test runs without the fixture's identity, so each repository gets its own. */
	const setIdentity = (repo: string) => {
		run(repo, 'config', 'user.name', 'Flat Review Test');
		run(repo, 'config', 'user.email', 'test@example.com');
		run(repo, 'config', 'commit.gpgsign', 'false');
	};

	const createRepo = (name: string): string => {
		const repo = join(base, name);
		mkdirSync(repo);
		run(repo, 'init', '-q', '-b', 'main');
		setIdentity(repo);
		write(join(repo, 'a.txt'), 'one\n');
		commitAll(repo, 'first');
		return repo;
	};

	const messageOf = (repo: string) => run(repo, 'log', '-1', '--format=%B').trimEnd();
	const commitCount = (repo: string) => Number(run(repo, 'rev-list', '--count', 'HEAD').trim());

	/** A superproject with a submodule that has a staged change. */
	const createSuperproject = () => {
		const upstream = createRepo('upstream');
		const parent = createRepo('parent');
		run(parent, 'submodule', 'add', '-q', upstream, 'sub');
		commitAll(parent, 'add sub');
		const sub = join(parent, 'sub');
		setIdentity(sub);
		write(join(sub, 'a.txt'), 'one\nsub\n');
		run(sub, 'add', 'a.txt');
		return { parent, sub };
	};

	setup(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-commit-')));
	});

	teardown(() => {
		rmSync(base, { recursive: true, force: true });
	});

	test('commits only the staged changes of each repository, with the description as the body', async () => {
		const first = createRepo('first');
		const second = createRepo('second');
		write(join(first, 'a.txt'), 'one\nstaged\n');
		run(first, 'add', 'a.txt');
		write(join(first, 'a.txt'), 'one\nstaged\nunstaged\n');
		write(join(second, 'new.txt'), 'new\n');
		run(second, 'add', 'new.txt');

		const results = await commitRepos([{ path: first }, { path: second }], { summary: ' feat: both ', description: 'Why it changed.\n\nMore detail.' });
		assert.deepStrictEqual(results.map((result) => result.error), [undefined, undefined]);
		for (const repo of [first, second]) {
			assert.strictEqual(messageOf(repo), 'feat: both\n\nWhy it changed.\n\nMore detail.');
		}
		assert.strictEqual(run(first, 'status', '--porcelain=v1').trimEnd(), ' M a.txt');
		assert.strictEqual(run(first, 'show', 'HEAD:a.txt'), 'one\nstaged\n');
	});

	test('a blank description leaves the message with the summary only, and an empty summary is refused', async () => {
		const repo = createRepo('repo');
		write(join(repo, 'a.txt'), 'two\n');
		run(repo, 'add', 'a.txt');
		await assert.rejects(commitRepos([{ path: repo }], { summary: '  ' }), /summary is empty/);
		await commitRepos([{ path: repo }], { summary: 'fix: only', description: ' \n ' });
		assert.strictEqual(messageOf(repo), 'fix: only');
	});

	test('a failing hook stops only its own repository and reports what the hook wrote', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const refused = createRepo('refused');
		const accepted = createRepo('accepted');
		for (const repo of [refused, accepted]) {
			write(join(repo, 'a.txt'), 'changed\n');
			run(repo, 'add', 'a.txt');
		}
		const hook = join(refused, '.git', 'hooks', 'pre-commit');
		write(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
		chmodSync(hook, 0o755);

		const results = await commitRepos([{ path: refused }, { path: accepted }], { summary: 'feat: try' });
		const resultOf = (path: string) => results.find((result) => result.path === path);
		assert.match(resultOf(refused)?.error ?? '', /hook says no/);
		assert.strictEqual(resultOf(accepted)?.error, undefined);
		assert.deepStrictEqual([commitCount(refused), commitCount(accepted)], [1, 2]);
	});

	test('commits a submodule before its superproject and records its new commit there when it was staged', async () => {
		const { parent, sub } = createSuperproject();
		// The superproject already has a staged move of the submodule to an earlier commit.
		commitAll(sub, 'sub: earlier');
		run(parent, 'add', 'sub');
		write(join(sub, 'a.txt'), 'one\nsub\nlater\n');
		run(sub, 'add', 'a.txt');

		const results = await commitRepos([{ path: parent }, { path: sub, parent }], { summary: 'chore: both' });
		assert.deepStrictEqual(results.map((result) => [result.path, result.error, result.pointerUpdated]), [[sub, undefined, true], [parent, undefined, undefined]]);
		assert.strictEqual(run(parent, 'rev-parse', 'HEAD:sub').trim(), run(sub, 'rev-parse', 'HEAD').trim());
		assert.strictEqual(run(parent, 'status', '--porcelain=v1').trimEnd(), '');
	});

	test('leaves the submodule unstaged in the superproject when it was not staged', async () => {
		const { parent, sub } = createSuperproject();
		const recorded = run(parent, 'rev-parse', 'HEAD:sub').trim();

		const [result] = await commitRepos([{ path: sub, parent }], { summary: 'chore: sub only' });
		assert.deepStrictEqual([result.error, result.pointerUpdated, result.pointerError], [undefined, undefined, undefined]);
		assert.strictEqual(run(parent, 'rev-parse', ':sub').trim(), recorded);
		assert.strictEqual(run(parent, 'status', '--porcelain=v1').trimEnd(), ' M sub');
	});

	test('keeps a staged removal of the submodule in the superproject', async () => {
		const { parent, sub } = createSuperproject();
		run(parent, 'rm', '--cached', '-q', 'sub');

		const [result] = await commitRepos([{ path: sub, parent }], { summary: 'chore: sub only' });
		assert.deepStrictEqual([result.error, result.pointerUpdated, result.pointerError], [undefined, undefined, undefined]);
		assert.strictEqual(run(parent, 'ls-files', '--stage', '--', 'sub'), '');
	});

	test('reports a superproject that cannot stage the new commit of its submodule', async () => {
		const { parent, sub } = createSuperproject();
		commitAll(sub, 'sub: earlier');
		run(parent, 'add', 'sub');
		write(join(sub, 'a.txt'), 'one\nsub\nlater\n');
		run(sub, 'add', 'a.txt');
		// Another Git process holds the index of the superproject.
		write(join(parent, '.git', 'index.lock'), '');

		const [result] = await commitRepos([{ path: sub, parent }], { summary: 'chore: sub only' });
		assert.deepStrictEqual([result.error, result.pointerUpdated], [undefined, undefined]);
		assert.match(result.pointerError ?? '', /index\.lock/);
	});
});

suite('core: commit message generation', function () {
	this.timeout(60_000);
	let base: string;

	setup(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-message-')));
	});

	teardown(() => {
		rmSync(base, { recursive: true, force: true });
	});

	const createRepo = (name: string): string => {
		const repo = join(base, name);
		mkdirSync(repo);
		run(repo, 'init', '-q', '-b', 'main');
		write(join(repo, 'a.txt'), 'one\n');
		commitAll(repo, 'first');
		return repo;
	};

	/** A stand-in for `opencode` that saves its arguments and input next to itself and prints the given lines. */
	const fakeOpencode = (output: string, exitCode = 0, stderr = ''): string => {
		const script = join(base, 'opencode');
		write(join(base, 'output.jsonl'), output);
		write(script, `#!/bin/sh\ndir=$(dirname "$0")\nprintf '%s\\n' "$@" > "$dir/args"\ncat > "$dir/stdin"\ncat "$dir/output.jsonl"\nprintf '%s' '${stderr}' >&2\nexit ${exitCode}\n`);
		chmodSync(script, 0o755);
		return script;
	};

	const textEvent = (text: string) => JSON.stringify({ type: 'text', part: { type: 'text', text } });

	test('stagedDiff gives the statistics of every repository first and cuts the patches at the limit', async () => {
		const first = createRepo('first');
		const second = createRepo('second');
		write(join(first, 'a.txt'), 'one\nstaged\n');
		run(first, 'add', 'a.txt');
		write(join(first, 'a.txt'), 'one\nstaged\nunstaged\n');
		write(join(second, 'b.txt'), `${'line\n'.repeat(500)}`);
		run(second, 'add', 'b.txt');

		const diff = await stagedDiff([{ name: 'first', path: first }, { name: 'second', path: second }]);
		assert.match(diff, /^Repository first:\n a\.txt \| 1 \+/);
		assert.match(diff, /Repository second:\n b\.txt \| 500 \+/);
		assert.match(diff, /\+staged/);
		assert.doesNotMatch(diff, /unstaged/);

		const cut = await stagedDiff([{ name: 'first', path: first }, { name: 'second', path: second }], 400);
		assert.match(cut, /b\.txt \| 500/);
		assert.match(cut, /The diff is cut here/);
		assert.ok(cut.length < 600, String(cut.length));
	});

	test('stagedDiff shows a staged submodule commit whatever the Git settings of the repository say', async () => {
		const upstream = createRepo('upstream');
		const parent = createRepo('parent');
		run(parent, 'submodule', 'add', '-q', upstream, 'sub');
		commitAll(parent, 'add sub');
		write(join(parent, 'sub', 'a.txt'), 'one\nnew\n');
		commitAll(join(parent, 'sub'), 'sub: new');
		run(parent, 'add', 'sub');
		run(parent, 'config', 'diff.ignoreSubmodules', 'all');
		run(parent, 'config', 'diff.submodule', 'diff');

		const diff = await stagedDiff([{ name: 'parent', path: parent }]);
		assert.match(diff, /sub \| 2 \+-/);
		assert.match(diff, /\+Subproject commit [0-9a-f]+/);
		assert.doesNotMatch(diff, /\+new/);
	});

	test('buildPrompt puts the instructions, the answer format and the diff in order', () => {
		const prompt = buildPrompt('  Use Conventional Commits.\n', 'DIFF');
		assert.ok(prompt.startsWith('Use Conventional Commits.\n\nReply with only one JSON object'), prompt);
		assert.ok(prompt.endsWith('<diff>\nDIFF\n</diff>\n'), prompt);
	});

	test('readRunOutput takes the last text of the run and the error OpenCode reported', () => {
		const output = [JSON.stringify({ type: 'step_start' }), textEvent('first'), 'not json', textEvent('final'), ''].join('\n');
		assert.deepStrictEqual(readRunOutput(output), { answer: 'final' });
		assert.deepStrictEqual(readRunOutput(JSON.stringify({ type: 'error', error: { message: 'Model unavailable: x/y' } })), { error: 'Model unavailable: x/y' });
		assert.deepStrictEqual(readRunOutput(JSON.stringify({ type: 'step_finish' })), {});
	});

	test('parseMessage reads the JSON object, also in a code block, falls back to plain text, and keeps the summary on one line', () => {
		assert.deepStrictEqual(parseMessage('{"summary": " feat: a ", "description": " why "}'), { summary: 'feat: a', description: 'why' });
		assert.deepStrictEqual(parseMessage('```json\n{"summary": "fix: b"}\n```'), { summary: 'fix: b', description: '' });
		assert.deepStrictEqual(parseMessage('```\nchore: c\n\nBody line.\n```'), { summary: 'chore: c', description: 'Body line.' });
		assert.deepStrictEqual(parseMessage('{"summary": "fix: two\\n lines", "description": ""}'), { summary: 'fix: two lines', description: '' });
		assert.throws(() => parseMessage('{"summary": null, "description": "why"}'), /unexpected shape/);
		assert.throws(() => parseMessage('{"summary": "fix: c", "description": 3}'), /unexpected shape/);
	});

	test('prepareHome writes the message agent with every action denied', async () => {
		await prepareHome(join(base, 'home'));
		const config = JSON.parse(readFileSync(join(base, 'home', '.opencode', 'opencode.json'), 'utf8'));
		assert.deepStrictEqual(config.agents[MESSAGE_AGENT].permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
	});

	test('runOpencode sends the prompt on standard input with the agent and the model, and reads the answer', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const command = fakeOpencode(`${textEvent('{"summary":"feat: x","description":"why"}')}\n`);
		const answer = await runOpencode('PROMPT', { command, model: 'provider/model#fast', home: base });
		assert.strictEqual(answer, '{"summary":"feat: x","description":"why"}');
		assert.strictEqual(readFileSync(join(base, 'stdin'), 'utf8'), 'PROMPT');
		assert.deepStrictEqual(readFileSync(join(base, 'args'), 'utf8').trim().split('\n'), [
			'run', '--archived', '--format', 'json', '--title', 'Flat Review commit message', '--agent', MESSAGE_AGENT, '--model', 'provider/model#fast',
		]);
	});

	test('runOpencode reports an error event, a failed exit after a text, a failed start and a missing command', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const failing = fakeOpencode(`${JSON.stringify({ type: 'error', error: { message: 'Model unavailable: nope/nope' } })}\n`, 1);
		await assert.rejects(runOpencode('x', { command: failing, home: base }), /Model unavailable: nope\/nope/);

		// A text before a failure is an unfinished answer, not a message.
		const interrupted = fakeOpencode(`${textEvent('{"summary":"half')}\n`, 1, 'connection lost');
		await assert.rejects(runOpencode('x', { command: interrupted, home: base }), /connection lost/);

		const started = fakeOpencode(`${JSON.stringify({ type: 'step_start' })}\n`, 2, 'config is broken');
		await assert.rejects(runOpencode('x', { command: started, home: base }), /config is broken/);

		const silent = fakeOpencode('', 3);
		await assert.rejects(runOpencode('x', { command: silent, home: base }), /exited with 3/);

		await assert.rejects(runOpencode('x', { command: join(base, 'missing-opencode'), home: base }), /OpenCode is not found/);
	});

	test('runOpencode stops at once on a cancel or a timeout, also when the process ignores the stop signal', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const stubborn = join(base, 'stubborn-opencode');
		write(stubborn, `#!/bin/sh\ntrap '' TERM\necho $$ > "${join(base, 'pid')}"\nwhile true; do sleep 1; done\n`);
		chmodSync(stubborn, 0o755);
		const controller = new AbortController();
		const running = runOpencode('x', { command: stubborn, home: base, signal: controller.signal });
		await waitForFile(join(base, 'pid'));
		const started = Date.now();
		controller.abort();
		await assert.rejects(running, /Cancelled/);
		assert.ok(Date.now() - started < 1_000, 'the cancel does not wait for the process');
		const pid = Number(readFileSync(join(base, 'pid'), 'utf8'));
		await waitUntil(() => !isRunning(pid), 'the process is killed after the delay');

		await assert.rejects(runOpencode('x', { command: stubborn, home: base, timeoutMs: 200 }), /did not answer/);
	});

	test('runOpencode does not start OpenCode for a request that is cancelled already', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const command = fakeOpencode(`${textEvent('{"summary":"feat: x"}')}\n`);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(runOpencode('x', { command, home: base, signal: controller.signal }), /Cancelled/);
		await assert.rejects(generateCommitMessage([], 'x', { command, home: base, signal: controller.signal }), /Cancelled/);
		assert.ok(!existsSync(join(base, 'args')), 'OpenCode was started');
	});

	test('generateCommitMessage sends the staged diff from the agent folder and returns the parsed message', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const repo = createRepo('repo');
		write(join(repo, 'a.txt'), 'one\ntwo\n');
		run(repo, 'add', 'a.txt');
		const command = fakeOpencode(`${textEvent('{"summary":"feat: add two","description":"Two is needed."}')}\n`);
		const home = join(base, 'home');
		const message = await generateCommitMessage([{ name: 'repo', path: repo }], 'INSTRUCTIONS', { command, home });
		assert.deepStrictEqual(message, { summary: 'feat: add two', description: 'Two is needed.' });
		const prompt = readFileSync(join(base, 'stdin'), 'utf8');
		assert.ok(prompt.startsWith('INSTRUCTIONS'), prompt);
		assert.match(prompt, /\+two/);
		assert.ok(existsSync(join(home, '.opencode', 'opencode.json')));
	});
});

/** Waits until a file exists, for a process that writes it when it starts. */
async function waitForFile(path: string): Promise<void> {
	await waitUntil(() => existsSync(path) && readFileSync(path, 'utf8').trim() !== '', `${path} appears`);
}

async function waitUntil(condition: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			assert.fail(`Timed out: ${message}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const isRunning = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

suite('core: review comment hunks', function () {
	this.timeout(60_000);

	const patch = [
		'diff --git a/a.txt b/a.txt',
		'--- a/a.txt',
		'+++ b/a.txt',
		'@@ -1,4 +1,4 @@',
		' one',
		'-two',
		'-three',
		'+TWO',
		'+THREE',
		' four',
		'@@ -10,2 +10,3 @@ section',
		' ten',
		'+added',
		' eleven',
		'\\ No newline at end of file',
		'',
	].join('\n');
	const hunks = parseHunks(patch);
	const noLine = () => undefined;

	test('parseHunks numbers the lines of both sides', () => {
		assert.deepStrictEqual(
			hunks.map((hunk) => hunk.map((line) => `${line.marker}${line.old ?? '·'}/${line.new ?? '·'}`)),
			[
				[' 1/1', '-2/·', '-3/·', '+·/2', '+·/3', ' 4/4'],
				[' 10/10', '+·/11', ' 11/12'],
			],
		);
	});

	test('hunkSpans gives the lines of each hunk on one side', () => {
		assert.deepStrictEqual(hunkSpans(hunks, 'new'), [{ start: 1, end: 4 }, { start: 10, end: 12 }]);
		assert.deepStrictEqual(hunkSpans(hunks, 'old'), [{ start: 1, end: 4 }, { start: 10, end: 11 }]);
		assert.deepStrictEqual(hunkSpans(addedFileHunks('a\nb\n'), 'old'), []);
	});

	test('excerpt quotes the lines a changed line replaces', () => {
		assert.strictEqual(excerpt(hunks, 'new', { start: 3, end: 3 }, noLine), '-two\n-three\n+THREE');
		assert.strictEqual(excerpt(hunks, 'old', { start: 2, end: 2 }, noLine), '-two\n+TWO\n+THREE');
		assert.strictEqual(excerpt(hunks, 'new', { start: 4, end: 4 }, noLine), ' four');
	});

	test('excerpt takes the lines between hunks from the document', () => {
		const lineAt = (line: number) => `line ${line}`;
		assert.strictEqual(excerpt(hunks, 'new', { start: 4, end: 11 }, lineAt), [' four', ' line 5', ' line 6', ' line 7', ' line 8', ' line 9', ' ten', '+added'].join('\n'));
	});

	test('excerpt is cut at 200 lines', () => {
		const long = addedFileHunks(Array.from({ length: 300 }, (_, index) => `line ${index}`).join('\n'));
		const lines = excerpt(long, 'new', { start: 1, end: 300 }, noLine).split('\n');
		assert.deepStrictEqual([lines.length, lines.at(-1)], [201, '…']);
	});

	test('parseHunks drops the carriage return of CRLF lines', () => {
		const crlf = parseHunks('@@ -1 +1,2 @@\r\n-one\r\n+uno\r\n+dos\r\n');
		assert.deepStrictEqual(crlf.flat().map((line) => line.text), ['one', 'uno', 'dos']);
		assert.deepStrictEqual(addedFileHunks('a\r\nb\r\n').flat().map((line) => line.text), ['a', 'b']);
	});

	test('a hunk of 300 000 lines gives its span and a short excerpt', () => {
		const huge = addedFileHunks('a\n'.repeat(300_000));
		assert.deepStrictEqual(hunkSpans(huge, 'new'), [{ start: 1, end: 300_000 }]);
		assert.strictEqual(excerpt(huge, 'new', { start: 1, end: 300_000 }, noLine).split('\n').length, 201);
	});

	test('readLayerDiff reads the staged, unstaged and untracked diffs of a file', async () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-hunks-')));
		try {
			run(base, 'init', '-q', '-b', 'main');
			write(join(base, 'a.txt'), 'one\ntwo\n');
			write(join(base, 'old.txt'), 'kept\n');
			commitAll(base, 'first');
			write(join(base, 'a.txt'), 'one\nstaged\n');
			run(base, 'add', 'a.txt');
			write(join(base, 'a.txt'), 'one\nstaged\nunstaged\n');
			run(base, 'mv', 'old.txt', 'new.txt');
			write(join(base, 'new file.txt'), 'x\ny\n');
			const changes = (await collectChanges([{ name: 'repo', path: base }]))[0];
			const lines = async (path: string, layer: Layer) => (await readLayerDiff(base, fileOf(changes, path), layer)).hunks.flat().map((line) => `${line.marker}${line.text}`);
			assert.deepStrictEqual(await lines('a.txt', 'staged'), [' one', '-two', '+staged']);
			assert.deepStrictEqual(await lines('a.txt', 'unstaged'), [' one', ' staged', '+unstaged']);
			assert.deepStrictEqual(await lines('new file.txt', 'unstaged'), ['+x', '+y']);
			assert.deepStrictEqual(await lines('new.txt', 'staged'), []);

			// A path is a file name, not a pattern that matches other changed files.
			write(join(base, 'a*.txt'), 'star\n');
			write(join(base, 'abc.txt'), 'abc\n');
			run(base, 'add', 'a*.txt', 'abc.txt');
			const starred = (await collectChanges([{ name: 'repo', path: base }]))[0];
			assert.deepStrictEqual((await readLayerDiff(base, fileOf(starred, 'a*.txt'), 'staged')).hunks.flat().map((line) => line.text), ['star']);

			// Git diffs the target path of a link, while an editor shows the linked file.
			symlinkSync('a.txt', join(base, 'link.txt'));
			const linked = (await collectChanges([{ name: 'repo', path: base }]))[0];
			assert.deepStrictEqual((await readLayerDiff(base, fileOf(linked, 'link.txt'), 'unstaged')).hunks, []);

			// A new version of a binary file has no hunks but another snapshot.
			write(join(base, 'image.bin'), 'a\0one');
			run(base, 'add', 'image.bin');
			const snapshotOf = async () => {
				const binary = fileOf((await collectChanges([{ name: 'repo', path: base }]))[0], 'image.bin');
				return readLayerDiff(base, binary, 'staged');
			};
			const first = await snapshotOf();
			write(join(base, 'image.bin'), 'a\0two');
			run(base, 'add', 'image.bin');
			const second = await snapshotOf();
			assert.deepStrictEqual([first.hunks, second.hunks], [[], []]);
			assert.notStrictEqual(first.snapshot, second.snapshot);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
