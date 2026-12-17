import * as vscode from 'vscode';
import * as path from 'path';
import { ChangeStore, TrackedFile } from '../core/store';
import { countLines } from '../core/hunks';
import { formatLabels } from './editorView';

/** The list of files with pending changes, with per-file Keep / Undo. */
export class ChangesTree implements vscode.TreeDataProvider<TrackedFile>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.emitter.event;
	private readonly sub: vscode.Disposable;

	constructor(private readonly store: ChangeStore) {
		this.sub = store.onDidChange(() => this.emitter.fire());
	}

	getChildren(element?: TrackedFile): TrackedFile[] {
		return element ? [] : this.store.list();
	}

	getTreeItem(f: TrackedFile): vscode.TreeItem {
		const { added, removed } = countLines(f.hunks);
		const rel = vscode.workspace.asRelativePath(f.uri, false);
		const dir = path.dirname(rel);
		const sources = formatLabels([...new Set(f.labels.flat())]);
		const item = new vscode.TreeItem(f.uri);
		const state = f.deleted ? vscode.l10n.t('deleted') : f.existed ? '' : vscode.l10n.t('new');
		item.description = [dir === '.' ? '' : dir, state, `+${added} −${removed}`, sources].filter(Boolean).join('  ');
		item.tooltip = new vscode.MarkdownString().appendText(
			`${rel}\n${vscode.l10n.t('{0} change(s) by {1}', f.hunks.length, sources)}`);
		item.contextValue = 'lucidChangedFile';
		item.command = { command: 'lucidInlineDiff.openFile', title: vscode.l10n.t('Open'), arguments: [f.uri.toString()] };
		return item;
	}

	dispose(): void {
		this.sub.dispose();
		this.emitter.dispose();
	}
}
