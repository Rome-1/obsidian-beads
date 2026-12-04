import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import {
	currentRange,
	isPendingAt,
	pendingField,
	trackEffect,
	untrackEffect,
} from "../src/pending.ts";

const DOC = "alpha\nTask line\nomega";
const FROM = 6;
const TO = 15;

function tracked() {
	let state = EditorState.create({ doc: DOC, extensions: [pendingField] });
	state = state.update({ effects: trackEffect(1, FROM, TO) }).state;
	return state;
}
const edit = (s: EditorState, from: number, to: number, insert: string) =>
	s.update({ changes: { from, to, insert } }).state;

test("an identical line inserted above shifts the range to the real text", () => {
	const s = edit(tracked(), 0, 0, "Task line\n");
	const r = currentRange(s, 1, "Task line");
	assert.deepEqual(r, { from: FROM + 10, to: TO + 10 });
	assert.equal(s.doc.sliceString(r!.from, r!.to), "Task line");
});

test("an edit inside, an overlapping delete or a whole-doc swap drops the range", () => {
	assert.equal(currentRange(edit(tracked(), 10, 10, "x"), 1, "Task line"), null);
	assert.equal(currentRange(edit(tracked(), 4, 8, ""), 1, "Task line"), null);
	assert.equal(currentRange(edit(tracked(), 0, DOC.length, DOC), 1, "Task line"), null);
	// Same text written back inside the range: the text check alone would pass it.
	assert.equal(currentRange(edit(tracked(), 7, 8, "a"), 1, "Task line"), null);
});

test("inserts at either edge move around the range without invalidating it", () => {
	const atStart = currentRange(edit(tracked(), FROM, FROM, "new "), 1, "Task line");
	assert.deepEqual(atStart, { from: FROM + 4, to: TO + 4 });
	const atEnd = currentRange(edit(tracked(), TO, TO, "!"), 1, "Task line");
	assert.deepEqual(atEnd, { from: FROM, to: TO });
});

test("a range whose text no longer matches, or that was untracked, is not returned", () => {
	assert.equal(currentRange(tracked(), 1, "other"), null);
	const gone = tracked().update({ effects: untrackEffect(1) }).state;
	assert.equal(currentRange(gone, 1, "Task line"), null);
});

test("isPendingAt sees a pending range at its current position only", () => {
	assert.equal(isPendingAt(tracked(), FROM, TO), true);
	const moved = edit(tracked(), 0, 0, "zz");
	assert.equal(isPendingAt(moved, FROM, TO), false);
	assert.equal(isPendingAt(moved, FROM + 2, TO + 2), true);
});
