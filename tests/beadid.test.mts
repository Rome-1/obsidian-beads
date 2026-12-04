import { test } from "node:test";
import assert from "node:assert/strict";
import {
	BeadIndex,
	RETRY_MS,
	beadIdMatcher,
	findBeadIds,
	isSkipNode,
	outside,
	type BeadIndexHost,
} from "../src/beadid.ts";
import type { BeadIssue } from "../src/types.ts";

const ids = (text: string, prefixes = ["demo"]) => findBeadIds(text, beadIdMatcher(prefixes)).map((m) => m.id);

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

test("isSkipNode: Obsidian's Live Preview nodes for code, links, math, comments and frontmatter", () => {
	// Node names as Obsidian 1.15.1's Live Preview syntax tree reports them.
	const skipped = [
		"hmd-frontmatter",
		"inline-code",
		"hmd-indented-code_inline-code",
		"hmd-codeblock",
		"HyperMD-codeblock_HyperMD-codeblock-bg_HyperMD-list-line_HyperMD-list-line-nobullet",
		"hmd-internal-link",
		"link",
		"string_url",
		"url",
		"link_url",
		"math_variable-2",
		"HyperMD-math",
		"comment",
		"hashtag_hashtag-end_meta_tag-demo-t1",
		"hmd-barelink_hmd-barelink_hmd-footnote_hmd-footnote_link",
	];
	const kept = [
		"Document",
		"quote_quote-1",
		"quote_quote-1_strong",
		"list-1",
		"HyperMD-list-line_HyperMD-list-line-1_HyperMD-task-line",
		"HyperMD-quote_HyperMD-quote-1",
		"HyperMD-table-2_HyperMD-table-row_HyperMD-table-row-2",
		"header_header-1",
	];
	assert.deepEqual(skipped.filter((n) => !isSkipNode(n)), []);
	assert.deepEqual(kept.filter((n) => isSkipNode(n)), []);
});

test("outside: drops matches that overlap a skipped range, keeps those that only touch one", () => {
	const ms = findBeadIds("demo-a1 `demo-b1` demo-c1", beadIdMatcher(["demo"]));
	assert.deepEqual(outside(ms, [[8, 17]]).map((m) => m.id), ["demo-a1", "demo-c1"]);
	assert.deepEqual(outside(ms, [[0, 3], [20, 22]]).map((m) => m.id), ["demo-b1"]);
	assert.deepEqual(outside(ms, [[7, 8]]).map((m) => m.id), ["demo-a1", "demo-b1", "demo-c1"]);
});

// --- BeadIndex --------------------------------------------------------------

const issue = (id: string, title: string, status = "open") => ({ id, title, status }) as BeadIssue;

/** A host over an in-memory bead set that counts bd calls; timers run on flush(). */
function fakeHost(existing: string[]) {
	const calls: string[][] = [];
	const timers: Array<{ fn: () => void; ms: number }> = [];
	let now = 0;
	const host: BeadIndexHost = {
		projects: () => ["p"],
		activeProject: () => "p",
		readPrefix: () => Promise.resolve("demo"),
		readIssues: (_p, ids) => {
			calls.push(ids);
			return Promise.resolve(ids.filter((id) => existing.includes(id)).map((id) => issue(id, `T ${id}`)));
		},
		delay: (fn, ms) => {
			const t = { fn, ms };
			timers.push(t);
			return () => void (timers.includes(t) && timers.splice(timers.indexOf(t), 1));
		},
		now: () => now,
		prefixesChanged: () => {},
	};
	/** Run due timers: the batch delay always; longer ones only once `advance` passed them. */
	const flush = async () => {
		for (let round = 0; round < 3; round++) {
			for (const t of timers.filter((t) => t.ms <= 1000 || t.ms <= now)) {
				timers.splice(timers.indexOf(t), 1);
				t.fn();
			}
			for (let i = 0; i < 20; i++) await Promise.resolve();
		}
	};
	return { host, calls, flush, advance: (ms: number) => (now += ms), pendingTimers: () => timers.length };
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
		{ seq: 1, op: "update", issue_id: "demo-a", issue: issue("demo-a", "New", "closed") },
		{ seq: 2, op: "create", issue_id: "demo-b", issue: issue("demo-b", "Born") },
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
	const index = new BeadIndex({
		...host,
		projects: () => ["a", "b", "c"],
		activeProject: () => active,
		readPrefix: () => Promise.resolve("my-app"),
	});
	await index.loadPrefixes();
	assert.equal(index.projectOf("my-app-x1.2"), "b");
	active = "c";
	index.applyOwnership();
	assert.equal(index.projectOf("my-app-x1.2"), "c");
});

test("BeadIndex: a read that started before beads changed is never published, and is read again", async () => {
	const { host, calls, flush } = fakeHost([]);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const index = new BeadIndex({
		...host,
		readIssues: async (_p, ids) => {
			calls.push(ids);
			if (calls.length === 1) {
				await gate;
				return [issue("demo-a", "Stale")];
			}
			return [issue("demo-a", "Fresh")];
		},
	});
	const seen: Array<string | null | undefined> = [];
	// A listener re-asks for what it shows, as the renderers do.
	index.onChange(() => {
		const got = index.get("p", "demo-a");
		seen.push(got === undefined ? undefined : (got?.title ?? null));
		index.want("p", ["demo-a"]);
	});
	index.want("p", ["demo-a"]);
	await flush();
	index.invalidate("p");
	release();
	await flush();
	assert.equal(calls.length, 2);
	assert.ok(!seen.includes("Stale"), `published ${JSON.stringify(seen)}`);
	assert.deepEqual(index.get("p", "demo-a"), { title: "Fresh", status: "open" });
});

test("BeadIndex: a delete record during a read wins over the older read", async () => {
	const { host, calls, flush } = fakeHost([]);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const index = new BeadIndex({
		...host,
		readIssues: async (_p, ids) => {
			calls.push(ids);
			await gate;
			return [issue("demo-a", "Before delete")];
		},
	});
	index.want("p", ["demo-a"]);
	await flush();
	index.applyRecords("p", [{ seq: 1, op: "delete", issue_id: "demo-a", issue: null }]);
	release();
	await flush();
	assert.equal(index.get("p", "demo-a"), null);
	assert.equal(calls.length, 1);
});

test("BeadIndex: a failed read caches nothing and is retried after a pause, not at once", async () => {
	const { host, calls, flush, advance } = fakeHost(["demo-a"]);
	let fail = true;
	const index = new BeadIndex({
		...host,
		readIssues: (p, ids, signal) => {
			if (!fail) return host.readIssues(p, ids, signal);
			calls.push(ids);
			return Promise.reject(new Error("bd timed out"));
		},
	});
	index.want("p", ["demo-a"]);
	await flush();
	assert.equal(index.get("p", "demo-a"), undefined);
	index.want("p", ["demo-a"]);
	await flush();
	assert.equal(calls.length, 1, "no retry inside the pause");
	fail = false;
	advance(RETRY_MS);
	index.want("p", ["demo-a"]);
	await flush();
	assert.deepEqual(index.get("p", "demo-a"), { title: "T demo-a", status: "open" });
});

test("BeadIndex: dispose cancels the pending batch and aborts the read in flight", async () => {
	const { host, calls, flush, pendingTimers } = fakeHost(["demo-a"]);
	let signal: AbortSignal | undefined;
	const hanging: BeadIndexHost = {
		...host,
		readIssues: (_p, ids, s) => {
			calls.push(ids);
			signal = s;
			return new Promise<BeadIssue[]>(() => {});
		},
	};
	const reading = new BeadIndex(hanging);
	reading.want("p", ["demo-a"]);
	await flush();
	reading.dispose();
	assert.equal(signal?.aborted, true);

	const queued = new BeadIndex(hanging);
	queued.want("p", ["demo-b"]);
	queued.dispose();
	assert.equal(pendingTimers(), 0);
	await flush();
	assert.equal(calls.length, 1);
});

test("BeadIndex: an active-project switch moves a shared prefix at once, with a prefix read pending", async () => {
	const { host } = fakeHost([]);
	let active = "a";
	let hang = false;
	const index = new BeadIndex({
		...host,
		projects: () => ["a", "b"],
		activeProject: () => active,
		readPrefix: () => (hang ? new Promise<string>(() => {}) : Promise.resolve("demo")),
	});
	await index.loadPrefixes();
	hang = true;
	void index.loadPrefixes();
	active = "b";
	index.applyOwnership();
	assert.equal(index.projectOf("demo-x1"), "b");
});

test("BeadIndex: a bead saved while it is being read is not restored by the older read", async () => {
	const { host, calls, flush } = fakeHost([]);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const index = new BeadIndex({
		...host,
		readIssues: async (_p, ids) => {
			calls.push(ids);
			if (calls.length === 1) {
				await gate;
				return [issue("demo-a", "Before save")];
			}
			return [issue("demo-a", "Saved")];
		},
	});
	index.onChange(() => index.want("p", ["demo-a"]));
	index.want("p", ["demo-a"]);
	await flush();
	index.forget("p", "demo-a");
	release();
	await flush();
	assert.equal(calls.length, 2);
	assert.deepEqual(index.get("p", "demo-a"), { title: "Saved", status: "open" });
});

test("BeadIndex: a failure from before a refresh does not hold off the new reads", async () => {
	const { host, calls, flush } = fakeHost(["demo-a"]);
	let reject!: (e: Error) => void;
	const index = new BeadIndex({
		...host,
		readIssues: (p, ids, signal) => {
			if (calls.length > 0) return host.readIssues(p, ids, signal);
			calls.push(ids);
			return new Promise<BeadIssue[]>((_r, rej) => (reject = rej));
		},
	});
	index.onChange(() => index.want("p", ["demo-a"]));
	index.want("p", ["demo-a"]);
	await flush();
	index.invalidate();
	reject(new Error("bd timed out"));
	await flush();
	assert.deepEqual(index.get("p", "demo-a"), { title: "T demo-a", status: "open" });
});

test("BeadIndex: after a failure, listeners are prompted once when the pause ends, not again", async () => {
	const { host, calls, flush, advance } = fakeHost([]);
	const index = new BeadIndex({
		...host,
		readIssues: (_p, ids) => {
			calls.push(ids);
			return Promise.reject(new Error("no bd"));
		},
	});
	let prompts = 0;
	// Like a reading-view note: it re-asks only when prompted.
	index.onChange(() => {
		prompts++;
		index.want("p", ["demo-a"]);
	});
	index.want("p", ["demo-a"]);
	await flush();
	assert.equal(calls.length, 1);
	advance(RETRY_MS);
	await flush();
	assert.equal(prompts, 1);
	assert.equal(calls.length, 2);
	advance(RETRY_MS * 10);
	await flush();
	assert.equal(prompts, 1);
	assert.equal(calls.length, 2);
});

test("BeadIndex: dispose stops prefix reads", async () => {
	const { host } = fakeHost([]);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const asked: string[] = [];
	const index = new BeadIndex({
		...host,
		projects: () => ["a", "b"],
		readPrefix: async (name, signal) => {
			asked.push(name);
			await gate;
			return signal.aborted ? Promise.reject(new Error("aborted")) : "demo";
		},
	});
	const loading = index.loadPrefixes();
	while (asked.length === 0) await Promise.resolve();
	index.dispose();
	release();
	await loading;
	assert.deepEqual(asked, ["a"]);
	assert.equal(index.matcher(), null);
});

