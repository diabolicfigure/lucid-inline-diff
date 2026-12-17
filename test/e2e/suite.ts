// End-to-end checks inside a real VS Code, started by test/e2e/run.mjs.
// They drive the extension the way Claude Code does (HTTP hooks around a file write)
// and look at what the editor ends up showing and what ends up on disk.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { TestApi } from '../../src/extension';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await ok()) {
			return;
		}
		await sleep(50);
	}
	throw new Error(`timed out waiting for: ${what}`);
}

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i) + '\n').join('');

export async function run(): Promise<void> {
	const ext = vscode.extensions.getExtension('caspian1000-dev.lucid-inline-diff');
	assert.ok(ext, 'extension found');
	const api = (await ext.activate()) as TestApi;
	const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
	const file = (name: string) => path.join(root, name);
	const active = () => vscode.window.activeTextEditor;

	const hook = async (event: string, p: string) => {
		const res = await fetch(api.hookUrl(), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ hook_event_name: event, tool_name: 'Edit', cwd: root, tool_input: { file_path: p } }),
		});
		assert.equal(res.status, 200);
	};
	/** One edit the way Claude Code makes it. */
	const agentEdit = async (p: string, text: string) => {
		await hook('PreToolUse', p);
		await fs.writeFile(p, text);
		await hook('PostToolUse', p);
		await api.store.idle();
	};
	const pending = (p: string) => api.store.get(vscode.Uri.file(p));

	const results: string[] = [];
	let failed = 0;
	const check = async (name: string, body: () => Promise<void>) => {
		try {
			await body();
			results.push(`  ok   ${name}`);
		} catch (err) {
			failed++;
			results.push(`  FAIL ${name}\n       ${err instanceof Error ? err.message : String(err)}`);
		}
	};

	await vscode.commands.executeCommand('workbench.action.closeAllEditors');

	const a = file('a.ts');
	const b = file('b.ts');
	await fs.writeFile(a, 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
	await fs.writeFile(b, 'x\ny\n');

	const report = (mode: string) => {
		console.log(`\nLucid Inline Diff end-to-end (${mode}), VS Code ${vscode.version}\n${results.join('\n')}\n`);
		if (failed > 0) {
			throw new Error(`${failed} end-to-end check(s) failed`);
		}
	};

	if (process.env.LUCID_E2E_NO_API) {
		// VS Code started without --enable-proposed-api: the inset function exists but throws
		// when called. A development host allows the API anyway, so act the refusal out here.
		Object.defineProperty(vscode.window, 'createWebviewTextEditorInset', {
			configurable: true,
			value: () => { throw new Error("Extension CANNOT use API proposal: editorInsets"); },
		});
		await check('without the API, a change is still painted, with markers instead of blocks', async () => {
			await agentEdit(a, 'ONE\ntwo\nthree\nfour\nfive\nseven\n');
			await until('a.ts in front', () => active()?.document.uri.fsPath === a);
			const editor = active()!;
			await until('decorations painted', () => api.view.stats(editor).painted);
			assert.equal(api.view.stats(editor).blocks, 0);
		});
		await check('without the API, Keep and Undo still work', async () => {
			const uri = vscode.Uri.file(a);
			await vscode.commands.executeCommand('lucidInlineDiff.keepHunk', uri.toString(), pending(a)!.hunks[0].newStart);
			await api.store.idle();
			assert.equal(pending(a)?.hunks.length, 1);
			await vscode.commands.executeCommand('lucidInlineDiff.undoFile', uri);
			await api.store.idle();
			assert.equal(await fs.readFile(a, 'utf8'), 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n');
		});
		report('proposed API off');
		return;
	}

	await check('review blocks are available (proposed API on)', async () => {
		assert.equal(typeof (vscode.window as any).createWebviewTextEditorInset, 'function');
	});

	await check('with no file open, the first edited file opens', async () => {
		await agentEdit(a, 'ONE\ntwo\nthree\nfour\nfive\nSIX\nseven\n');
		await until('a.ts in front', () => active()?.document.uri.fsPath === a);
	});

	await check('each change gets a review block that loads', async () => {
		const editor = active()!;
		await until('2 ready blocks', () => {
			const s = api.view.stats(editor);
			return s.blocks === 2 && s.ready === 2;
		});
	});

	await check('a file edited while another is open is not opened', async () => {
		await agentEdit(b, 'x\nY\n');
		await sleep(800);
		assert.equal(active()?.document.uri.fsPath, a);
		const tabs = vscode.window.tabGroups.all.flatMap(g => g.tabs);
		assert.ok(!tabs.some(t => (t.input as { uri?: vscode.Uri })?.uri?.fsPath === b), 'b.ts has no tab');
		assert.ok(pending(b), 'b.ts is still pending review');
	});

	await check('changed files carry a badge with their change count', async () => {
		const d = api.badges.provideFileDecoration(vscode.Uri.file(a));
		assert.equal(d?.badge, '2');
		assert.equal(api.badges.provideFileDecoration(vscode.Uri.file(b))?.badge, '1');
	});

	await check('Keep one change, Undo File the rest: the kept change stays (open editor)', async () => {
		const f = pending(a)!;
		await vscode.commands.executeCommand('lucidInlineDiff.keepHunk', vscode.Uri.file(a).toString(), f.hunks[0].newStart);
		await vscode.commands.executeCommand('lucidInlineDiff.undoFile', vscode.Uri.file(a));
		await api.store.idle();
		assert.equal(await fs.readFile(a, 'utf8'), 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n');
		assert.equal(pending(a), undefined);
		assert.equal(active()?.document.isDirty, false, 'saved');
		assert.equal(active()?.document.getText(), 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n');
	});

	await check('Keep and Undo do not move the caret', async () => {
		const c = file('c.ts');
		await fs.writeFile(c, lines(40, i => `line ${i}`));
		const editor = await vscode.window.showTextDocument(vscode.Uri.file(c));
		await agentEdit(c, lines(40, i => (i === 5 || i === 30 ? `LINE ${i}` : `line ${i}`)));
		await until('2 changes', () => pending(c)?.hunks.length === 2);
		// As a user would: the agent's text is on screen before they act on it.
		await until('editor shows the edit', () => editor.document.getText() === pending(c)?.current);
		editor.selection = new vscode.Selection(20, 3, 20, 3);
		await vscode.commands.executeCommand('lucidInlineDiff.keepHunk', vscode.Uri.file(c).toString(), 5);
		await vscode.commands.executeCommand('lucidInlineDiff.undoHunk', vscode.Uri.file(c).toString(), 30);
		await api.store.idle();
		assert.deepEqual([editor.selection.active.line, editor.selection.active.character], [20, 3]);
		assert.equal(await fs.readFile(c, 'utf8'), lines(40, i => (i === 5 ? 'LINE 5' : `line ${i}`)));
	});

	await check('a long change gets Keep / Undo at its bottom once its top scrolls away', async () => {
		const d = file('d.ts');
		await fs.writeFile(d, lines(300, i => `const v${i} = ${i};`));
		const editor = await vscode.window.showTextDocument(vscode.Uri.file(d));
		await agentEdit(d, lines(300, i => (i >= 100 && i < 140 ? `const v${i} = ${i} * 2; // changed` : `const v${i} = ${i};`)));
		await until('1 change', () => pending(d)?.hunks.length === 1);
		await until('block ready', () => api.view.stats(editor).ready === 1);

		editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
		await sleep(400);
		assert.equal(api.view.stats(editor).bottoms, 0, 'top of the file: no bottom bar');

		editor.revealRange(new vscode.Range(125, 0, 125, 0), vscode.TextEditorRevealType.AtTop);
		await until('bottom bar shown', () => api.view.stats(editor).bottoms === 1, 4000);

		// The top bar back on screen: never both at once.
		editor.revealRange(new vscode.Range(99, 0, 99, 0), vscode.TextEditorRevealType.AtTop);
		await until('bottom bar gone with the top bar in view', () => api.view.stats(editor).bottoms === 0, 4000);

		editor.revealRange(new vscode.Range(125, 0, 125, 0), vscode.TextEditorRevealType.AtTop);
		await until('bottom bar shown again', () => api.view.stats(editor).bottoms === 1, 4000);
		editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
		await until('bottom bar gone again', () => api.view.stats(editor).bottoms === 0, 4000);
	});

	await check('Undo in a CRLF file restores it byte for byte', async () => {
		const e = file('e.ts');
		await fs.writeFile(e, 'a\r\nb\r\nc\r\n');
		await vscode.window.showTextDocument(vscode.Uri.file(e));
		await agentEdit(e, 'a\r\nB\r\nc\r\n');
		await until('1 change', () => pending(e)?.hunks.length === 1);
		await vscode.commands.executeCommand('lucidInlineDiff.undoHunk', vscode.Uri.file(e).toString(), 1);
		await api.store.idle();
		assert.equal(await fs.readFile(e, 'utf8'), 'a\r\nb\r\nc\r\n');
	});

	await check('Undo of lines added after a last line without a newline', async () => {
		const g = file('g.ts');
		await fs.writeFile(g, 'a\nb');
		await vscode.window.showTextDocument(vscode.Uri.file(g));
		await agentEdit(g, 'a\nb\nc\nd');
		await until('1 change', () => pending(g)?.hunks.length === 1);
		const h = pending(g)!.hunks[0];
		await vscode.commands.executeCommand('lucidInlineDiff.undoHunk', vscode.Uri.file(g).toString(), h.newStart);
		await api.store.idle();
		const text = await fs.readFile(g, 'utf8');
		assert.ok(text === 'a\nb' || text === 'a\nb\n', `got ${JSON.stringify(text)}`);
	});

	await check('Undo of lines deleted at the end of a file without a newline', async () => {
		const k = file('k.ts');
		await fs.writeFile(k, 'a\nb\nc');
		await vscode.window.showTextDocument(vscode.Uri.file(k));
		await agentEdit(k, 'a');
		await until('1 change', () => pending(k)?.hunks.length === 1);
		await vscode.commands.executeCommand('lucidInlineDiff.undoHunk', vscode.Uri.file(k).toString(), pending(k)!.hunks[0].newStart);
		await api.store.idle();
		assert.equal(await fs.readFile(k, 'utf8'), 'a\nb\nc');
	});

	await check('an agent editing 100 files: all tracked, nothing opened, Keep / Undo right in each', async () => {
		const N = 100;
		const dir = file('many');
		await fs.mkdir(dir, { recursive: true });
		const ps = Array.from({ length: N }, (_, i) => path.join(dir, `m${i}.ts`));
		const before = (i: number) => lines(60, j => `export const f${i}_${j} = ${j};`);
		const after = (i: number) => lines(60, j => (j === 3 || j === 40 ? `export const f${i}_${j} = ${j} + 1;` : `export const f${i}_${j} = ${j};`));
		await Promise.all(ps.map((p, i) => fs.writeFile(p, before(i))));
		const openBefore = vscode.window.tabGroups.all.flatMap(g => g.tabs).length;
		const activeBefore = active()?.document.uri.fsPath;
		const t0 = Date.now();
		// The first 30 the way parallel tool calls arrive (all hooks at once), the rest one after another.
		await Promise.all(ps.slice(0, 30).map(async (p, i) => {
			await hook('PreToolUse', p);
			await fs.writeFile(p, after(i));
			await hook('PostToolUse', p);
		}));
		for (let i = 30; i < N; i++) {
			await hook('PreToolUse', ps[i]);
			await fs.writeFile(ps[i], after(i));
			await hook('PostToolUse', ps[i]);
		}
		await api.store.idle();
		const took = Date.now() - t0;
		for (const p of ps) {
			assert.equal(pending(p)?.hunks.length, 2, `${path.basename(p)} has 2 changes`);
		}
		assert.equal(vscode.window.tabGroups.all.flatMap(g => g.tabs).length, openBefore, 'no tab opened');
		assert.equal(active()?.document.uri.fsPath, activeBefore, 'focus stays where it was');
		assert.equal(api.badges.provideFileDecoration(vscode.Uri.file(ps[57]))?.badge, '2');

		// One file open and reviewed change by change, the others file by file.
		const editor = await vscode.window.showTextDocument(vscode.Uri.file(ps[0]));
		await until('2 ready blocks', () => api.view.stats(editor).ready === 2);
		await vscode.commands.executeCommand('lucidInlineDiff.undoHunk', vscode.Uri.file(ps[0]).toString(), 40);
		await vscode.commands.executeCommand('lucidInlineDiff.keepHunk', vscode.Uri.file(ps[0]).toString(), 3);
		for (let i = 1; i < 50; i++) {
			await vscode.commands.executeCommand('lucidInlineDiff.undoFile', vscode.Uri.file(ps[i]));
		}
		await api.store.idle();
		for (let i = 50; i < N; i++) {
			await api.store.keepFile(vscode.Uri.file(ps[i]));
		}
		await api.store.idle();
		assert.equal(await fs.readFile(ps[0], 'utf8'), lines(60, j => (j === 3 ? `export const f0_${j} = ${j} + 1;` : `export const f0_${j} = ${j};`)));
		for (let i = 1; i < N; i++) {
			assert.equal(pending(ps[i]), undefined, `${path.basename(ps[i])} resolved`);
			assert.equal(await fs.readFile(ps[i], 'utf8'), i < 50 ? before(i) : after(i), `${path.basename(ps[i])} on disk`);
		}
		results.push(`       (100 files tracked in ${took} ms)`);
	});

	await check('Undo never overwrites a newer write it has not seen (file not open)', async () => {
		const q = file('q.ts');
		await fs.writeFile(q, 'a\nb\nc\n');
		await agentEdit(q, 'a\nB\nc\n');
		const h = pending(q)!.hunks[0];
		// The agent writes again; Undo is clicked before the extension has read that write.
		await fs.writeFile(q, 'a\nB\nc\nd\n');
		await api.store.undo(vscode.Uri.file(q), h).catch(() => undefined);
		await api.store.idle();
		assert.equal(await fs.readFile(q, 'utf8'), 'a\nB\nc\nd\n', 'the newer write is still there');
		await until('the newer write is shown for review', () => pending(q)?.current === 'a\nB\nc\nd\n');
	});

	await check('an edit that cannot be shown (binary) still lands in the file', async () => {
		const bin = file('data.bin');
		await fs.writeFile(bin, 'plain text\n');
		const bytes = Buffer.from([0x50, 0x4b, 0x00, 0x01, 0xff, 0x00]);
		await hook('PreToolUse', bin);
		await fs.writeFile(bin, bytes);
		await hook('PostToolUse', bin);
		await api.store.idle();
		assert.equal(pending(bin), undefined, 'not offered for review');
		assert.deepEqual(await fs.readFile(bin), bytes, 'the agent\'s bytes are in the file, untouched');
	});

	await check('Undo File brings back a file whose folder the agent deleted', async () => {
		const dir = file('gone');
		const g = path.join(dir, 'x.ts');
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(g, 'keep me\n');
		await hook('PreToolUse', g);
		await fs.rm(dir, { recursive: true });
		await hook('PostToolUse', g);
		await api.store.idle();
		await until('deletion pending', () => pending(g)?.deleted === true);
		await vscode.commands.executeCommand('lucidInlineDiff.undoFile', vscode.Uri.file(g));
		await api.store.idle();
		assert.equal(await fs.readFile(g, 'utf8'), 'keep me\n');
		assert.equal(pending(g), undefined);
	});

	await check('a broken or unknown hook call never fails the agent', async () => {
		const bad = await fetch(api.hookUrl(), { method: 'POST', body: '{not json' });
		assert.equal(bad.status, 400);
		const outside = await fetch(api.hookUrl(), {
			method: 'POST',
			body: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: '/', tool_input: { file_path: '/etc/hosts' } }),
		});
		assert.equal(outside.status, 200);
		assert.equal(pending('/etc/hosts'), undefined, 'outside the workspace: not tracked');
	});

	await check('a new file is deleted by Undo File', async () => {
		const n = file('new.ts');
		await agentEdit(n, 'export const x = 1;\n');
		assert.ok(pending(n)?.existed === false);
		await vscode.commands.executeCommand('lucidInlineDiff.undoFile', vscode.Uri.file(n));
		await api.store.idle();
		await assert.rejects(fs.stat(n));
	});

	report('proposed API on');
}
