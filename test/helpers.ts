import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { MemoryMemento } from 'vscode';
import { ChangeStore, StoreOptions } from '../src/core/store';

export async function tempDir(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), 'lucid-'));
}

export function makeStore(opts: Partial<StoreOptions> = {}, memento: any = new (MemoryMemento as any)()): ChangeStore {
	return new ChangeStore(memento, {
		maxFileSize: () => 2 * 1024 * 1024,
		inScope: () => true,
		log: () => undefined,
		...opts,
	});
}

/** Runs one agent edit the way the hooks do: before, write, after. */
export async function agentWrite(store: ChangeStore, file: string, text: string | Uint8Array | null, agent = 'Claude Code'): Promise<void> {
	await store.beforeAgentEdit(file);
	if (text === null) {
		await fs.rm(file, { force: true });
	} else {
		await fs.writeFile(file, text);
	}
	await store.afterAgentEdit(file, agent);
	await store.idle();
}
