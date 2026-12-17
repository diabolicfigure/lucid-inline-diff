import * as vscode from 'vscode';
import { ChangeStore } from '../core/store';
import { EditorView } from './editorView';

/**
 * Keep / Undo buttons above each hunk that has no inline review block: the
 * `editorInsets` API is off, the editor shows markers, or the block could not be used.
 * Who made the change is on the black label at the end of the hunk's first line.
 */
export class HunkCodeLens implements vscode.CodeLensProvider, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this.emitter.event;
	private readonly subs: vscode.Disposable[];

	constructor(private readonly store: ChangeStore, private readonly view: EditorView) {
		this.subs = [
			store.onDidChange(() => this.emitter.fire()),
			view.onDidChangeLayout(() => this.emitter.fire()),
			// Hunks move with the text; ask VS Code for fresh lenses as soon as it changes.
			vscode.workspace.onDidChangeTextDocument(e => {
				if (e.contentChanges.length > 0 && store.forEditor(e.document.uri)) {
					this.emitter.fire();
				}
			}),
		];
	}

	provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
		const file = this.store.forEditor(doc.uri);
		if (!file) {
			return [];
		}
		// Hunks with a review block carry their own buttons; two sets would only crowd the code.
		const inline = this.view.inlineHunks(doc, file);
		const last = Math.max(doc.lineCount - 1, 0);
		const longFrom = Math.max(1, vscode.workspace.getConfiguration('lucidInlineDiff').get<number>('bottomButtonsMinLines', 4));
		const mod = process.platform === 'darwin' ? '⌥' : 'Alt+';
		const lenses: vscode.CodeLens[] = [];
		file.hunks.forEach((h, i) => {
			if (inline.has(i)) {
				return;
			}
			const args = [doc.uri.toString(), h.newStart];
			const at = (line: number) => {
				const range = new vscode.Range(line, 0, line, 0);
				lenses.push(
					new vscode.CodeLens(range, { title: `$(check) ${vscode.l10n.t('Keep')}`, tooltip: `${vscode.l10n.t('Keep this change')} (${mod}Y)`, command: 'lucidInlineDiff.keepHunk', arguments: args }),
					new vscode.CodeLens(range, { title: `$(discard) ${vscode.l10n.t('Undo')}`, tooltip: `${vscode.l10n.t('Undo this change')} (${mod}N)`, command: 'lucidInlineDiff.undoHunk', arguments: args }),
				);
			};
			at(Math.min(h.newStart, last));
			// A long change gets the buttons below its end too, so they are there at both ends.
			const below = h.newStart + h.newLines.length;
			if (h.newLines.length >= longFrom && below <= last) {
				at(below);
			}
		});
		return lenses;
	}

	dispose(): void {
		this.subs.forEach(s => s.dispose());
		this.emitter.dispose();
	}
}
