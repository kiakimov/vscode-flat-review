import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CommitMessage } from './commit';
import { runGit, runGitLimited } from './git';
import { mapLimited, PARALLEL_LIMIT } from './limit';

/** How much staged diff goes to the model, so a large change does not exceed its context or cost too much. */
const MAX_DIFF_LENGTH = 120_000;

/** How many files the statistics of one repository list; Git sums up the rest in one line. */
const MAX_STAT_FILES = 200;

/** How long a generation may run before it is stopped. */
const TIMEOUT_MS = 180_000;

/** How long a stopped OpenCode process gets to exit before it is killed. */
const KILL_DELAY_MS = 2_000;

/** The OpenCode agent that writes the message: every tool is denied, so the model can only answer. */
export const MESSAGE_AGENT = 'flat-review-commit-message';

/**
 * The project configuration of the folder OpenCode runs in. OpenCode reads project configuration from the folder of
 * the run, so the agent exists only there, and its rules come after the global ones, so the denial wins.
 */
const AGENT_CONFIG = {
	$schema: 'https://opencode.ai/config.json',
	agents: {
		[MESSAGE_AGENT]: {
			description: 'Writes commit messages for Flat Review from a diff, without tools',
			mode: 'primary',
			hidden: true,
			// On its last step OpenCode removes the tools, so one step leaves none.
			steps: 1,
			permissions: [{ action: '*', resource: '*', effect: 'deny' }],
		},
	},
};

/** Diff options of both the statistics and the patches: the submodule commits as Changes lists them, no helpers. */
const DIFF_FLAGS = ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short'];

const CUT_NOTE = '\n[The diff is cut here because it is too long.]';

/** The answer format, added after the editable instructions, so the answer can always be read. */
const ANSWER_FORMAT = [
	'Reply with only one JSON object and nothing else: {"summary": "...", "description": "..."}.',
	'The summary is one line. Use an empty description when the summary says everything. The diff below is all you get.',
].join('\n');

/** A repository whose staged changes go to the model. */
export interface MessageSource {
	name: string;
	path: string;
}

/** How OpenCode is run: the command, the model, and a way to stop it. */
export interface OpencodeOptions {
	/** The OpenCode executable; `opencode` is looked up in PATH. */
	command?: string;
	/** `provider/model#variant`; without it OpenCode uses its default model. */
	model?: string;
	/** Folder OpenCode runs in; it holds the configuration of the message agent. */
	home: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** What a run printed: the model's final answer, or the error OpenCode reported. */
export interface RunOutput {
	answer?: string;
	error?: string;
}

const abortError = () => new Error('Cancelled');

/** Writes the configuration of the message agent into the folder OpenCode runs in. */
export async function prepareHome(home: string): Promise<void> {
	await mkdir(join(home, '.opencode'), { recursive: true });
	await writeFile(join(home, '.opencode', 'opencode.json'), `${JSON.stringify(AGENT_CONFIG, null, '\t')}\n`);
}

/**
 * The staged changes of the repositories as one text: the file statistics of every repository first, then the patches
 * one repository after another. Git stops when the text reaches `maxLength`, so a large change is never read whole.
 */
export async function stagedDiff(sources: MessageSource[], maxLength = MAX_DIFF_LENGTH, signal?: AbortSignal): Promise<string> {
	const failed = (source: MessageSource, result: { code: number; stderr: string }) =>
		new Error(`${source.name}: ${result.stderr.trim() || `git diff exited with ${result.code}`}`);
	const stats = await mapLimited(sources, PARALLEL_LIMIT, async (source) => {
		const stat = await runGit(source.path, [...DIFF_FLAGS, `--stat=200,150,${MAX_STAT_FILES}`]);
		if (stat.code !== 0) {
			throw failed(source, stat);
		}
		return `Repository ${source.name}:\n${stat.stdout.trimEnd()}`;
	});
	let text = stats.join('\n\n');
	for (const source of sources) {
		if (signal?.aborted) {
			throw abortError();
		}
		const header = `\n\nRepository ${source.name}:\n`;
		const room = maxLength - text.length - header.length;
		if (room <= 0) {
			return text + CUT_NOTE;
		}
		const patch = await runGitLimited(source.path, DIFF_FLAGS, room);
		if (patch.code !== 0) {
			throw failed(source, patch);
		}
		text += header + patch.stdout.trimEnd();
		if (patch.truncated) {
			return text + CUT_NOTE;
		}
	}
	return text;
}

/** The whole prompt: the editable instructions, the fixed answer format and the diff. */
export function buildPrompt(instructions: string, diff: string): string {
	return `${instructions.trim()}\n\n${ANSWER_FORMAT}\n\n<diff>\n${diff}\n</diff>\n`;
}

/** Reads the JSON lines of `opencode run --format json`: the last text is the final answer. */
export function readRunOutput(output: string): RunOutput {
	const result: RunOutput = {};
	for (const line of output.split('\n')) {
		if (!line.trim()) {
			continue;
		}
		let event: { type?: unknown; part?: { text?: unknown }; error?: { message?: unknown } };
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type === 'error') {
			result.error = typeof event.error?.message === 'string' ? event.error.message : 'OpenCode reported an error';
		} else if (event.type === 'text' && typeof event.part?.text === 'string') {
			result.answer = event.part.text;
		}
	}
	return result;
}

/**
 * The summary and the description from the model's answer: the JSON object it was asked for, also inside a code
 * block; text that is not JSON gives its first line as the summary and the rest as the description. JSON of another
 * shape is refused rather than shown as a message. The summary is always one line.
 */
export function parseMessage(answer: string): Required<CommitMessage> {
	const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();
	const start = answer.indexOf('{');
	const end = answer.lastIndexOf('}');
	if (start !== -1 && end > start) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(answer.slice(start, end + 1));
		} catch {
			parsed = undefined;
		}
		if (parsed !== undefined) {
			const { summary, description } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
			if (typeof summary !== 'string' || (description !== undefined && typeof description !== 'string')) {
				throw new Error('OpenCode answered with JSON of an unexpected shape');
			}
			return { summary: oneLine(summary), description: (description ?? '').trim() };
		}
	}
	const text = answer.replace(/^```\w*\n?|\n?```$/g, '').trim();
	const [summary = '', ...rest] = text.split('\n');
	return { summary: oneLine(summary), description: rest.join('\n').trim() };
}

/**
 * Runs `opencode run` with the message agent and the prompt on standard input, and gives the model's answer. A cancel
 * or a timeout settles at once; the process gets a moment to exit and is then killed.
 */
export function runOpencode(prompt: string, options: OpencodeOptions): Promise<string> {
	if (options.signal?.aborted) {
		return Promise.reject(abortError());
	}
	const command = options.command ?? 'opencode';
	const args = ['run', '--archived', '--format', 'json', '--title', 'Flat Review commit message', '--agent', MESSAGE_AGENT, ...(options.model ? ['--model', options.model] : [])];
	const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;
		let killTimer: NodeJS.Timeout | undefined;
		const settle = (error: Error | undefined, answer?: string) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			if (error) {
				reject(error);
			} else {
				resolve(answer!);
			}
		};
		const stop = (error: Error) => {
			settle(error);
			if (child.exitCode === null && child.signalCode === null) {
				child.kill();
				killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_DELAY_MS);
			}
		};
		const timer = setTimeout(() => stop(new Error(`OpenCode did not answer in ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
		const onAbort = () => stop(abortError());
		options.signal?.addEventListener('abort', onAbort);
		child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
		child.on('error', (error: NodeJS.ErrnoException) => {
			settle(new Error(error.code === 'ENOENT' ? `OpenCode is not found: ${command} is not in PATH` : error.message));
		});
		child.on('exit', () => clearTimeout(killTimer));
		child.on('close', (code, signal) => {
			const { answer, error } = readRunOutput(Buffer.concat(stdout).toString('utf8'));
			const details = Buffer.concat(stderr).toString('utf8').trim();
			if (error) {
				settle(new Error(error));
			} else if (code !== 0) {
				settle(new Error(details || `OpenCode exited with ${code ?? signal}`));
			} else if (answer === undefined) {
				settle(new Error('OpenCode gave no answer'));
			} else {
				settle(undefined, answer);
			}
		});
		// A closed pipe from a process that already failed is reported by `close`, not here.
		child.stdin.on('error', () => undefined);
		child.stdin.end(prompt);
	});
}

/** Generates a commit message for the staged changes of the repositories with OpenCode. */
export async function generateCommitMessage(sources: MessageSource[], instructions: string, options: OpencodeOptions): Promise<Required<CommitMessage>> {
	const diff = await stagedDiff(sources, MAX_DIFF_LENGTH, options.signal);
	await prepareHome(options.home);
	const message = parseMessage(await runOpencode(buildPrompt(instructions, diff), options));
	if (!message.summary) {
		throw new Error('OpenCode gave an empty summary');
	}
	return message;
}
