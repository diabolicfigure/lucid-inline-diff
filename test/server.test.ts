// End to end without VS Code: hook calls -> store -> Keep/Undo -> note for the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as path from 'path';
import { Uri } from 'vscode';
import { agentName, HookServer } from '../src/hookServer';
import { makeStore, tempDir } from './helpers';

function request(url: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, res => {
			const chunks: Buffer[] = [];
			res.on('data', c => chunks.push(c));
			res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
		});
		req.on('error', err => (err as any).code === 'ECONNRESET' || (err as any).code === 'EPIPE' ? resolve({ status: 413, text: '' }) : reject(err));
		req.end(body);
	});
}

let nextPort = 45200;

async function setup() {
	const dir = await tempDir();
	const store = makeStore();
	const edited: string[] = [];
	const server = new HookServer(store, u => edited.push(u.fsPath), 'a'.repeat(32));
	await server.start(nextPort);
	nextPort = server.port + 1;
	const hook = async (event: string, file: string, extra: object = {}, headers: Record<string, string> = {}) => {
		const r = await request(server.url, JSON.stringify({ hook_event_name: event, tool_name: 'Edit', cwd: dir, tool_input: { file_path: file }, ...extra }), headers);
		assert.equal(r.status, 200);
		return r.text;
	};
	return { dir, store, edited, server, hook };
}

test('hook calls track an edit, and the next prompt hears about an undo', async () => {
	const { dir, store, edited, server, hook } = await setup();
	const file = path.join(dir, 'app.ts');
	await fs.writeFile(file, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');

	assert.equal(await hook('PreToolUse', 'app.ts'), '');
	await fs.writeFile(file, 'const a = 1;\nconst b = 20;\nconst d = 4;\n');
	await hook('PostToolUse', 'app.ts');
	await store.idle();

	const f = store.get(Uri.file(file) as any)!;
	assert.deepEqual(edited, [file]);
	assert.deepEqual(f.labels, [['Claude Code']]);

	await store.undo(Uri.file(file) as any, f.hunks[0]);
	await store.idle();
	const out = JSON.parse(await hook('UserPromptSubmit', ''));
	assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
	assert.match(out.hookSpecificOutput.additionalContext, /^Since your last turn, in the editor:\n- app\.ts: the user undid one of your edits/);
	assert.equal(await hook('UserPromptSubmit', ''), '', 'notes are sent once');
	server.dispose();
});

test('another agent can name itself in the body or a header', async () => {
	const { dir, store, server, hook } = await setup();
	const one = path.join(dir, 'one.ts');
	const two = path.join(dir, 'two.ts');
	await fs.writeFile(one, 'x\n');
	await fs.writeFile(two, 'x\n');

	await hook('PreToolUse', one, { agent: 'Codex' });
	await fs.writeFile(one, 'y\n');
	await hook('PostToolUse', one, { agent: 'Codex' });

	await hook('PreToolUse', two, {}, { 'X-Inline-Diff-Agent': 'Aider' });
	await fs.writeFile(two, 'y\n');
	await hook('PostToolUse', two, {}, { 'X-Inline-Diff-Agent': 'Aider' });
	await store.idle();

	assert.deepEqual(store.get(Uri.file(one) as any)!.labels, [['Codex']]);
	assert.deepEqual(store.get(Uri.file(two) as any)!.labels, [['Aider']]);
	server.dispose();
});

test('agent names are cleaned and cannot pose as the user', () => {
	assert.equal(agentName(undefined), 'Claude Code');
	assert.equal(agentName('You'), 'Claude Code');
	assert.equal(agentName('External'), 'Claude Code');
	assert.equal(agentName('  Codex\n'), 'Codex');
	assert.ok(agentName('x'.repeat(500)).length <= 40);
});

test('requests with a wrong token, wrong host or wrong method are refused', async () => {
	const { server } = await setup();
	const wrongToken = server.url.replace(/a{32}$/, 'b'.repeat(32));
	assert.equal((await request(wrongToken, '{}')).status, 404);
	assert.equal((await request(server.url, '{}', { Host: 'evil.example' })).status, 404);
	const get = await new Promise<number>(r => http.get(server.url, res => { res.resume(); r(res.statusCode ?? 0); }));
	assert.equal(get, 404);
	assert.equal((await request(server.url, 'not json')).status, 400);
	server.dispose();
});

test('requests from a browser are refused even with the right token', async () => {
	const { server } = await setup();
	assert.equal((await request(server.url, '{}', { Origin: 'https://evil.example' })).status, 404);
	assert.equal((await request(server.url, '{}', { Origin: 'null' })).status, 404);
	assert.equal((await request(server.url, '{}', { 'Sec-Fetch-Site': 'cross-site' })).status, 404);
	// What Node's fetch sends (as Claude Code's hooks may) still works.
	assert.equal((await request(server.url, '{}', { 'Sec-Fetch-Mode': 'cors' })).status, 200);
	server.dispose();
});

test('a body over 4 MB is refused', async () => {
	const { server } = await setup();
	const r = await request(server.url, JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024) }));
	assert.equal(r.status, 413);
	server.dispose();
});

test('tools that do not edit files are ignored', async () => {
	const { dir, store, server } = await setup();
	const body = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command: 'ls' } });
	assert.equal((await request(server.url, body)).status, 200);
	assert.deepEqual(store.list(), []);
	server.dispose();
});
