import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { MemoryMemento, Uri } from 'vscode';
import { agentWrite, makeStore, tempDir } from './helpers';

const uri = (p: string) => Uri.file(p) as any;

test('an agent edit shows as hunks labelled with the agent', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\nb\nc\n');
	const store = makeStore();
	await agentWrite(store, file, 'a\nB\nc\nd\n');
	const f = store.get(uri(file))!;
	assert.equal(f.hunks.length, 2);
	assert.deepEqual(f.labels, [['Claude Code'], ['Claude Code']]);
	assert.deepEqual([...store.sourceSummary()], [['Claude Code', 2]]);
});

test('a kept change survives Undo File; only the rest goes back', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'one\ntwo\nthree\nfour\nfive\n');
	const store = makeStore();
	await agentWrite(store, file, 'ONE\ntwo\nthree\nfour\nFIVE\nsix\n');
	const f = store.get(uri(file))!;
	assert.equal(f.hunks.length, 2);

	await store.keep(uri(file), f.hunks[0]); // keep ONE
	await store.idle();
	await store.undoFile(uri(file)); // undo the rest
	await store.idle();

	assert.equal(await fs.readFile(file, 'utf8'), 'ONE\ntwo\nthree\nfour\nfive\n');
	assert.equal(store.get(uri(file)), undefined, 'nothing left to review');
});

test('an undone change stays undone after Keep File', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'one\ntwo\nthree\nfour\nfive\n');
	const store = makeStore();
	await agentWrite(store, file, 'ONE\ntwo\nthree\nfour\nFIVE\n');
	const f = store.get(uri(file))!;

	await store.undo(uri(file), f.hunks[0]); // undo ONE
	await store.idle();
	await store.keepFile(uri(file)); // keep the rest
	await store.idle();

	assert.equal(await fs.readFile(file, 'utf8'), 'one\ntwo\nthree\nfour\nFIVE\n');
	assert.equal(store.get(uri(file)), undefined);
});

test('the first baseline is kept across several agent edits', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\nb\n');
	const store = makeStore();
	await agentWrite(store, file, 'a\nB\n');
	await agentWrite(store, file, 'a\nB\nC\n');
	assert.equal(store.get(uri(file))!.baseline, 'a\nb\n');
});

test('the user typing outside a pending change creates nothing to review', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, '1\n2\n3\n4\n5\n');
	const store = makeStore();
	await agentWrite(store, file, '1\nTWO\n3\n4\n5\n');
	await store.documentChanged(file, '1\nTWO\n3\n4\nfive\n', { kind: 'user' });
	const f = store.get(uri(file))!;
	assert.equal(f.hunks.length, 1);
	assert.deepEqual(f.labels, [['Claude Code']]);
});

test('the user editing inside a pending change is shown as a shared change', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, '1\n2\n3\n');
	const store = makeStore();
	await agentWrite(store, file, '1\nTWO\n3\n');
	await store.documentChanged(file, '1\nTWO!\n3\n', { kind: 'user' });
	assert.deepEqual(store.get(uri(file))!.labels, [['Claude Code', 'You']]);
});

test('changes from another tool and another agent get their own labels', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, '1\n2\n3\n4\n5\n6\n7\n');
	const store = makeStore();
	await agentWrite(store, file, '1\nTWO\n3\n4\n5\n6\n7\n');
	await fs.writeFile(file, '1\nTWO\n3\nFOUR\n5\n6\n7\n');
	await store.diskChanged(file, { kind: 'external' });
	await agentWrite(store, file, '1\nTWO\n3\nFOUR\n5\n6\nSEVEN\n', 'Codex');
	assert.deepEqual(store.get(uri(file))!.labels, [['Claude Code'], ['External'], ['Codex']]);
});

test('undo writes the old lines back and leaves a note for the agent that made them', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\nb\nc\n');
	const store = makeStore();
	await agentWrite(store, file, 'a\nB\nc\n');
	const f = store.get(uri(file))!;
	await store.undo(uri(file), f.hunks[0]);
	await store.idle();
	assert.equal(await fs.readFile(file, 'utf8'), 'a\nb\nc\n');
	assert.equal(store.get(uri(file)), undefined);
	assert.deepEqual(store.takeNotes('Codex'), []);
	const notes = store.takeNotes('Claude Code');
	assert.equal(notes.length, 1);
	assert.match(notes[0], /the user undid one of your edits and restored 1 earlier line\(s\) at line 2 \(b\)/);
	assert.deepEqual(store.takeNotes('Claude Code'), [], 'notes are given once');
});

test('keep accepts one hunk and leaves the rest', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\nb\nc\nd\n');
	const store = makeStore();
	await agentWrite(store, file, 'A\nb\nc\nD\n');
	await store.keep(uri(file), store.get(uri(file))!.hunks[0]);
	const f = store.get(uri(file))!;
	assert.equal(f.baseline, 'A\nb\nc\nd\n');
	assert.equal(f.hunks.length, 1);
	assert.equal(await fs.readFile(file, 'utf8'), 'A\nb\nc\nD\n');
});

test('undo file on a new file deletes it', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'new.ts');
	const store = makeStore();
	await agentWrite(store, file, 'hello\n', 'Claude Code');
	const f = store.get(uri(file))!;
	assert.equal(f.existed, false);
	await store.undoFile(uri(file));
	await assert.rejects(fs.stat(file));
	assert.match(store.takeNotes('Claude Code')[0], /was created by you and the user deleted it/);
});

test('a deleted file can be restored with undo file', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'gone.ts');
	await fs.writeFile(file, 'keep me\n');
	const store = makeStore();
	await agentWrite(store, file, null);
	const f = store.get(uri(file))!;
	assert.equal(f.deleted, true);
	assert.deepEqual(f.labels, [['Claude Code']]);
	await store.undoFile(uri(file));
	assert.equal(await fs.readFile(file, 'utf8'), 'keep me\n');
});

test('only line-ending changes are not shown', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'crlf.ts');
	await fs.writeFile(file, 'a\r\nb\r\n');
	const store = makeStore();
	await agentWrite(store, file, 'a\nb\n');
	assert.equal(store.get(uri(file)), undefined);
});

test('CRLF and the BOM survive an undo', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'bom.ts');
	const bom = Buffer.from([0xef, 0xbb, 0xbf]);
	await fs.writeFile(file, Buffer.concat([bom, Buffer.from('a\r\nb\r\n')]));
	const store = makeStore();
	await agentWrite(store, file, Buffer.concat([bom, Buffer.from('a\r\nB\r\n')]));
	await store.undo(uri(file), store.get(uri(file))!.hunks[0]);
	await store.idle();
	assert.deepEqual(await fs.readFile(file), Buffer.concat([bom, Buffer.from('a\r\nb\r\n')]));
});

test('binary, too-large and out-of-scope files are not tracked', async () => {
	const dir = await tempDir();
	const bin = path.join(dir, 'x.png');
	await fs.writeFile(bin, Buffer.from([0x89, 0x50, 0, 1]));
	const big = path.join(dir, 'big.txt');
	await fs.writeFile(big, 'x'.repeat(5000));
	const outside = path.join(dir, 'outside.ts');
	await fs.writeFile(outside, 'a\n');

	const store = makeStore({ maxFileSize: () => 1000, inScope: p => p !== outside });
	await agentWrite(store, bin, Buffer.from([0x89, 0x50, 0, 2]));
	await agentWrite(store, big, 'y'.repeat(5000));
	await agentWrite(store, outside, 'b\n');
	assert.deepEqual(store.list(), []);
});

test('a file that grows past the size limit stops being tracked', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'grow.txt');
	await fs.writeFile(file, 'a\n');
	const store = makeStore({ maxFileSize: () => 100 });
	await agentWrite(store, file, 'b\n');
	assert.ok(store.get(uri(file)));
	await agentWrite(store, file, 'c\n'.repeat(200));
	assert.equal(store.isTracked(uri(file)), false);
});

test('pending changes and their sources survive a reload', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, '1\n2\n3\n');
	const memento = new (MemoryMemento as any)();
	const store = makeStore({}, memento);
	await agentWrite(store, file, '1\nTWO\n3\n', 'Codex');
	await store.persist();

	const again = makeStore({}, memento);
	await again.restore(() => undefined);
	assert.deepEqual(again.get(uri(file))!.labels, [['Codex']]);
	assert.equal(again.get(uri(file))!.baseline, '1\n2\n3\n');
});

test('a change made while the editor was closed is shown as external', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, '1\n2\n3\n4\n5\n');
	const memento = new (MemoryMemento as any)();
	const store = makeStore({}, memento);
	await agentWrite(store, file, '1\nTWO\n3\n4\n5\n');
	await store.persist();
	await fs.writeFile(file, '1\nTWO\n3\n4\nFIVE\n');

	const again = makeStore({}, memento);
	await again.restore(() => undefined);
	assert.deepEqual(again.get(uri(file))!.labels, [['Claude Code'], ['External']]);
});

test('edits to the same file are applied in order', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'x\n');
	const store = makeStore();
	await store.beforeAgentEdit(file);
	await fs.writeFile(file, 'y\n');
	const jobs = [
		store.afterAgentEdit(file, 'Claude Code'),
		store.documentChanged(file, 'y\nz\n', { kind: 'user' }),
		store.documentChanged(file, 'y\nz\nw\n', { kind: 'user' }),
	];
	await Promise.all(jobs);
	await store.idle();
	assert.equal(store.get(uri(file))!.current, 'y\nz\nw\n');
});

test('an agent edit that writes nothing new leaves nothing tracked', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\n');
	const store = makeStore();
	await agentWrite(store, file, 'a\n');
	assert.equal(store.isTracked(uri(file)), false);
	await fs.writeFile(file, 'b\n');
	await store.diskChanged(file, { kind: 'external' });
	assert.deepEqual(store.list(), []);
});

test('an edit announced but never written (denied) does not make later changes reviewable', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\n');
	const store = makeStore();
	await store.beforeAgentEdit(file); // PreToolUse, then the user denies the edit
	store.endAgentTurn();              // the user's next prompt
	assert.equal(store.inAgentWindow(file), false);
	await fs.writeFile(file, 'b\n');
	await store.diskChanged(file, { kind: 'external' });
	await store.documentChanged(file, 'c\n', { kind: 'user' });
	assert.deepEqual(store.list(), []);
});

test('a fresh snapshot is taken when an earlier announced edit never came', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\n');
	const store = makeStore();
	await store.beforeAgentEdit(file);
	await fs.writeFile(file, 'user typed this\n'); // saved by the user while the edit waited
	await agentWrite(store, file, 'user typed this\nagent line\n');
	const f = store.get(uri(file))!;
	assert.equal(f.baseline, 'user typed this\n');
	assert.equal(f.hunks.length, 1);
});

test('a deleted file keeps its source across a reload', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'gone.ts');
	await fs.writeFile(file, 'x\n');
	const memento = new (MemoryMemento as any)();
	const store = makeStore({}, memento);
	await agentWrite(store, file, null);
	await store.persist();
	const again = makeStore({}, memento);
	await again.restore(() => undefined);
	assert.deepEqual(again.get(uri(file))!.labels, [['Claude Code']]);
});

test('only the real file or the deleted-file view gets drawn', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\n');
	const store = makeStore();
	await agentWrite(store, file, 'b\n');
	const view = (scheme: string) => ({ ...uri(file), scheme, fsPath: file }) as any;
	assert.ok(store.forEditor(uri(file)));
	assert.equal(store.forEditor(view('git')), undefined);
	assert.equal(store.forEditor(view('lucid-inline-diff-deleted')), undefined);
	await agentWrite(store, file, null);
	assert.equal(store.forEditor(uri(file)), undefined);
	assert.ok(store.forEditor(view('lucid-inline-diff-deleted')));
});

test('an agent edit shows while the agent is still working, before its tool call reports back', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\nb\n');
	const store = makeStore();
	await store.beforeAgentEdit(file, 'Codex');
	await fs.writeFile(file, 'a\nB\n');
	// The editor reloads the file mid-turn: that is the agent's write.
	const origin = store.agentWriting(file);
	assert.deepEqual(origin, { kind: 'agent', name: 'Codex' });
	await store.documentChanged(file, 'a\nB\n', origin!);
	assert.deepEqual(store.get(uri(file))!.labels, [['Codex']]);
	// PostToolUse then reads the same text: nothing doubles.
	await store.afterAgentEdit(file, 'Codex');
	const f = store.get(uri(file))!;
	assert.equal(f.hunks.length, 1);
	assert.deepEqual(f.labels, [['Codex']]);
});

test('no agent is writing a file outside its hook window', async () => {
	const dir = await tempDir();
	const file = path.join(dir, 'a.ts');
	await fs.writeFile(file, 'a\n');
	const store = makeStore();
	assert.equal(store.agentWriting(file), undefined);
	await store.beforeAgentEdit(file, 'Claude Code');
	store.endAgentTurn();
	assert.equal(store.agentWriting(file), undefined);
});
