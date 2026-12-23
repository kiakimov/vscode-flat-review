import * as assert from 'assert';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { FlatReviewApi } from '../extension';
import type { ReviewComment } from '../extension/comments';
import { diffSides, layerSides } from '../extension/content';
import type { AddReviewCommentsResult, ReviewCommentInput, ReviewCommentsChange, ReviewCommentSink } from '../extension/opencode';
import { run, write } from './gitFixture';
import { activateExtension, fileNode, waitFor } from './helpers';

const superproject = process.env.FLAT_REVIEW_TEST_SUPERPROJECT!;

/** Stands in for OpenCode: records what Flat Review asks and answers as the test says. */
class FakeOpenCode implements ReviewCommentSink {
	readonly added: ReviewCommentInput[] = [];
	readonly removed: string[] = [];
	rejectWith: string | undefined;
	installed = true;
	/** While set, OpenCode answers only after it settles, as when its chat view is still loading. */
	hold: Promise<void> | undefined;
	readonly changes = new vscode.EventEmitter<ReviewCommentsChange>();
	readonly onDidChange = this.changes.event;

	available(): boolean {
		return this.installed;
	}

	async add(items: ReviewCommentInput[]): Promise<AddReviewCommentsResult> {
		this.added.push(...items);
		const reason = this.rejectWith;
		await this.hold;
		return reason ? { accepted: [], rejected: items.map(({ id }) => ({ id, reason })) } : { accepted: items.map(({ id }) => id), rejected: [] };
	}

	async remove(ids: string[]): Promise<void> {
		this.removed.push(...ids);
	}
}

suite('review comments', function () {
	this.timeout(60_000);
	let api: FlatReviewApi;
	let opencode: FakeOpenCode;

	const fileRef = (path: string) => {
		const ref = api.model.find(superproject, path);
		assert.ok(ref, `${path} is not listed`);
		return ref;
	};
	const workingUri = (path: string) => vscode.Uri.file(join(superproject, path));
	const rangesOf = async (uri: vscode.Uri) => {
		const { ranges = [] } = await api.comments.commentingRanges(await vscode.workspace.openTextDocument(uri));
		return ranges.map((range) => [range.start.line + 1, range.end.line + 1]);
	};
	/** Comments the lines as the comment box of a new thread does; OpenCode may still be answering. */
	const start = async (uri: vscode.Uri, startLine: number, endLine: number, text: string) => {
		const thread = api.comments.controller.createCommentThread(uri, new vscode.Range(startLine - 1, 0, endLine - 1, 0), []);
		let settled = false;
		const adding = Promise.resolve(vscode.commands.executeCommand('flatReview.addComment', { thread, text })).finally(() => (settled = true));
		await waitFor(() => settled || api.comments.all().some((candidate) => candidate.thread === thread), 'the comment is made or refused');
		return { thread, adding, made: api.comments.all().find((candidate) => candidate.thread === thread) };
	};
	const comment = async (uri: vscode.Uri, startLine: number, endLine: number, text: string): Promise<ReviewComment> => {
		const { adding, made } = await start(uri, startLine, endLine, text);
		await adding;
		assert.ok(made, 'no comment was made');
		return made;
	};
	/** Lets the test decide when OpenCode answers. */
	const holdOpenCode = () => {
		let release!: () => void;
		opencode.hold = new Promise((resolve) => (release = resolve));
		return () => {
			opencode.hold = undefined;
			release();
		};
	};

	let ask: FlatReviewApi['comments']['ask'];

	suiteSetup(async () => {
		api = await activateExtension();
		ask = api.comments.ask;
	});

	setup(() => {
		opencode = new FakeOpenCode();
		api.comments.useSink(opencode);
	});

	teardown(async () => {
		api.comments.ask = ask;
		opencode.hold = undefined;
		for (const made of api.comments.all()) {
			await vscode.commands.executeCommand('flatReview.deleteComment', made);
		}
		await api.comments.idle();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('offers comments on the hunks of each side of a diff', async () => {
		const partial = fileRef('partial.txt').file;
		const staged = diffSides(superproject, partial, 'staged');
		const unstaged = diffSides(superproject, partial, 'unstaged');
		assert.deepStrictEqual(await rangesOf(workingUri('app.txt')), [[1, 3]]);
		assert.deepStrictEqual(await rangesOf(staged.original), [[1, 3]]);
		assert.deepStrictEqual(await rangesOf(staged.modified), [[1, 3]]);
		assert.deepStrictEqual(await rangesOf(unstaged.original), [[1, 3]]);
		assert.deepStrictEqual(await rangesOf(workingUri('notes/日本語 file.txt')), [[1, 2]]);
		assert.deepStrictEqual(await rangesOf(diffSides(superproject, fileRef('remove.txt').file, 'staged').original), [[1, 1]]);
		// The empty side of a deleted file takes only comments on the whole file; a file without changes takes none.
		assert.deepStrictEqual(await rangesOf(diffSides(superproject, fileRef('remove.txt').file, 'staged').modified), []);
		assert.deepStrictEqual(await rangesOf(workingUri('.gitmodules')), []);
	});

	test('offers no comments without OpenCode', async () => {
		opencode.installed = false;
		assert.deepStrictEqual(await rangesOf(workingUri('app.txt')), []);
	});

	test('tells the diff and side of the index from the layer that shows it', () => {
		const partial = fileRef('partial.txt').file;
		const targetOf = (uri: vscode.Uri) => {
			const target = api.comments.target(uri);
			return target && [target.layer, target.side];
		};
		assert.deepStrictEqual(targetOf(diffSides(superproject, partial, 'staged').original), ['staged', 'old']);
		assert.deepStrictEqual(targetOf(diffSides(superproject, partial, 'staged').modified), ['staged', 'new']);
		assert.deepStrictEqual(targetOf(diffSides(superproject, partial, 'unstaged').original), ['unstaged', 'old']);
		assert.deepStrictEqual(targetOf(workingUri('partial.txt')), ['unstaged', 'new']);
		assert.deepStrictEqual(targetOf(diffSides(superproject, fileRef('new-name.txt').file, 'staged').original), ['staged', 'old']);
	});

	test('puts a comment with its diff lines in the chat draft without sending it', async () => {
		const made = await comment(workingUri('app.txt'), 2, 2, 'Why a new line?');
		assert.deepStrictEqual(opencode.added, [
			{
				id: made.input.id,
				repository: superproject,
				path: join(superproject, 'app.txt'),
				relativePath: 'app.txt',
				side: 'new',
				source: 'unstaged',
				lineRanges: [{ startLine: 2, endLine: 2 }],
				excerpt: '-beta\n+beta changed',
				comment: 'Why a new line?',
			},
		]);
		assert.strictEqual(made.label, 'In chat draft');
		assert.strictEqual(made.thread.canReply, false);
	});

	test('quotes the old side of a staged change', async () => {
		const partial = fileRef('partial.txt').file;
		await comment(diffSides(superproject, partial, 'staged').original, 2, 2, 'Old text');
		assert.deepStrictEqual([opencode.added[0].source, opencode.added[0].side, opencode.added[0].excerpt], ['staged', 'old', '-two\n+two staged']);
	});

	test('replaces the comment in the chat draft after an edit', async () => {
		const made = await comment(workingUri('app.txt'), 3, 3, 'First');
		await vscode.commands.executeCommand('flatReview.editComment', made);
		assert.strictEqual(made.mode, vscode.CommentMode.Editing);
		made.body = 'Second';
		await vscode.commands.executeCommand('flatReview.saveComment', made);
		assert.deepStrictEqual(opencode.added.map(({ id, comment: text }) => [id, text]), [
			[made.input.id, 'First'],
			[made.input.id, 'Second'],
		]);
		assert.strictEqual(made.mode, vscode.CommentMode.Preview);

		await vscode.commands.executeCommand('flatReview.editComment', made);
		made.body = 'Dropped';
		await vscode.commands.executeCommand('flatReview.cancelEditComment', made);
		assert.strictEqual(made.body, 'Second');
		assert.strictEqual(opencode.added.length, 2);
	});

	test('keeps a rejected comment to try again, and deletes it without asking OpenCode', async () => {
		opencode.rejectWith = 'Too large.';
		const made = await comment(workingUri('app.txt'), 2, 2, 'Rejected');
		assert.strictEqual(made.label, 'Not in chat');
		opencode.rejectWith = undefined;
		await vscode.commands.executeCommand('flatReview.saveComment', made);
		assert.strictEqual(made.label, 'In chat draft');

		opencode.rejectWith = 'Too large.';
		const other = await comment(workingUri('app.txt'), 3, 3, 'Never in chat');
		await vscode.commands.executeCommand('flatReview.deleteComment', other);
		assert.deepStrictEqual(opencode.removed, []);
		assert.deepStrictEqual(api.comments.all(), [made]);
	});

	test('deletes a comment from the chat draft too', async () => {
		const made = await comment(workingUri('app.txt'), 2, 2, 'Delete me');
		await vscode.commands.executeCommand('flatReview.deleteComment', made);
		assert.deepStrictEqual(opencode.removed, [made.input.id]);
		assert.deepStrictEqual(api.comments.all(), []);
	});

	test('a comment leaves the diff when OpenCode sends or drops it', async () => {
		const sent = await comment(workingUri('app.txt'), 2, 2, 'Sent');
		const dropped = await comment(workingUri('app.txt'), 3, 3, 'Dropped');
		const kept = await comment(workingUri('notes/日本語 file.txt'), 1, 1, 'Kept');
		opencode.changes.fire({ ids: [sent.input.id, 'flat-review:unknown'], state: 'sent' });
		opencode.changes.fire({ ids: [dropped.input.id], state: 'removed' });
		assert.deepStrictEqual(api.comments.all(), [kept]);
		assert.deepStrictEqual(opencode.removed, []);
	});

	test('a comment leaves the diff when its diff is gone, and stays in the chat draft', async () => {
		await comment(workingUri('app.txt'), 2, 2, 'Outdated');
		try {
			run(superproject, 'add', 'app.txt');
			await api.model.refresh();
			assert.deepStrictEqual(api.comments.all(), []);
			assert.deepStrictEqual(opencode.removed, []);
		} finally {
			run(superproject, 'reset', '-q', '--', 'app.txt');
			await api.model.refresh();
		}
	});

	test('removes a comment deleted while OpenCode was adding it once OpenCode answers', async () => {
		const release = holdOpenCode();
		const { adding, made } = await start(workingUri('app.txt'), 2, 2, 'Deleted early');
		assert.ok(made);
		const deleting = Promise.resolve(vscode.commands.executeCommand('flatReview.deleteComment', made));
		assert.deepStrictEqual(opencode.removed, []);
		release();
		await Promise.all([adding, deleting]);
		assert.deepStrictEqual(opencode.removed, [made.input.id]);
		assert.deepStrictEqual(api.comments.all(), []);
	});

	test('sends the saved versions of a comment in order', async () => {
		const release = holdOpenCode();
		const { adding, made } = await start(workingUri('app.txt'), 2, 2, 'First');
		assert.ok(made);
		made.body = 'Second';
		const saving = Promise.resolve(vscode.commands.executeCommand('flatReview.saveComment', made));
		release();
		await Promise.all([adding, saving]);
		assert.deepStrictEqual(opencode.added.map(({ comment: text }) => text), ['First', 'Second']);
		assert.deepStrictEqual([made.accepted, made.label], ['Second', 'In chat draft']);
	});

	test('says that the chat draft keeps the previous version when OpenCode rejects an edit', async () => {
		const made = await comment(workingUri('app.txt'), 2, 2, 'Short');
		opencode.rejectWith = 'The review comment is larger than 64 KB.';
		made.body = 'Too long';
		await vscode.commands.executeCommand('flatReview.saveComment', made);
		assert.deepStrictEqual([made.accepted, made.label], ['Short', 'Previous version in chat draft']);
	});

	test('a comment leaves the diff when its diff changes, and stays in the chat draft', async () => {
		const appPath = join(superproject, 'app.txt');
		const made = await comment(workingUri('app.txt'), 2, 2, 'Old diff');
		const kept = await comment(workingUri('notes/日本語 file.txt'), 1, 1, 'Other file');
		try {
			write(appPath, 'alpha\nbeta changed\ngamma\ndelta\n');
			await api.model.refresh();
			await waitFor(() => !api.comments.all().includes(made), 'the outdated comment leaves');
			assert.deepStrictEqual(api.comments.all(), [kept]);
			assert.deepStrictEqual(opencode.removed, []);
		} finally {
			write(appPath, 'alpha\nbeta changed\ngamma\n');
			await api.model.refresh();
		}
	});

	test('refuses lines outside of the change', async () => {
		const { adding, made } = await start(workingUri('notes/日本語 file.txt'), 2, 5, 'Past the end');
		await adding;
		assert.strictEqual(made, undefined);
		assert.deepStrictEqual(opencode.added, []);
	});

	test('finds the HEAD side of a rename when a new file has the old path', async () => {
		const oldPath = join(superproject, 'old-name.txt');
		write(oldPath, 'a new file\n');
		try {
			await api.model.refresh();
			const target = api.comments.target(diffSides(superproject, fileRef('new-name.txt').file, 'staged').original);
			assert.deepStrictEqual(target && [target.ref.file.path, target.layer, target.side], ['new-name.txt', 'staged', 'old']);
		} finally {
			run(superproject, 'clean', '-q', '-f', '--', 'old-name.txt');
			await api.model.refresh();
		}
	});

	test('leaves out the line where a selection of whole lines ends, except the last line of a hunk', async () => {
		const linesOf = async (end: number) => {
			const thread = api.comments.controller.createCommentThread(workingUri('app.txt'), new vscode.Range(0, 0, end, 0), []);
			await vscode.commands.executeCommand('flatReview.addComment', { thread, text: 'Lines' });
			return opencode.added.at(-1)?.lineRanges;
		};
		assert.deepStrictEqual(await linesOf(1), [{ startLine: 1, endLine: 1 }]);
		// VS Code clips a selection past the hunk to the start of its last line.
		assert.deepStrictEqual(await linesOf(2), [{ startLine: 1, endLine: 3 }]);
	});

	test('comments on the whole file, also on the empty side of a deleted file', async () => {
		const removed = diffSides(superproject, fileRef('remove.txt').file, 'staged').modified;
		const document = await vscode.workspace.openTextDocument(removed);
		assert.deepStrictEqual(await api.comments.commentingRanges(document), { enableFileComments: true, ranges: [] });
		const thread = api.comments.controller.createCommentThread(removed, new vscode.Range(0, 0, 0, 0), []);
		thread.range = undefined;
		await vscode.commands.executeCommand('flatReview.addComment', { thread, text: 'Why delete it?' });
		const [input] = opencode.added;
		assert.deepStrictEqual([input.source, input.side, input.lineRanges, input.excerpt, input.relativePath], ['staged', 'old', [], '', 'remove.txt']);
		assert.strictEqual(api.comments.all()[0]?.thread.label, 'Staged change, whole file');
	});

	test('shows a binary revision as binary rather than as text, so it takes only comments on the whole file', async () => {
		const binary = join(superproject, 'image.bin');
		write(binary, 'a\0b\n');
		run(superproject, 'add', 'image.bin');
		try {
			await api.model.refresh();
			const index = diffSides(superproject, fileRef('image.bin').file, 'staged').modified;
			await assert.rejects(Promise.resolve(vscode.workspace.openTextDocument(index)), /binary/);
		} finally {
			run(superproject, 'rm', '-q', '-f', 'image.bin');
			await api.model.refresh();
		}
	});


	test('Comment on File on the part of a partially staged file that deletes it is on the side its block shows', async () => {
		const name = 'staged-then-deleted.txt';
		write(join(superproject, name), 'one\n');
		run(superproject, 'add', name);
		rmSync(join(superproject, name));
		try {
			await api.model.refresh();
			api.comments.ask = { layer: async () => 'unstaged', text: async () => 'Why deleted?' };
			await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', name));
			const made = api.comments.all().find((candidate) => candidate.input.comment === 'Why deleted?');
			// The unstaged block of a deleted file has no right side: the thread is on its left one.
			const { original } = layerSides(superproject, fileRef(name).file, 'unstaged', true);
			assert.strictEqual(made?.thread.uri.toString(), original?.toString());
		} finally {
			run(superproject, 'rm', '-q', '--cached', '-f', name);
			await api.model.refresh();
		}
	});

	test('Comment on File asks for the text and the part, and needs no editor', async () => {
		api.comments.ask = { layer: async () => 'staged', text: async () => 'File comment' };
		await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'remove.txt'));
		await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'partial.txt'));
		assert.deepStrictEqual(
			opencode.added.map((input) => [input.relativePath, input.source, input.side, input.lineRanges]),
			[
				['remove.txt', 'staged', 'old', []],
				['partial.txt', 'staged', 'new', []],
			],
		);
		assert.strictEqual(vscode.window.tabGroups.all.flatMap((group) => group.tabs).length, 0);

		api.comments.ask = { layer: async () => 'unstaged', text: async () => undefined };
		await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'app.txt'));
		opencode.installed = false;
		api.comments.ask = { layer: async () => 'unstaged', text: async () => 'Without OpenCode' };
		await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'app.txt'));
		assert.strictEqual(opencode.added.length, 2);
		assert.strictEqual(api.comments.all().length, 2);
	});

	test('a comment on a binary file leaves the diff when a new version is staged', async () => {
		const binary = join(superproject, 'image.bin');
		write(binary, 'a\0one');
		run(superproject, 'add', 'image.bin');
		try {
			await api.model.refresh();
			api.comments.ask = { layer: async () => 'staged', text: async () => 'Old image' };
			await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'image.bin'));
			assert.strictEqual(api.comments.all().length, 1);
			write(binary, 'a\0two');
			run(superproject, 'add', 'image.bin');
			await api.model.refresh();
			await waitFor(() => api.comments.all().length === 0, 'the comment on the old version leaves');
			assert.deepStrictEqual(opencode.removed, []);
		} finally {
			run(superproject, 'rm', '-q', '-f', 'image.bin');
			await api.model.refresh();
		}
	});

	test('comments on a new commit of a submodule, keeps the comment over a refresh, and drops it after another commit', async () => {
		const library = join(superproject, 'libs', 'library');
		const head = run(library, 'rev-parse', 'HEAD').trim();
		run(library, 'commit', '-q', '--allow-empty', '-m', 'library: moved');
		try {
			await api.model.refresh();
			api.comments.ask = { layer: async () => 'unstaged', text: async () => 'Why this commit?' };
			await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'libs/library'));
			assert.deepStrictEqual(
				opencode.added.map((input) => [input.relativePath, input.source, input.side, input.lineRanges]),
				[['libs/library', 'unstaged', 'new', []]],
			);
			await api.model.refresh();
			await api.comments.idle();
			assert.strictEqual(api.comments.all().length, 1);

			run(library, 'commit', '-q', '--allow-empty', '-m', 'library: moved again');
			await api.model.refresh();
			await api.comments.idle();
			assert.strictEqual(api.comments.all().length, 0);
		} finally {
			run(library, 'reset', '-q', '--soft', head);
			await api.model.refresh();
		}
	});

	test('reads the diff of the file as it is when the comment is confirmed', async () => {
		const path = join(superproject, 'fresh.txt');
		write(path, 'a\nb\nc\nd\ne\nf\ng\nh\n');
		try {
			await api.model.refresh();
			api.comments.ask = {
				layer: async () => 'unstaged',
				text: async () => {
					// The file is staged and changed while the comment box is open.
					run(superproject, 'add', 'fresh.txt');
					write(path, 'a\nb\nc\nd\ne\nf\ng\nh\ni\n');
					await api.model.refresh();
					return 'Staged meanwhile';
				},
			};
			await vscode.commands.executeCommand('flatReview.commentOnFile', fileNode(api, 'superproject', 'fresh.txt'));
			assert.strictEqual(opencode.added.length, 1);
			assert.deepStrictEqual(await rangesOf(workingUri('fresh.txt')), [[6, 9]]);
		} finally {
			run(superproject, 'rm', '-q', '-f', '--cached', 'fresh.txt');
			rmSync(path, { force: true });
			await api.model.refresh();
		}
	});

	test('quotes a file in another encoding than UTF-8 as the editor shows it', async () => {
		const cyrillic = join(superproject, 'cp1251.txt');
		const files = vscode.workspace.getConfiguration('files');
		await files.update('encoding', 'windows1251', vscode.ConfigurationTarget.Workspace);
		// "привет" and "пока" in Windows-1251.
		writeFileSync(cyrillic, Uint8Array.from([0xef, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]));
		run(superproject, 'add', 'cp1251.txt');
		writeFileSync(cyrillic, Uint8Array.from([0xef, 0xee, 0xea, 0xe0, 0x0a]));
		try {
			await api.model.refresh();
			await comment(workingUri('cp1251.txt'), 1, 1, 'Cyrillic');
			assert.strictEqual(opencode.added[0].excerpt, '-привет\n+пока');
		} finally {
			run(superproject, 'rm', '-q', '-f', 'cp1251.txt');
			await files.update('encoding', undefined, vscode.ConfigurationTarget.Workspace);
			await api.model.refresh();
		}
	});
});
