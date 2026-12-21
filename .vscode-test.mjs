import { defineConfig } from '@vscode/test-cli';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { createFixture, createFolderFixture, createSingleRepoFixture, write } = require('./out/test/gitFixture.js');

// Each run opens its own fixture, because the tests stage and edit files.
const superproject = createFixture();
const folder = createFolderFixture();
const single = createSingleRepoFixture();
// The fixtures live in the temporary folder; remove them when the test run ends, also after a failure.
process.on('exit', () => {
	for (const fixture of [superproject, folder, single]) {
		rmSync(fixture.base, { recursive: true, force: true });
	}
});
// Tests write workspace settings into .vscode; Git ignores the folder, so it is never listed.
write(join(superproject.superproject, '.git', 'info', 'exclude'), '.vscode/\n');
write(join(superproject.superproject, '.vscode', 'settings.json'), '{}');

const shared = {
	launchArgs: ['--disable-workspace-trust', '--disable-extensions'],
	mocha: { timeout: 60_000 },
};

export default defineConfig([
	{
		...shared,
		label: 'superproject',
		files: ['out/test/core.test.js', 'out/test/extension.test.js', 'out/test/comments.test.js'],
		workspaceFolder: superproject.superproject,
		env: { FLAT_REVIEW_TEST_SUPERPROJECT: superproject.superproject },
	},
	{
		...shared,
		label: 'folder',
		files: 'out/test/folder.test.js',
		workspaceFolder: folder.workspace,
		env: { FLAT_REVIEW_TEST_WORKSPACE: folder.workspace },
	},
	{
		...shared,
		label: 'single',
		files: 'out/test/singleRepo.test.js',
		workspaceFolder: single.repo,
		env: { FLAT_REVIEW_TEST_REPO: single.repo },
	},
]);
