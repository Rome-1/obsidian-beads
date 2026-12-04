import { test } from "node:test";
import assert from "node:assert/strict";
import { defangMarkdown } from "../src/defang.ts";

// Each input opens a fence whose language would reach a code-block processor in
// Obsidian 1.15; all but line start, tab and CRLF got through the old
// line-start-only rule.
const FENCES: [string, string, string][] = [
	["line start", "```evil\nx\n```", "```\nx\n```"],
	["indented, tab before the word", "   ```\tevil", "   ```"],
	["blockquote", "> ```evil\n> x\n> ```", "> ```\n> x\n> ```"],
	["bullet item", "- ```evil\n  x\n  ```", "- ```\n  x\n  ```"],
	["ordered item, tildes", "1. ~~~evil\n   x\n   ~~~", "1. ~~~\n   x\n   ~~~"],
	["quote inside list inside quote", "> - > ```evil", "> - > ```"],
	["callout", "> [!note] Hi\n> ```evil", "> [!note] Hi\n> ```"],
	["word after a decoy word", "``` x evil", "```"],
	["CRLF lines", "a\r\n```evil\r\nx", "a\r\n```\r\nx"],
	["lone CR lines", "a\r```evil\rx\r```", "a\r```\rx\r```"],
];

for (const [name, input, want] of FENCES) {
	test(`defangMarkdown drops the fence info string: ${name}`, () => {
		assert.equal(defangMarkdown(input), want);
	});
}

test("defangMarkdown leaves fenceless text alone apart from escaping <", () => {
	assert.equal(
		defangMarkdown("# Hi\n- `code` and ``two``\n<img src=x>"),
		"# Hi\n- `code` and ``two``\n&lt;img src=x>",
	);
});
