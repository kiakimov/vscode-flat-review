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
	return execGit(cwd, args).then(({ code, stdout, stderr }) => ({ code, stdout: stdout.toString('utf8'), stderr }));
}

/** Like `runGit`, but keeps the output as bytes, so the reader decides the encoding of file content. */
export function runGitBytes(cwd: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return execGit(cwd, args);
}

/** Runs Git and keeps its output as bytes; a failing command resolves with its exit code. */
function execGit(cwd: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolve) => {
		const child = execFile(
			gitBinary,
			['-c', 'core.quotepath=false', '-C', cwd, ...args],
			{ maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } },
			(error, stdout, stderr) => {
				const err = stderr.toString('utf8');
				if (!error) {
					resolve({ code: 0, stdout, stderr: err });
					return;
				}
				const exitCode = typeof error.code === 'number' ? error.code : -1;
				resolve({ code: exitCode, stdout: stdout ?? Buffer.alloc(0), stderr: err || error.message });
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
