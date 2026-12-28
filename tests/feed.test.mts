/**
 * BeadsFeed against a scripted stand-in for bd, so timing is under the test's
 * control and no bd is needed. The stand-in is Node itself: the feed runs
 * `<bdPath> events tail …` in the project dir, so with bdPath = node that runs
 * the script file named `events` there (likewise `config` and `vc`). Plain
 * files, no exec bit, so it works where the temp dir is mounted noexec.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BdOptions } from "../src/bd.ts";
import type { BeadsFeed as Feed, FeedHost } from "../src/feed.ts";
import type { JournalRecord } from "../src/journal.ts";
import { loadFeed } from "./load-feed.mts";

const env: NodeJS.ProcessEnv = Object.fromEntries(
	Object.entries(process.env).filter(([k]) => !/^(BEADS_|BD_|DOLT|NODE_)/.test(k)),
);

const dirs: string[] = [];
after(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const truncated = (head: number) =>
	`process.stdout.write(JSON.stringify({ code: "events_journal_truncated", head: ${head} })); process.exit(1);`;
const stayAlive = "setInterval(() => {}, 1000);";

/** A project dir whose `bd events` is `events`; `config` and `vc` answer "journal on". */
function fakeProject(events: string): BdOptions {
	const dir = mkdtempSync(join(tmpdir(), "obsidian-beads-feed-"));
	dirs.push(dir);
	writeFileSync(join(dir, "config"), 'process.stdout.write("true\\n");');
	writeFileSync(join(dir, "vc"), 'process.stdout.write(JSON.stringify({ commit: "c1" }));');
	writeFileSync(join(dir, "events"), `const follow = process.argv.includes("--follow");\n${events}`);
	return { bdPath: process.execPath, cwd: dir, timeoutMs: 10_000, env };
}

/** One record line for issue `id`. */
const record = (seq: number, id: string) =>
	JSON.stringify(JSON.stringify({ seq, op: "create", issue_id: id, issue: { id, status: "open" } }) + "\n");

function harness(initial: BdOptions) {
	let current = initial;
	const records: JournalRecord[] = [];
	let notify = () => {};
	const host: FeedHost = {
		bdOptions: () => current,
		refreshIntervalSec: () => 0,
		onRecords: (rs) => {
			records.push(...rs);
			notify();
		},
		onRebuild: () => {},
		onStatus: () => {},
	};
	return {
		host,
		records,
		switchTo: (o: BdOptions) => (current = o),
		/** Resolves when a record for `id` arrives; rejects after `ms`. */
		arrival: (id: string, ms: number) =>
			new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`no record for ${id} within ${ms} ms`)), ms);
				notify = () => {
					if (records.some((r) => r.issue_id === id)) {
						clearTimeout(timer);
						resolve();
					}
				};
				notify();
			}),
	};
}

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

test("a superseded project's late journal head doesn't overwrite the new project's checkpoint", async () => {
	const { BeadsFeed } = await loadFeed();
	// A's head probe is slow and reports head 500; B's head is 3, and its
	// follower emits seq 4 only after A's probe has answered.
	const a = fakeProject(`
if (follow) { ${stayAlive} } else {
	require("fs").writeFileSync("probing", "");
	setTimeout(() => { ${truncated(500)} }, 1500);
}`);
	const b = fakeProject(`
if (follow) { setTimeout(() => process.stdout.write(${record(4, "b-1")}), 2500); ${stayAlive} }
else { ${truncated(3)} }`);
	const h = harness(a);
	const feed: Feed = new BeadsFeed(h.host);
	try {
		const startedA = feed.start();
		await waitFor(() => existsSync(join(a.cwd, "probing")), 5_000);
		h.switchTo(b);
		await feed.start();
		await startedA;
		assert.equal(feed.current.mode, "journal", feed.current.detail);
		await h.arrival("b-1", 8_000);
	} finally {
		feed.stop();
	}
});

test("the follower runs with the project's environment, like every other bd call", async () => {
	const { BeadsFeed } = await loadFeed();
	const p = fakeProject(`
if (follow) {
	if (process.env.OBP_FEED_TEST !== "project") process.exit(1);
	process.stdout.write(${record(1, "e-1")});
	${stayAlive}
} else { ${truncated(0)} }`);
	const h = harness({ ...p, env: { ...env, OBP_FEED_TEST: "project" } });
	const feed: Feed = new BeadsFeed(h.host);
	try {
		await feed.start();
		await h.arrival("e-1", 5_000);
	} finally {
		feed.stop();
	}
});
