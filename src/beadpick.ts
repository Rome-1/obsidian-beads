import type { BeadIssue } from "./types";

/** A choice in the blocker picker: a listed bead, or an id typed by hand. */
export type BeadPick = { kind: "bead"; bead: BeadIssue } | { kind: "id"; id: string };

/**
 * Suggestions for "add a blocker". Every word of the query must appear in the
 * bead's id or title (any order, any case). An exact id comes first, then ids
 * that start with the query, then the rest in bd's order. Beads in `exclude`
 * (this bead, its current blockers) are never offered. A query that names no
 * listed bead and looks like an id is offered as a raw id last, so a closed
 * bead (not listed) can still be picked by id; bd says if it doesn't exist.
 */
export function suggestBlockers(
	query: string,
	beads: readonly BeadIssue[],
	exclude: ReadonlySet<string>,
	limit = 30,
): BeadPick[] {
	const typed = query.trim();
	const q = typed.toLowerCase();
	const words = q.split(/\s+/).filter(Boolean);
	const rank = (b: BeadIssue): number => {
		const id = b.id.toLowerCase();
		return id === q ? 0 : q && id.startsWith(q) ? 1 : 2;
	};
	const hits = beads
		.filter((b) => !exclude.has(b.id))
		.filter((b) => {
			const hay = `${b.id} ${b.title}`.toLowerCase();
			return words.every((w) => hay.includes(w));
		})
		.map((b, i) => ({ b, i, r: rank(b) }))
		.sort((x, y) => x.r - y.r || x.i - y.i)
		.slice(0, limit)
		.map(({ b }): BeadPick => ({ kind: "bead", bead: b }));
	const named = beads.some((b) => b.id.toLowerCase() === q) || exclude.has(typed);
	// bd ids are `<prefix>-<hash>`; a dashless word is a title search, not an id.
	if (/^\S+-\S+$/.test(typed) && !named) hits.push({ kind: "id", id: typed });
	return hits;
}
