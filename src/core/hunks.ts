import { diffArrays } from 'diff';
import { fnv1a, sameLine, splitLines } from './text';

export { splitLines, stripEol } from './text';

/**
 * One contiguous block of change between two versions of a file.
 *
 * Line numbers are 0-based. `origStart` indexes the old text and `newStart`
 * the new one. A pure deletion has no `newLines`; a pure insertion has no
 * `origLines`.
 */
export interface Hunk {
	origStart: number;
	origLines: string[];
	newStart: number;
	newLines: string[];
}

/** Diffs taking longer than this fall back to a single hunk over the changed region. */
let diffTimeoutMs = 3000;

/** Sets the diff time limit (the `lucidInlineDiff.diffTimeoutMs` setting). */
export function setDiffTimeout(ms: number): void {
	diffTimeoutMs = Math.min(Math.max(Math.round(ms) || 3000, 100), 30000);
}

/** Line diff that ignores differences in line terminators only. */
export function diffLines(a: string[], b: string[]): Hunk[] {
	// Trim the common head and tail first: agents usually touch a small region,
	// and this keeps the diff fast on large files.
	let head = 0;
	while (head < a.length && head < b.length && sameLine(a[head], b[head])) {
		head++;
	}
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && sameLine(a[a.length - 1 - tail], b[b.length - 1 - tail])) {
		tail++;
	}
	const midA = a.slice(head, a.length - tail);
	const midB = b.slice(head, b.length - tail);
	if (midA.length === 0 && midB.length === 0) {
		return [];
	}
	if (midA.length === 0 || midB.length === 0) {
		return [{ origStart: head, origLines: midA, newStart: head, newLines: midB }];
	}

	const parts = diffArrays(midA, midB, { comparator: sameLine, timeout: diffTimeoutMs });
	if (!parts) {
		return [{ origStart: head, origLines: midA, newStart: head, newLines: midB }];
	}

	const hunks: Hunk[] = [];
	let origPos = head;
	let newPos = head;
	let open: Hunk | undefined;
	for (const part of parts) {
		const lines = part.value as string[];
		if (!part.added && !part.removed) {
			open = undefined;
			origPos += lines.length;
			newPos += lines.length;
			continue;
		}
		if (!open) {
			open = { origStart: origPos, origLines: [], newStart: newPos, newLines: [] };
			hunks.push(open);
		}
		if (part.removed) {
			open.origLines.push(...lines);
			origPos += lines.length;
		} else {
			open.newLines.push(...lines);
			newPos += lines.length;
		}
	}
	return hunks;
}

export function computeHunks(baseline: string, current: string): Hunk[] {
	if (baseline === current) {
		return [];
	}
	return diffLines(splitLines(baseline), splitLines(current));
}

function replaceLines(lines: string[], start: number, count: number, replacement: string[]): string {
	const head = lines.slice(0, start);
	const body = replacement.slice();
	const tail = lines.slice(start + count);
	// Lines are compared without their terminators, so a last line without one can end up
	// in front of other lines. Give it a line break, or the two lines would run together.
	const eol = [...lines, ...replacement].find(l => l.endsWith('\n'))?.endsWith('\r\n') ? '\r\n' : '\n';
	const parts = [head, body, tail].filter(p => p.length > 0);
	for (let i = 0; i < parts.length - 1; i++) {
		const p = parts[i];
		if (!p[p.length - 1].endsWith('\n')) {
			p[p.length - 1] += eol;
		}
	}
	return parts.flat().join('');
}

/** Keep: the hunk becomes part of the baseline. Returns the new baseline. */
export function keepHunk(baseline: string, hunk: Hunk): string {
	return replaceLines(splitLines(baseline), hunk.origStart, hunk.origLines.length, hunk.newLines);
}

/** Undo: the hunk's lines go back to the baseline's. Returns the new current text. */
export function undoHunk(current: string, hunk: Hunk): string {
	return replaceLines(splitLines(current), hunk.newStart, hunk.newLines.length, hunk.origLines);
}

export function countLines(hunks: readonly Hunk[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const h of hunks) {
		added += h.newLines.length;
		removed += h.origLines.length;
	}
	return { added, removed };
}

/** A stable key for a hunk's content, used to avoid re-creating UI that did not change. */
export function hunkKey(h: Hunk): string {
	return `${h.newStart}:${h.origLines.length}:${h.newLines.length}:${fnv1a(h.origLines.join(''))}`;
}

/** Finds the hunk that touches the given 0-based line of the current text. */
export function hunkAtLine(hunks: readonly Hunk[], line: number): Hunk | undefined {
	for (const h of hunks) {
		const end = h.newStart + Math.max(h.newLines.length, 1) - 1;
		if (line >= h.newStart && line <= end) {
			return h;
		}
	}
	// A pure deletion sits between lines: accept the line right above it too.
	return hunks.find(h => h.newLines.length === 0 && line === h.newStart - 1);
}
