import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import { ChangeStore, ConflictError, DELETED_SCHEME, Origin, TrackedFile } from './core/store';
import { Hunk, hunkAtLine, setDiffTimeout } from './core/hunks';
import { HookServer } from './hookServer';
import { EditorView } from './ui/editorView';
import { HunkCodeLens } from './ui/codeLens';
import { ChangesTree } from './ui/changesTree';
import { ReviewBar } from './ui/reviewBar';
import { FileBadges } from './ui/fileBadges';
import { ColorEditor } from './ui/colorEditor';
import { hooksInstalled, installHooks, refreshInstalledHooks, removeHooks } from './hooksInstaller';
import { enableProposedApi } from './core/argv';
import { COUNTER_JOINED_MAX, COUNTER_MAX, counterKeys } from './ui/layout';

const TOKEN_KEY = 'lucidInlineDiff.token';
const PORT_KEY = 'lucidInlineDiff.port';
const NO_PROMPT_KEY = 'lucidInlineDiff.noHookPrompt';
const NO_INSETS_PROMPT_KEY = 'lucidInlineDiff.noInsetsPrompt';

let activeStore: ChangeStore | undefined;

/** What `activate` returns. Only the end-to-end tests use it. */
export interface TestApi {
	store: ChangeStore;
	view: EditorView;
	badges: FileBadges;
	hookUrl(): string;
}

export async function activate(context: vscode.ExtensionContext): Promise<TestApi> {
	const out = vscode.window.createOutputChannel('Lucid Inline Diff', { log: true });
	const log = (m: string) => out.info(m);
	const config = () => vscode.workspace.getConfiguration('lucidInlineDiff');
	const applyDiffTimeout = () => setDiffTimeout(config().get<number>('diffTimeoutMs', 3000));
	applyDiffTimeout();
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
		if (e.affectsConfiguration('lucidInlineDiff.diffTimeoutMs')) {
			applyDiffTimeout();
		}
	}));
	/** Set while the first edited file is being opened, so a burst of edits opens only one. */
	let opening = false;

	/** Files already warned about this session, so an agent editing one file ten times warns once. */
	const warned = new Set<string>();
	const warnOnce = (key: string, message: string) => {
		if (warned.has(key)) {
			return;
		}
		warned.add(key);
		log(message);
		void vscode.window.showWarningMessage(message);
	};
	const store = new ChangeStore(context.workspaceState, {
		maxFileSize: () => Math.max(1, config().get<number>('maxFileSizeKB', 10240)) * 1024,
		inScope: p => config().get<boolean>('trackOutsideWorkspace', false) || insideWorkspace(p),
		log,
		skipped: (p, reason) => warnOnce(`skip:${p}`, vscode.l10n.t(
			'{0} is {1}, so its changes are not shown for review. The agent\'s edit is still saved in the file.',
			vscode.workspace.asRelativePath(p), reason)),
	});
	activeStore = store;
	context.subscriptions.push(out, store,
		// Once saved or reverted, a file can be warned about again the next time it happens.
		vscode.workspace.onDidSaveTextDocument(d => warned.delete(`dirty:${d.uri.fsPath}`)),
		vscode.workspace.onDidCloseTextDocument(d => warned.delete(`dirty:${d.uri.fsPath}`)));

	// One token and port per workspace, so the hook URL in settings.local.json survives reloads.
	let token = context.workspaceState.get<string>(TOKEN_KEY);
	if (!token || !/^[0-9a-f]{32}$/.test(token)) {
		token = crypto.randomBytes(16).toString('hex');
		await context.workspaceState.update(TOKEN_KEY, token);
	}
	const server = new HookServer(store, uri => {
		// VS Code does not reload a file with unsaved typing, so the editor still shows the
		// user's text while the agent's edit is on disk. Saving would overwrite the agent's edit.
		if (openDocument(uri)?.isDirty) {
			warnOnce(`dirty:${uri.fsPath}`, vscode.l10n.t(
				'{0} has unsaved changes, so the editor still shows your text and not the agent\'s edit, which is on disk. Use File: Revert File to see the agent\'s edit, or Save to keep yours (VS Code asks which to keep).',
				vscode.workspace.asRelativePath(uri)));
		}
		void onAgentEdited(uri);
	}, token, log);
	context.subscriptions.push(server);
	const port = await server.start(context.workspaceState.get<number>(PORT_KEY) ?? defaultPort());
	await context.workspaceState.update(PORT_KEY, port);
	log(`Listening for hooks on 127.0.0.1:${port}`);
	await refreshInstalledHooks(server.url).catch(err => log(`Could not refresh hooks: ${err}`));

	await store.restore(p => openDocument(vscode.Uri.file(p))?.getText());

	const view = new EditorView(store);
	const lens = new HunkCodeLens(store, view);
	const tree = new ChangesTree(store);
	const bar = new ReviewBar(store);
	const badges = new FileBadges(store);
	context.subscriptions.push(
		view, lens, tree, bar, badges,
		vscode.window.registerFileDecorationProvider(badges),
		vscode.languages.registerCodeLensProvider({ scheme: 'file' }, lens),
		vscode.window.createTreeView('lucidInlineDiff.changes', { treeDataProvider: tree }),
		vscode.workspace.registerTextDocumentContentProvider(DELETED_SCHEME, {
			// The file is gone, so the document is empty; the deleted lines show as one red block.
			provideTextDocumentContent: () => '',
		}),
	);

	// ---- keep the hunks right while files change -----------------------------------

	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Hands the document's text to the store now, ending any wait for more typing. */
	const syncDocument = (doc: vscode.TextDocument): Promise<void> => {
		const p = doc.uri.fsPath;
		clearTimeout(timers.get(p));
		timers.delete(p);
		// Typing makes a document dirty; a reload from disk does not. A dirty document is
		// never reloaded by VS Code, so its changes are always the user's own. A reload
		// while an agent is writing the file is that agent's edit: show it right away,
		// PostToolUse then confirms it from disk.
		const agent = doc.isDirty ? undefined : store.agentWriting(p);
		const origin: Origin = doc.isDirty ? { kind: 'user' } : agent ?? { kind: 'external' };
		return store.documentChanged(p, doc.getText(), origin);
	};
	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => {
		const doc = e.document;
		if (doc.uri.scheme !== 'file' || e.contentChanges.length === 0 || !store.isTracked(doc.uri)) {
			return;
		}
		if (!doc.isDirty) {
			// A reload from disk (an agent's write) arrives in one piece: show it at once.
			void syncDocument(doc);
			return;
		}
		// Typing: wait for a short pause so each keystroke does not cost a diff.
		const p = doc.uri.fsPath;
		clearTimeout(timers.get(p));
		timers.set(p, setTimeout(() => void syncDocument(doc), 50));
	}));
	/** Before Keep or Undo: make sure the store has what the user just typed. */
	const flushTyping = async (uri: vscode.Uri | undefined): Promise<void> => {
		const doc = uri && timers.has(uri.fsPath) ? openDocument(uri) : undefined;
		if (doc) {
			await syncDocument(doc);
		}
	};

	// Files changed on disk with no editor open: another tool, git, a script.
	const watcher = vscode.workspace.createFileSystemWatcher('**/*');
	// Changes to an open file arrive as document changes instead. Deleting or re-creating an
	// open file does not change its document, though, so those always go through the disk.
	const onDisk = (event: 'change' | 'create' | 'delete') => (uri: vscode.Uri) => {
		if (!store.isTracked(uri)) {
			return;
		}
		const doc = openDocument(uri);
		if (doc && (event === 'change' || (event === 'create' && doc.isDirty))) {
			return;
		}
		// An agent mid-turn: show its write now rather than when its tool call reports back.
		const agent = store.agentWriting(uri.fsPath);
		void store.diskChanged(uri.fsPath, agent ?? { kind: 'external' }).then(() => {
			if (agent && event !== 'delete' && store.get(uri)) {
				void onAgentEdited(uri);
			}
		});
	};
	context.subscriptions.push(watcher,
		watcher.onDidChange(onDisk('change')), watcher.onDidCreate(onDisk('create')), watcher.onDidDelete(onDisk('delete')));

	// ---- context keys ------------------------------------------------------------------

	const updateContext = () => {
		const uri = vscode.window.activeTextEditor?.document.uri;
		void vscode.commands.executeCommand('setContext', 'lucidInlineDiff.hasChanges', store.list().length > 0);
		void vscode.commands.executeCommand('setContext', 'lucidInlineDiff.fileHasChanges', !!(uri && store.forEditor(uri)));
		// "3 of 12" in the editor title, left of the file arrows.
		const files = store.list();
		const at = uri ? trackedUri(uri).fsPath : undefined;
		const keys = counterKeys(files.findIndex(f => f.uri.fsPath === at), files.length);
		void vscode.commands.executeCommand('setContext', 'lucidInlineDiff.fileOf', keys.of);
		void vscode.commands.executeCommand('setContext', 'lucidInlineDiff.filePos', keys.pos);
		void vscode.commands.executeCommand('setContext', 'lucidInlineDiff.fileTotal', keys.total);
	};
	context.subscriptions.push(store.onDidChange(updateContext), vscode.window.onDidChangeActiveTextEditor(updateContext));

	// The editor group the user last worked in, so files open there and not beside an agent's chat panel.
	let lastCodeColumn = vscode.window.activeTextEditor?.viewColumn;
	context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(e => {
		if (e?.viewColumn) {
			lastCodeColumn = e.viewColumn;
		}
	}));

	/**
	 * Where to show a changed file: the group that already has it open, else the group the
	 * user last edited code in, else any group showing a text file. Never a new split.
	 */
	function codeColumn(uri: vscode.Uri): vscode.ViewColumn | undefined {
		const groups = vscode.window.tabGroups.all;
		const isText = (t: vscode.Tab | undefined) => t?.input instanceof vscode.TabInputText;
		const holding = groups.find(g => g.tabs.some(t => {
			const input = t.input as { uri?: vscode.Uri } | undefined;
			return input?.uri?.fsPath === uri.fsPath && (input.uri.scheme === 'file' || input.uri.scheme === DELETED_SCHEME);
		}));
		if (holding) {
			return holding.viewColumn;
		}
		if (lastCodeColumn && groups.some(g => g.viewColumn === lastCodeColumn)) {
			return lastCodeColumn;
		}
		return (groups.find(g => isText(g.activeTab)) ?? groups.find(g => g.tabs.some(isText)) ?? groups[0])?.viewColumn;
	}

	// A "deleted file" tab only makes sense while the file is still gone and pending review.
	const closeStaleDeletedTabs = async () => {
		const stale = vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => {
			const uri = (t.input as { uri?: vscode.Uri } | undefined)?.uri;
			return uri?.scheme === DELETED_SCHEME && !store.get(vscode.Uri.file(uri.path))?.deleted;
		});
		if (stale.length > 0) {
			await vscode.window.tabGroups.close(stale).then(undefined, () => undefined);
		}
	};
	context.subscriptions.push(store.onDidChange(() => void closeStaleDeletedTabs()));
	updateContext();

	// ---- commands --------------------------------------------------------------------------

	const reg = (id: string, fn: (...args: any[]) => unknown) =>
		context.subscriptions.push(vscode.commands.registerCommand(id, fn));

	const hunkUri = (uriStr?: string) => (uriStr !== undefined ? vscode.Uri.parse(uriStr) : vscode.window.activeTextEditor?.document.uri);
	/** An Undo that could not be written leaves the change pending; say so instead of failing silently. */
	const undoFailed = (err: unknown) => {
		const detail = err instanceof Error ? err.message : String(err);
		log(`Undo failed: ${detail}`);
		void vscode.window.showWarningMessage(err instanceof ConflictError
			? vscode.l10n.t('The change could not be undone because the file changed at the same time. Nothing was written; try again.')
			: vscode.l10n.t('The change could not be undone: {0}. It is still pending review.', detail));
	};

	// Keep and Undo leave the caret and the view where they are: the user moves on with the
	// arrows or Alt+J / Alt+K when they want to.
	reg('lucidInlineDiff.keepHunk', async (uriStr?: string, newStart?: number) => {
		await flushTyping(hunkUri(uriStr));
		const target = resolveHunk(store, uriStr, newStart);
		if (target) {
			await store.keep(target.file.uri, target.hunk);
		}
	});
	reg('lucidInlineDiff.undoHunk', async (uriStr?: string, newStart?: number) => {
		await flushTyping(hunkUri(uriStr));
		const target = resolveHunk(store, uriStr, newStart);
		if (target) {
			await store.undo(target.file.uri, target.hunk).catch(undoFailed);
		}
	});
	reg('lucidInlineDiff.keepFile', async (arg?: vscode.Uri | string | TrackedFile) => {
		const uri = argUri(arg);
		if (uri && store.get(uri)) {
			await store.keepFile(uri);
		}
	});
	reg('lucidInlineDiff.undoFile', async (arg?: vscode.Uri | string | TrackedFile) => {
		const uri = argUri(arg);
		await flushTyping(uri);
		if (uri && store.get(uri)) {
			await store.undoFile(uri).catch(undoFailed);
		}
	});
	// The shortcuts run through aliases, so the editor title shows plain "Keep File" / "Undo File"
	// buttons without a key label squeezed under them.
	reg('lucidInlineDiff.keepFile.shortcut', () => vscode.commands.executeCommand('lucidInlineDiff.keepFile'));
	reg('lucidInlineDiff.undoFile.shortcut', () => vscode.commands.executeCommand('lucidInlineDiff.undoFile'));
	// The editor title buttons. They stay while any file has changes, greyed out in a file with
	// none, so the counter and the arrows around them keep their place from file to file.
	reg('lucidInlineDiff.keepFile.title', () => vscode.commands.executeCommand('lucidInlineDiff.keepFile'));
	reg('lucidInlineDiff.undoFile.title', () => vscode.commands.executeCommand('lucidInlineDiff.undoFile'));
	reg('lucidInlineDiff.keepAll', async () => {
		for (const f of store.list()) {
			await store.keepFile(f.uri);
		}
	});
	reg('lucidInlineDiff.undoAll', async () => {
		const files = store.list();
		if (files.length === 0) {
			return;
		}
		const undo = vscode.l10n.t('Undo All');
		const ok = await vscode.window.showWarningMessage(
			(files.length === 1 ? vscode.l10n.t('Undo every pending change in 1 file?') : vscode.l10n.t('Undo every pending change in {0} files?', files.length)),
			{ modal: true, detail: vscode.l10n.t('Files go back to how they were before the changes. New files are deleted.') },
			undo);
		if (ok === undo) {
			// One file that cannot be written must not stop the others.
			let failed: unknown;
			for (const f of files) {
				await flushTyping(f.uri);
				await store.undoFile(f.uri).catch(err => (failed = err));
			}
			if (failed !== undefined) {
				undoFailed(failed);
			}
		}
	});
	reg('lucidInlineDiff.nextFile', () => stepFile(1));
	reg('lucidInlineDiff.prevFile', () => stepFile(-1));
	reg('lucidInlineDiff.nextHunk', () => stepHunk(1));
	reg('lucidInlineDiff.prevHunk', () => stepHunk(-1));
	reg('lucidInlineDiff.openFile', (uriStr: string) => openTracked(vscode.Uri.parse(uriStr)));
	// The counter buttons in the editor title (one per number, see counterKeys) open the list.
	const showList = () => vscode.commands.executeCommand('lucidInlineDiff.changes.focus');
	for (let n = 1; n <= COUNTER_JOINED_MAX; n++) {
		for (let i = 0; i <= n; i++) {
			reg(`lucidInlineDiff.fileOf.${i}.${n}`, showList);
		}
	}
	for (let n = 0; n <= COUNTER_MAX + 1; n++) {
		reg(`lucidInlineDiff.filePos.${n}`, showList);
		if (n > COUNTER_JOINED_MAX) {
			reg(`lucidInlineDiff.fileTotal.${n}`, showList);
		}
	}
	reg('lucidInlineDiff.installHooks', () => installHooks(server.url));
	reg('lucidInlineDiff.removeHooks', () => removeHooks());
	reg('lucidInlineDiff.copyHookUrl', async () => {
		await vscode.env.clipboard.writeText(server.url);
		vscode.window.showInformationMessage(vscode.l10n.t('Hook URL copied to the clipboard.'));
	});
	reg('lucidInlineDiff.showLog', () => out.show());

	reg('lucidInlineDiff.showStatus', () => showStatus());
	reg('lucidInlineDiff.enableReviewBlocks', () => enableReviewBlocks());
	const colorEditor = new ColorEditor();
	context.subscriptions.push(colorEditor);
	reg('lucidInlineDiff.customizeColors', () => colorEditor.show());

	const version = String(context.extension.packageJSON.version ?? '');
	log(`Lucid Inline Diff ${version} on VS Code ${vscode.version} (${vscode.env.appName}${vscode.env.remoteName ? `, remote ${vscode.env.remoteName}` : ''}). ${modeText()}`);
	offerReviewBlocks();
	void offerHooks();

	// For the end-to-end tests, which drive the extension inside a real VS Code.
	const testApi: TestApi = { store, view, badges, hookUrl: () => server.url };
	return testApi;

	// ---- helpers that need the store and server ------------------------------------------------

	function modeText(): string {
		if (!EditorView.inlineWanted()) {
			return vscode.l10n.t('Review blocks are off in settings (lucidInlineDiff.deletedLines is "marker"). Each change shows a black label with Keep / Undo buttons above it.');
		}
		if (!EditorView.insetsAvailable()) {
			return vscode.l10n.t('Review blocks are off: this VS Code has not enabled the editorInsets API for the extension. Each change shows a black label with Keep / Undo buttons above it.');
		}
		return vscode.l10n.t('Review blocks are on: each change gets a black bar with Keep and Undo buttons and its deleted lines in red.');
	}

	async function showStatus(): Promise<void> {
		const text = `Lucid Inline Diff ${version}. ${modeText()}`;
		log(text);
		const turnOn = vscode.l10n.t('Turn On Review Blocks');
		const openLog = vscode.l10n.t('Show Log');
		const actions = EditorView.inlineWanted() && !EditorView.insetsAvailable() ? [turnOn, openLog] : [openLog];
		const pick = await vscode.window.showInformationMessage(text, ...actions);
		if (pick === turnOn) {
			await enableReviewBlocks();
		} else if (pick === openLog) {
			out.show();
		}
	}

	/** Once per window, the first time there is a change to review and the blocks cannot be drawn. */
	function offerReviewBlocks(): void {
		if (context.globalState.get<boolean>(NO_INSETS_PROMPT_KEY)) {
			return;
		}
		// Both are read on every change: the setting can be switched back to inline later, and
		// VS Code only refuses the API when the first block is drawn.
		const sub = store.onDidChange(async () => {
			await new Promise(resolve => setTimeout(resolve, 0));
			if (store.list().length === 0 || !EditorView.inlineWanted() || EditorView.insetsAvailable()) {
				return;
			}
			sub.dispose();
			const turnOn = vscode.l10n.t('Turn On');
			const never = vscode.l10n.t("Don't Show Again");
			const desktop = vscode.env.uiKind === vscode.UIKind.Desktop;
			const pick = await vscode.window.showInformationMessage(
				desktop
					? vscode.l10n.t('Lucid Inline Diff can show each change in a black block with Keep and Undo buttons and the deleted lines in red, but this VS Code has the API for it turned off. Turn it on? It adds one line to argv.json and needs a restart.')
					: vscode.l10n.t('Lucid Inline Diff can show each change in a black block with Keep and Undo buttons, but this browser editor has the API for it turned off. Until then, changes show a black label with Keep / Undo buttons above them.'),
				...(desktop ? [turnOn, never] : [never]));
			if (pick === turnOn) {
				await enableReviewBlocks();
			} else if (pick === never) {
				await context.globalState.update(NO_INSETS_PROMPT_KEY, true);
			}
		});
		context.subscriptions.push(sub);
	}

	/**
	 * Opens argv.json (Preferences: Configure Runtime Arguments) and adds this extension to
	 * "enable-proposed-api". The file is left unsaved for the user to look at and save.
	 */
	async function enableReviewBlocks(): Promise<void> {
		const id = context.extension.id;
		const line = `"enable-proposed-api": ["${id}"]`;
		if (vscode.env.uiKind !== vscode.UIKind.Desktop) {
			void vscode.window.showInformationMessage(vscode.l10n.t('Browser editors cannot turn this on themselves. Start the editor with --enable-proposed-api {0}.', id));
			return;
		}
		await vscode.commands.executeCommand('workbench.action.configureRuntimeArguments');
		const editor = await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('argv.json') ? vscode.window.activeTextEditor : undefined);
		const result = editor ? enableProposedApi(editor.document.getText(), id) : { kind: 'unknown' as const };
		if (editor && result.kind === 'edited') {
			const doc = editor.document;
			const all = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
			await editor.edit(b => b.replace(all, result.text));
		}
		if (result.kind === 'unknown') {
			await vscode.env.clipboard.writeText(line);
		}
		const message = result.kind === 'edited'
			? vscode.l10n.t('Added {0} to argv.json. Save the file, then quit VS Code completely and open it again.', line)
			: result.kind === 'already'
				? vscode.l10n.t('argv.json already enables the API for this extension. Quit VS Code completely and open it again for it to take effect.')
				: vscode.l10n.t('Add {0} inside the braces of argv.json (it is on your clipboard), save, then quit VS Code completely and open it again.', line);
		log(message);
		void vscode.window.showInformationMessage(message, { modal: true });
	}

	async function offerHooks(): Promise<void> {
		if (!config().get<boolean>('promptForHooks', true) || context.workspaceState.get<boolean>(NO_PROMPT_KEY)) {
			return;
		}
		if (await hooksInstalled(server.url)) {
			return;
		}
		const add = vscode.l10n.t('Add Hooks');
		const never = vscode.l10n.t("Don't Ask Again");
		const pick = await vscode.window.showInformationMessage(
			vscode.l10n.t('Show Claude Code edits inline in this workspace? Lucid Inline Diff needs three local hooks in .claude/settings.local.json.'),
			add, never);
		if (pick === add) {
			await installHooks(server.url, false);
		} else if (pick === never) {
			await context.workspaceState.update(NO_PROMPT_KEY, true);
		}
	}

	/**
	 * When an agent edits a file. By default the file is opened only if no file is open at
	 * all, so an agent working through many files does not pull the user from tab to tab;
	 * the review bar and Alt+] lead to the others.
	 */
	async function onAgentEdited(uri: vscode.Uri): Promise<void> {
		const mode = openOnEditMode();
		if (mode === 'never' || opening) {
			return;
		}
		if (mode === 'whenNoEditorOpen' && anyFileOpen()) {
			return;
		}
		const file = store.get(uri);
		if (!file || file.deleted) {
			return;
		}
		opening = true;
		try {
			const editor = await vscode.window.showTextDocument(uri, { preview: false, preserveFocus: true, viewColumn: codeColumn(uri) });
			revealHunk(editor, file.hunks[0]);
		} finally {
			opening = false;
		}
	}

	function openOnEditMode(): 'whenNoEditorOpen' | 'always' | 'never' {
		const raw = config().get<unknown>('openOnEdit', 'whenNoEditorOpen');
		// Before 0.2 this setting was a boolean.
		if (raw === true) {
			return 'whenNoEditorOpen';
		}
		if (raw === false) {
			return 'never';
		}
		return raw === 'always' || raw === 'never' ? raw : 'whenNoEditorOpen';
	}

	async function openTracked(uri: vscode.Uri): Promise<void> {
		const file = store.get(uri);
		if (file?.deleted) {
			// The file is gone: show what it held, read-only.
			const doc = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: DELETED_SCHEME, path: uri.fsPath }));
			await vscode.window.showTextDocument(doc, { preview: true, viewColumn: codeColumn(uri) });
			return;
		}
		const editor = await vscode.window.showTextDocument(uri, { preview: false, viewColumn: codeColumn(uri) });
		revealHunk(editor, file?.hunks[0]);
	}

	async function stepFile(dir: 1 | -1): Promise<void> {
		const files = store.list();
		if (files.length === 0) {
			return;
		}
		const active = vscode.window.activeTextEditor && trackedUri(vscode.window.activeTextEditor.document.uri).fsPath;
		const idx = files.findIndex(f => f.uri.fsPath === active);
		const nextIdx = idx < 0 ? (dir === 1 ? 0 : files.length - 1) : (idx + dir + files.length) % files.length;
		await openTracked(files[nextIdx].uri);
	}

	async function stepHunk(dir: 1 | -1): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		const file = editor && store.get(editor.document.uri);
		if (!editor || !file) {
			return stepFile(dir);
		}
		const line = editor.selection.active.line;
		const target = dir === 1
			? file.hunks.find(h => h.newStart > line)
			: [...file.hunks].reverse().find(h => h.newStart < line);
		if (target) {
			revealHunk(editor, target);
		} else {
			await stepFile(dir);
		}
	}
}

export async function deactivate(): Promise<void> {
	await activeStore?.persist();
}

/** Whether any file is open in an editor tab. Panels such as an agent's chat do not count. */
function anyFileOpen(): boolean {
	return vscode.window.tabGroups.all.some(g => g.tabs.some(t =>
		t.input instanceof vscode.TabInputText || t.input instanceof vscode.TabInputTextDiff
		|| t.input instanceof vscode.TabInputNotebook || t.input instanceof vscode.TabInputNotebookDiff
		|| t.input instanceof vscode.TabInputCustom));
}

function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
	return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath === uri.fsPath && !d.isClosed);
}

/** The read-only view of a deleted file maps back to the file's own path. */
function trackedUri(uri: vscode.Uri): vscode.Uri {
	return uri.scheme === DELETED_SCHEME ? vscode.Uri.file(uri.path) : uri;
}

function insideWorkspace(p: string): boolean {
	return (vscode.workspace.workspaceFolders ?? []).some(f => {
		const rel = path.relative(f.uri.fsPath, p);
		return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
	});
}

function revealHunk(editor: vscode.TextEditor, hunk: Hunk | undefined): void {
	if (!hunk) {
		return;
	}
	const line = Math.min(hunk.newStart, Math.max(editor.document.lineCount - 1, 0));
	const pos = new vscode.Position(line, 0);
	editor.selection = new vscode.Selection(pos, pos);
	editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function resolveHunk(store: ChangeStore, uriStr?: string, newStart?: number): { file: TrackedFile; hunk: Hunk } | undefined {
	if (uriStr !== undefined && newStart !== undefined) {
		const file = store.get(vscode.Uri.parse(uriStr));
		const hunk = file?.hunks.find(h => h.newStart === newStart);
		return file && hunk ? { file, hunk } : undefined;
	}
	// From a keybinding: the hunk the caret is in.
	const editor = vscode.window.activeTextEditor;
	const file = editor && store.get(editor.document.uri);
	if (!editor || !file) {
		return undefined;
	}
	const hunk = hunkAtLine(file.hunks, editor.selection.active.line);
	return hunk ? { file, hunk } : undefined;
}

function argUri(arg?: vscode.Uri | string | TrackedFile): vscode.Uri | undefined {
	if (!arg) {
		const uri = vscode.window.activeTextEditor?.document.uri;
		return uri && trackedUri(uri);
	}
	if (typeof arg === 'string') {
		return vscode.Uri.parse(arg);
	}
	if (arg instanceof vscode.Uri) {
		return trackedUri(arg);
	}
	return arg.uri;
}

async function waitFor<T>(get: () => T | undefined, ms = 3000): Promise<T | undefined> {
	const until = Date.now() + ms;
	for (;;) {
		const v = get();
		if (v !== undefined || Date.now() > until) {
			return v;
		}
		await new Promise(r => setTimeout(r, 100));
	}
}

function defaultPort(): number {
	// A stable port per workspace keeps the hook URL in settings.local.json valid between sessions.
	const key = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath).join('|') || 'none';
	const h = crypto.createHash('sha1').update(key).digest().readUInt16BE(0);
	return 41000 + (h % 8000);
}
