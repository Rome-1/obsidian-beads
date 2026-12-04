import { test } from "node:test";
import assert from "node:assert/strict";
import { BeadIndex, beadIdMatcher, findBeadIds, findBeadIdsInMarkdown, type BeadIndexHost } from "../src/beadid.ts";
import type { BeadIssue } from "../src/types.ts";

const ids = (text: string, prefixes = ["demo"]) => findBeadIds(text, beadIdMatcher(prefixes)).map((m) => m.id);
const mdIds = (md: string, prefixes = ["demo"]) =>
	findBeadIdsInMarkdown(md, beadIdMatcher(prefixes)).map((m) => md.slice(m.from, m.to));

test("findBeadIds: IDs and child IDs of a configured prefix, with sentence punctuation", () => {
	assert.deepEqual(ids("See demo-a1b, then demo-a1b.1.2. Done (demo-zz)."), ["demo-a1b", "demo-a1b.1.2", "demo-zz"]);
});

test("findBeadIds: words, paths, tags, file names and other prefixes stay text", () => {
	assert.deepEqual(ids("well-known demo-a1b-x xdemo-a1b notes/demo-a1b #demo-a1b demo-a1b.md a.demo-a1b demo-A1B"), []);
	assert.deepEqual(ids("well-known", ["demo"]), []);
});

test("findBeadIds: a hyphenated prefix owns its IDs over a shorter one", () => {
	const ms = findBeadIds("my-app-x1 and my-x2", beadIdMatcher(["my", "my-app"]));
	assert.deepEqual(ms.map((m) => [m.id, m.prefix]), [["my-app-x1", "my-app"], ["my-x2", "my"]]);
});

test("findBeadIdsInMarkdown: skips frontmatter, fences, inline code, links and URLs", () => {
	const md = [
		"---",
		"related: demo-f1",
		"---",
		"Body demo-b1 and `demo-c1` and ``a ` demo-c2``.",
		"```js",
		"demo-c3",
		"~~~",
		"```",
		"[[demo-w1]] [text demo-l1](https://x/demo-l2) <https://x/demo-a1> https://x.org/demo-u1 demo-b2",
		"~~~~",
		"demo-c4 in an unclosed fence",
	].join("\n");
	assert.deepEqual(mdIds(md), ["demo-b1", "demo-b2"]);
});

test("findBeadIdsInMarkdown: a lone --- is not frontmatter, and a mismatched backtick run is not code", () => {
	assert.deepEqual(mdIds("---\ndemo-b1"), ["demo-b1"]);
	assert.deepEqual(mdIds("x `` demo-b1 ` y"), ["demo-b1"]);
});


/** A host over an in-memory bead set that counts bd calls; timers run on flush(). */
function fakeHost(existing: string[]) {
	const calls: string[][] = [];
	const timers: Array<() => void> = [];
	const host: BeadIndexHost = {
		projects: () => ["p"],
		activeProject: () => "p",
		readPrefix: () => Promise.resolve("demo"),
		readIssues: (_p, ids) => {
			calls.push(ids);
			return Promise.resolve(
				ids.filter((id) => existing.includes(id)).map((id) => ({ id, title: `T ${id}`, status: "open" }) as BeadIssue),
			);
		},
		delay: (fn) => void timers.push(fn),
	};
	const flush = async () => {
		while (timers.length) timers.shift()!();
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	return { host, calls, flush };
}

test("BeadIndex: 500 IDs from many renders cost one batch of chunked bd calls, then none", async () => {
	const all = Array.from({ length: 500 }, (_, i) => `demo-${i}`);
	const { host, calls, flush } = fakeHost(all.filter((_, i) => i % 2 === 0));
	const index = new BeadIndex(host);
	for (let i = 0; i < all.length; i += 50) index.want("p", all.slice(i, i + 50));
	await flush();
	assert.equal(calls.length, 5);
	assert.deepEqual(index.get("p", "demo-0"), { title: "T demo-0", status: "open" });
	assert.equal(index.get("p", "demo-1"), null);
	index.want("p", all);
	await flush();
	assert.equal(calls.length, 5);
});

test("BeadIndex: journal records patch known beads without bd; invalidate forgets", async () => {
	const { host, calls, flush } = fakeHost(["demo-a"]);
	const index = new BeadIndex(host);
	let changes = 0;
	index.onChange(() => changes++);
	index.want("p", ["demo-a", "demo-b"]);
	await flush();
	const before = changes;
	index.applyRecords("p", [
		{ seq: 1, op: "update", issue_id: "demo-a", issue: { id: "demo-a", title: "New", status: "closed" } as BeadIssue },
		{ seq: 2, op: "create", issue_id: "demo-b", issue: { id: "demo-b", title: "Born", status: "open" } as BeadIssue },
	]);
	assert.deepEqual(index.get("p", "demo-a"), { title: "New", status: "closed" });
	assert.deepEqual(index.get("p", "demo-b"), { title: "Born", status: "open" });
	assert.equal(changes, before + 1);
	assert.equal(calls.length, 1);
	index.invalidate("p");
	assert.equal(index.get("p", "demo-a"), undefined);
});

test("BeadIndex: a shared prefix opens in the active project", async () => {
	const { host } = fakeHost([]);
	let active = "b";
	const index = new BeadIndex({ ...host, projects: () => ["a", "b", "c"], activeProject: () => active });
	await index.loadPrefixes();
	assert.equal(index.projectFor("demo"), "b");
	active = "c";
	await index.loadPrefixes(false);
	assert.equal(index.projectFor("demo"), "c");
});

test("BeadIndex: IDs in flight when beads change are read again", async () => {
	const { host, calls, flush } = fakeHost(["demo-a"]);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const index = new BeadIndex({
		...host,
		readIssues: async (p, ids) => {
			if (calls.length === 0) await gate;
			return host.readIssues(p, ids);
		},
	});
	// A listener re-asks for what it shows, as the renderers do.
	index.onChange(() => index.want("p", ["demo-a"]));
	index.want("p", ["demo-a"]);
	await flush();
	index.invalidate("p");
	release();
	await flush();
	await flush();
	assert.deepEqual(index.get("p", "demo-a"), { title: "T demo-a", status: "open" });
});
