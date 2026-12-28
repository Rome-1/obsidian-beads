import { test } from "node:test";
import assert from "node:assert/strict";
import { suggestBlockers, type BeadPick } from "../src/beadpick.ts";
import type { BeadIssue } from "../src/types.ts";

const bead = (id: string, title: string): BeadIssue => ({ id, title, status: "open", priority: 2, issue_type: "task" });
const beads = [
	bead("pk-10", "Fix login crash"),
	bead("pk-1", "Crash on save"),
	bead("pk-2", "Write docs"),
	bead("pk-3", "Login page crash report"),
];
const show = (picks: BeadPick[]) => picks.map((p) => (p.kind === "bead" ? p.bead.id : `id:${p.id}`));

test("never offers this bead or a current blocker, even by exact id", () => {
	const exclude = new Set(["pk-1", "pk-2"]);
	assert.deepEqual(show(suggestBlockers("", beads, exclude)), ["pk-10", "pk-3"]);
	assert.deepEqual(show(suggestBlockers("pk-1", beads, exclude)), ["pk-10"]);
	// A closed bead isn't listed, so its own id must not come back as "typed".
	assert.deepEqual(show(suggestBlockers("pk-7", beads, new Set(["pk-7"]))), []);
});

test("every word must match id or title, in any order; exact then prefix ids first", () => {
	const none = new Set<string>();
	assert.deepEqual(show(suggestBlockers("crash LOGIN", beads, none)), ["pk-10", "pk-3"]);
	assert.deepEqual(show(suggestBlockers("pk-1", beads, none)), ["pk-1", "pk-10"]);
});

test("an id no listed bead has (a closed one) is offered as typed", () => {
	assert.deepEqual(show(suggestBlockers(" pk-99 ", beads, new Set())), ["id:pk-99"]);
	assert.deepEqual(show(suggestBlockers("crash", beads, new Set())), ["pk-10", "pk-1", "pk-3"], "a word is not an id");
	assert.deepEqual(show(suggestBlockers("no such-words", beads, new Set())), []);
});
