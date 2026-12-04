/**
 * Integration tests for the events-journal live feed against the REAL `bd`
 * binary and throwaway databases. They pin the shapes the plugin parses:
 * `bd events tail --json` records, the `events_journal_truncated` payload
 * (bare and inside BD_JSON_ENVELOPE=1's envelope), and `--follow`.
 *
 * Skipped when `bd` isn't on PATH (set BD_BIN to point at another binary) or
 * is older than 1.3.0, which has no `bd events`.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bdBlocked,
	bdByStatus,
	bdCreate,
	bdEnableJournal,
	bdJournalEnabled,
	bdJournalHead,
	bdReady,
	bdUpdate,
	parseBdVersion,
	versionAtLeast,
	type BdOptions,
} from "../src/bd.ts";
import { applyRecord, parseRecord, type JournalRecord, type TabKey, type TabList } from "../src/journal.ts";
import type { BeadIssue } from "../src/types.ts";
import type { FeedHost } from "../src/feed.ts";

const BD = process.env.BD_BIN ?? "bd";
/** The caller's environment minus anything that could reach a real database. */
const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
	Object.entries(process.env).filter(([k]) => !/^(BEADS_|BD_|DOLT)/.test(k)),
);
const version = (() => {
	try {
		return execFileSync(BD, ["--version"], { encoding: "utf8", env: cleanEnv });
	} catch {
		return null;
	}
})();
const v = version === null ? null : parseBdVersion(version);
const skip =
	version === null
		? `bd binary "${BD}" not found`
		: !v || !versionAtLeast(v, [1, 3, 0])
			? `bd ${v ? v.join(".") : "(unknown version)"} is older than 1.3.0, which has no events journal`
			: false;

const dirs: string[] = [];
after(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh workspace, journal off. Every call finds it from its cwd. */
function freshDb(): BdOptions {
	const dir = mkdtempSync(join(tmpdir(), "obsidian-beads-journal-it-"));
	dirs.push(dir);
	execFileSync(BD, ["init", "--quiet", "--stealth", "--skip-agents", "--prefix", "jt"], {
		cwd: dir,
		env: { ...cleanEnv, BEADS_DIR: join(dir, ".beads") },
		stdio: "ignore",
	});
	return { bdPath: BD, cwd: dir, timeoutMs: 30_000, env: cleanEnv };
}

async function journaledDb(): Promise<BdOptions> {
	const opts = freshDb();
	await bdEnableJournal(opts);
	return opts;
}

/** Run bd directly (setup the plugin never does). */
function bd(opts: BdOptions, ...args: string[]): string {
	return execFileSync(BD, args, { cwd: opts.cwd, encoding: "utf8", env: opts.env });
}

const enveloped = (opts: BdOptions): BdOptions => ({ ...opts, env: { ...opts.env, BD_JSON_ENVELOPE: "1" } });

const create = (opts: BdOptions, title: string) => bdCreate(opts, { title, type: "task", priority: 2 });

/** The journal's raw lines after `since`, as the follower would see them. */
function tail(opts: BdOptions, since: number): string[] {
	return bd(opts, "events", "tail", "--json", "--since", String(since)).split("\n").filter(Boolean);
}

/** Let bd prune anything, so a test can cut the window where it wants. */
function dropRetentionFloors(opts: BdOptions): void {
	bd(opts, "config", "set", "events-journal-retain-days", "0");
	bd(opts, "config", "set", "events-journal-retain-rows", "0");
}

test("enabling the journal; bdJournalHead on an empty then a written journal, in both JSON formats", { skip }, async () => {
	const opts = freshDb();
	assert.equal(await bdJournalEnabled(opts), false);
	await bdEnableJournal(opts);
	assert.equal(await bdJournalEnabled(opts), true);
	assert.equal(await bdJournalHead(opts), 0);
	assert.equal(await bdJournalHead(enveloped(opts)), 0);
	const a = await create(opts, "a");
	const b = await create(opts, "b");
	const recs = tail(opts, 0).map(parseRecord);
	assert.deepEqual(recs.map((r) => [r?.seq, r?.op, r?.issue_id]), [[1, "create", a], [2, "create", b]]);
	assert.equal(await bdJournalHead(opts), 2);
	assert.equal(await bdJournalHead(enveloped(opts)), 2);
	// BD_JSON_ENVELOPE=1 wraps the truncation payload but not the records.
	const bare = bd(enveloped(opts), "events", "tail", "--json", "--since", "1");
	assert.equal(parseRecord(bare.trim())?.issue_id, b);
});

test("bdJournalHead reads the head from a pruned or emptied journal, in both JSON formats", { skip }, async () => {
	const opts = await journaledDb();
	for (const t of ["a", "b", "c", "d"]) await create(opts, t);
	dropRetentionFloors(opts);
	bd(opts, "events", "prune", "--before", "3");
	// `--since 0` is now below the window, so bd fails with the truncation payload.
	assert.throws(() => bd(opts, "events", "tail", "--json", "--since", "0"));
	assert.equal(await bdJournalHead(opts), 4);
	assert.equal(await bdJournalHead(enveloped(opts)), 4);
	bd(opts, "events", "prune", "--before", "100");
	assert.deepEqual(tail(opts, 4), []);
	assert.equal(await bdJournalHead(opts), 4);
	assert.equal(await bdJournalHead(enveloped(opts)), 4);
});

test("real create/update/dep/comment/close/delete and custom-status records patch the tabs to what bd lists", { skip }, async () => {
	const opts = await journaledDb();
	const a = await create(opts, "a");
	const b = await create(opts, "b");
	const gone = await create(opts, "gone");
	// Since bd 1.3.1 Ready holds custom `active` statuses but not `wip` ones.
	bd(opts, "config", "set", "status.custom", "triaged:active,qa_testing:wip");
	const custom = await create(opts, "custom status");
	await bdUpdate(opts, custom, { status: "triaged" });

	const limit = 50;
	const load = async (): Promise<Record<TabKey, BeadIssue[]>> => ({
		ready: await bdReady(opts, limit),
		in_progress: await bdByStatus(opts, "in_progress", limit),
		blocked: await bdBlocked(opts),
		closed: await bdByStatus(opts, "closed", limit),
	});
	const tabs = Object.fromEntries(
		Object.entries(await load()).map(([k, issues]) => [k, { issues, hasMore: false, loaded: true }]),
	) as Record<TabKey, TabList>;
	if (v && versionAtLeast(v, [1, 3, 1])) {
		assert.ok(tabs.ready.issues.some((i) => i.id === custom), "a triaged bead starts in Ready");
	}
	const since = await bdJournalHead(opts);

	await bdUpdate(opts, a, { status: "in_progress", assignee: "alice", addLabels: ["x"] });
	bd(opts, "dep", "add", a, b);
	bd(opts, "comments", "add", a, "a comment");
	bd(opts, "dep", "remove", a, b);
	bd(opts, "close", b, "-r", "done");
	bd(opts, "delete", "--force", gone);
	await bdUpdate(opts, custom, { status: "qa_testing" });

	const lines = tail(opts, since);
	const recs = lines.map(parseRecord);
	assert.ok(recs.every((r) => r !== null), "every real record parses");
	const ops = new Set((recs as JournalRecord[]).map((r) => r.op));
	for (const op of ["update", "dep_add", "comment", "dep_remove", "close", "delete"]) {
		assert.ok(ops.has(op), `saw a ${op} record`);
	}
	const blocked = (recs as JournalRecord[]).find((r) => r.op === "dep_add");
	assert.equal(blocked?.issue?.is_blocked, true, "dep_add carries the new blocked state");

	const stale = new Set<TabKey>();
	for (const r of recs as JournalRecord[]) for (const k of applyRecord(tabs, r)) stale.add(k);
	const fresh = await load();
	const sortedIds = (issues: BeadIssue[]) => issues.map((i) => i.id).sort();
	for (const k of Object.keys(fresh) as TabKey[]) {
		if (stale.has(k)) continue; // the view re-reads these from bd
		assert.deepEqual(sortedIds(tabs[k].issues), sortedIds(fresh[k]), `${k} tab`);
	}
	assert.deepEqual(sortedIds(tabs.in_progress.issues), [a]);
	assert.deepEqual(sortedIds(tabs.closed.issues), [b]);
	assert.equal(tabs.in_progress.issues[0].assignee, "alice");
});

test("BeadsFeed follows the journal end to end and stops its follower", { skip, timeout: 60_000 }, async () => {
	// feed.ts imports its siblings without an extension, as the bundler allows.
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (/^\.\.?\/[^.]*$/.test(specifier) && context.parentURL?.includes("/src/")) {
				return next(`${specifier}.ts`, context);
			}
			return next(specifier, context);
		},
	});
	const g = globalThis as { window?: unknown };
	g.window ??= globalThis;
	const { BeadsFeed } = await import("../src/feed.ts");
	hooks.deregister();

	const opts = await journaledDb();
	await create(opts, "before the feed starts");
	const records: JournalRecord[] = [];
	let notify = () => {};
	const host: FeedHost = {
		bdOptions: () => opts,
		refreshIntervalSec: () => 0,
		onRecords: (rs) => {
			records.push(...rs);
			notify();
		},
		onRebuild: () => {},
		onStatus: () => {},
	};
	/** Resolves once a record matching `want` has arrived; fails after 20 s so `stop()` still runs. */
	const arrival = (what: string, want: (r: JournalRecord) => boolean) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no ${what} record from the follower`)), 20_000);
			notify = () => {
				if (records.some(want)) {
							resolve();
				}
			};
			notify();
		});
	const feed = new BeadsFeed(host);
	let child: ChildProcess | null = null;
	try {
		await feed.start();
		assert.equal(feed.current.mode, "journal", feed.current.detail);
		const id = await create(opts, "while following");
		await arrival("create", (r) => r.issue_id === id);
		await bdUpdate(opts, id, { priority: 0 });
		await arrival("update", (r) => r.issue_id === id && r.issue?.priority === 0);
		assert.deepEqual(
			records.map((r) => r.op),
			["create", "update"],
			"only records after the head at start, in order, none repeated",
		);
	} finally {
		child = (feed as unknown as { child: ChildProcess | null }).child;
		feed.stop();
	}
	// Checked by hand: the test runner exits the process at the end, which
	// would hide a follower that `stop()` left running.
	assert.ok(child, "journal mode runs a follower");
	const follower = child;
	if (follower.exitCode === null && follower.signalCode === null) {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("stop() left the follower running")), 10_000);
			follower.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
});
