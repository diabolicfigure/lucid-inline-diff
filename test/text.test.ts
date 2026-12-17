import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeUtf8, encodeUtf8, sameLine, splitLines } from '../src/core/text';
import { diffLines, setDiffTimeout } from '../src/core/hunks';

test('splitLines keeps each terminator', () => {
	assert.deepEqual(splitLines('a\r\nb\nc'), ['a\r\n', 'b\n', 'c']);
	assert.deepEqual(splitLines(''), []);
});

test('lines that differ only in terminator are the same', () => {
	assert.ok(sameLine('x\r\n', 'x\n'));
	assert.ok(!sameLine('x\n', 'x'.concat(' \n')));
	assert.deepEqual(diffLines(['a\r\n', 'b\r\n'], ['a\n', 'b\n']), []);
});

test('UTF-8 with a BOM decodes and encodes back to the same bytes', () => {
	const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('café €\n')]);
	const d = decodeUtf8(bytes)!;
	assert.equal(d.text, 'café €\n');
	assert.equal(d.bom, true);
	assert.deepEqual(encodeUtf8(d.text, d.bom), bytes);
});

test('binary and non-UTF-8 files are refused', () => {
	assert.equal(decodeUtf8(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), undefined);
	assert.equal(decodeUtf8(new Uint8Array([0x63, 0x61, 0x66, 0xe9])), undefined); // "café" in Latin-1
});

test('a huge diff falls back to one hunk instead of hanging', () => {
	setDiffTimeout(300);
	const a = Array.from({ length: 4000 }, (_, i) => `${i}\n`);
	const b = Array.from({ length: 4000 }, (_, i) => `${(i * 7919) % 4000}x\n`);
	const started = Date.now();
	const hunks = diffLines(a, b);
	assert.ok(Date.now() - started < 2000, 'the time limit is respected');
	setDiffTimeout(3000);
	assert.ok(hunks.length >= 1);
	const removed = hunks.reduce((n, h) => n + h.origLines.length, 0);
	const added = hunks.reduce((n, h) => n + h.newLines.length, 0);
	assert.equal(removed, 4000);
	assert.equal(added, 4000);
});
