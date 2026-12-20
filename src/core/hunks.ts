import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from './git';
import { ChangedFile, Layer } from './types';

/** Side of a diff: `old` is HEAD or the index, `new` is the index or the working tree. */
export type DiffSide = 'old' | 'new';

/** One line of a hunk with its numbers on the sides it is on. */
export interface HunkLine {
	marker: ' ' | '+' | '-';
	text: string;
	old?: number;
	new?: number;
}

/** The lines of one hunk of a unified diff. */
export type Hunk = HunkLine[];

/** A 1-based inclusive range of lines on one side. */
export interface LineSpan {
	start: number;
	end: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** The longest excerpt a review comment quotes; the agent can read the rest of the file itself. */
const MAX_EXCERPT_LINES = 200;
const MAX_EXCERPT_CHARS = 16_000;

/** Parses the hunks of a unified diff of one file; a combined diff of a conflict has no hunks this reads. */
export function parseHunks(patch: string): Hunk[] {
	const hunks: Hunk[] = [];
	let hunk: Hunk | undefined;
	let old = 0;
	let next = 0;
	for (const line of patch.split('\n')) {
		const header = HUNK_HEADER.exec(line);
		if (header) {
			hunk = [];
			hunks.push(hunk);
			old = Number(header[1]);
			next = Number(header[2]);
			continue;
		}
		const marker = line[0];
		if (!hunk || (marker !== ' ' && marker !== '+' && marker !== '-')) {
			// A file header or `\ No newline at end of file` ends nothing and adds no line.
			if (line.startsWith('diff ')) {
				hunk = undefined;
			}
			continue;
		}
		const text = line.slice(1);
		if (marker === ' ') {
			hunk.push({ marker, text, old: old++, new: next++ });
		} else if (marker === '-') {
			hunk.push({ marker, text, old: old++ });
		} else {
			hunk.push({ marker, text, new: next++ });
		}
	}
	return hunks.filter((lines) => lines.length > 0);
}

/** The whole text of a new file as one hunk of added lines. */
export function addedFileHunks(text: string): Hunk[] {
	const lines = text.split('\n');
	if (lines.at(-1) === '') {
		lines.pop();
	}
	return lines.length > 0 ? [lines.map((line, index) => ({ marker: '+', text: line, new: index + 1 }))] : [];
}

/** The lines of each hunk on one side, where a review comment can be made. */
export function hunkSpans(hunks: Hunk[], side: DiffSide): LineSpan[] {
	return hunks.flatMap((hunk) => {
		const numbers = hunk.flatMap((line) => (line[side] === undefined ? [] : [line[side]]));
		return numbers.length > 0 ? [{ start: Math.min(...numbers), end: Math.max(...numbers) }] : [];
	});
}

/**
 * The diff lines a comment on `span` quotes, with `+`, `-` or space markers. Lines on the other side that replace a
 * quoted line are quoted too, so a comment on a changed line shows the change. Lines outside the hunks come from
 * `lineAt` as unchanged lines.
 */
export function excerpt(hunks: Hunk[], side: DiffSide, span: LineSpan, lineAt: (line: number) => string | undefined): string {
	const other = side === 'new' ? '-' : '+';
	const quoted: string[] = [];
	const done = new Set<Hunk>();
	for (let number = span.start; number <= span.end; number++) {
		const hunk = hunks.find((candidate) => candidate.some((line) => line[side] === number));
		if (!hunk) {
			const text = lineAt(number);
			if (text !== undefined) {
				quoted.push(` ${text}`);
			}
			continue;
		}
		if (done.has(hunk)) {
			continue;
		}
		done.add(hunk);
		const inSpan = (line: HunkLine) => line[side] !== undefined && line[side] >= span.start && line[side] <= span.end;
		// A block is a run of changed lines; its lines on the other side are what the quoted lines replace.
		const blockOf: number[] = [];
		hunk.forEach((line, index) => blockOf.push(line.marker === ' ' ? -1 : index > 0 && blockOf[index - 1] >= 0 ? blockOf[index - 1] : index));
		const quotedBlocks = new Set(hunk.flatMap((line, index) => (inSpan(line) && blockOf[index] >= 0 ? [blockOf[index]] : [])));
		const lines = hunk.filter((line, index) => inSpan(line) || (line.marker === other && quotedBlocks.has(blockOf[index])));
		quoted.push(...lines.map((line) => `${line.marker}${line.text}`));
	}
	return truncate(quoted);
}

function truncate(lines: string[]): string {
	const kept: string[] = [];
	let chars = 0;
	for (const line of lines) {
		if (kept.length === MAX_EXCERPT_LINES || chars + line.length > MAX_EXCERPT_CHARS) {
			kept.push('…');
			break;
		}
		kept.push(line);
		chars += line.length + 1;
	}
	return kept.join('\n');
}

/** Reads the hunks of one layer of a file; a binary file, a conflict or a submodule has none. */
export async function readHunks(repoPath: string, file: ChangedFile, layer: Layer): Promise<Hunk[]> {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change || change.binary || file.conflicted || file.submodule) {
		return [];
	}
	if (layer === 'unstaged' && file.untracked) {
		return addedFileHunks(await readFile(join(repoPath, file.path), 'utf8'));
	}
	const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '-U3'];
	const args =
		layer === 'staged'
			? ['diff', '--cached', '-M', ...flags, '--', ...(change.oldPath ? [change.oldPath, file.path] : [file.path])]
			: ['diff', ...flags, '--', file.path];
	return parseHunks(await git(repoPath, ...args));
}
