import * as vscode from 'vscode';
import { ChangeStore } from '../core/store';
import { EXTERNAL, YOU } from '../core/attribution';

/**
 * The review bar at the bottom, built from status bar items:
 *   ‹  Claude Code · File 2/5 · 3 changes in this file · 7 in all  ›   Undo All  Keep All
 * The label names who made the pending changes. File-level Keep / Undo live in the editor title.
 */
export class ReviewBar implements vscode.Disposable {
	private readonly prev = vscode.window.createStatusBarItem('lucidInlineDiff.prev', vscode.StatusBarAlignment.Left, 1000);
	private readonly label = vscode.window.createStatusBarItem('lucidInlineDiff.label', vscode.StatusBarAlignment.Left, 999);
	private readonly next = vscode.window.createStatusBarItem('lucidInlineDiff.next', vscode.StatusBarAlignment.Left, 998);
	private readonly undoAll = vscode.window.createStatusBarItem('lucidInlineDiff.undoAll', vscode.StatusBarAlignment.Left, 997);
	private readonly keepAll = vscode.window.createStatusBarItem('lucidInlineDiff.keepAll', vscode.StatusBarAlignment.Left, 996);
	private readonly items = [this.prev, this.label, this.next, this.undoAll, this.keepAll];
	private readonly subs: vscode.Disposable[] = [];

	constructor(private readonly store: ChangeStore) {
		for (const i of this.items) {
			i.name = 'Lucid Inline Diff';
		}
		this.prev.text = '$(chevron-left)';
		this.prev.tooltip = vscode.l10n.t('Previous changed file');
		this.prev.command = 'lucidInlineDiff.prevFile';
		this.next.text = '$(chevron-right)';
		this.next.tooltip = vscode.l10n.t('Next changed file');
		this.next.command = 'lucidInlineDiff.nextFile';
		this.label.command = 'lucidInlineDiff.changes.focus';
		this.keepAll.text = `$(check-all) ${vscode.l10n.t('Keep All')}`;
		this.keepAll.tooltip = vscode.l10n.t('Keep every pending change');
		this.keepAll.command = 'lucidInlineDiff.keepAll';
		this.undoAll.text = `$(discard) ${vscode.l10n.t('Undo All')}`;
		this.undoAll.tooltip = vscode.l10n.t('Undo every pending change');
		this.undoAll.command = 'lucidInlineDiff.undoAll';
		this.subs.push(store.onDidChange(() => this.update()), vscode.window.onDidChangeActiveTextEditor(() => this.update()));
		this.update();
	}

	update(): void {
		const files = this.store.list();
		if (files.length === 0) {
			this.items.forEach(i => i.hide());
			return;
		}
		const active = vscode.window.activeTextEditor?.document.uri.fsPath;
		const idx = files.findIndex(f => f.uri.fsPath === active);
		const hunks = files.reduce((n, f) => n + f.hunks.length, 0);
		const where = idx >= 0
			? vscode.l10n.t('File {0} of {1}', idx + 1, files.length)
			: files.length === 1 ? vscode.l10n.t('1 file') : vscode.l10n.t('{0} files', files.length);
		const count = hunks === 1 ? vscode.l10n.t('1 change') : vscode.l10n.t('{0} changes', hunks);
		const here = idx >= 0 ? files[idx].hunks.length : 0;
		// "3 changes in this file · 7 in all" while a changed file is open.
		const counts = idx >= 0
			? `${here === 1 ? vscode.l10n.t('1 change in this file') : vscode.l10n.t('{0} changes in this file', here)} · ${vscode.l10n.t('{0} in all', hunks)}`
			: count;
		const summary = this.store.sourceSummary();
		const who = sourceTitle(summary);
		this.label.text = `${iconFor(summary)} ${who} · ${where} · ${counts}`;
		const md = new vscode.MarkdownString();
		md.appendText(vscode.l10n.t('Pending changes by source:') + '\n\n');
		for (const [source, n] of [...summary].sort((a, b) => b[1] - a[1])) {
			md.appendText(`${displayName(source)}: ${n}\n\n`);
		}
		md.appendText(vscode.l10n.t('Click to open the list.'));
		this.label.tooltip = md;
		this.items.forEach(i => i.show());
	}

	dispose(): void {
		this.items.forEach(i => i.dispose());
		this.subs.forEach(s => s.dispose());
	}
}

function displayName(source: string): string {
	return source === YOU ? vscode.l10n.t('You') : source === EXTERNAL ? vscode.l10n.t('External') : source;
}

/** "Claude Code", "Claude Code + You", "Claude Code, Codex + 1". */
export function sourceTitle(summary: Map<string, number>): string {
	const agents = [...summary.keys()].filter(s => s !== YOU && s !== EXTERNAL)
		.sort((a, b) => (summary.get(b) ?? 0) - (summary.get(a) ?? 0));
	const parts = agents.slice(0, 2);
	if (agents.length > 2) {
		parts.push(`+${agents.length - 2}`);
	}
	let title = parts.join(', ');
	const extra = [YOU, EXTERNAL].filter(s => summary.has(s)).map(s => (s === YOU ? vscode.l10n.t('You') : vscode.l10n.t('External')));
	if (extra.length > 0) {
		title = title ? `${title} + ${extra.join(' + ')}` : extra.join(' + ');
	}
	return title || vscode.l10n.t('Changes');
}

function iconFor(summary: Map<string, number>): string {
	const agents = [...summary.keys()].filter(s => s !== YOU && s !== EXTERNAL);
	return agents.length > 0 ? '$(sparkle)' : '$(diff)';
}
