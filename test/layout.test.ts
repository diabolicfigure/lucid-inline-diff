import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { COUNTER_JOINED_MAX, COUNTER_MAX, counterKeys, hunkLabel, insetFits, visualWidth, wantsBottomBar } from '../src/ui/layout';
import { enableProposedApi } from '../src/core/argv';

test('visualWidth expands tabs to the next tab stop', () => {
	assert.equal(visualWidth('\tab', 4), 6);
	assert.equal(visualWidth('ab\tc', 4), 5);
});

test('a review block fits anywhere when lines do not wrap', () => {
	assert.equal(insetFits('x'.repeat(500), 4, 'off', 80), true);
	assert.equal(insetFits(undefined, 4, 'on', 80), true);
});

test('a review block is not put under a line that may wrap', () => {
	assert.equal(insetFits('short line', 4, 'on', 80), true);
	assert.equal(insetFits('x'.repeat(120), 4, 'on', 80), false);
	assert.equal(insetFits('x'.repeat(50), 4, 'wordWrapColumn', 40), false);
	assert.equal(insetFits('x'.repeat(50), 4, 'wordWrapColumn', 120), true);
	assert.equal(insetFits('x'.repeat(70), 4, 'bounded', 60), false);
});

test('hunkLabel leaves out empty parts', () => {
	assert.equal(hunkLabel({ source: 'Claude Code', added: 2, removed: 1, index: 1, total: 3 }), 'Claude Code  ·  +2 −1  ·  1/3');
	assert.equal(hunkLabel({ source: 'You', added: 0, removed: 4, index: 1, total: 1 }), 'You  ·  −4  ·  1/1');
});

test('a long change gets bottom buttons only once its top is out of view', () => {
	// Change on lines 10..109, the screen shows 40 lines.
	const at = (start: number) => [{ start, end: start + 39 }];
	assert.equal(wantsBottomBar(10, 109, at(0), false), false, 'top on screen: buttons at the top');
	assert.equal(wantsBottomBar(10, 109, at(30), false), false, 'in the middle: no bottom buttons');
	assert.equal(wantsBottomBar(10, 109, at(80), false), true, 'bottom on screen, top gone');
	assert.equal(wantsBottomBar(10, 109, at(120), true), true, 'scrolled past: they stay, nothing jumps');
	assert.equal(wantsBottomBar(10, 109, at(30), true), false, 'scrolled back up: they go');
	assert.equal(wantsBottomBar(10, 109, [], true), true, 'unknown view: no change');
	// A short change whose first line is the top line of the screen: its bar is above, hidden.
	assert.equal(wantsBottomBar(10, 15, at(10), false), true);
	assert.equal(wantsBottomBar(10, 15, at(9), false), false, 'the line above is on screen, so is the bar');
	// Never both: once the top bar is back on screen, the bottom one goes.
	assert.equal(wantsBottomBar(10, 15, at(0), true), false, 'whole short change on screen: top bar only');
	assert.equal(wantsBottomBar(10, 15, at(9), true), false);
	assert.equal(wantsBottomBar(10, 15, at(10), true), true);
});

test('counterKeys: position and total for the editor title counter', () => {
	assert.deepEqual(counterKeys(0, 0), { of: '', pos: '', total: '' }, 'nothing to count');
	assert.deepEqual(counterKeys(0, 1), { of: '1.1', pos: '', total: '' }, 'one button: "1 of 1"');
	assert.deepEqual(counterKeys(2, 12), { of: '3.12', pos: '', total: '' });
	assert.deepEqual(counterKeys(-1, 5), { of: '0.5', pos: '', total: '' }, 'a file that is not changed');
	assert.deepEqual(counterKeys(19, 20), { of: '20.20', pos: '', total: '' });
	assert.deepEqual(counterKeys(4, 21), { of: '', pos: '5', total: '21' }, 'past 20: two buttons');
	assert.deepEqual(counterKeys(-1, 30), { of: '', pos: '0', total: '30' });
	assert.deepEqual(counterKeys(149, 250), { of: '', pos: '100', total: '100' }, 'past 99: "99+"');
});

test('package.json has a counter button, menu entry and hidden palette entry for every value', () => {
	const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
	const titles = new Map<string, string>(pkg.contributes.commands.map((c: { command: string; title: string }) => [c.command, c.title]));
	const menu = new Map<string, string>(pkg.contributes.menus['editor/title'].map((m: { command: string; when: string }) => [m.command, m.when]));
	const palette = new Map<string, string>(pkg.contributes.menus.commandPalette.map((m: { command: string; when: string }) => [m.command, m.when]));
	const label = (n: number) => (n > COUNTER_MAX ? `${COUNTER_MAX}+` : String(n));
	let joined = 0;
	for (let n = 1; n <= COUNTER_JOINED_MAX; n++) {
		for (let i = 0; i <= n; i++) {
			const id = `lucidInlineDiff.fileOf.${i}.${n}`;
			assert.equal(titles.get(id), `${i === 0 ? '–' : i} of ${n}`, id);
			assert.equal(menu.get(id), `lucidInlineDiff.fileOf == '${i}.${n}'`, id);
			assert.equal(palette.get(id), 'false', id);
			joined++;
		}
	}
	assert.equal([...titles.keys()].filter(k => k.startsWith('lucidInlineDiff.fileOf.')).length, joined, 'no stray joined buttons');
	for (let n = 0; n <= COUNTER_MAX + 1; n++) {
		const pos = `lucidInlineDiff.filePos.${n}`;
		assert.equal(titles.get(pos), n === 0 ? '–' : label(n), pos);
		assert.equal(menu.get(pos), `lucidInlineDiff.hasChanges && lucidInlineDiff.filePos == '${n}'`, pos);
		assert.equal(palette.get(pos), 'false', pos);
		assert.equal(titles.has(`lucidInlineDiff.fileTotal.${n}`), n > COUNTER_JOINED_MAX, `fileTotal.${n} only past ${COUNTER_JOINED_MAX}`);
		if (n > COUNTER_JOINED_MAX) {
			const total = `lucidInlineDiff.fileTotal.${n}`;
			assert.equal(titles.get(total), `of ${label(n)}`, total);
			assert.equal(menu.get(total), `lucidInlineDiff.hasChanges && lucidInlineDiff.fileTotal == '${n}'`, total);
			assert.equal(palette.get(total), 'false', total);
		}
	}
});

const ID = 'caspian1000-dev.lucid-inline-diff';

test('argv.json gets a new entry after the last one, comments kept', () => {
	const text = '// This configuration file allows you to pass permanent command line arguments to VS Code.\n{\n\t// Use software rendering\n\t// "disable-hardware-acceleration": true,\n\n\t"enable-crash-reporter": true // keep\n}\n';
	const r = enableProposedApi(text, ID);
	assert.equal(r.kind, 'edited');
	const out = (r as { text: string }).text;
	assert.match(out, /"enable-crash-reporter": true,/);
	assert.match(out, /"enable-proposed-api": \["caspian1000-dev\.lucid-inline-diff"\]\n\}/);
	assert.match(out, /^\/\/ This configuration/);
	assert.deepEqual(JSON.parse(out.replace(/\/\/.*$/gm, '')), { 'enable-crash-reporter': true, 'enable-proposed-api': [ID] });
});

test('argv.json: empty object, existing list, already enabled', () => {
	const empty = enableProposedApi('{\n}', ID);
	assert.deepEqual(JSON.parse((empty as { text: string }).text.replace(/\/\/.*$/gm, '')), { 'enable-proposed-api': [ID] });
	const list = enableProposedApi('{ "enable-proposed-api": ["a.b"] }', ID);
	assert.deepEqual(JSON.parse((list as { text: string }).text), { 'enable-proposed-api': [ID, 'a.b'] });
	assert.equal(enableProposedApi('{ "enable-proposed-api": ["Caspian1000-Dev.Lucid-Inline-Diff"] }', ID).kind, 'already');
	assert.equal(enableProposedApi('not json', ID).kind, 'unknown');
});

test('argv.json: a commented-out entry does not count', () => {
	const r = enableProposedApi('{\n\t// "enable-proposed-api": ["caspian1000-dev.lucid-inline-diff"]\n\t"a": 1\n}', ID);
	assert.equal(r.kind, 'edited');
});
