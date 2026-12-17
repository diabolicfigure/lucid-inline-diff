import * as vscode from 'vscode';
import * as crypto from 'crypto';

/** A color the extension contributes, as the editor panel shows it. */
interface ColorInfo {
	/** Without the `lucidInlineDiff.` prefix. */
	id: string;
	label: string;
	group: string;
	/** What the picker starts from when the color is not customized. */
	start: string;
}

function colors(): ColorInfo[] {
	const t = vscode.l10n.t;
	const lines = t('Changed lines');
	const bar = t('Bar above each change');
	const buttons = t('Buttons');
	const nav = t('Finding changes');
	return [
		{ id: 'addedLineBackground', label: t('Added lines: background'), group: lines, start: '#2ea04333' },
		{ id: 'addedLineBorder', label: t('Added lines: left bar'), group: lines, start: '#2ea043' },
		{ id: 'removedLineBackground', label: t('Deleted lines: background'), group: lines, start: '#f8514933' },
		{ id: 'removedLineBorder', label: t('Deleted lines: left bar and marker'), group: lines, start: '#f85149' },
		{ id: 'barBackground', label: t('Background'), group: bar, start: '#000000' },
		{ id: 'barForeground', label: t('Text'), group: bar, start: '#e8e8e8' },
		{ id: 'barBorder', label: t('Border'), group: bar, start: '#ffffff24' },
		{ id: 'addedCountForeground', label: t('Added count (+N)'), group: bar, start: '#3fb950' },
		{ id: 'removedCountForeground', label: t('Deleted count (−N)'), group: bar, start: '#f85149' },
		{ id: 'keepButtonBackground', label: t('Keep: background'), group: buttons, start: '#238636' },
		{ id: 'keepButtonHoverBackground', label: t('Keep: under the mouse'), group: buttons, start: '#2ea043' },
		{ id: 'keepButtonForeground', label: t('Keep: text'), group: buttons, start: '#ffffff' },
		{ id: 'undoButtonBackground', label: t('Undo: background'), group: buttons, start: '#262626' },
		{ id: 'undoButtonHoverBackground', label: t('Undo: under the mouse'), group: buttons, start: '#363636' },
		{ id: 'undoButtonForeground', label: t('Undo: text'), group: buttons, start: '#ededed' },
		{ id: 'overviewRulerAdded', label: t('Scroll bar: added lines'), group: nav, start: '#3fb950' },
		{ id: 'overviewRulerRemoved', label: t('Scroll bar: deleted lines'), group: nav, start: '#f85149' },
		{ id: 'changedFileForeground', label: t('Changed file name and badge'), group: nav, start: '#d2a8ff' },
	];
}

/** Ready-made sets. Colors not named in a preset go back to their defaults. */
const PRESETS: Record<string, Record<string, string>> = {
	classic: {},
	graphite: {
		barBackground: '#252526', barBorder: '#ffffff1f', undoButtonBackground: '#3a3d41', undoButtonHoverBackground: '#45494e',
	},
	ocean: {
		barBackground: '#0b1433', barBorder: '#3b82f640', keepButtonBackground: '#1f6feb', keepButtonHoverBackground: '#388bfd',
		undoButtonBackground: '#1c2541', undoButtonHoverBackground: '#26325a', changedFileForeground: '#79c0ff',
	},
	vivid: {
		addedLineBackground: '#2ea04340', removedLineBackground: '#f8514940', addedLineBorder: '#3fb950', removedLineBorder: '#ff7b72',
		overviewRulerAdded: '#56d364', overviewRulerRemoved: '#ff7b72', changedFileForeground: '#f2cc60',
	},
};

const VALID = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const PREFIX = 'lucidInlineDiff.';

/**
 * A panel to change every color of the extension with color pickers. Colors are written to
 * `workbench.colorCustomizations` in the user settings, so they apply at once, follow the
 * user everywhere and can still be edited by hand.
 */
export class ColorEditor implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;

	show(): void {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		const panel = vscode.window.createWebviewPanel('lucidInlineDiff.colors', vscode.l10n.t('Lucid Inline Diff: Theme & Colors'),
			vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
		this.panel = panel;
		panel.webview.html = page(crypto.randomBytes(16).toString('base64'));
		const subs = [
			panel.webview.onDidReceiveMessage(m => void this.onMessage(m)),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('workbench.colorCustomizations')) {
					this.sendState();
				}
			}),
		];
		panel.onDidDispose(() => {
			subs.forEach(s => s.dispose());
			this.panel = undefined;
		});
	}

	private customizations(): Record<string, unknown> {
		const v = vscode.workspace.getConfiguration('workbench').inspect<Record<string, unknown>>('colorCustomizations')?.globalValue;
		return v && typeof v === 'object' ? { ...v } : {};
	}

	private sendState(): void {
		const all = this.customizations();
		const values: Record<string, string | null> = {};
		for (const c of colors()) {
			const v = all[PREFIX + c.id];
			values[c.id] = typeof v === 'string' ? v : null;
		}
		void this.panel?.webview.postMessage({ cmd: 'state', values });
	}

	private async write(change: (all: Record<string, unknown>) => void): Promise<void> {
		const all = this.customizations();
		change(all);
		await vscode.workspace.getConfiguration('workbench').update('colorCustomizations', all, vscode.ConfigurationTarget.Global);
	}

	private async onMessage(m: { cmd?: string; id?: string; value?: string; name?: string }): Promise<void> {
		const known = new Set(colors().map(c => c.id));
		switch (m.cmd) {
			case 'ready':
				this.sendState();
				return;
			case 'set':
				if (m.id && known.has(m.id) && typeof m.value === 'string' && VALID.test(m.value)) {
					const { id, value } = m;
					await this.write(all => { all[PREFIX + id] = value; });
				}
				return;
			case 'reset':
				if (m.id && known.has(m.id)) {
					const { id } = m;
					await this.write(all => { delete all[PREFIX + id]; });
				}
				return;
			case 'resetAll':
				await this.write(all => {
					for (const id of known) {
						delete all[PREFIX + id];
					}
				});
				return;
			case 'preset': {
				const preset = m.name ? PRESETS[m.name] : undefined;
				if (preset) {
					await this.write(all => {
						for (const id of known) {
							delete all[PREFIX + id];
						}
						for (const [id, value] of Object.entries(preset)) {
							all[PREFIX + id] = value;
						}
					});
				}
				return;
			}
			case 'openJson':
				await vscode.commands.executeCommand('workbench.action.openSettingsJson');
				return;
		}
	}

	dispose(): void {
		this.panel?.dispose();
	}
}

function esc(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function page(nonce: string): string {
	const t = (s: string) => esc(vscode.l10n.t(s));
	/** A translated string as a script literal. */
	const js = (s: string) => JSON.stringify(vscode.l10n.t(s)).replace(/</g, '\\u003c');
	const list = colors();
	const groups = [...new Set(list.map(c => c.group))];
	const rows = groups.map(g => `<h2>${esc(g)}</h2>` + list.filter(c => c.group === g).map(c => `
<div class="row" data-id="${c.id}" data-start="${c.start}">
  <label for="p-${c.id}">${esc(c.label)}</label>
  <input type="color" id="p-${c.id}" class="pick">
  <input type="range" min="0" max="100" class="alpha" title="${t('Opacity')}">
  <input type="text" class="hex" spellcheck="false" maxlength="9">
  <span class="state"></span>
  <button class="reset" title="${t('Back to the default')}">${t('Reset')}</button>
</div>`).join('')).join('');
	const presets = Object.keys(PRESETS).map(p => `<button class="preset" data-name="${p}">${esc(vscode.l10n.t(p[0].toUpperCase() + p.slice(1)))}</button>`).join('');
	return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body { font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); padding: 8px 24px 40px; max-width: 860px; }
h1 { font-size: 18px; font-weight: 600; margin: 12px 0 4px; }
h2 { font-size: 13px; font-weight: 600; margin: 22px 0 6px; opacity: 0.8; text-transform: uppercase; letter-spacing: 0.04em; }
p { opacity: 0.8; margin: 4px 0 12px; }
.bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 12px 0; }
button { font: inherit; border: none; border-radius: 3px; padding: 4px 10px; cursor: pointer;
  background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button:hover { background: var(--vscode-button-secondaryHoverBackground); }
.row { display: grid; grid-template-columns: 1fr 44px 120px 96px 70px auto; gap: 10px; align-items: center; padding: 5px 0;
  border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.15)); }
.pick { width: 40px; height: 24px; padding: 0; border: 1px solid var(--vscode-input-border, #555); background: none; cursor: pointer; }
.hex { font-family: var(--vscode-editor-font-family); background: var(--vscode-input-background); color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent); padding: 3px 6px; }
.hex.bad { border-color: var(--vscode-inputValidation-errorBorder, #f85149); }
.state { font-size: 11px; opacity: 0.6; }
.preview { margin: 14px 0 4px; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.25)); border-radius: 4px; overflow: hidden;
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); background: var(--vscode-editor-background); }
.pv-head { padding: 4px 6px; }
.pv-pill { display: inline-flex; align-items: center; gap: 2px; height: 24px; padding: 0 2px 0 9px; border-radius: 6px;
  font-family: var(--vscode-font-family); font-size: 12px; background: var(--vscode-lucidInlineDiff-barBackground);
  color: var(--vscode-lucidInlineDiff-barForeground); border: 1px solid var(--vscode-lucidInlineDiff-barBorder); }
.pv-pill b { margin-right: 7px; }
.pv-add { color: var(--vscode-lucidInlineDiff-addedCountForeground); margin-right: 4px; }
.pv-del { color: var(--vscode-lucidInlineDiff-removedCountForeground); margin-right: 6px; }
.pv-btn { height: 20px; padding: 0 8px; border-radius: 4px; display: inline-flex; align-items: center; margin-left: 2px; }
.pv-undo { background: var(--vscode-lucidInlineDiff-undoButtonBackground); color: var(--vscode-lucidInlineDiff-undoButtonForeground); }
.pv-undo:hover { background: var(--vscode-lucidInlineDiff-undoButtonHoverBackground); }
.pv-keep { background: var(--vscode-lucidInlineDiff-keepButtonBackground); color: var(--vscode-lucidInlineDiff-keepButtonForeground); }
.pv-keep:hover { background: var(--vscode-lucidInlineDiff-keepButtonHoverBackground); }
.pv-line { padding: 0 8px; white-space: pre; line-height: 1.5; }
.pv-del-line { background: var(--vscode-lucidInlineDiff-removedLineBackground); box-shadow: inset 3px 0 0 var(--vscode-lucidInlineDiff-removedLineBorder); }
.pv-add-line { background: var(--vscode-lucidInlineDiff-addedLineBackground); box-shadow: inset 3px 0 0 var(--vscode-lucidInlineDiff-addedLineBorder); }
</style></head><body>
<h1>${t('Theme & Colors')}</h1>
<p>${t('Changes apply at once and are saved in your user settings (workbench.colorCustomizations).')}</p>
<div class="preview">
  <div class="pv-line">function total(items) {</div>
  <div class="pv-head"><span class="pv-pill"><b>Claude Code</b><span class="pv-add">+1</span><span class="pv-del">−1</span><span style="opacity:.6;margin-right:5px">1/3</span><span class="pv-btn pv-undo">${t('Undo')}</span><span class="pv-btn pv-keep">${t('Keep')}</span></span></div>
  <div class="pv-line pv-del-line">  let sum = 0; for (const i of items) sum += i.price;</div>
  <div class="pv-line pv-add-line">  return items.reduce((sum, i) =&gt; sum + i.price, 0);</div>
  <div class="pv-line">}</div>
</div>
<div class="bar"><span>${t('Presets:')}</span>${presets}<span style="flex:1"></span>
<button id="resetAll">${t('Reset All')}</button><button id="json">${t('Open settings.json')}</button></div>
${rows}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const VALID = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const expand = v => {
  let h = v.slice(1);
  if (h.length <= 4) h = [...h].map(c => c + c).join('');
  return { rgb: '#' + h.slice(0, 6), a: h.length === 8 ? parseInt(h.slice(6), 16) : 255 };
};
const join = (rgb, a) => a >= 255 ? rgb : rgb + Math.round(a).toString(16).padStart(2, '0');
const timers = {};
const send = (id, value) => {
  clearTimeout(timers[id]);
  timers[id] = setTimeout(() => vscode.postMessage({ cmd: 'set', id, value }), 150);
};
for (const row of document.querySelectorAll('.row')) {
  const id = row.dataset.id;
  const pick = row.querySelector('.pick'), alpha = row.querySelector('.alpha'), hex = row.querySelector('.hex');
  const fromParts = () => {
    const v = join(pick.value, alpha.value * 2.55);
    hex.value = v; hex.classList.remove('bad'); send(id, v);
  };
  pick.addEventListener('input', fromParts);
  alpha.addEventListener('input', fromParts);
  hex.addEventListener('input', () => {
    const v = hex.value.trim();
    if (!VALID.test(v)) { hex.classList.add('bad'); return; }
    hex.classList.remove('bad');
    const e = expand(v); pick.value = e.rgb; alpha.value = Math.round(e.a / 2.55);
    send(id, v);
  });
  row.querySelector('.reset').addEventListener('click', () => vscode.postMessage({ cmd: 'reset', id }));
}
for (const b of document.querySelectorAll('.preset')) {
  b.addEventListener('click', () => vscode.postMessage({ cmd: 'preset', name: b.dataset.name }));
}
document.getElementById('resetAll').addEventListener('click', () => vscode.postMessage({ cmd: 'resetAll' }));
document.getElementById('json').addEventListener('click', () => vscode.postMessage({ cmd: 'openJson' }));
window.addEventListener('message', e => {
  const m = e.data;
  if (!m || m.cmd !== 'state') return;
  for (const row of document.querySelectorAll('.row')) {
    const hex = row.querySelector('.hex');
    if (document.activeElement === hex) continue;
    const custom = m.values[row.dataset.id];
    const v = custom || row.dataset.start;
    const e2 = expand(v);
    row.querySelector('.pick').value = e2.rgb;
    row.querySelector('.alpha').value = Math.round(e2.a / 2.55);
    hex.value = custom || '';
    hex.placeholder = ${js('default')};
    row.querySelector('.state').textContent = custom ? ${js('custom')} : ${js('default')};
    row.querySelector('.reset').disabled = !custom;
  }
});
vscode.postMessage({ cmd: 'ready' });
</script></body></html>`;
}
