import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addOurs, hasOurs, stripOurs } from '../src/hooksInstaller';

const URL1 = `http://127.0.0.1:43111/hook/${'a'.repeat(32)}`;
const URL2 = `http://127.0.0.1:43112/hook/${'b'.repeat(32)}`;

test('hooks are added for the three events', () => {
	const s: any = {};
	addOurs(s, URL1);
	assert.deepEqual(Object.keys(s.hooks).sort(), ['PostToolUse', 'PreToolUse', 'UserPromptSubmit']);
	assert.equal(s.hooks.PreToolUse[0].matcher, 'Edit|Write|MultiEdit');
	assert.equal(hasOurs(s, URL1), true);
	assert.equal(hasOurs(s, URL2), 'stale');
});

test('removing our hooks leaves everyone else\'s', () => {
	const theirs = { type: 'command', command: 'npm run lint' };
	const s: any = { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [theirs] }] } };
	addOurs(s, URL1);
	stripOurs(s);
	assert.deepEqual(s, { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [theirs] }] } });
	assert.equal(hasOurs(s, URL1), false);
});

test('a URL on another host is never treated as ours', () => {
	const s: any = { hooks: { PreToolUse: [{ hooks: [{ type: 'http', url: `http://example.com:1/hook/${'a'.repeat(32)}` }] }] } };
	stripOurs(s);
	assert.equal(s.hooks.PreToolUse.length, 1);
});

test('hooks go to the workspace folder and to the repository root above it', async () => {
	const fs = await import('fs/promises');
	const os = await import('os');
	const path = await import('path');
	const { settingsFiles } = await import('../src/hooksInstaller');
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lid-root-'));
	await fs.mkdir(path.join(repo, '.git'));
	await fs.mkdir(path.join(repo, 'demo'));
	assert.deepEqual(await settingsFiles([path.join(repo, 'demo')]), [
		path.join(repo, 'demo', '.claude', 'settings.local.json'),
		path.join(repo, '.claude', 'settings.local.json'),
	]);
	// Opened at the root itself: one file, not two.
	assert.deepEqual(await settingsFiles([repo]), [path.join(repo, '.claude', 'settings.local.json')]);
});
