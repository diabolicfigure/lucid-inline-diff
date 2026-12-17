import * as vscode from 'vscode';
import { ChangeStore } from '../core/store';
import { formatLabels } from './editorView';

/**
 * A badge with the number of pending changes on each changed file, in its editor tab and
 * in the Explorer, the way Git marks modified files. The file name takes the
 * `lucidInlineDiff.changedFileForeground` color, so changed files stand out at a glance.
 */
export class FileBadges implements vscode.FileDecorationProvider, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
	readonly onDidChangeFileDecorations = this.emitter.event;
	private readonly sub: vscode.Disposable;
	/** Files that had a badge last time, so a file that is done loses it. */
	private shown = new Map<string, vscode.Uri>();
	/** Changed files by path with their place in the list, built once per change. */
	private index = new Map<string, number>();

	constructor(private readonly store: ChangeStore) {
		this.sub = store.onDidChange(() => this.refresh());
		this.refresh();
	}

	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		if (uri.scheme !== 'file') {
			return undefined;
		}
		const index = this.index.get(uri.fsPath);
		const f = index === undefined ? undefined : this.store.get(uri);
		if (index === undefined || !f) {
			return undefined;
		}
		const n = f.hunks.length;
		const who = formatLabels([...new Set(f.labels.flat())]);
		const tooltip = [
			n === 1 ? vscode.l10n.t('1 pending change by {0}', who) : vscode.l10n.t('{0} pending changes by {1}', n, who),
			vscode.l10n.t('Changed file {0} of {1}', index + 1, this.index.size),
		].join(' · ');
		// A badge holds two characters at most.
		return new vscode.FileDecoration(n > 99 ? '99' : String(n), tooltip, new vscode.ThemeColor('lucidInlineDiff.changedFileForeground'));
	}

	private refresh(): void {
		const files = this.store.list();
		this.index = new Map(files.map((f, i) => [f.uri.fsPath, i] as const));
		const now = new Map(files.map(f => [f.uri.fsPath, f.uri] as const));
		const touched = new Map([...this.shown, ...now]);
		this.shown = now;
		if (touched.size > 0) {
			this.emitter.fire([...touched.values()]);
		}
	}

	dispose(): void {
		this.sub.dispose();
		this.emitter.dispose();
	}
}
