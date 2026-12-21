import { execFile, spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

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
	return runGitBytes(cwd, args).then(({ code, stdout, stderr }) => ({ code, stdout: stdout.toString('utf8'), stderr }));
}

/**
 * Runs Git and keeps its output as bytes, so the reader decides the encoding of file content. A failing command
 * resolves with its exit code; Git that cannot start or an output over the limit gives the code -1.
 */
export function runGitBytes(cwd: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolve) => {
		const child = execFile(
			gitBinary,
			['-c', 'core.quotepath=false', '-C', cwd, ...args],
			{ maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer', env: gitEnv() },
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

/**
 * Runs Git and keeps at most `maxBytes` of its output. Git is stopped as soon as its output reaches the limit, so a
 * large output is never held in memory; `truncated` says that the output was cut.
 */
export function runGitLimited(cwd: string, args: string[], maxBytes: number): Promise<GitResult & { truncated: boolean }> {
	return new Promise((resolve) => {
		const child = spawn(gitBinary, ['-c', 'core.quotepath=false', '-C', cwd, ...args], { env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let size = 0;
		let truncated = false;
		child.stdout.on('data', (chunk: Buffer) => {
			if (truncated) {
				return;
			}
			if (size + chunk.length > maxBytes) {
				stdout.push(chunk.subarray(0, maxBytes - size));
				truncated = true;
				child.kill();
				return;
			}
			stdout.push(chunk);
			size += chunk.length;
		});
		child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
		child.on('error', (error) => resolve({ code: -1, stdout: '', stderr: error.message, truncated: false }));
		child.on('close', (code) =>
			resolve({ code: truncated ? 0 : (code ?? -1), stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), truncated }),
		);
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
