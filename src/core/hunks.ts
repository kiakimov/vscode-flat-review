import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { GitError, runGitBytes } from './git';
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

/** The diff of one layer of a file: its hunks, and a snapshot that changes whenever the diff changes. */
export interface LayerDiff {
	/** Hunks with lines to comment on; a binary file, a conflict, a submodule or a link has none. */
	hunks: Hunk[];
	/**
	 * A hash of the diff as Git prints it with full object names, or of the new file itself. It also changes for a
	 * change without hunks, such as a new version of a binary file or another submodule commit. Comments keep only the
	 * hash, not a copy of the diff.
	 */
	snapshot: string;
}

const hashOf = (content: string | Uint8Array): string => createHash('sha1').update(content).digest('hex');

/** Turns the bytes of a file or of its diff into text, in the encoding the editor uses for the file. */
export type Decode = (bytes: Uint8Array) => PromiseLike<string>;

const decodeUtf8: Decode = (bytes) => Promise.resolve(Buffer.from(bytes).toString('utf8'));

/**
 * Reads the diff of one layer of a file. The patch and a new file are decoded as the editor decodes the file, so a
 * quote of a file in another encoding than UTF-8 shows the text the reviewer saw.
 */
export async function readLayerDiff(repoPath: string, file: ChangedFile, layer: Layer, decode: Decode = decodeUtf8): Promise<LayerDiff> {
	const change = layer === 'staged' ? file.staged : file.unstaged;
	if (!change) {
		return { hunks: [], snapshot: '' };
	}
	const path = join(repoPath, file.path);
	if (layer === 'unstaged') {
		const stat = await lstat(path).catch(() => undefined);
		// Git diffs the target path of a link, while an editor shows the file the link points to.
		if (stat?.isSymbolicLink()) {
			return { hunks: [], snapshot: hashOf(`link ${await readlink(path)}`) };
		}
		if (file.untracked) {
			if (change.binary || !stat) {
				return { hunks: [], snapshot: hashOf(`file ${stat?.size} ${stat?.mtimeMs}`) };
			}
			const bytes = await readFile(path);
			return { hunks: addedFileHunks(await decode(bytes)), snapshot: hashOf(bytes) };
		}
	}
	const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '-U3'];
	const args =
		layer === 'staged'
			? ['diff', '--cached', '-M', ...flags, '--', ...(change.oldPath ? [change.oldPath, file.path] : [file.path])]
			: ['diff', ...flags, '--', file.path];
	// A path such as `a*.txt` is a file name, not a pattern that also matches other files.
	const result = await runGitBytes(repoPath, ['--literal-pathspecs', ...args]);
	if (result.code !== 0) {
		throw new GitError(result.stderr.trim() || `git diff exited with ${result.code}`);
	}
	// Only a diff with lines to comment on is decoded; the snapshot is of the bytes Git printed.
	const lineDiff = !change.binary && !file.conflicted && !file.submodule;
	return { hunks: lineDiff ? parseHunks(await decode(result.stdout)) : [], snapshot: hashOf(result.stdout) };
}
