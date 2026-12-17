import * as http from 'http';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ChangeStore } from './core/store';

/** File-editing tools of Claude Code. Other agents can use the same names. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
const MAX_BODY = 4 * 1024 * 1024;
export const DEFAULT_AGENT = 'Claude Code';

/**
 * Receives hook calls over HTTP on 127.0.0.1. The body is Claude Code's hook
 * JSON; any other agent can send the same shape (see README, "Other agents").
 *
 *   PreToolUse       -> remember what the file holds before the agent writes it.
 *   PostToolUse      -> read what the agent wrote and show it as a reviewable diff.
 *   UserPromptSubmit -> tell the agent which of its edits the user undid.
 *
 * Responses are empty (or only add context), so the agent's own permission
 * flow is unchanged and nothing here can block or alter an edit.
 */
export class HookServer implements vscode.Disposable {
	private server: http.Server | undefined;
	port = 0;

	constructor(
		private readonly store: ChangeStore,
		private readonly onEdited: (uri: vscode.Uri) => void,
		readonly token: string = crypto.randomBytes(16).toString('hex'),
		private readonly log: (msg: string) => void = () => undefined,
	) {}

	get url(): string {
		return `http://127.0.0.1:${this.port}/hook/${this.token}`;
	}

	async start(preferredPort: number): Promise<number> {
		for (let i = 0; i < 20; i++) {
			if (await this.listen(preferredPort + i)) {
				this.port = preferredPort + i;
				return this.port;
			}
		}
		await this.listen(0);
		const addr = this.server?.address();
		this.port = typeof addr === 'object' && addr ? addr.port : 0;
		return this.port;
	}

	private listen(port: number): Promise<boolean> {
		return new Promise(resolve => {
			const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => this.handle(req, res));
			// Hook calls are small and quick. A caller that trickles bytes is dropped, so it
			// cannot tie up the server.
			server.headersTimeout = 5_000;
			server.requestTimeout = 15_000;
			server.keepAliveTimeout = 5_000;
			server.maxHeadersCount = 50;
			server.maxConnections = 64;
			server.once('error', () => resolve(false));
			server.listen(port, '127.0.0.1', () => {
				this.server = server;
				resolve(true);
			});
		});
	}

	private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
		// Only local callers that know the token. The Host check stops a web page
		// from reaching this port through DNS rebinding.
		// Browsers always send Origin (or Sec-Fetch-Site) with a cross-site POST, hook clients
		// never do: refusing those keeps web pages out even if they learned the URL.
		const host = (req.headers.host ?? '').split(':')[0];
		const okHost = host === '127.0.0.1' || host === 'localhost';
		const fromBrowser = req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
		if (req.method !== 'POST' || !okHost || fromBrowser || !tokenMatches(req.url ?? '', this.token)) {
			res.writeHead(404).end();
			req.resume();
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (c: Buffer) => {
			if (res.writableEnded) {
				return;
			}
			size += c.length;
			if (size > MAX_BODY) {
				res.writeHead(413).end();
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('error', () => undefined);
		req.on('end', async () => {
			if (res.writableEnded) {
				return;
			}
			let body: any;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			} catch {
				res.writeHead(400).end();
				return;
			}
			try {
				const agent = agentName(body?.agent ?? req.headers['x-inline-diff-agent']);
				const out = await this.dispatch(body, agent);
				if (out) {
					res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
				} else {
					res.writeHead(200).end();
				}
			} catch (err: any) {
				this.log(`Hook failed: ${err?.stack ?? err}`);
				res.writeHead(200).end(); // Never break the agent because of us.
			}
		});
	}

	private async dispatch(body: any, agent: string): Promise<object | undefined> {
		const event = body?.hook_event_name;
		if (event === 'UserPromptSubmit') {
			this.store.endAgentTurn();
			const notes = this.store.takeNotes(agent);
			if (notes.length === 0) {
				return undefined;
			}
			const text = ['Since your last turn, in the editor:', ...notes.map(n => `- ${n}`)].join('\n').slice(0, 9000);
			return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
		}
		if (!EDIT_TOOLS.has(body?.tool_name)) {
			return undefined;
		}
		const raw = body?.tool_input?.file_path;
		if (typeof raw !== 'string' || raw.length === 0) {
			return undefined;
		}
		const file = path.resolve(typeof body.cwd === 'string' ? body.cwd : '/', raw);
		if (event === 'PreToolUse') {
			await this.store.beforeAgentEdit(file, agent);
		} else if (event === 'PostToolUse') {
			await this.store.afterAgentEdit(file, agent);
			const uri = vscode.Uri.file(file);
			if (this.store.get(uri)) {
				this.onEdited(uri);
			}
		}
		return undefined;
	}

	dispose(): void {
		this.server?.close();
	}
}

function tokenMatches(url: string, token: string): boolean {
	const expected = Buffer.from(`/hook/${token}`);
	const actual = Buffer.from(url.split('?')[0]);
	return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** A short, printable name for the agent that made a change. */
export function agentName(raw: unknown): string {
	if (typeof raw !== 'string') {
		return DEFAULT_AGENT;
	}
	const clean = raw.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 32);
	return clean.length > 0 && clean !== 'You' && clean !== 'External' ? clean : DEFAULT_AGENT;
}
