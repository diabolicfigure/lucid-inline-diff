import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	decodeRuns, emptySources, encodeRuns, foldUserEdits, labelOf, mergeLabels, overlaps, updateSources,
} from '../src/core/attribution';
import { diffLines, splitLines } from '../src/core/hunks';

const L = (s: string) => splitLines(s);

test('labels merge in a stable order: agents, then You, then External', () => {
	assert.equal(mergeLabels('External', 'You'), 'You|External');
	assert.equal(mergeLabels('You', 'Claude Code'), 'Claude Code|You');
	assert.equal(mergeLabels('Codex|You', 'Claude Code'), 'Claude Code|Codex|You');
	assert.equal(mergeLabels('', 'You'), 'You');
});

test('updateSources records added lines and deletions at the right place', () => {
	const prev = L('a\nb\nc\n');
	const next = L('a\nB\nc\nd\n');
	const hunks = diffLines(prev, next);
	const src = updateSources(emptySources(3), 3, 4, hunks, () => 'Claude Code');
	assert.deepEqual(src.lines, ['', 'Claude Code', '', 'Claude Code']);
	assert.equal(src.gaps[1], 'Claude Code'); // "b" was removed before line 1
	assert.equal(src.gaps.length, 5);
});

test('labelOf collects every source inside a display hunk', () => {
	const base = L('a\nb\nc\n');
	let cur = L('a\nB\nc\n');
	let src = updateSources(emptySources(3), 3, 3, diffLines(base, cur), () => 'Claude Code');
	const next = L('a\nBB\nc\n');
	src = updateSources(src, 3, 3, diffLines(cur, next), () => 'You');
	cur = next;
	const [h] = diffLines(base, cur);
	assert.deepEqual(labelOf(src, h), ['Claude Code', 'You']);
});

test('overlaps treats insertions as points between lines', () => {
	const ins = (at: number) => ({ origStart: at, origLines: [], newStart: at, newLines: ['x\n'] });
	const pending = { origStart: 2, origLines: ['b\n'], newStart: 2, newLines: ['B\n', 'C\n'] };
	assert.equal(overlaps({ origStart: 2, origLines: ['B\n'], newStart: 2, newLines: ['Z\n'] }, pending), true);
	assert.equal(overlaps(ins(3), pending), true);
	assert.equal(overlaps(ins(0), pending), false);
	assert.equal(overlaps({ origStart: 5, origLines: ['q\n'], newStart: 5, newLines: [] }, pending), false);
});

test('user edits away from pending changes are folded into the baseline', () => {
	const baseline = L('1\n2\n3\n4\n5\n');
	const prev = L('1\nTWO\n3\n4\n5\n');      // agent changed line 2
	const next = L('1\nTWO\n3\n4\nfive\n');   // user changed line 5
	const pending = diffLines(baseline, prev);
	const user = diffLines(prev, next);
	const fold = foldUserEdits(baseline, pending, user);
	assert.deepEqual(fold.touching, [false]);
	assert.equal(fold.baseline.join(''), '1\n2\n3\n4\nfive\n');
	assert.equal(diffLines(fold.baseline, next).length, 1); // still just the agent's change
});

test('user edits inside a pending change stay with it', () => {
	const baseline = L('1\n2\n3\n');
	const prev = L('1\nTWO\n3\n');
	const next = L('1\nTWO!\n3\n');
	const fold = foldUserEdits(baseline, diffLines(baseline, prev), diffLines(prev, next));
	assert.deepEqual(fold.touching, [true]);
	assert.equal(fold.baseline.join(''), baseline.join(''));
});

test('run-length encoding round trips', () => {
	const v = ['', '', 'A', 'A', 'A', 'B', '', ''];
	assert.deepEqual(encodeRuns(v), [[2, ''], [3, 'A'], [1, 'B'], [2, '']]);
	assert.deepEqual(decodeRuns(encodeRuns(v)), v);
	assert.deepEqual(decodeRuns(undefined), []);
});

test('sources sort the same way everywhere', async () => {
	const { sortSources } = await import('../src/core/attribution');
	assert.deepEqual(sortSources(['External', 'You', 'Claude Code', 'Codex', 'You']), ['Claude Code', 'Codex', 'You', 'External']);
});
