import { test } from "node:test";
import assert from "node:assert/strict";
import {
	MAX_TITLE,
	deriveTitle,
	draftFromSelection,
	obsidianUri,
	replacementText,
	sourceLink,
	trimSelection,
} from "../src/selection.ts";

test("title is the first non-empty line without block markers", () => {
	assert.equal(deriveTitle("\n\n  Fix the login bug  \nmore"), "Fix the login bug");
	assert.equal(deriveTitle("- [ ] call the plumber"), "call the plumber");
	assert.equal(deriveTitle("## 1. Heading"), "1. Heading");
	assert.equal(deriveTitle("> 2) quoted"), "quoted");
});

test("a selection with no letters or digits yields no title", () => {
	assert.equal(deriveTitle("---"), null);
	assert.equal(deriveTitle("  \n "), null);
	assert.equal(deriveTitle("- [ ] "), null);
});

test("long titles are capped on a word boundary with an ellipsis", () => {
	const t = deriveTitle(`${"word ".repeat(60)}end`);
	assert.ok(t && t.length <= MAX_TITLE && t.endsWith("word…"), t ?? "null");
	const solid = deriveTitle("x".repeat(500));
	assert.equal(solid?.length, MAX_TITLE);
});

test("URI percent-encodes vault and file, including characters encodeURIComponent keeps", () => {
	assert.equal(
		obsidianUri("My Vault", "Notes/a&b=(c)!'*.md"),
		"obsidian://open?vault=My%20Vault&file=Notes%2Fa%26b%3D%28c%29%21%27%2A.md",
	);
});

test("source link is a wikilink plus URI, or a bare path when the name would break a wikilink", () => {
	assert.equal(
		sourceLink("V", "Daily/2026-12-03.md"),
		"Source: [[Daily/2026-12-03.md]]\nobsidian://open?vault=V&file=Daily%2F2026-12-03.md",
	);
	for (const bad of ["a|b.md", "a]]b.md", "dir#x/n.md", "a^b.md"]) {
		assert.ok(sourceLink("V", bad).startsWith(`Source: ${bad}\n`), bad);
	}
	assert.equal(sourceLink("V", "a\nb.md").split("\n").length, 2);
});

test("one-line selection: description is just the link; multi-line: selection then link", () => {
	const one = draftFromSelection("Buy milk", "V", "n.md");
	assert.deepEqual(one, { title: "Buy milk", description: sourceLink("V", "n.md") });
	const multi = draftFromSelection("Buy milk\n- oat\n- soy\n", "V", "n.md");
	assert.equal(multi?.title, "Buy milk");
	assert.equal(multi?.description, `Buy milk\n- oat\n- soy\n\n${sourceLink("V", "n.md")}`);
	const marked = draftFromSelection("- Buy milk", "V", "n.md");
	assert.ok(marked?.description.startsWith("- Buy milk\n\nSource:"), "marker kept in the body");
	assert.equal(draftFromSelection("---", "V", "n.md"), null);
});

test("the replacement keeps the first line's block marker and indent", () => {
	assert.equal(replacementText("- [ ] Write it", "demo-p0w"), "- [ ] demo-p0w");
	assert.equal(replacementText("# Heading", "x-1"), "# x-1");
	assert.equal(replacementText("> quoted", "x-1"), "> x-1");
	assert.equal(replacementText("1. step", "x-1"), "1. x-1");
	assert.equal(replacementText("- item", "x-1"), "- x-1");
	assert.equal(replacementText("> - nested", "x-1"), "> - x-1");
	assert.equal(replacementText("  - indented", "x-1"), "- x-1");
});

test("multi-line and plain selections: first line's marker only; no marker, bare id", () => {
	assert.equal(replacementText("- [x] a\n- b\n- c", "x-1"), "- [x] x-1");
	assert.equal(replacementText("\n\n## Late start\nbody", "x-1"), "## x-1");
	assert.equal(replacementText("plain words", "x-1"), "x-1");
});

test("a selection that runs to the next line start keeps its line breaks outside the replaced core", () => {
	const t = trimSelection("\n  - [ ] Task\n");
	assert.deepEqual(t, { text: "- [ ] Task", lead: 3 });
	assert.equal(replacementText("\n  - [ ] Task\n", "x-1"), "- [ ] x-1");
	assert.deepEqual(trimSelection("  \n"), { text: "", lead: 0 });
});

test("description keeps the first line's indent and drops only edge blank lines", () => {
	const d = draftFromSelection("\n\n    code line\n      more\n\n", "V", "n.md");
	assert.equal(d?.title, "code line");
	assert.equal(d?.description, `    code line\n      more\n\n${sourceLink("V", "n.md")}`);
});

test("a one-line selection's description is only the backlink, even when indented", () => {
	const d = draftFromSelection("  Buy milk  ", "V", "n.md");
	assert.deepEqual(d, { title: "Buy milk", description: sourceLink("V", "n.md") });
});
