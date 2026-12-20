import { execFile } from 'node:child_process';

const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

let gitBinary = 'git';

export function setGitBinary(path: string | undefined): void {
	gitBinary = path || 'git';
}

export class GitError extends Error {}

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs Git in a folder; a failing command resolves with its exit code instead of rejecting. */
export function runGit(cwd: string, args: string[]): Promise<GitResult> {
	return new Promise((resolve) => {
		const child = execFile(
			gitBinary,
			['-c', 'core.quotepath=false', '-C', cwd, ...args],
			{ maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } },
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ code: 0, stdout, stderr });
					return;
				}
				const exitCode = typeof error.code === 'number' ? error.code : -1;
				resolve({ code: exitCode, stdout: stdout ?? '', stderr: stderr || error.message });
			},
		);
		// Git reads standard input for some arguments, such as a file named `-`; an open pipe would make it wait forever.
		child.stdin?.on('error', () => undefined);
		child.stdin?.end();
	});
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
	const result = await runGit(cwd, args);
	if (result.code !== 0) {
		throw new GitError(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
	}
	return result.stdout;
}

export async function gitOptional(cwd: string, ...args: string[]): Promise<string> {
	const result = await runGit(cwd, args);
	return result.code === 0 ? result.stdout : '';
}
