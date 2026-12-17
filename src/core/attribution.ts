import { diffLines, Hunk } from './hunks';
import { sameLine } from './text';

/** Who changed a line. Agents report their own name; these two are built in. */
export const YOU = 'You';
export const EXTERNAL = 'External';

/**
 * Where each line of the current text came from.
 *
 * `lines[i]` is the source of line `i` ('' for lines that are unchanged from
 * the baseline). `gaps[i]` is the source of lines deleted just before line `i`
 * (so `gaps` has one more entry than `lines`). A value can hold several
 * sources joined by `|`, e.g. `Claude Code|You`.
 */
export interface Sources {
	lines: string[];
	gaps: string[];
}

export function emptySources(lineCount: number): Sources {
	return { lines: new Array(lineCount).fill(''), gaps: new Array(lineCount + 1).fill('') };
}

export function mergeLabels(a: string, b: string): string {
	if (!a) {
		return b;
	}
	if (!b || a === b) {
		return a;
	}
	const set = new Set([...a.split('|'), ...b.split('|')]);
	return [...set].sort(sourceOrder).join('|');
}

/** Sorts sources for display: agents first, then You, then External. */
export function sortSources(labels: readonly string[]): string[] {
	return [...new Set(labels)].sort(sourceOrder);
}

/** Agents first, then You, then External, so labels read "Claude Code + You". */
function sourceOrder(a: string, b: string): number {
	const rank = (s: string) => (s === YOU ? 1 : s === EXTERNAL ? 2 : 0);
	return rank(a) - rank(b) || a.localeCompare(b);
}

/**
 * Carries the sources over a change from `prev` to `next`. `hunks` must be
 * `diffLines(prev, next)`. `labelFor` names who made each hunk; returning ''
 * clears the region (used when lines go back to matching the baseline).
 */
export function updateSources(src: Sources, prevCount: number, nextCount: number, hunks: readonly Hunk[], labelFor: (h: Hunk) => string): Sources {
	const lines: string[] = [];
	const gaps: string[] = new Array(nextCount + 1).fill('');
	let p = 0;
	const copyUntil = (end: number) => {
		for (; p < end; p++) {
			gaps[lines.length] = mergeLabels(gaps[lines.length], src.gaps[p] ?? '');
			lines.push(src.lines[p] ?? '');
		}
	};
	for (const h of hunks) {
		copyUntil(h.origStart);
		const label = labelFor(h);
		const at = lines.length;
		if (label) {
			// Keep what was already recorded inside the replaced region, and add this change.
			for (let k = h.origStart; k < h.origStart + h.origLines.length; k++) {
				gaps[at] = mergeLabels(gaps[at], mergeLabels(src.gaps[k] ?? '', src.lines[k] ?? ''));
			}
			if (h.origLines.length > 0) {
				gaps[at] = mergeLabels(gaps[at], label);
			}
		}
		for (let k = 0; k < h.newLines.length; k++) {
			lines.push(label);
		}
		p = h.origStart + h.origLines.length;
	}
	copyUntil(prevCount);
	gaps[lines.length] = mergeLabels(gaps[lines.length], src.gaps[prevCount] ?? '');
	// Defensive: keep the arrays the right size even if the inputs disagreed.
	lines.length = nextCount;
	for (let i = 0; i < nextCount; i++) {
		lines[i] ??= '';
	}
	gaps.length = nextCount + 1;
	return { lines, gaps };
}

/** Everyone who touched the lines a display hunk (baseline -> current) covers. */
export function labelOf(src: Sources, h: Hunk): string[] {
	let label = '';
	const end = h.newStart + h.newLines.length;
	for (let i = h.newStart; i < end; i++) {
		label = mergeLabels(label, src.lines[i] ?? '');
	}
	for (let i = h.newStart; i <= end; i++) {
		label = mergeLabels(label, src.gaps[i] ?? '');
	}
	return label ? label.split('|') : [];
}

/**
 * Does a user edit (`u`, prev -> next) touch a pending change (`d`, baseline -> prev)?
 * Both are ranges in `prev`. A zero-length range is a point between lines.
 */
export function overlaps(u: Hunk, d: Hunk): boolean {
	const us = u.origStart;
	const ue = us + u.origLines.length;
	const ds = d.newStart;
	const de = ds + d.newLines.length;
	if (ue > us && de > ds) {
		return us < de && ds < ue;
	}
	if (ue > us) {
		return us < ds && ds < ue;
	}
	if (de > ds) {
		return ds < us && us < de;
	}
	return us === ds;
}

export interface FoldResult {
	/** The baseline with the user's own edits (outside pending changes) applied. */
	baseline: string[];
	/** For each user hunk, whether it touches a pending change. */
	touching: boolean[];
}

/**
 * When the user edits lines that are not part of a pending change, the edit is
 * theirs and must not show up as something to Keep or Undo. This applies such
 * edits to the baseline too, so baseline and current stay equal there.
 *
 * `pending` is `diffLines(baseline, prev)`; `userHunks` is `diffLines(prev, next)`.
 */
export function foldUserEdits(baseline: string[], pending: readonly Hunk[], userHunks: readonly Hunk[]): FoldResult {
	const out = baseline.slice();
	const touching = userHunks.map(u => pending.some(d => overlaps(u, d)));
	// Bottom-up, so earlier offsets stay valid.
	for (let i = userHunks.length - 1; i >= 0; i--) {
		if (touching[i]) {
			continue;
		}
		const u = userHunks[i];
		let shift = 0;
		for (const d of pending) {
			if (d.newStart + d.newLines.length <= u.origStart) {
				shift += d.newLines.length - d.origLines.length;
			}
		}
		const b = u.origStart - shift;
		const matches = u.origLines.every((l, k) => out[b + k] !== undefined && sameLine(out[b + k], l));
		if (!matches || b < 0 || b > out.length) {
			touching[i] = true; // Could not place it safely: leave it visible instead.
			continue;
		}
		out.splice(b, u.origLines.length, ...u.newLines);
	}
	return { baseline: out, touching };
}

/** Run-length encoding so sources stay small in workspace storage. */
export function encodeRuns(values: readonly string[]): [number, string][] {
	const runs: [number, string][] = [];
	for (const v of values) {
		const last = runs[runs.length - 1];
		if (last && last[1] === v) {
			last[0]++;
		} else {
			runs.push([1, v]);
		}
	}
	return runs;
}

export function decodeRuns(runs: readonly [number, string][] | undefined): string[] {
	const out: string[] = [];
	for (const [n, v] of runs ?? []) {
		for (let i = 0; i < n; i++) {
			out.push(v);
		}
	}
	return out;
}

export { diffLines };
