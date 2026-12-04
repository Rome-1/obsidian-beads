import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_RENDERED_LENGTH, untrustedMarkdownToHtml as html } from "../src/untrusted-html.ts";

test("raw HTML in bead text is shown as text, not markup", () => {
	const out = html('<img src=x onerror=alert(1)>\n\nhi <b>there</b> <iframe src="https://x">');
	assert.doesNotMatch(out, /<(img|b|iframe)\b/);
	assert.match(out, /&lt;b&gt;there&lt;\/b&gt;/);
});

test("links keep an href only for http, https and mailto", () => {
	const out = html(
		[
			"[a](https://example.com) [b](mailto:x@example.com) <http://example.org>",
			"[c](javascript:alert(1)) [d](obsidian://open?vault=x) [e](file:///etc/passwd)",
			"[f][r]",
			"",
			"[r]: obsidian://open?vault=x",
		].join("\n"),
	);
	const hrefs = [...out.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
	assert.deepEqual(hrefs, ["https://example.com", "mailto:x@example.com", "http://example.org"]);
	assert.match(out, /<br>c d e<br>f<\/p>/);
});

test("wikilinks become internal links with no href, and embeds do not embed", () => {
	const out = html("Source: [[folder/note.md]] [[Note#Part|shown]] ![[Secret]] [g](folder/other%20note.md)");
	assert.equal(
		out,
		'<p>Source: <a class="internal-link" data-href="folder/note.md">folder/note.md</a> ' +
			'<a class="internal-link" data-href="Note#Part">shown</a> ' +
			'!<a class="internal-link" data-href="Secret">Secret</a> ' +
			'<a class="internal-link" data-href="folder/other note.md">g</a></p>\n',
	);
});

test("images load only from http(s); others show their alt text", () => {
	const out = html("![ok](https://example.com/a.png) ![local](Secret.png) ![f](file:///x.png)");
	assert.match(out, /<img src="https:\/\/example\.com\/a\.png" alt="ok">/);
	assert.equal(out.match(/<img/g)?.length, 1);
	assert.match(out, /local f/);
});

test("task checkboxes render read-only with Obsidian's task classes", () => {
	const out = html("- [x] done\n- [ ] open");
	assert.match(out, /<li class="task-list-item is-checked" data-task="x"><input class="task-list-item-checkbox" type="checkbox" disabled checked>done<\/li>/);
	assert.match(out, /<li class="task-list-item" data-task=" "><input class="task-list-item-checkbox" type="checkbox" disabled>open<\/li>/);
});

// Each of these overflowed marked's stack, which threw out of the render and
// took the comment, and every comment after it, off the page.
const OVERFLOWS: [string, string][] = [
	["deep blockquote", ">".repeat(5000) + " deep"],
	["deep ordered list", "1. ".repeat(6000)],
	["long emphasis run", "*".repeat(5000) + "x" + "*".repeat(5000)],
];

for (const [name, input] of OVERFLOWS) {
	test(`input marked can't parse falls back to plain text: ${name}`, () => {
		assert.equal(html(input), null);
	});
}

// marked is quadratic on some inline runs; a bead opened in the editor must
// not freeze Obsidian. Longer text skips the parser, so 100,000 characters
// must be quick; at the cap, each case gets ~10x its usual time so a busy
// machine doesn't flake. Image openers took ~1 s at the cap, and 24 s at
// 100,000 in Obsidian, while the wikilink rule had a `start` hook.
const SLOW: [string, (n: number) => string, number][] = [
	["underscore run", (n) => "_a".repeat(n / 2), 4000],
	["image openers", (n) => "![".repeat(n / 2), 400],
	["wikilink openers", (n) => "[[a".repeat(n / 3), 400],
];

for (const [name, make, capBound] of SLOW) {
	for (const [size, bound] of [[100_000, 2000], [MAX_RENDERED_LENGTH, capBound]]) {
		test(`pathological input renders fast: ${name}, ${size} chars`, () => {
			const start = performance.now();
			html(make(size));
			const ms = performance.now() - start;
			assert.ok(ms < bound, `took ${Math.round(ms)} ms`);
		});
	}
}
