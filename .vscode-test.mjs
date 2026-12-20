import { defineConfig } from '@vscode/test-cli';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { createFixture, write } = require('./out/test/gitFixture.js');

const fixture = createFixture();
write(join(fixture.superproject, '.vscode', 'settings.json'), JSON.stringify({
	'flatReview.excludes': ['.vscode'],
}));

export default defineConfig({
	files: 'out/test/**/*.test.js',
	workspaceFolder: fixture.superproject,
	launchArgs: ['--disable-workspace-trust', '--disable-extensions'],
	env: {
		FLAT_REVIEW_TEST_SUPERPROJECT: fixture.superproject,
	},
	mocha: { timeout: 60_000 },
});
