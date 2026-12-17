import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { diffLines, Hunk, keepHunk, undoHunk } from './hunks';
import { decodeUtf8, encodeUtf8, splitLines, stripEol } from './text';
import {
	decodeRuns, emptySources, encodeRuns, EXTERNAL, foldUserEdits, labelOf, Sources, updateSources, YOU,
} from './attribution';

/** Who caused a change to a tracked file. */
export type Origin =
	| { kind: 'agent'; name: string }
	| { kind: 'user' }
	| { kind: 'external' }
	/** The extension itself (Keep/Undo). Never shown as a source. */
	| { kind: 'internal' };

/** A file with changes waiting for Keep or Undo. */
export interface TrackedFile {
	uri: vscode.Uri;
	/** The file before the first agent edit, plus everything kept since. */
	baseline: string;
	/** False when an agent created the file; Undo File then deletes it. */
	existed: boolean;
	/** The file is gone from disk (an agent or another tool deleted it). */
	deleted: boolean;
	/** The file started with a UTF-8 byte order mark. */
	bom: boolean;
	/** The text as last seen. */
	current: string;
	sources: Sources;
	hunks: Hunk[];
	/** For each hunk, who made it, e.g. ['Claude Code'] or ['Claude Code', 'You']. */
	labels: string[][];
}

export interface StoreOptions {
	/** Files larger than this (bytes) are not tracked. */
	maxFileSize(): number;
	/** Whether a path may be tracked at all (for example: inside the workspace). */
	inScope(path: string): boolean;
	log(message: string): void;
	/** An agent is editing a file that cannot be shown for review (too large, not text, unreadable). */
	skipped?(path: string, reason: string): void;
}

/**
 * Undo found the file different from what the change was computed on (another write landed
 * in between). Nothing was written; the change is still pending.
 */
export class ConflictError extends Error {}

interface Persisted {
	v: 2;
	path: string;
	baseline: string;
	current: string;
	existed: boolean;
	deleted: boolean;
	bom: boolean;
	lines: [number, string][];
	gaps: [number, string][];
}

interface Note {
	agent: string;
	text: string;
}

const STATE_KEY = 'lucidInlineDiff.tracked';
/** Read-only view of a file an agent deleted. */
export const DELETED_SCHEME = 'lucid-inline-diff-deleted';
/** How long after PreToolUse an agent write is still expected. */
const PRE_WINDOW_MS = 10 * 60 * 1000;
/** How long after PostToolUse the editor's reload of the file still belongs to the agent. */
const AFTER_WINDOW_MS = 1500;

/**
 * Holds the baseline of every file an agent touched, the hunks between that
 * baseline and the file as it is now, and who made each hunk. All UI reads
 * from here. Work on one file is serialized, so overlapping hook calls and
 * editor events cannot interleave.
 */
export class ChangeStore implements vscode.Disposable {
	private readonly files = new Map<string, TrackedFile>();
	private readonly agentWindow = new Map<string, number>();
	/** Which agent announced a write to each path, so its edits show while it is still working. */
	private readonly writer = new Map<string, string>();
	private readonly queues = new Map<string, Promise<unknown>>();
	private readonly notes: Note[] = [];
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;
	private persistTimer: ReturnType<typeof setTimeout> | undefined;
	private fireTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly state: vscode.Memento, private readonly opts: StoreOptions) {}

	// ---- reading -------------------------------------------------------------

	/** Files with pending changes, sorted by path. */
	list(): TrackedFile[] {
		return [...this.files.values()]
			.filter(f => f.hunks.length > 0)
			.sort((a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath));
	}

	get(uri: vscode.Uri): TrackedFile | undefined {
		const f = this.files.get(uri.fsPath);
		return f && f.hunks.length > 0 ? f : undefined;
	}

	/**
	 * The file to draw in an editor showing `uri`: the real file while it exists, or the
	 * deleted-file view while it is gone. Other views of the same path (a git diff, an
	 * old tab of a deleted file) get nothing.
	 */
	forEditor(uri: vscode.Uri): TrackedFile | undefined {
		const f = this.get(uri);
		if (!f) {
			return undefined;
		}
		if (uri.scheme === 'file') {
			return f.deleted ? undefined : f;
		}
		return uri.scheme === DELETED_SCHEME && f.deleted ? f : undefined;
	}

	isTracked(uri: vscode.Uri): boolean {
		return this.files.has(uri.fsPath);
	}

	/**
	 * The agent writing this file right now, if any. A change that lands while its window
	 * is open is shown at once as that agent's, without waiting for PostToolUse.
	 */
	agentWriting(path: string): Origin | undefined {
		const name = this.writer.get(path);
		return name && this.inAgentWindow(path) ? { kind: 'agent', name } : undefined;
	}

	/** True while an agent is writing this file, and shortly after. */
	inAgentWindow(path: string): boolean {
		const until = this.agentWindow.get(path);
		return until !== undefined && until > Date.now();
	}

	/** Every source that has pending changes, with a count of hunks each. */
	sourceSummary(): Map<string, number> {
		const out = new Map<string, number>();
		for (const f of this.list()) {
			for (const labels of f.labels) {
				for (const l of labels) {
					out.set(l, (out.get(l) ?? 0) + 1);
				}
			}
		}
		return out;
	}

	// ---- agent hooks -----------------------------------------------------------

	/**
	 * Called before an agent writes a file. The first time we see a file we
	 * store what it holds now; later edits keep that baseline, so the review
	 * shows everything since the user last kept or undid.
	 */
	beforeAgentEdit(path: string, agent = 'Claude Code'): Promise<void> {
		// The write can wait behind a permission prompt, so the window stays open until
		// PostToolUse, the user's next prompt, or ten minutes, whichever comes first.
		this.agentWindow.set(path, Date.now() + PRE_WINDOW_MS);
		this.writer.set(path, agent);
		return this.serial(path, async () => {
			const known = this.files.get(path);
			if ((known && known.hunks.length > 0) || !this.opts.inScope(path)) {
				return;
			}
			const disk = await this.readDisk(path);
			if (disk === 'skip') {
				// The agent's edit still happens; it just cannot be reviewed here.
				this.opts.skipped?.(path, await this.skipReason(path));
				return;
			}
			const text = disk?.text ?? '';
			this.files.set(path, {
				uri: vscode.Uri.file(path),
				baseline: text,
				existed: disk !== undefined,
				deleted: false,
				bom: disk?.bom ?? false,
				current: text,
				sources: emptySources(splitLines(text).length),
				hunks: [],
				labels: [],
			});
		});
	}

	/** Called after an agent wrote a file. Reads disk, which is what the agent wrote. */
	afterAgentEdit(path: string, agent: string): Promise<void> {
		// Editors reload the file a moment later; those events belong to the agent too.
		this.agentWindow.set(path, Date.now() + AFTER_WINDOW_MS);
		this.writer.set(path, agent);
		return this.serial(path, async () => {
			if (!this.files.has(path)) {
				return;
			}
			await this.syncFromDisk(path, { kind: 'agent', name: agent });
			if (this.files.get(path)?.hunks.length === 0) {
				// The agent wrote nothing new: forget the snapshot.
				this.files.delete(path);
				this.changed();
			}
		});
	}

	/**
	 * A new user prompt means the agent's previous turn is over. Any edit that was
	 * announced but never written (for example, denied at the permission prompt) is
	 * no longer coming, so changes to those files count as normal changes again.
	 */
	endAgentTurn(): void {
		const now = Date.now();
		for (const [path, until] of this.agentWindow) {
			if (until > now + AFTER_WINDOW_MS) {
				this.agentWindow.set(path, now);
			}
		}
		for (const [path, f] of this.files) {
			if (f.hunks.length === 0) {
				this.files.delete(path);
			}
		}
	}

	// ---- other changes ---------------------------------------------------------

	/** The text of an open document changed. */
	documentChanged(path: string, text: string, origin: Origin): Promise<void> {
		return this.serial(path, async () => this.apply(path, text, origin));
	}

	/** A tracked file changed on disk while no editor had it open. */
	diskChanged(path: string, origin: Origin): Promise<void> {
		return this.serial(path, () => this.syncFromDisk(path, origin));
	}

	// ---- keep / undo -----------------------------------------------------------

	keep(uri: vscode.Uri, hunk: Hunk): Promise<void> {
		const path = uri.fsPath;
		return this.serial(path, async () => {
			const f = this.files.get(path);
			if (!f || !this.hasHunk(f, hunk)) {
				return;
			}
			f.baseline = keepHunk(f.baseline, hunk);
			f.existed = true;
			this.recompute(f);
		});
	}

	keepFile(uri: vscode.Uri): Promise<void> {
		const path = uri.fsPath;
		return this.serial(path, async () => {
			if (this.files.delete(path)) {
				this.changed();
			}
		});
	}

	undo(uri: vscode.Uri, hunk: Hunk): Promise<void> {
		const path = uri.fsPath;
		return this.serial(path, async () => {
			const f = this.files.get(path);
			if (!f || f.deleted || !this.hasHunk(f, hunk)) {
				return;
			}
			const index = f.hunks.findIndex(h => sameHunk(h, hunk));
			const labels = f.labels[index] ?? [];
			const before = f.current;
			const after = undoHunk(before, hunk);
			const saved = { ...f };
			// Record the result first, so the editor event our own write causes is a no-op.
			this.apply(path, after, { kind: 'internal' });
			try {
				await writeRange(f, before, hunk);
			} catch (err) {
				// The file was not changed: the hunk is still pending.
				this.files.set(path, Object.assign(f, saved));
				this.changed();
				throw err;
			}
			this.note(f, hunk, labels);
		});
	}

	undoFile(uri: vscode.Uri): Promise<void> {
		const path = uri.fsPath;
		return this.serial(path, async () => {
			const f = this.files.get(path);
			if (!f) {
				return;
			}
			const agents = agentsIn(f.labels.flat());
			const rel = vscode.workspace.asRelativePath(f.uri);
			this.files.delete(path);
			this.changed();
			try {
				if (!f.existed) {
					await deleteFile(f.uri);
				} else {
					await writeAll(f, f.baseline);
				}
			} catch (err) {
				// Nothing was undone: keep the changes up for review.
				this.files.set(path, f);
				this.changed();
				throw err;
			}
			this.pushNotes(agents, !f.existed
				? `${rel} was created by you and the user deleted it.`
				: f.deleted
					? `${rel} was deleted and the user restored it.`
					: `${rel}: the user undid all of your changes; the file is back to its earlier content.`);
		});
	}

	/** Notes about undone changes, for the agent's next prompt. Cleared once read. */
	takeNotes(agent: string): string[] {
		const mine: string[] = [];
		for (let i = this.notes.length - 1; i >= 0; i--) {
			if (this.notes[i].agent === agent) {
				mine.unshift(this.notes[i].text);
				this.notes.splice(i, 1);
			}
		}
		return mine;
	}

	// ---- persistence -------------------------------------------------------------

	async restore(readOpen: (path: string) => string | undefined): Promise<void> {
		const saved = this.state.get<Persisted[]>(STATE_KEY, []);
		for (const p of saved) {
			if (p.v !== 2) {
				continue;
			}
			const lines = decodeRuns(p.lines);
			const gaps = decodeRuns(p.gaps);
			const count = splitLines(p.current).length;
			const sources = lines.length === count && gaps.length === count + 1 ? { lines, gaps } : emptySources(count);
			const f: TrackedFile = {
				uri: vscode.Uri.file(p.path), baseline: p.baseline, existed: p.existed, deleted: p.deleted,
				bom: p.bom, current: p.current, sources, hunks: [], labels: [],
			};
			this.files.set(p.path, f);
			this.recompute(f, false);
			// Anything that changed while VS Code was closed was not done by an agent we heard from.
			const open = readOpen(p.path);
			if (open !== undefined) {
				this.apply(p.path, open, { kind: 'external' }, false);
			} else {
				await this.syncFromDisk(p.path, { kind: 'external' }, false);
			}
		}
		this.changed();
	}

	// ---- internals -----------------------------------------------------------------

	private async syncFromDisk(path: string, origin: Origin, notify = true): Promise<void> {
		const f = this.files.get(path);
		if (!f) {
			return;
		}
		const disk = await this.readDisk(path);
		if (disk === 'skip') {
			this.opts.log(`Stopped tracking ${path}: it is now too large or not UTF-8 text.`);
			this.files.delete(path);
			this.changed();
			this.opts.skipped?.(path, await this.skipReason(path));
			return;
		}
		if (disk === undefined) {
			this.markDeleted(f, origin, notify);
			return;
		}
		f.bom = disk.bom;
		f.deleted = false;
		this.apply(path, disk.text, origin, notify);
	}

	private markDeleted(f: TrackedFile, origin: Origin, notify: boolean): void {
		if (f.deleted) {
			return; // Already known to be gone; keep who deleted it.
		}
		if (!f.existed) {
			// Created and deleted again: nothing left to review.
			this.files.delete(f.uri.fsPath);
			this.changed(notify);
			return;
		}
		const label = labelFor(origin);
		f.deleted = true;
		f.current = '';
		f.sources = { lines: [], gaps: [label] };
		this.recompute(f, notify);
	}

	private apply(path: string, next: string, origin: Origin, notify = true): void {
		const f = this.files.get(path);
		if (!f || next === f.current) {
			return;
		}
		if (f.hunks.length === 0 && origin.kind !== 'agent') {
			// Only a snapshot taken for an agent edit that has not happened yet: keep it current.
			f.baseline = next;
			f.current = next;
			f.sources = emptySources(splitLines(next).length);
			return;
		}
		const prevLines = splitLines(f.current);
		const nextLines = splitLines(next);
		const changes = diffLines(prevLines, nextLines);
		if (changes.length === 0) {
			// Only line terminators changed (an editor normalizing them): nothing to review.
			f.current = next;
			return;
		}
		let label: (h: Hunk) => string;
		if (origin.kind === 'user') {
			// The user's own edits outside pending changes are not something to review.
			const pending = diffLines(splitLines(f.baseline), prevLines);
			const fold = foldUserEdits(splitLines(f.baseline), pending, changes);
			f.baseline = fold.baseline.join('');
			label = h => (fold.touching[changes.indexOf(h)] ? YOU : '');
		} else {
			const l = labelFor(origin);
			label = () => l;
		}
		f.sources = updateSources(f.sources, prevLines.length, nextLines.length, changes, label);
		f.current = next;
		f.deleted = false;
		this.recompute(f, notify);
	}

	private recompute(f: TrackedFile, notify = true): void {
		f.hunks = diffLines(splitLines(f.baseline), splitLines(f.current));
		f.labels = f.hunks.map(h => {
			const l = labelOf(f.sources, h);
			return l.length > 0 ? l : [EXTERNAL];
		});
		if (f.hunks.length === 0) {
			this.files.delete(f.uri.fsPath);
		}
		this.changed(notify);
	}

	private hasHunk(f: TrackedFile, h: Hunk): boolean {
		return f.hunks.some(x => sameHunk(x, h));
	}

	private note(f: TrackedFile, hunk: Hunk, labels: string[]): void {
		const rel = vscode.workspace.asRelativePath(f.uri);
		const at = hunk.newStart + 1;
		const preview = hunk.origLines.slice(0, 3).map(stripEol).join(' / ').slice(0, 120);
		const what = hunk.origLines.length === 0
			? `removed the ${hunk.newLines.length} line(s) you added at line ${at}`
			: `restored ${hunk.origLines.length} earlier line(s) at line ${at}${preview ? ` (${preview})` : ''}`;
		this.pushNotes(agentsIn(labels), `${rel}: the user undid one of your edits and ${what}.`);
	}

	private pushNotes(agents: string[], text: string): void {
		for (const agent of agents) {
			this.notes.push({ agent, text });
		}
		if (this.notes.length > 200) {
			this.notes.splice(0, this.notes.length - 200);
		}
	}

	private async readDisk(path: string): Promise<{ text: string; bom: boolean } | undefined | 'skip'> {
		let bytes: Uint8Array;
		try {
			const stat = await fs.stat(path);
			if (!stat.isFile() || stat.size > this.opts.maxFileSize()) {
				return 'skip';
			}
			bytes = await fs.readFile(path);
		} catch (err: any) {
			return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? undefined : 'skip';
		}
		return decodeUtf8(bytes) ?? 'skip';
	}

	private async skipReason(path: string): Promise<string> {
		try {
			const stat = await fs.stat(path);
			if (!stat.isFile()) {
				return 'not a regular file';
			}
			if (stat.size > this.opts.maxFileSize()) {
				return `larger than ${Math.round(this.opts.maxFileSize() / 1024)} KB (lucidInlineDiff.maxFileSizeKB)`;
			}
			return 'not UTF-8 text';
		} catch {
			return 'could not be read';
		}
	}

	private serial<T>(path: string, job: () => Promise<T>): Promise<T> {
		const prev = this.queues.get(path) ?? Promise.resolve();
		const next = prev.then(job, job);
		const settled = next.catch(err => this.opts.log(`Error on ${path}: ${err?.stack ?? err}`));
		this.queues.set(path, settled);
		settled.then(() => {
			if (this.queues.get(path) === settled) {
				this.queues.delete(path);
			}
		});
		return next;
	}

	private changed(notify = true): void {
		this.schedulePersist();
		if (!notify) {
			return;
		}
		// Coalesce bursts (a multi-file agent turn) into one UI update.
		clearTimeout(this.fireTimer);
		this.fireTimer = setTimeout(() => this.emitter.fire(), 15);
	}

	private schedulePersist(): void {
		clearTimeout(this.persistTimer);
		// Writes every pending file's text, so wait for a quiet second: an agent editing many
		// files in a row costs one write, not one per edit. Deactivation writes at once.
		this.persistTimer = setTimeout(() => void this.persist(), 1000);
	}

	/** Writes state now (also called on deactivate). */
	async persist(): Promise<void> {
		clearTimeout(this.persistTimer);
		const data: Persisted[] = [...this.files.values()].filter(f => f.hunks.length > 0).map(f => ({
			v: 2, path: f.uri.fsPath, baseline: f.baseline, current: f.current, existed: f.existed,
			deleted: f.deleted, bom: f.bom, lines: encodeRuns(f.sources.lines), gaps: encodeRuns(f.sources.gaps),
		}));
		await this.state.update(STATE_KEY, data);
	}

	/** Waits until all queued work is done (for tests and shutdown). */
	async idle(): Promise<void> {
		await Promise.all([...this.queues.values()]);
		await new Promise(r => setTimeout(r, 20));
	}

	dispose(): void {
		clearTimeout(this.fireTimer);
		this.emitter.dispose();
	}
}

function labelFor(origin: Origin): string {
	switch (origin.kind) {
		case 'agent': return origin.name;
		case 'user': return YOU;
		case 'external': return EXTERNAL;
		case 'internal': return '';
	}
}

function agentsIn(labels: string[]): string[] {
	return [...new Set(labels.filter(l => l !== YOU && l !== EXTERNAL))];
}

function sameHunk(a: Hunk, b: Hunk): boolean {
	return a.newStart === b.newStart && a.origStart === b.origStart
		&& a.newLines.length === b.newLines.length && a.origLines.length === b.origLines.length
		&& a.newLines.every((l, i) => l === b.newLines[i]) && a.origLines.every((l, i) => l === b.origLines[i]);
}

function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
	return vscode.workspace.textDocuments.find(d => d.uri.fsPath === uri.fsPath && !d.isClosed);
}

/**
 * Undo one hunk. In an open editor we edit just those lines and save, so the
 * caret, scroll and VS Code's own undo stack stay right. Otherwise we write disk.
 */
async function writeRange(f: TrackedFile, before: string, hunk: Hunk): Promise<void> {
	const doc = openDocument(f.uri);
	if (!doc) {
		// Not open: the file on disk must still hold the text the change was made on, or
		// writing would throw away a newer write (an agent still at work) we have not seen yet.
		await expectOnDisk(f, before);
		await fs.writeFile(f.uri.fsPath, encodeUtf8(undoHunk(before, hunk), f.bom));
		return;
	}
	// The editor must show exactly the text the hunk was computed on. Right after an agent
	// write, VS Code may not have reloaded the file yet: wait a moment for it. If the text
	// still differs (someone else changed it), touch nothing.
	if (!await documentShows(doc, before)) {
		throw new ConflictError(`${f.uri.fsPath}: the editor does not show the text the change was made on`);
	}
	// Work in lines, not offsets: the document may use other line endings than `before`.
	const start = new vscode.Position(hunk.newStart, 0);
	const end = hunk.newStart + hunk.newLines.length;
	const range = end < doc.lineCount
		? new vscode.Range(start, new vscode.Position(end, 0))
		: new vscode.Range(start, doc.lineAt(doc.lineCount - 1).range.end);
	let text = hunk.origLines.join('');
	if (text && hunk.newStart > 0 && hunk.newStart >= doc.lineCount) {
		// Restoring lines after a last line that has no line break: it needs one now.
		text = (doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n') + text;
	}
	// VS Code moves the caret to the end of an applied edit. Put every caret back where the
	// user had it: lines below the change shift by the number of lines it adds or removes.
	const editors = vscode.window.visibleTextEditors.filter(e => e.document === doc);
	const saved = editors.map(e => e.selections);
	await applyAndSave(doc, range, text);
	const shift = hunk.origLines.length - hunk.newLines.length;
	const move = (p: vscode.Position) => (p.line < hunk.newStart ? p
		: p.line >= end ? new vscode.Position(p.line + shift, p.character)
			: new vscode.Position(hunk.newStart, 0));
	editors.forEach((e, i) => {
		e.selections = saved[i].map(s => new vscode.Selection(doc.validatePosition(move(s.anchor)), doc.validatePosition(move(s.active))));
	});
}

/** Same text, line endings aside (VS Code normalizes mixed ones when it loads a file). */
function sameText(a: string, b: string): boolean {
	return a === b || a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

/** Whether the document shows `text`, waiting up to two seconds for a pending reload. */
async function documentShows(doc: vscode.TextDocument, text: string): Promise<boolean> {
	const until = Date.now() + 2000;
	while (!sameText(doc.getText(), text)) {
		// A document with unsaved typing is never reloaded: no use waiting for it.
		if (doc.isDirty || Date.now() > until) {
			return sameText(doc.getText(), text);
		}
		await new Promise(r => setTimeout(r, 25));
	}
	return true;
}

async function applyAndSave(doc: vscode.TextDocument, range: vscode.Range, text: string): Promise<void> {
	const edit = new vscode.WorkspaceEdit();
	edit.replace(doc.uri, doc.validateRange(range), text);
	if (!await vscode.workspace.applyEdit(edit)) {
		throw new Error(`${doc.uri.fsPath}: the editor refused the edit`);
	}
	await doc.save();
}

/** Throws a ConflictError unless the file on disk holds `text` (line endings aside). */
async function expectOnDisk(f: TrackedFile, text: string): Promise<void> {
	let disk: string | undefined;
	try {
		disk = decodeUtf8(await fs.readFile(f.uri.fsPath))?.text;
	} catch (err: any) {
		if (err?.code !== 'ENOENT') {
			throw err;
		}
	}
	if (disk === undefined || !sameText(disk, text)) {
		throw new ConflictError(`${f.uri.fsPath}: the file on disk is not the text the change was made on`);
	}
}

/** Undo File: put `text` (the baseline) back, in the open editor or on disk. */
async function writeAll(f: TrackedFile, text: string): Promise<void> {
	const doc = openDocument(f.uri);
	if (doc && !f.deleted) {
		// Same rule as a single Undo: only over the text the review showed.
		if (!await documentShows(doc, f.current)) {
			throw new ConflictError(`${f.uri.fsPath}: the editor does not show the text the changes were made on`);
		}
		await applyAndSave(doc, new vscode.Range(0, 0, doc.lineCount, 0), text);
		return;
	}
	if (f.deleted) {
		// Restoring a deleted file: its folder may have gone with it.
		await fs.mkdir(path.dirname(f.uri.fsPath), { recursive: true });
	} else {
		await expectOnDisk(f, f.current);
	}
	await fs.writeFile(f.uri.fsPath, encodeUtf8(text, f.bom));
}

async function deleteFile(uri: vscode.Uri): Promise<void> {
	const doc = openDocument(uri);
	if (doc) {
		// Close without the "save changes?" prompt: the file is about to go.
		const tabs = vscode.window.tabGroups?.all.flatMap(g => g.tabs)
			.filter(t => (t.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === uri.fsPath) ?? [];
		if (doc.isDirty) {
			await vscode.commands.executeCommand('workbench.action.files.revert', uri).then(undefined, () => undefined);
		}
		if (tabs.length > 0) {
			await vscode.window.tabGroups.close(tabs).then(undefined, () => undefined);
		}
	}
	await fs.rm(uri.fsPath, { force: true });
}
