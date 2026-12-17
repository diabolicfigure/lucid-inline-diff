import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { ChangeStore, TrackedFile } from '../core/store';
import { Hunk, stripEol } from '../core/hunks';
import { fnv1a } from '../core/text';
import { EXTERNAL, sortSources, YOU } from '../core/attribution';
import { HunkInfoText, hunkCounts, hunkLabel, insetFits, LineSpan, visualWidth, wantsBottomBar } from './layout';

/** The extension's settings that shape the review, read fresh each time. */
function settings() {
	const c = vscode.workspace.getConfiguration('lucidInlineDiff');
	return {
		maxBlocks: Math.max(0, c.get<number>('maxReviewBlocks', 200)),
		maxDeleted: Math.max(1, c.get<number>('maxDeletedLinesPerBlock', 1000)),
		bottomMinLines: Math.max(1, c.get<number>('bottomButtonsMinLines', 4)),
	};
}
/** Deleted lines shown in a hover, at most. */
const HOVER_MAX_LINES = 200;
/** Blocks of hunks that changed stay on screen at most this long while their replacements load. */
const READY_FALLBACK_MS = 250;
/** A review block that has not loaded by now is dropped for the marker, so the buttons always show. */
const BROKEN_AFTER_MS = 3000;
/** Height of the review bar above each hunk, in editor lines. */
const HEAD_LINES = 1.45;
/**
 * The document lags the store for a moment after an agent write (VS Code reloads it) and
 * while the user types (the store catches up shortly after). VS Code moves decorations
 * along with the text meanwhile, so painting waits until both agree, at most this long.
 */
const SYNC_GRACE_MS = 600;
/** Shortcut prefix as the platform writes it. */
const MOD = process.platform === 'darwin' ? '⌥' : 'Alt+';
/** A line up to this many columns long still leaves room for the label after it. */
const LABEL_FITS_AFTER = 60;

/** What the review block above a hunk shows. Sent again when only these change. */
type HunkInfo = HunkInfoText;

interface InsetEntry {
	dispose(): void;
	post(info: HunkInfo): void;
	ready: boolean;
	created: number;
}

type Paint = string | vscode.ThemeColor;

/** One of the colors the extension contributes (see `contributes.colors`); users can change them. */
const color = (name: string) => new vscode.ThemeColor(`lucidInlineDiff.${name}`);

/** The label after a hunk's first line when it has no review block. */
const PILL: Record<'info' | 'undo' | 'keep', { bg: Paint; fg: Paint }> = {
	info: { bg: color('barBackground'), fg: color('barForeground') },
	undo: { bg: color('undoButtonBackground'), fg: color('undoButtonForeground') },
	keep: { bg: color('keepButtonBackground'), fg: color('keepButtonForeground') },
};

/**
 * Identifies a review block. Its place and height depend only on where the hunk starts and
 * what it deleted, so a hunk that grows (an agent still writing, the user typing inside it)
 * keeps its block, and only the counts shown in it are updated.
 */
export function insetKey(h: Hunk): string {
	return `${h.newStart}:${h.origLines.length}:${fnv1a(h.origLines.join(''))}`;
}

/**
 * Whether the editor shows the text the store has. Line endings do not count: VS Code
 * normalizes a file with mixed line endings when it loads it.
 */
function inSync(doc: vscode.TextDocument, file: TrackedFile): boolean {
	const text = doc.getText();
	if (text === file.current) {
		return true;
	}
	if (!text.includes('\r') && !file.current.includes('\r')) {
		return false;
	}
	return text.replace(/\r\n/g, '\n') === file.current.replace(/\r\n/g, '\n');
}

/**
 * Paints pending agent changes inside the real editor:
 * added lines in green, deleted lines in red right where they were.
 *
 * Deleted lines are not in the file any more, and VS Code's stable API cannot
 * add vertical space to an editor. When the `editorInsets` API is enabled we
 * give every hunk a block of its own just above it: one black bar with who made
 * the change and the Keep / Undo buttons, then the deleted lines in red. The block
 * takes real space, so it never covers code.
 *
 * Where a block cannot be used (the API is off, the line above wraps, or the block
 * failed to load) the hunk gets a red marker line with the old text in its hover,
 * a black label at the end of its first line, and Keep / Undo CodeLens buttons.
 */
export class EditorView implements vscode.Disposable {
	private readonly added = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: color('addedLineBackground'),
		borderColor: color('addedLineBorder'),
		borderStyle: 'solid',
		borderWidth: '0 0 0 3px',
		// Full width in the scroll bar, so every change in a long file is easy to spot and click.
		overviewRulerColor: color('overviewRulerAdded'),
		overviewRulerLane: vscode.OverviewRulerLane.Full,
	});

	/** Only a mark in the scroll bar where lines were deleted, in every display mode. */
	private readonly removedRuler = vscode.window.createTextEditorDecorationType({
		overviewRulerColor: color('overviewRulerRemoved'),
		overviewRulerLane: vscode.OverviewRulerLane.Full,
	});

	private readonly removedMarker = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		borderColor: color('removedLineBorder'),
		borderStyle: 'solid',
		borderWidth: '2px 0 0 0',
	});

	private readonly removedMarkerAtEnd = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		borderColor: color('removedLineBorder'),
		borderStyle: 'solid',
		borderWidth: '0 0 2px 0',
	});

	// Three types so the label, Undo and Keep each get their own background, in this order.
	private readonly pillInfo = vscode.window.createTextEditorDecorationType({});
	private readonly pillUndo = vscode.window.createTextEditorDecorationType({});
	private readonly pillKeep = vscode.window.createTextEditorDecorationType({});

	/** editor -> hunk key -> review block */
	private readonly insets = new Map<vscode.TextEditor, Map<string, InsetEntry>>();
	/** Blocks of hunks that changed, kept on screen until their replacements have loaded. */
	private readonly retiring = new Map<vscode.TextEditor, InsetEntry[]>();
	/** "uri#hunk key" of review blocks that never loaded; those hunks use the marker. */
	private readonly broken = new Set<string>();
	private readonly emitter = new vscode.EventEmitter<void>();
	/** Fires when hunks move between the review block and the marker. */
	readonly onDidChangeLayout = this.emitter.event;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
	/** Editors that carry our decorations, so one whose file stops being tracked is cleared once. */
	private readonly painted = new Set<vscode.TextEditor>();
	/** When each document was first seen out of step with the store. */
	private readonly outOfSync = new Map<vscode.TextDocument, number>();
	/** editor -> "first:last" added lines of a long hunk -> Keep / Undo bar at its bottom */
	private readonly bottoms = new Map<vscode.TextEditor, Map<string, InsetEntry>>();
	private readonly scrollTimers = new Map<vscode.TextEditor, ReturnType<typeof setTimeout>>();

	constructor(private readonly store: ChangeStore) {
		this.disposables.push(
			store.onDidChange(() => this.renderAll()),
			vscode.window.onDidChangeVisibleTextEditors(() => this.renderAll()),
			// Long changes get their buttons at the bottom too once the top scrolls away.
			vscode.window.onDidChangeTextEditorVisibleRanges(e => {
				if (!this.insets.has(e.textEditor) && !this.bottoms.has(e.textEditor)) {
					return;
				}
				clearTimeout(this.scrollTimers.get(e.textEditor));
				this.scrollTimers.set(e.textEditor, setTimeout(() => {
					this.scrollTimers.delete(e.textEditor);
					this.updateBottoms(e.textEditor);
				}, 60));
			}),
			// An agent write can reach the store before VS Code reloads the document:
			// paint again once the document itself has caught up.
			vscode.workspace.onDidChangeTextDocument(e => {
				if (e.contentChanges.length === 0) {
					return;
				}
				for (const editor of vscode.window.visibleTextEditors) {
					if (editor.document === e.document && (this.painted.has(editor) || this.store.forEditor(e.document.uri))) {
						this.render(editor);
					}
				}
			}),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('lucidInlineDiff') || e.affectsConfiguration('editor')) {
					this.clearInsets();
					this.renderAll();
					this.emitter.fire();
				}
			}),
		);
		// Editors restored on startup are already visible: paint them now.
		this.renderAll();
	}

	/** What is drawn in an editor, for the end-to-end tests. */
	stats(editor: vscode.TextEditor): { blocks: number; ready: number; bottoms: number; painted: boolean } {
		const blocks = [...(this.insets.get(editor)?.values() ?? [])];
		return { blocks: blocks.length, ready: blocks.filter(b => b.ready).length, bottoms: this.bottoms.get(editor)?.size ?? 0, painted: this.painted.has(editor) };
	}

	static insetsAvailable(): boolean {
		if (insetsRefused) {
			return false;
		}
		try {
			return typeof (vscode.window as any).createWebviewTextEditorInset === 'function';
		} catch {
			// Reading a proposed API that is not enabled throws.
			return false;
		}
	}

	static inlineWanted(): boolean {
		// Anything but "marker" (including a mistyped value) means the default, inline.
		return vscode.workspace.getConfiguration('lucidInlineDiff').get<string>('deletedLines', 'inline') !== 'marker';
	}

	static inlineActive(): boolean {
		return EditorView.inlineWanted() && EditorView.insetsAvailable();
	}

	/** Indexes of the hunks in `doc` that get a review block; the others get the marker. */
	inlineHunks(doc: vscode.TextDocument, file: TrackedFile | undefined): Set<number> {
		const out = new Set<number>();
		const limits = settings();
		// Each block is a small webview; past this many, markers are kinder to the editor.
		if (!file || file.hunks.length > limits.maxBlocks || !EditorView.inlineActive()) {
			return out;
		}
		const cfg = vscode.workspace.getConfiguration('editor', doc);
		const wrap = cfg.get<string>('wordWrap', 'off');
		const column = cfg.get<number>('wordWrapColumn', 80);
		const tabSize = cfg.get<number>('tabSize', 4);
		const uri = doc.uri.toString();
		file.hunks.forEach((h, i) => {
			const above = h.newStart > 0 && h.newStart - 1 < doc.lineCount ? doc.lineAt(h.newStart - 1).text : undefined;
			if (h.origLines.length <= limits.maxDeleted && !this.broken.has(`${uri}#${insetKey(h)}`) && insetFits(above, tabSize, wrap, column)) {
				out.add(i);
			}
		});
		return out;
	}

	renderAll(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			this.render(editor);
		}
		const visible = new Set(vscode.window.visibleTextEditors);
		for (const editor of [...this.insets.keys()]) {
			if (!visible.has(editor)) {
				this.clearInsetsFor(editor);
			}
		}
		for (const editor of [...this.painted]) {
			if (!visible.has(editor)) {
				this.painted.delete(editor);
			}
		}
		for (const doc of [...this.outOfSync.keys()]) {
			if (doc.isClosed) {
				this.outOfSync.delete(doc);
			}
		}
	}

	private render(editor: vscode.TextEditor): void {
		const file = this.store.forEditor(editor.document.uri);
		const doc = editor.document;
		if (!file && !this.painted.has(editor)) {
			return; // Nothing to draw and nothing to clear.
		}
		if (file && !inSync(doc, file)) {
			// Painting now would put the store's line numbers on different text and make the
			// decorations jump. Wait for the store (or the reload) to catch up.
			const since = this.outOfSync.get(doc) ?? Date.now();
			this.outOfSync.set(doc, since);
			const wait = SYNC_GRACE_MS - (Date.now() - since);
			if (wait > 0) {
				this.renderLater(wait);
				return;
			}
		} else {
			this.outOfSync.delete(doc);
		}
		const hunks = file?.hunks ?? [];
		const last = Math.max(doc.lineCount - 1, 0);
		let inline = this.inlineHunks(doc, file);

		if (file && inline.size > 0) {
			this.renderInsets(editor, file, inline);
		}
		if (insetsRefused && inline.size > 0) {
			// VS Code refused the API while drawing: show every change with its marker instead,
			// and tell the CodeLens buttons to show for all of them.
			inline = new Set();
			this.emitter.fire();
		}
		if (!file || inline.size === 0) {
			this.clearInsetsFor(editor);
		}

		const top: vscode.DecorationOptions[] = [];
		const bottom: vscode.DecorationOptions[] = [];
		const info: vscode.DecorationOptions[] = [];
		const undo: vscode.DecorationOptions[] = [];
		const keep: vscode.DecorationOptions[] = [];
		// Lines that belong to a hunk or carry its marker: no other hunk's label goes there.
		const taken = new Set<number>(hunks.flatMap(h => [h.newStart, ...h.newLines.map((_, j) => h.newStart + j)]));
		hunks.forEach((h, i) => {
			if (inline.has(i)) {
				return;
			}
			const labels = file?.labels[i] ?? [];
			const line = doc.lineAt(Math.min(h.newStart, last));
			// The deleted lines and working Keep / Undo links, on the marker line or else on the label.
			const hover = actionsHover(doc.uri, h, labels, doc.languageId);
			if (h.origLines.length > 0) {
				const target = h.newStart <= last ? top : bottom;
				target.push({ range: line.range, hoverMessage: hover });
			}
			const place = labelPlace(doc, h, last, taken);
			const labelLine = doc.lineAt(place.line);
			const at = new vscode.Range(labelLine.range.end, labelLine.range.end);
			const text = (place.below ? '↑ ' : '') + hunkLabel({ source: formatLabels(labels), added: h.newLines.length, removed: h.origLines.length, index: i + 1, total: hunks.length });
			info.push({ range: at, hoverMessage: h.origLines.length > 0 ? undefined : hover, renderOptions: pill(text, PILL.info, '0 0 0 2.2em') });
			undo.push({ range: at, renderOptions: pill(`${vscode.l10n.t('Undo')}  ${MOD}N`, PILL.undo, '0 0 0 4px') });
			keep.push({ range: at, renderOptions: pill(`${vscode.l10n.t('Keep')}  ${MOD}Y`, PILL.keep, '0 0 0 4px') });
		});
		editor.setDecorations(this.pillInfo, info);
		editor.setDecorations(this.pillUndo, undo);
		editor.setDecorations(this.pillKeep, keep);

		// Green lines show at once. While a hunk's block is still loading, a thin red line
		// stands where its deleted lines will appear, so the change is visible from the start.
		const blocks = this.insets.get(editor);
		const now = Date.now();
		const addedRanges: vscode.Range[] = [];
		let failed = false;
		hunks.forEach((h, i) => {
			const block = inline.has(i) ? blocks?.get(insetKey(h)) : undefined;
			if (block && !block.ready) {
				const age = now - block.created;
				if (age >= BROKEN_AFTER_MS) {
					this.broken.add(`${doc.uri.toString()}#${insetKey(h)}`);
					failed = true;
				} else {
					this.renderLater(BROKEN_AFTER_MS - age);
				}
				if (h.origLines.length > 0) {
					(h.newStart <= last ? top : bottom).push({ range: doc.lineAt(Math.min(h.newStart, last)).range });
				}
			}
			if (h.newLines.length > 0) {
				// One whole-line range per hunk, however long: cheap even for huge changes.
				const from = Math.min(h.newStart, last);
				const to = Math.min(h.newStart + h.newLines.length - 1, last);
				addedRanges.push(new vscode.Range(from, 0, to, 0));
			}
		});
		editor.setDecorations(this.removedMarker, top);
		editor.setDecorations(this.removedMarkerAtEnd, bottom);
		editor.setDecorations(this.added, addedRanges);
		editor.setDecorations(this.removedRuler, hunks
			.filter(h => h.origLines.length > 0)
			.map(h => doc.lineAt(Math.min(h.newStart, last)).range));
		if (file) {
			this.painted.add(editor);
		} else {
			this.painted.delete(editor);
		}
		if (failed) {
			// Paint those hunks with the marker and tell the CodeLens buttons to show for them.
			this.render(editor);
			this.emitter.fire();
			return;
		}
		this.updateBottoms(editor, file, inline);
	}

	/**
	 * Keep / Undo at the bottom of each long change whose top has scrolled out of view, so
	 * the buttons are at hand at both ends of the change and never in the middle of it.
	 */
	private updateBottoms(editor: vscode.TextEditor, file = this.store.forEditor(editor.document.uri), inline?: Set<number>): void {
		const current = this.bottoms.get(editor) ?? new Map<string, InsetEntry>();
		const wanted = new Map<string, { h: Hunk; i: number }>();
		if (file && this.insets.has(editor) && inSync(editor.document, file)) {
			const blocks = inline ?? this.inlineHunks(editor.document, file);
			const min = settings().bottomMinLines;
			const visible: LineSpan[] = editor.visibleRanges.map(r => ({ start: r.start.line, end: r.end.line }));
			file.hunks.forEach((h, i) => {
				if (!blocks.has(i) || h.newLines.length < min) {
					return;
				}
				const key = `${h.newStart}:${h.newLines.length}`;
				const lastLine = h.newStart + h.newLines.length - 1;
				if (wantsBottomBar(h.newStart, lastLine, visible, current.has(key))) {
					wanted.set(key, { h, i });
				}
			});
		}
		for (const [key, entry] of current) {
			if (!wanted.has(key)) {
				entry.dispose();
				current.delete(key);
			}
		}
		for (const [key, { h, i }] of wanted) {
			const info = infoFor(file!, h, i);
			const existing = current.get(key);
			if (existing) {
				existing.post(info);
				continue;
			}
			const entry = createHunkInset(editor, h, info, () => undefined, 'bottom');
			if (entry) {
				current.set(key, entry);
			}
		}
		if (current.size > 0) {
			this.bottoms.set(editor, current);
		} else {
			this.bottoms.delete(editor);
		}
	}

	private renderLater(ms: number): void {
		const due = Date.now() + ms;
		const slot = Math.ceil(due / 100);
		if (this.timers.has(slot)) {
			return;
		}
		this.timers.set(slot, setTimeout(() => {
			this.timers.delete(slot);
			this.renderAll();
		}, Math.max(0, ms)));
	}

	private renderInsets(editor: vscode.TextEditor, file: TrackedFile, inline: Set<number>): void {
		let current = this.insets.get(editor);
		if (!current) {
			current = new Map();
			this.insets.set(editor, current);
		}
		const wanted = new Map<string, number>(file.hunks.map((h, i) => [insetKey(h), i] as const).filter(([, i]) => inline.has(i)));
		const gone: InsetEntry[] = [];
		for (const [key, entry] of current) {
			if (!wanted.has(key)) {
				current.delete(key);
				gone.push(entry);
			}
		}
		let created = false;
		for (const [key, i] of wanted) {
			const h = file.hunks[i];
			const info = infoFor(file, h, i);
			const existing = current.get(key);
			if (existing) {
				existing.post(info);
				continue;
			}
			const entry = createHunkInset(editor, h, info, () => {
				this.retireReplaced(editor);
				this.render(editor);
			});
			if (entry) {
				current.set(key, entry);
				created = true;
			}
		}
		if (gone.length === 0) {
			return;
		}
		if (!created) {
			gone.forEach(e => e.dispose());
			return;
		}
		// A changed hunk gets a new block. Keep the old one until the new one has
		// loaded, so the review never blinks while someone is typing in a hunk.
		this.retiring.set(editor, [...(this.retiring.get(editor) ?? []), ...gone]);
		setTimeout(() => this.retireReplaced(editor, true), READY_FALLBACK_MS);
	}

	private retireReplaced(editor: vscode.TextEditor, force = false): void {
		const old = this.retiring.get(editor);
		if (!old) {
			return;
		}
		const pending = [...(this.insets.get(editor)?.values() ?? [])].some(e => !e.ready);
		if (pending && !force) {
			return;
		}
		old.forEach(e => e.dispose());
		this.retiring.delete(editor);
		if (force) {
			this.render(editor);
		}
	}

	private clearInsetsFor(editor: vscode.TextEditor): void {
		for (const e of this.retiring.get(editor) ?? []) {
			e.dispose();
		}
		this.retiring.delete(editor);
		for (const e of this.bottoms.get(editor)?.values() ?? []) {
			e.dispose();
		}
		this.bottoms.delete(editor);
		clearTimeout(this.scrollTimers.get(editor));
		this.scrollTimers.delete(editor);
		const m = this.insets.get(editor);
		if (!m) {
			return;
		}
		for (const inset of m.values()) {
			inset.dispose();
		}
		this.insets.delete(editor);
	}

	private clearInsets(): void {
		this.broken.clear();
		for (const editor of new Set([...this.insets.keys(), ...this.retiring.keys(), ...this.bottoms.keys()])) {
			this.clearInsetsFor(editor);
		}
	}

	dispose(): void {
		this.timers.forEach(t => clearTimeout(t));
		this.clearInsets();
		this.added.dispose();
		this.removedMarker.dispose();
		this.removedMarkerAtEnd.dispose();
		this.removedRuler.dispose();
		this.pillInfo.dispose();
		this.pillUndo.dispose();
		this.pillKeep.dispose();
		this.emitter.dispose();
		this.disposables.forEach(d => d.dispose());
	}
}

/** What the bar of hunk `i` shows. */
function infoFor(file: TrackedFile, h: Hunk, i: number): HunkInfo {
	return {
		source: formatLabels(file.labels[i] ?? []),
		added: h.newLines.length,
		removed: h.origLines.length,
		index: i + 1,
		total: file.hunks.length,
	};
}

/**
 * Where the label goes: after the hunk's first line, or after its shortest line when the
 * first is long, so the buttons stay on screen without scrolling sideways. When every line
 * of the hunk is long, the short line just below it is used, and the label points up.
 */
function labelPlace(doc: vscode.TextDocument, h: Hunk, last: number, taken: Set<number>): { line: number; below: boolean } {
	const first = Math.min(h.newStart, last);
	const width = (n: number) => visualWidth(doc.lineAt(n).text.replace(/\s+$/, ''), 4);
	if (width(first) <= LABEL_FITS_AFTER) {
		return { line: first, below: false };
	}
	const own = h.newLines.length > 0
		? Array.from({ length: h.newLines.length }, (_, i) => Math.min(h.newStart + i, last))
		: [first];
	const best = own.reduce((b, n) => (width(n) < width(b) ? n : b), first);
	const after = h.newStart + h.newLines.length;
	if (width(best) > LABEL_FITS_AFTER && after <= last && !taken.has(after) && width(after) <= LABEL_FITS_AFTER) {
		return { line: after, below: true };
	}
	return { line: best, below: false };
}

/**
 * One part of the black label. Decorations have no font size or padding options, so those
 * ride along in `textDecoration`, which VS Code writes into the style rule as it is.
 */
function pill(text: string, c: { bg: Paint; fg: Paint }, margin: string): vscode.DecorationInstanceRenderOptions {
	return {
		after: {
			contentText: ` ${text} `.replace(/ /g, '\u00a0'),
			backgroundColor: c.bg,
			color: c.fg,
			margin,
			fontWeight: '500',
			textDecoration: `none; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, Ubuntu, 'Helvetica Neue', sans-serif; font-size: 11px; padding: 1px 7px; border-radius: 4px; vertical-align: middle`,
		},
	};
}

/** Hover on the black label: the deleted lines, then working Keep / Undo links. */
function actionsHover(uri: vscode.Uri, h: Hunk, labels: string[], languageId: string): vscode.MarkdownString {
	const md = h.origLines.length > 0 ? deletedHover(h, labels, languageId) : new vscode.MarkdownString(formatLabels(labels));
	const args = encodeURIComponent(JSON.stringify([uri.toString(), h.newStart]));
	md.isTrusted = { enabledCommands: ['lucidInlineDiff.keepHunk', 'lucidInlineDiff.undoHunk'] };
	md.supportThemeIcons = true;
	md.appendMarkdown(`\n\n[$(check) ${vscode.l10n.t('Keep')}](command:lucidInlineDiff.keepHunk?${args} "${vscode.l10n.t('Keep this change')} (${MOD}Y)")`);
	md.appendMarkdown(`  ·  [$(discard) ${vscode.l10n.t('Undo')}](command:lucidInlineDiff.undoHunk?${args} "${vscode.l10n.t('Undo this change')} (${MOD}N)")`);
	return md;
}

/** "Claude Code + You": who made a change, with the built-in sources translated. */
export function formatLabels(labels: readonly string[]): string {
	return sortSources(labels).map(l => (l === YOU ? vscode.l10n.t('You') : l === EXTERNAL ? vscode.l10n.t('External') : l)).join(' + ');
}

function deletedHover(h: Hunk, labels: string[], languageId: string): vscode.MarkdownString {
	const md = new vscode.MarkdownString();
	md.appendText(vscode.l10n.t('{0} removed {1} line(s):', formatLabels(labels), h.origLines.length));
	md.appendMarkdown('\n');
	// A hover with thousands of lines is slow to open and useless to read.
	const shown = h.origLines.slice(0, HOVER_MAX_LINES).map(stripEol);
	md.appendCodeblock(shown.join('\n'), languageId);
	if (h.origLines.length > HOVER_MAX_LINES) {
		md.appendText(vscode.l10n.t('… and {0} more line(s).', h.origLines.length - HOVER_MAX_LINES));
	}
	return md;
}

/** Set once VS Code refuses to create an inset; the review blocks stay off for this session. */
let insetsRefused = false;

/**
 * The proposed `editorInsets` API: a webview that takes real vertical space after a line.
 * At the top of a change: the review bar, then one row for each deleted line. At the
 * bottom of a long change: the review bar alone.
 */
function createHunkInset(editor: vscode.TextEditor, h: Hunk, info: HunkInfo, onReady: () => void, place: 'top' | 'bottom' = 'top'): InsetEntry | undefined {
	const create = (vscode.window as any).createWebviewTextEditorInset as
		| ((editor: vscode.TextEditor, line: number, height: number, options?: vscode.WebviewOptions) => { webview: vscode.Webview; dispose(): void })
		| undefined;
	if (!create) {
		return undefined;
	}
	// The block sits after `line` (0-based). -1 puts it above the first line.
	const lastLine = editor.document.lineCount - 1;
	const afterLine = place === 'top'
		? Math.min(h.newStart - 1, lastLine)
		: Math.min(h.newStart + h.newLines.length - 1, lastLine);
	const deleted = place === 'top' ? h.origLines.map(stripEol) : [];
	// No local files: the block only shows text it is given.
	let inset: { webview: vscode.Webview; dispose(): void };
	try {
		inset = create(editor, afterLine, HEAD_LINES + deleted.length, { enableScripts: true, localResourceRoots: [] });
	} catch {
		// The function exists but VS Code was not started with the API enabled (it throws on
		// call, not on access). From now on every change uses the marker.
		insetsRefused = true;
		return undefined;
	}
	const cfg = vscode.workspace.getConfiguration('editor', editor.document.uri);
	const tabSize = typeof editor.options.tabSize === 'number' ? editor.options.tabSize : cfg.get<number>('tabSize', 4);
	const nonce = crypto.randomBytes(16).toString('base64');
	inset.webview.html = hunkHtml(deleted, tabSize, nonce, info);
	const uri = editor.document.uri.toString();
	let latest = info;
	const entry: InsetEntry = {
		ready: false,
		created: Date.now(),
		post: next => {
			if (sameInfo(next, latest)) {
				return;
			}
			latest = next;
			void inset.webview.postMessage({ cmd: 'info', info: infoView(next) });
		},
		dispose: () => {
			sub.dispose();
			inset.dispose();
		},
	};
	const sub = inset.webview.onDidReceiveMessage((m: { cmd?: string }) => {
		if (m.cmd === 'ready') {
			entry.ready = true;
			void inset.webview.postMessage({ cmd: 'info', info: infoView(latest) });
			onReady();
		} else if (m.cmd === 'keep' || m.cmd === 'undo') {
			void vscode.commands.executeCommand(m.cmd === 'keep' ? 'lucidInlineDiff.keepHunk' : 'lucidInlineDiff.undoHunk', uri, h.newStart);
		}
	});
	return entry;
}

function sameInfo(a: HunkInfo, b: HunkInfo): boolean {
	return a.source === b.source && a.added === b.added && a.removed === b.removed && a.index === b.index && a.total === b.total;
}

/** The text of the review bar, ready for the page. */
function infoView(i: HunkInfo): { source: string; added: string; removed: string; position: string } {
	return { source: i.source, ...hunkCounts(i) };
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function hunkHtml(lines: string[], tabSize: number, nonce: string, info: HunkInfo): string {
	const v = infoView(info);
	const rows = lines.map(l => `<div class="l"><span>${escapeHtml(l) || '&nbsp;'}</span></div>`).join('');
	const t = (s: string) => escapeHtml(vscode.l10n.t(s));
	return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: transparent; }
body { display: grid; grid-template-rows: ${HEAD_LINES}fr${' 1fr'.repeat(lines.length)}; height: 100vh; }
.head { display: flex; align-items: center; justify-content: flex-start; padding: 0 0 0 2px; min-height: 0; }
.pill { display: flex; align-items: center; gap: 2px; height: calc(100% - 5px); max-height: 26px; box-sizing: border-box;
  background: var(--vscode-lucidInlineDiff-barBackground, #000); color: var(--vscode-lucidInlineDiff-barForeground, #e8e8e8);
  border: 1px solid var(--vscode-lucidInlineDiff-barBorder, rgba(255, 255, 255, 0.14)); border-radius: 6px;
  padding: 0 2px 0 9px; font-family: var(--vscode-font-family); font-size: 12px; line-height: 1;
  box-shadow: 0 1px 3px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.3)); white-space: nowrap; user-select: none; }
.src { font-weight: 600; margin-right: 7px; }
.add { color: var(--vscode-lucidInlineDiff-addedCountForeground, #3fb950); margin-right: 4px; font-variant-numeric: tabular-nums; }
.del { color: var(--vscode-lucidInlineDiff-removedCountForeground, #f85149); margin-right: 4px; font-variant-numeric: tabular-nums; }
.pos { opacity: 0.6; margin-right: 5px; font-variant-numeric: tabular-nums; }
.add:empty, .del:empty, .pos:empty { display: none; }
button { font: inherit; font-size: 12px; font-weight: 500; height: calc(100% - 4px); border: none; border-radius: 4px;
  padding: 0 8px; margin-left: 2px; cursor: pointer; display: flex; align-items: center; gap: 5px; }
button .k { opacity: 0.65; font-size: 11px; }
button:disabled { opacity: 0.5; cursor: default; }
.undo { background: var(--vscode-lucidInlineDiff-undoButtonBackground, #262626); color: var(--vscode-lucidInlineDiff-undoButtonForeground, #ededed); }
.undo:hover:not(:disabled) { background: var(--vscode-lucidInlineDiff-undoButtonHoverBackground, #363636); }
.keep { background: var(--vscode-lucidInlineDiff-keepButtonBackground, #238636); color: var(--vscode-lucidInlineDiff-keepButtonForeground, #fff); }
.keep:hover:not(:disabled) { background: var(--vscode-lucidInlineDiff-keepButtonHoverBackground, #2ea043); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder, #0078d4); outline-offset: 1px; }
.l { line-height: 1; display: flex; align-items: center; padding-left: 3px; min-height: 0;
  white-space: pre; tab-size: ${tabSize}; overflow: hidden;
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
  font-weight: var(--vscode-editor-font-weight); color: var(--vscode-editor-foreground);
  background: var(--vscode-lucidInlineDiff-removedLineBackground, var(--vscode-diffEditor-removedLineBackground, rgba(255, 0, 0, 0.2)));
  box-shadow: inset 3px 0 0 var(--vscode-lucidInlineDiff-removedLineBorder, var(--vscode-editorGutter-deletedBackground, #f14c4c)); }
.l > span { opacity: 0.85; }
</style></head><body>
<div class="head"><div class="pill">
<span class="src" id="src">${escapeHtml(v.source)}</span><span class="add" id="add">${v.added}</span><span class="del" id="del">${v.removed}</span><span class="pos" id="pos">${v.position}</span>
<button class="undo" id="u" title="${t('Undo this change')} (${MOD}N)">${t('Undo')}<span class="k">${MOD}N</span></button>
<button class="keep" id="k" title="${t('Keep this change')} (${MOD}Y)">${t('Keep')}<span class="k">${MOD}Y</span></button>
</div></div>${rows}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
// One click per block: a second one would act on whichever change moved into this place.
// If the change is still here a moment later (the action failed), the buttons work again.
const send = cmd => () => {
  const buttons = [document.getElementById('k'), document.getElementById('u')];
  buttons.forEach(b => (b.disabled = true));
  vscode.postMessage({ cmd });
  setTimeout(() => buttons.forEach(b => (b.disabled = false)), 1500);
};
document.getElementById('k').onclick = send('keep');
document.getElementById('u').onclick = send('undo');
window.addEventListener('message', e => {
  const m = e.data;
  if (m && m.cmd === 'info') {
    for (const id of ['src', 'add', 'del', 'pos']) {
      const key = { src: 'source', add: 'added', del: 'removed', pos: 'position' }[id];
      document.getElementById(id).textContent = m.info[key];
    }
  }
});
vscode.postMessage({ cmd: 'ready' });
</script></body></html>`;
}
