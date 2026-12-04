import { ChangeDesc, StateEffect, StateField, type EditorState } from "@codemirror/state";

/** A range the plugin will overwrite once bd has answered, kept in step with later edits. */
interface Tracked {
	from: number;
	to: number;
}

/**
 * `range` carried through `changes`, or null when an edit touched it. An
 * insertion at either edge leaves the text alone and the range moves
 * around it; anything inside, or a deletion or replacement that overlaps,
 * means the text is no longer what was selected.
 */
export function mapRange(range: Tracked, changes: ChangeDesc): Tracked | null {
	let hit = false;
	changes.iterChangedRanges((fromA, toA) => {
		const overlaps = fromA < range.to && toA > range.from;
		const insideInsert = fromA === toA && fromA > range.from && fromA < range.to;
		if (overlaps || insideInsert) hit = true;
	});
	if (hit) return null;
	return { from: changes.mapPos(range.from, 1), to: changes.mapPos(range.to, -1) };
}

const addPending = StateEffect.define<{ key: number } & Tracked>();
const dropPending = StateEffect.define<number>();

/** Pending ranges by key; a key whose range was edited is removed, so a missing key means "do not write". */
export const pendingField = StateField.define<Map<number, Tracked>>({
	create: () => new Map(),
	update(value, tr) {
		let next = value;
		const own = () => (next === value ? (next = new Map(value)) : next);
		if (tr.docChanged) {
			for (const [key, r] of value) {
				const m = mapRange(r, tr.changes);
				if (m) own().set(key, m);
				else own().delete(key);
			}
		}
		for (const e of tr.effects) {
			if (e.is(addPending)) own().set(e.value.key, { from: e.value.from, to: e.value.to });
			else if (e.is(dropPending)) own().delete(e.value);
		}
		return next;
	},
});

/** The effect that starts tracking [from, to) under `key`. */
export function trackEffect(key: number, from: number, to: number): StateEffect<unknown> {
	return addPending.of({ key, from, to });
}

/** The effect that stops tracking `key`. */
export function untrackEffect(key: number): StateEffect<unknown> {
	return dropPending.of(key);
}

/** Where `key` is now, or null if its text was edited, the key is gone, or the doc no longer holds `expected` there. */
export function currentRange(state: EditorState, key: number, expected: string): Tracked | null {
	const r = state.field(pendingField, false)?.get(key);
	if (!r || state.doc.sliceString(r.from, r.to) !== expected) return null;
	return r;
}

/** Whether [from, to) shares any text with a pending range; ranges that only touch do not. */
export function overlapsPending(state: EditorState, from: number, to: number): boolean {
	for (const r of state.field(pendingField, false)?.values() ?? []) {
		if (r.from < to && from < r.to) return true;
	}
	return false;
}
