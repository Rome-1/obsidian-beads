/** Pure helpers for "Create bead from selection" (no Obsidian imports, so node tests can load them). */

export const MAX_TITLE = 120;

/** Markdown block markers that mean nothing in a title: `#`, `>`, `-`, `1.`, `- [ ]`. */
const LEAD = /^(?:>\s+)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;

export interface BeadDraft {
	title: string;
	description: string;
}

/**
 * `selection` without its leading and trailing whitespace, and how many
 * characters were cut from the front. The bead replaces only this core, so the
 * line breaks and indent around the selection survive in the note.
 */
export function trimSelection(selection: string): { text: string; lead: number } {
	const text = selection.trim();
	return { text, lead: text ? selection.indexOf(text) : 0 };
}

/** The block marker (`#`, `>`, `- [ ]`, `1.`) at the start of trimmed text, and the rest of its first line. */
function firstLine(text: string): { marker: string; rest: string } {
	const line = text.split(/\r?\n/)[0] ?? "";
	const marker = LEAD.exec(line)?.[0] ?? "";
	return { marker, rest: line.slice(marker.length) };
}

/** What replaces the trimmed selection (see trimSelection): its first block marker, then the id, so a task line stays a task line. */
export function replacementText(selection: string, id: string): string {
	return firstLine(trimSelection(selection).text).marker + id;
}

/**
 * The first non-empty line, minus block markers, capped at MAX_TITLE on a
 * word boundary. null when nothing readable is left (a selection of `---`).
 */
export function deriveTitle(selection: string): string | null {
	let title = firstLine(trimSelection(selection).text).rest.replace(/\s+/g, " ").trim();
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
	// Only blank lines at the edges go; the first line's indent is code or list structure.
	const body = selection.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
	const oneShortLine = !body.includes("\n") && title === body.trim();
	const link = sourceLink(vault, file);
	return { title, description: oneShortLine ? link : `${body}\n\n${link}` };
}
