import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const IDENTITY = ['-c', 'user.name=Flat Review Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main'];

export function run(cwd: string, ...args: string[]): string {
	return execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

export function commitAll(cwd: string, message: string): void {
	run(cwd, 'add', '-A');
	run(cwd, 'commit', '-q', '-m', message);
}

function createRepository(path: string, files: Record<string, string>, message: string): void {
	mkdirSync(path, { recursive: true });
	run(path, 'init', '-q', '-b', 'main');
	for (const [name, content] of Object.entries(files)) {
		write(join(path, name), content);
	}
	commitAll(path, message);
}

// Real paths, because Git reports the superproject of a submodule by its real path (macOS /var is a link).
/** A superproject with a submodule, staged, unstaged, partial, renamed and untracked changes, and a linked worktree. */
export interface Fixture {
	base: string;
	superproject: string;
	library: string;
	worktree: string;
}

export function createFixture(): Fixture {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-')));
	const upstream = join(base, 'library-upstream');
	createRepository(upstream, { 'lib.txt': 'one\ntwo\n' }, 'library: first');

	const superproject = join(base, 'superproject');
	createRepository(superproject, {
		'app.txt': 'alpha\nbeta\n',
		'partial.txt': 'one\ntwo\nthree\n',
		'old-name.txt': 'rename me\n',
		'remove.txt': 'remove me\n',
		'tests/test_app.txt': 'test\n',
	}, 'super: first');
	run(superproject, 'submodule', 'add', '-q', upstream, 'libs/library');
	commitAll(superproject, 'super: add library');

	write(join(superproject, 'app.txt'), 'alpha\nbeta changed\ngamma\n');
	write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree\n');
	run(superproject, 'add', 'partial.txt');
	write(join(superproject, 'partial.txt'), 'one\ntwo staged\nthree unstaged\n');
	run(superproject, 'mv', 'old-name.txt', 'new-name.txt');
	run(superproject, 'rm', '-q', 'remove.txt');
	write(join(superproject, 'tests', 'test_app.txt'), 'test changed\n');
	write(join(superproject, 'notes', '日本語 file.txt'), 'untracked\nsecond\n');

	const library = join(superproject, 'libs', 'library');
	write(join(library, 'lib.txt'), 'one\ntwo\nthree\n');

	const worktree = join(base, 'library-worktree');
	run(library, 'worktree', 'add', '-q', '-b', 'wt', worktree, 'main');
	return { base, superproject, library, worktree };
}

/** A folder that is not a repository, with two repositories, a nested one and a package under node_modules. */
export interface FolderFixture {
	base: string;
	workspace: string;
	app: string;
	tools: string;
	nested: string;
}

export function createFolderFixture(): FolderFixture {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-folder-')));
	const workspace = join(base, 'workspace');
	const app = join(workspace, 'app');
	createRepository(app, { 'app.txt': 'app\n' }, 'app: first');
	write(join(app, 'app.txt'), 'app changed\n');

	const tools = join(workspace, 'tools');
	createRepository(tools, { 'tool.txt': 'tool\n' }, 'tools: first');

	const nested = join(workspace, 'notes', 'nested', 'repo3');
	createRepository(nested, { 'note.txt': 'note\n' }, 'repo3: first');
	createRepository(join(workspace, 'node_modules', 'package'), { 'index.js': '\n' }, 'package: first');
	return { base, workspace, app, tools, nested };
}

/** One repository without submodules: a modified, a staged, a partially staged and an untracked file. */
export interface SingleRepoFixture {
	base: string;
	repo: string;
}

export function createSingleRepoFixture(): SingleRepoFixture {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'flat-review-single-')));
	const repo = join(base, 'service');
	createRepository(repo, { 'modified.txt': 'one\n', 'staged.txt': 'one\n', 'partial.txt': 'one\ntwo\n' }, 'service: first');
	write(join(repo, 'modified.txt'), 'one\nchanged\n');
	write(join(repo, 'staged.txt'), 'one\nstaged\n');
	run(repo, 'add', 'staged.txt');
	write(join(repo, 'partial.txt'), 'one\ntwo staged\n');
	run(repo, 'add', 'partial.txt');
	write(join(repo, 'partial.txt'), 'one\ntwo staged\nthree unstaged\n');
	write(join(repo, 'src', 'new.txt'), 'new\n');
	return { base, repo };
}
