/** Splits text into lines and keeps each line's own terminator (`\n` or `\r\n`). */
export function splitLines(text: string): string[] {
	if (text.length === 0) {
		return [];
	}
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Strips a trailing `\n` or `\r\n`, for display. */
export function stripEol(line: string): string {
	return line.replace(/\r?\n$/, '');
}

/** Two lines are equal if they only differ in their line terminator. */
export function sameLine(a: string, b: string): boolean {
	return a === b || stripEol(a) === stripEol(b);
}

export interface DecodedText {
	text: string;
	/** The file started with a UTF-8 byte order mark. */
	bom: boolean;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Decodes file bytes as UTF-8. Returns `undefined` for binary files and for
 * text in another encoding, which the extension does not track.
 */
export function decodeUtf8(bytes: Uint8Array): DecodedText | undefined {
	// A NUL byte in the first 8 KB is a reliable sign of a binary file.
	const head = bytes.subarray(0, 8192);
	if (head.includes(0)) {
		return undefined;
	}
	let text: string;
	try {
		text = decoder.decode(bytes);
	} catch {
		return undefined;
	}
	if (text.charCodeAt(0) === 0xfeff) {
		return { text: text.slice(1), bom: true };
	}
	return { text, bom: false };
}

export function encodeUtf8(text: string, bom: boolean): Uint8Array {
	const body = new TextEncoder().encode(text);
	if (!bom) {
		return body;
	}
	const out = new Uint8Array(body.length + 3);
	out.set([0xef, 0xbb, 0xbf]);
	out.set(body, 3);
	return out;
}

/** A small, fast, non-cryptographic hash used for change detection. */
export function fnv1a(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}
