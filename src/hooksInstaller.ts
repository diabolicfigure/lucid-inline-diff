import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';

const OUR_URL = /^http:\/\/127\.0\.0\.1:\d+\/hook\/[0-9a-f]{32}$/;
const MATCHER = 'Edit|Write|MultiEdit';

type HookHandler = { type: string; url?: string; timeout?: number; [k: string]: unknown };
type MatcherGroup = { matcher?: string; hooks: HookHandler[] };
type Settings = { hooks?: Record<string, MatcherGroup[]>; [k: string]: unknown };

/**
 * The nearest folder at or above `dir` that holds `.git`, if any. Claude Code reads its
 * project settings from the repository root when it runs there, so a workspace opened on
 * a subfolder needs the hooks in both places.
 */
export async function gitRoot(dir: string): Promise<string | undefined> {
	let current = path.resolve(dir);
	for (;;) {
		try {
			await fs.stat(path.join(current, '.git'));
			return current;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) {
				return undefined;
			}
			current = parent;
		}
	}
}

/** Every `.claude/settings.local.json` that Claude Code may read for these folders. */
export async function settingsFiles(folders: readonly string[]): Promise<string[]> {
	const dirs: string[] = [];
	for (const folder of folders) {
		dirs.push(folder);
		const root = await gitRoot(folder);
		if (root) {
			dirs.push(root);
		}
	}
	return [...new Set(dirs.map(d => path.join(d, '.claude', 'settings.local.json')))];
}

const workspaceSettingsFiles = () => settingsFiles((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));

async function readSettings(file: string): Promise<Settings | undefined> {
	try {
		return JSON.parse(await fs.readFile(file, 'utf8')) as Settings;
	} catch (err: any) {
		if (err?.code === 'ENOENT') {
			return {};
		}
		return undefined; // unreadable JSON: leave the file alone
	}
}

export function stripOurs(settings: Settings): void {
	if (!settings.hooks) {
		return;
	}
	for (const event of Object.keys(settings.hooks)) {
		settings.hooks[event] = settings.hooks[event]
			.map(g => ({ ...g, hooks: g.hooks.filter(h => !(h.type === 'http' && typeof h.url === 'string' && OUR_URL.test(h.url))) }))
			.filter(g => g.hooks.length > 0);
		if (settings.hooks[event].length === 0) {
			delete settings.hooks[event];
		}
	}
}

export function hasOurs(settings: Settings, url: string): boolean | 'stale' {
	let found: boolean | 'stale' = false;
	for (const groups of Object.values(settings.hooks ?? {})) {
		for (const g of groups) {
			for (const h of g.hooks) {
				if (h.type === 'http' && typeof h.url === 'string' && OUR_URL.test(h.url)) {
					if (h.url !== url) {
						return 'stale';
					}
					found = true;
				}
			}
		}
	}
	return found;
}

export function addOurs(settings: Settings, url: string): void {
	settings.hooks ??= {};
	const handler = (timeout: number): HookHandler => ({ type: 'http', url, timeout });
	(settings.hooks.PreToolUse ??= []).push({ matcher: MATCHER, hooks: [handler(5)] });
	(settings.hooks.PostToolUse ??= []).push({ matcher: MATCHER, hooks: [handler(5)] });
	(settings.hooks.UserPromptSubmit ??= []).push({ hooks: [handler(5)] });
}

/** Whether every settings file Claude Code may read already has our hooks pointing at this window. */
export async function hooksInstalled(url: string): Promise<boolean> {
	for (const file of await workspaceSettingsFiles()) {
		const settings = await readSettings(file);
		if (!settings || hasOurs(settings, url) !== true) {
			return false;
		}
	}
	return true;
}

/** Command: add our three HTTP hooks to `.claude/settings.local.json` in each workspace folder and its repository root. */
export async function installHooks(url: string, ask = true): Promise<boolean> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	if (folders.length === 0) {
		vscode.window.showWarningMessage(vscode.l10n.t('Open a folder first: the hooks are written to its .claude/settings.local.json.'));
		return false;
	}
	const files = await workspaceSettingsFiles();
	if (ask) {
		const add = vscode.l10n.t('Add Hooks');
		const ok = await vscode.window.showInformationMessage(
			vscode.l10n.t('Add Claude Code hooks for Lucid Inline Diff?'),
			{
				modal: true,
				detail: `${files.join('\n')}\n\n${vscode.l10n.t('Three HTTP hooks (PreToolUse, PostToolUse, UserPromptSubmit) that point at this window are added. Other settings in the file are left as they are. The file is local to you and is not committed by default.')}`,
			},
			add,
		);
		if (ok !== add) {
			return false;
		}
	}
	let wrote = 0;
	for (const file of files) {
		const settings = await readSettings(file);
		if (!settings) {
			vscode.window.showErrorMessage(vscode.l10n.t('{0} is not valid JSON, so it was left unchanged.', file));
			continue;
		}
		stripOurs(settings);
		addOurs(settings, url);
		await writeSettings(file, settings);
		wrote++;
	}
	if (wrote > 0) {
		vscode.window.showInformationMessage(vscode.l10n.t('Hooks added. Restart any running Claude Code session so it picks them up.'));
	}
	return wrote > 0;
}

/**
 * On startup: if our hooks are installed but point at an old port, point them at this
 * window. Once they are in any of this workspace's settings files, the user has agreed
 * to them here, so the other files (such as the repository root's) get them too.
 */
export async function refreshInstalledHooks(url: string): Promise<void> {
	const files = await workspaceSettingsFiles();
	const found = await Promise.all(files.map(async file => ({ file, settings: await readSettings(file) })));
	const agreed = found.some(f => f.settings && hasOurs(f.settings, url) !== false);
	if (!agreed) {
		return;
	}
	for (const { file, settings } of found) {
		if (!settings || hasOurs(settings, url) === true) {
			continue;
		}
		stripOurs(settings);
		addOurs(settings, url);
		await writeSettings(file, settings);
	}
}

export async function removeHooks(): Promise<void> {
	for (const file of await workspaceSettingsFiles()) {
		const settings = await readSettings(file);
		if (!settings?.hooks) {
			continue;
		}
		stripOurs(settings);
		if (Object.keys(settings.hooks).length === 0) {
			delete settings.hooks;
		}
		await writeSettings(file, settings);
	}
	vscode.window.showInformationMessage(vscode.l10n.t('Lucid Inline Diff hooks removed.'));
}

async function writeSettings(file: string, settings: Settings): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	// Write to a temp file and rename, so a crash never leaves half a settings file.
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
	await fs.rename(tmp, file);
}
