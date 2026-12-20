import { lstat, readFile } from 'node:fs/promises';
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
	// Lines of a CRLF file keep no `\r`: the quote marks every line, and a `\r` would end up inside the marks.
	for (const line of patch.split(/\r?\n/)) {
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
	const lines = text.split(/\r?\n/);
	if (lines.at(-1) === '') {
		lines.pop();
	}
	return lines.length > 0 ? [lines.map((line, index) => ({ marker: '+', text: line, new: index + 1 }))] : [];
}

/** The first and last line of a hunk on one side; the numbers of a side grow along the hunk. */
function sideSpan(hunk: Hunk, side: DiffSide): LineSpan | undefined {
	const first = hunk.find((line) => line[side] !== undefined)?.[side];
	let last: number | undefined;
	for (let index = hunk.length - 1; last === undefined && index >= 0; index--) {
		last = hunk[index][side];
	}
	return first === undefined || last === undefined ? undefined : { start: first, end: last };
}

/** The lines of each hunk on one side, where a review comment can be made. */
export function hunkSpans(hunks: Hunk[], side: DiffSide): LineSpan[] {
	return hunks.flatMap((hunk) => sideSpan(hunk, side) ?? []);
}

/**
 * The diff lines a comment on `span` quotes, with `+`, `-` or space markers, cut at a limit. Lines on the other side
 * that replace a quoted line are quoted too, so a comment on a changed line shows the change. Lines outside the hunks
 * come from `lineAt` as unchanged lines.
 */
export function excerpt(hunks: Hunk[], side: DiffSide, span: LineSpan, lineAt: (line: number) => string | undefined): string {
	const quote = new Quote();
	const spans = hunks.map((hunk) => sideSpan(hunk, side));
	let next = 0;
	for (let number = span.start; number <= span.end && !quote.full; ) {
		while (next < hunks.length && (spans[next] === undefined || spans[next]!.end < number)) {
			next++;
		}
		const hunkSpan = spans[next];
		if (!hunkSpan || number < hunkSpan.start) {
			const text = lineAt(number);
			if (text === undefined) {
				break;
			}
			quote.add(' ', text);
			number++;
			continue;
		}
		quoteHunk(quote, hunks[next], side, span);
		number = hunkSpan.end + 1;
	}
	return quote.text();
}

/** Quotes the lines of a hunk in the span, and the lines of the other side in the same change blocks. */
function quoteHunk(quote: Quote, hunk: Hunk, side: DiffSide, span: LineSpan): void {
	const other = side === 'new' ? '-' : '+';
	const inSpan = (line: HunkLine) => line[side] !== undefined && line[side] >= span.start && line[side] <= span.end;
	// A block is a run of changed lines; it is quoted when one of its lines on this side is in the span.
	for (let start = 0; start < hunk.length && !quote.full; ) {
		let end = start + 1;
		if (hunk[start].marker !== ' ') {
			while (end < hunk.length && hunk[end].marker !== ' ') {
				end++;
			}
		}
		const block = hunk.slice(start, end);
		const quoted = block.some(inSpan);
		for (const line of block) {
			if (inSpan(line) || (quoted && line.marker === other)) {
				quote.add(line.marker, line.text);
			}
		}
		start = end;
	}
}

/** Collects quoted lines up to the longest excerpt a review comment carries. */
class Quote {
	private readonly lines: string[] = [];
	private chars = 0;
	full = false;

	add(marker: string, text: string): void {
		const line = `${marker}${text}`;
		if (this.full || this.lines.length === MAX_EXCERPT_LINES || this.chars + line.length > MAX_EXCERPT_CHARS) {
			this.full = true;
			return;
		}
		this.lines.push(line);
		this.chars += line.length + 1;
	}

	text(): string {
		return [...this.lines, ...(this.full ? ['…'] : [])].join('\n');
	}
}

/** Reads the hunks of one layer of a file; a binary file, a conflict or a submodule has none. */
export async function readHunks(repoPath: string, file: ChangedFile, layer: Layer): Promise<Hunk[]> {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change || change.binary || file.conflicted || file.submodule) {
		return [];
	}
	if (layer === 'unstaged') {
		// Git diffs the target path of a link, while an editor shows the file the link points to.
		const stat = await lstat(join(repoPath, file.path)).catch(() => undefined);
		if (stat?.isSymbolicLink()) {
			return [];
		}
		if (file.untracked) {
			return addedFileHunks(await readFile(join(repoPath, file.path), 'utf8'));
		}
	}
	const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '-U3'];
	const args =
		layer === 'staged'
			? ['diff', '--cached', '-M', ...flags, '--', ...(change.oldPath ? [change.oldPath, file.path] : [file.path])]
			: ['diff', ...flags, '--', file.path];
	// A path such as `a*.txt` is a file name, not a pattern that also matches other files.
	return parseHunks(await git(repoPath, '--literal-pathspecs', ...args));
}
