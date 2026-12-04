import { test } from "node:test";
import assert from "node:assert/strict";
import { groupDeps } from "../src/depgroups.ts";
import type { BeadIssue } from "../src/types.ts";

const dep = (id: string, dependency_type?: string): BeadIssue => ({
	id,
	title: id,
	status: "open",
	priority: 2,
	issue_type: "task",
	dependency_type,
});
const deps = [dep("b", "blocks"), dep("r", "related"), dep("p", "parent-child"), dep("t", "tracks"), dep("x")];
const shape = (dir: "down" | "up") =>
	groupDeps(deps, dir).map((g) => [g.label, g.removable, g.deps.map((d) => d.id)]);

test("only blocks edges are blockers, and only they can be removed", () => {
	assert.deepEqual(shape("down"), [
		["Blocked by", true, ["b"]],
		["Parent", false, ["p"]],
		["Linked", false, ["r", "t", "x"]],
	]);
	assert.deepEqual(shape("up"), [
		["Blocks", false, ["b"]],
		["Children", false, ["p"]],
		["Linked from", false, ["r", "t", "x"]],
	]);
});

test("Blocked by stays (it holds the add box); other empty groups go", () => {
	assert.deepEqual(groupDeps([], "down").map((g) => g.label), ["Blocked by"]);
	assert.deepEqual(groupDeps([], "up"), []);
});
