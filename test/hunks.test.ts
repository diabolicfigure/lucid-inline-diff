import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHunks, keepHunk, undoHunk, hunkAtLine, splitLines } from '../src/core/hunks';

const base = 'a\nb\nc\nd\ne\n';

test('no change gives no hunks', () => {
	assert.deepEqual(computeHunks(base, base), []);
});

test('modification, insertion and deletion are separate hunks', () => {
	const cur = 'a\nB\nc\nnew\nd\n';
	const hunks = computeHunks(base, cur);
	assert.equal(hunks.length, 3);
	assert.deepEqual(hunks[0], { origStart: 1, origLines: ['b\n'], newStart: 1, newLines: ['B\n'] });
	assert.deepEqual(hunks[1], { origStart: 3, origLines: [], newStart: 3, newLines: ['new\n'] });
	assert.deepEqual(hunks[2], { origStart: 4, origLines: ['e\n'], newStart: 5, newLines: [] });
});

test('keeping every hunk makes the baseline equal the current text', () => {
	const cur = 'a\nB\nc\nnew\nd\n';
	let b = base;
	// Keep from the bottom so earlier indexes stay valid, then recompute each time like the extension does.
	for (;;) {
		const hs = computeHunks(b, cur);
		if (hs.length === 0) { break; }
		b = keepHunk(b, hs[0]);
	}
	assert.equal(b, cur);
});

test('undoing every hunk restores the baseline', () => {
	let cur = 'a\nB\nc\nnew\nd\n';
	for (;;) {
		const hs = computeHunks(base, cur);
		if (hs.length === 0) { break; }
		cur = undoHunk(cur, hs[hs.length - 1]);
	}
	assert.equal(cur, base);
});

test('keep one, undo another leaves the third', () => {
	const cur = 'a\nB\nc\nnew\nd\n';
	const hs = computeHunks(base, cur);
	const b2 = keepHunk(base, hs[0]);
	const c2 = undoHunk(cur, hs[1]);
	const left = computeHunks(b2, c2);
	assert.equal(left.length, 1);
	assert.deepEqual(left[0].origLines, ['e\n']);
});

test('CRLF and missing final newline survive', () => {
	const b = 'x\r\ny\r\nz';
	const c = 'x\r\nY\r\nz';
	const hs = computeHunks(b, c);
	assert.equal(hs.length, 1);
	assert.equal(undoHunk(c, hs[0]), b);
	assert.equal(keepHunk(b, hs[0]), c);
});

test('lines added after a last line without a newline do not run together', () => {
	// Baseline "a" (no final newline), agent appends "b".
	const added = computeHunks('a', 'a\nb');
	assert.equal(keepHunk('a', added[0]), 'a\nb');
	// Only the final line break is left, which is not a change to review.
	assert.deepEqual(computeHunks('a', undoHunk('a\nb', added[0])), []);

	// Agent cuts the file down to its first line, without a final newline.
	const cut = computeHunks('a\nb\nc', 'a');
	assert.equal(undoHunk('a', cut[0]), 'a\nb\nc');
	assert.deepEqual(computeHunks(keepHunk('a\nb\nc', cut[0]), 'a'), []);

	// Same with CRLF: the restored break matches the file.
	const crlf = computeHunks('a\r\nb\r\nc', 'a');
	assert.equal(undoHunk('a', crlf[0]), 'a\r\nb\r\nc');
});

test('new file from empty baseline', () => {
	const hs = computeHunks('', 'one\ntwo\n');
	assert.equal(hs.length, 1);
	assert.equal(undoHunk('one\ntwo\n', hs[0]), '');
	assert.deepEqual(splitLines(''), []);
});

test('hunkAtLine finds deletions from the line above', () => {
	const hs = computeHunks(base, 'a\nb\nd\ne\n');
	assert.equal(hs.length, 1);
	assert.equal(hunkAtLine(hs, 1), hs[0]);
	assert.equal(hunkAtLine(hs, 2), hs[0]);
	assert.equal(hunkAtLine(hs, 3), undefined);
});
