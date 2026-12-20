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

export interface GitContext {
	cwd: string;
	env?: Record<string, string>;
}

export function runGitIn(context: GitContext, args: string[], input?: string): Promise<GitResult> {
	return new Promise((resolve) => {
		const child = execFile(
			gitBinary,
			['-c', 'core.quotepath=false', '-C', context.cwd, ...args],
			{ maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...context.env } },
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
		child.stdin?.end(input);
	});
}

export async function gitIn(context: GitContext, ...args: string[]): Promise<string> {
	const result = await runGitIn(context, args);
	if (result.code !== 0) {
		throw new GitError(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
	}
	return result.stdout;
}

export async function gitOptionalIn(context: GitContext, ...args: string[]): Promise<string> {
	const result = await runGitIn(context, args);
	return result.code === 0 ? result.stdout : '';
}

export const runGit = (cwd: string, args: string[]): Promise<GitResult> => runGitIn({ cwd }, args);
export const git = (cwd: string, ...args: string[]): Promise<string> => gitIn({ cwd }, ...args);
export const gitOptional = (cwd: string, ...args: string[]): Promise<string> => gitOptionalIn({ cwd }, ...args);
