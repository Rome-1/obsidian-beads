/** Pure helpers for "Create bead from selection" (no Obsidian imports, so node tests can load them). */

export const MAX_TITLE = 120;

/** Markdown block markers that mean nothing in a title: `#`, `>`, `-`, `1.`, `- [ ]`. */
const LEAD = /^(?:>\s+)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;

export interface BeadDraft {
	title: string;
	description: string;
}

/** The first non-empty line split into its indent plus block marker and the text after them. */
function firstLine(selection: string): { prefix: string; rest: string } {
	const line = selection.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
	const indent = line.slice(0, line.length - line.trimStart().length);
	const body = line.trim();
	const marker = LEAD.exec(body)?.[0] ?? "";
	return { prefix: indent + marker, rest: body.slice(marker.length) };
}

/** What replaces the selection: the first line's block marker, then the id, so a task line stays a task line. */
export function replacementText(selection: string, id: string): string {
	return firstLine(selection).prefix + id;
}

/**
 * The first non-empty line, minus block markers, capped at MAX_TITLE on a
 * word boundary. null when nothing readable is left (a selection of `---`).
 */
export function deriveTitle(selection: string): string | null {
	let title = firstLine(selection).rest.replace(/\s+/g, " ").trim();
	if (!/[\p{L}\p{N}]/u.test(title)) return null;
	if (title.length > MAX_TITLE) {
		const cut = title.slice(0, MAX_TITLE - 1);
		const sp = cut.lastIndexOf(" ");
		title = `${(sp > MAX_TITLE / 2 ? cut.slice(0, sp) : cut).trimEnd()}…`;
	}
	return title;
}

/** `obsidian://open?vault=…&file=…`, every part percent-encoded (incl. `()!*'`, which encodeURIComponent leaves). */
export function obsidianUri(vault: string, file: string): string {
	const enc = (s: string) =>
		encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `obsidian://open?vault=${enc(vault)}&file=${enc(file)}`;
}

/**
 * The back-reference appended to the description. A wikilink on the first line
 * (it stays clickable in the plugin's editor, which strips `obsidian://`
 * links, and reads as a plain path in `bd show`), then the URI as plain text
 * for terminals and other tools. Paths holding characters that break a
 * wikilink (`[ ] | # ^`) or a line (newlines) are shown without brackets.
 */
export function sourceLink(vault: string, file: string): string {
	const safe = !/[[\]|#^\r\n]/.test(file);
	const first = safe ? `Source: [[${file}]]` : `Source: ${file.replace(/\s+/g, " ")}`;
	return `${first}\n${obsidianUri(vault, file)}`;
}

/** Title and description for a selection, or null when it yields no title. */
export function draftFromSelection(
	selection: string,
	vault: string,
	file: string,
): BeadDraft | null {
	const title = deriveTitle(selection);
	if (title === null) return null;
	const body = selection.trim();
	const oneShortLine = !body.includes("\n") && title === body;
	const link = sourceLink(vault, file);
	return { title, description: oneShortLine ? link : `${body}\n\n${link}` };
}

/**
 * `data` with [from, to) replaced by `id`, or null when that range no longer
 * holds `expected` (the note changed while bd was creating the bead).
 */
export function replaceRange(
	data: string,
	from: number,
	to: number,
	expected: string,
	id: string,
): string | null {
	if (from < 0 || to > data.length || data.slice(from, to) !== expected) return null;
	return data.slice(0, from) + id + data.slice(to);
}
