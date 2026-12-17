// Just enough of the vscode API for the core, the hook server and the hook
// installer to run under node:test. Open documents are not simulated, so the
// store reads and writes disk directly.
import * as fs from 'fs/promises';
import * as path from 'path';

export class Uri {
	private constructor(readonly fsPath: string, readonly scheme = 'file') {}
	get path(): string { return this.fsPath; }
	static file(p: string): Uri { return new Uri(path.resolve(p)); }
	static parse(s: string): Uri { return new Uri(s.replace(/^file:\/\//, '')); }
	static joinPath(base: Uri, ...parts: string[]): Uri { return new Uri(path.join(base.fsPath, ...parts)); }
	toString(): string { return `file://${this.fsPath}`; }
}

export class Position {
	constructor(readonly line: number, readonly character: number) {}
}

export class Range {
	constructor(readonly start: Position, readonly end: Position) {}
}

export class WorkspaceEdit {
	readonly edits: { uri: Uri; range: Range; text: string }[] = [];
	replace(uri: Uri, range: Range, text: string): void { this.edits.push({ uri, range, text }); }
}

export class EventEmitter<T> {
	private listeners: ((e: T) => void)[] = [];
	event = (l: (e: T) => void) => { this.listeners.push(l); return { dispose: () => {} }; };
	fire(e: T): void { this.listeners.forEach(l => l(e)); }
	dispose(): void { this.listeners = []; }
}

export const l10n = {
	t(message: string, ...args: unknown[]): string {
		return message.replace(/\{(\d+)\}/g, (_m, i) => String(args[Number(i)]));
	},
};

export const workspace = {
	textDocuments: [] as unknown[],
	workspaceFolders: undefined as { uri: Uri; name: string; index: number }[] | undefined,
	asRelativePath: (u: Uri | string) => path.basename(typeof u === 'string' ? u : u.fsPath),
	fs: { delete: async (u: Uri) => fs.unlink(u.fsPath) },
	getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
	applyEdit: async () => true,
};

export const window = {
	tabGroups: { all: [] as { tabs: unknown[] }[], close: async () => true },
	showInformationMessage: async () => undefined,
	showWarningMessage: async () => undefined,
	showErrorMessage: async () => undefined,
};

export const commands = { executeCommand: async () => undefined };

export class MemoryMemento {
	private data = new Map<string, unknown>();
	get<T>(k: string, d?: T): T { return (this.data.has(k) ? this.data.get(k) : d) as T; }
	async update(k: string, v: unknown): Promise<void> { this.data.set(k, v); }
	keys(): string[] { return [...this.data.keys()]; }
}
