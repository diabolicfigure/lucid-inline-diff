/**
 * Edits VS Code's argv.json (Preferences: Configure Runtime Arguments) so it enables
 * a proposed API for one extension. The file is JSON with comments, so it is edited as
 * text: comments and formatting stay as they were.
 */

export type ArgvResult =
	| { kind: 'already' }
	| { kind: 'edited'; text: string }
	| { kind: 'unknown' };

const KEY = '"enable-proposed-api"';

export function enableProposedApi(text: string, extensionId: string): ArgvResult {
	const code = stripComments(text);
	const id = JSON.stringify(extensionId);
	const at = code.indexOf(KEY);
	if (at >= 0) {
		const open = code.indexOf('[', at);
		const close = open >= 0 ? code.indexOf(']', open) : -1;
		if (open < 0 || close < 0 || /[{}]/.test(code.slice(at + KEY.length, open))) {
			return { kind: 'unknown' };
		}
		if (code.slice(open, close).toLowerCase().includes(id.toLowerCase())) {
			return { kind: 'already' };
		}
		const empty = code.slice(open + 1, close).trim() === '';
		return { kind: 'edited', text: text.slice(0, open + 1) + id + (empty ? '' : ', ') + text.slice(open + 1) };
	}
	const end = code.lastIndexOf('}');
	if (end < 0 || code.indexOf('{') < 0) {
		return { kind: 'unknown' };
	}
	// The last character that is code, to know whether the new entry needs a comma before it.
	const before = code.slice(0, end).replace(/\s+$/, '');
	const comma = before.endsWith('{') || before.endsWith(',') ? '' : ',';
	const entry = `\n\t// Lets ${extensionId} use the editorInsets API.\n\t${KEY}: [${id}]\n`;
	return { kind: 'edited', text: text.slice(0, before.length) + comma + entry + text.slice(end) };
}

/** The text with comments replaced by spaces, so positions still match the original. */
export function stripComments(text: string): string {
	let out = '';
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') {
				j += text[j] === '\\' ? 2 : 1;
			}
			out += text.slice(i, j + 1);
			i = j + 1;
		} else if (c === '/' && text[i + 1] === '/') {
			const j = text.indexOf('\n', i);
			const stop = j < 0 ? text.length : j;
			out += ' '.repeat(stop - i);
			i = stop;
		} else if (c === '/' && text[i + 1] === '*') {
			const j = text.indexOf('*/', i + 2);
			const stop = j < 0 ? text.length : j + 2;
			out += text.slice(i, stop).replace(/[^\n]/g, ' ');
			i = stop;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}
