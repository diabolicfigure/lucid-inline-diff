/**
 * Layout rules for the in-editor review, kept free of the vscode module so they can be tested.
 */

/**
 * Columns a soft-wrapped editor is assumed to fit before it wraps. VS Code does not tell
 * extensions how wide an editor is, so this is a conservative guess for `wordWrap: on`.
 */
export const SOFT_WRAP_GUESS = 80;

/** How wide a line is on screen, in columns, with tabs expanded. */
export function visualWidth(line: string, tabSize: number): number {
	let col = 0;
	for (const ch of line) {
		col = ch === '\t' ? col + tabSize - (col % tabSize) : col + 1;
	}
	return col;
}

/**
 * Whether a review block can sit under `lineAbove`.
 *
 * VS Code places the block after the first screen row of the line it follows. When that
 * line wraps, the block would land in the middle of it and split the text in two, so a
 * hunk under a line that may wrap is shown with a marker instead.
 *
 * @param lineAbove the text of the line the block goes after, or undefined for the top of the file
 */
export function insetFits(lineAbove: string | undefined, tabSize: number, wordWrap: string, wordWrapColumn: number): boolean {
	if (lineAbove === undefined || wordWrap === 'off') {
		return true;
	}
	const limit = wordWrap === 'wordWrapColumn'
		? wordWrapColumn
		: wordWrap === 'bounded' ? Math.min(wordWrapColumn, SOFT_WRAP_GUESS) : SOFT_WRAP_GUESS;
	// A couple of columns of slack: wrapping breaks at word boundaries.
	return visualWidth(lineAbove.replace(/\s+$/, ''), tabSize) < limit - 2;
}

/** A range of visible lines, 0-based and inclusive. */
export interface LineSpan {
	start: number;
	end: number;
}

/**
 * Whether a long change should have Keep / Undo at its bottom too.
 *
 * The buttons are at the top of a change. Once the top has scrolled out of view and the
 * bottom of the change is on screen, they are added at the bottom, and they go away as soon
 * as the top is back on screen or the bottom is below it: only one set is ever in view.
 *
 * @param first first added line of the change
 * @param last last added line of the change
 * @param shown whether the bottom buttons are there now
 */
export function wantsBottomBar(first: number, last: number, visible: readonly LineSpan[], shown: boolean): boolean {
	if (visible.length === 0) {
		return shown;
	}
	const sees = (line: number) => visible.some(r => line >= r.start && line <= r.end);
	const lastVisible = Math.max(...visible.map(r => r.end));
	if (last > lastVisible) {
		return false; // The bottom is below the screen: the top buttons are the ones to use.
	}
	// The top bar sits above `first`, after line `first - 1`. It is on screen only while
	// that line is: with `first` at the very top of the screen, the bar has scrolled away.
	// Only one of the two bars is ever on screen: while the top one is, there is no bottom one.
	const firstVisible = Math.min(...visible.map(r => r.start));
	const topVisible = first > 0 ? sees(first - 1) : firstVisible === 0;
	if (topVisible) {
		return false;
	}
	// Scrolled past the whole change: neither bar is on screen, so leave it as it is.
	return sees(last) ? true : shown;
}

/**
 * The changed-file counter in the editor title ("3 of 12"), as context key values. Menu
 * titles cannot change at run time, so package.json has one button per value and these keys
 * pick the one to show.
 *
 * Up to `COUNTER_JOINED_MAX` files the counter is one button, `lucidInlineDiff.fileOf.<i>.<n>`,
 * picked by `lucidInlineDiff.fileOf == '<i>.<n>'`. Past that there would be too many pairs,
 * so it is two buttons side by side: `filePos.<i>` and `fileTotal.<n>`.
 * Position 0 is a file that is not changed ("–"); `COUNTER_MAX + 1` stands for "99+".
 */
export const COUNTER_MAX = 99;
export const COUNTER_JOINED_MAX = 20;

export function counterKeys(index: number, total: number): { of: string; pos: string; total: string } {
	if (total <= 0) {
		return { of: '', pos: '', total: '' };
	}
	if (total <= COUNTER_JOINED_MAX) {
		return { of: `${index < 0 ? 0 : index + 1}.${total}`, pos: '', total: '' };
	}
	const cap = (n: number) => String(Math.min(n, COUNTER_MAX + 1));
	return { of: '', pos: index < 0 ? '0' : cap(index + 1), total: cap(total) };
}

/** The parts of the review label: who made the change, its size and its place in the file. */
export interface HunkInfoText {
	source: string;
	added: number;
	removed: number;
	index: number;
	total: number;
}

export function hunkCounts(i: HunkInfoText): { added: string; removed: string; position: string } {
	return {
		added: i.added ? `+${i.added}` : '',
		removed: i.removed ? `−${i.removed}` : '',
		// Always there, so the bar also says how many changes the file has.
		position: i.total > 0 ? `${i.index}/${i.total}` : '',
	};
}

/** One line of text for places that cannot be styled per part. */
export function hunkLabel(i: HunkInfoText): string {
	const c = hunkCounts(i);
	return [i.source, [c.added, c.removed].filter(Boolean).join(' '), c.position].filter(Boolean).join('  ·  ');
}
