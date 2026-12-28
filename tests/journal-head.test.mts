/**
 * bdJournalHead's search against a scripted journal of any size. The stand-in
 * for bd is Node running the script file `events` in the project dir (see
 * feed.test.mts), answering `events tail --json --since S --limit L` like bd
 * 1.3.4 does for a journal holding seqs FLOOR..HEAD.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bdJournalHead } from "../src/bd.ts";

const dir = mkdtempSync(join(tmpdir(), "obsidian-beads-head-"));
after(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(
	join(dir, "events"),
	`
const fs = require("fs");
const arg = (f) => Number(process.argv[process.argv.indexOf(f) + 1]);
const since = arg("--since"), limit = arg("--limit");
const head = Number(process.env.HEAD), floor = Number(process.env.FLOOR);
fs.appendFileSync("limits", limit + "\\n");
if (since < floor - 1) {
	process.stdout.write(JSON.stringify({ data: { code: "events_journal_truncated", floor, head, since }, schema_version: 1 }));
	process.exit(1);
}
const last = limit > 0 ? Math.min(head, since + limit) : head;
for (let s = Math.max(since + 1, floor); s <= last; s++) {
	process.stdout.write(JSON.stringify({ seq: s, op: "update", issue_id: "x-1", issue: { id: "x-1", status: "open" } }) + "\\n");
}
`,
);

const env: NodeJS.ProcessEnv = Object.fromEntries(
	Object.entries(process.env).filter(([k]) => !/^(BEADS_|BD_|DOLT|NODE_)/.test(k)),
);

async function head(floor: number, h: number): Promise<{ head: number; limits: number[] }> {
	writeFileSync(join(dir, "limits"), "");
	const found = await bdJournalHead({
		bdPath: process.execPath,
		cwd: dir,
		timeoutMs: 10_000,
		env: { ...env, HEAD: String(h), FLOOR: String(floor) },
	});
	const limits = readFileSync(join(dir, "limits"), "utf8").split("\n").filter(Boolean).map(Number);
	return { head: found, limits };
}

test("bdJournalHead finds the head of any journal reading one record at a time", async () => {
	for (const h of [0, 1, 2, 65, 3000]) {
		const r = await head(1, h);
		assert.equal(r.head, h, `head ${h}`);
		assert.deepEqual([...new Set(r.limits)], [1], `head ${h}: every read is one record`);
		assert.ok(r.limits.length <= 2 * Math.log2(h + 2) + 4, `head ${h}: ${r.limits.length} reads`);
	}
});
