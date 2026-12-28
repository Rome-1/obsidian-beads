import { execFile } from "child_process";
import type { BeadIssue } from "./types";

/**
 * Thin wrapper around the `bd` CLI.
 *
 * SECURITY: every call uses `execFile` with an argument ARRAY — no shell is
 * spawned, so issue IDs, titles, reasons, and query expressions cannot inject
 * shell metacharacters (`;`, `|`, `$()`, backticks, ...). Never switch this to
 * `exec`/`spawn` with a concatenated command string. Data-controlled positional
 * args are additionally placed after a `--` end-of-options sentinel so a value
 * starting with `-` can't be reinterpreted as a bd flag (CWE-88).
 *
 * RESOURCE SAFETY: a global concurrency cap bounds how many `bd` processes can
 * run at once, the code-block read path is de-duplicated, TTL-cached, and
 * serialized to one at a time, and every call has a timeout + output cap.
 */

export interface BdResult {
	stdout: string;
	stderr: string;
}

export class BdError extends Error {
	// Explicit fields (not constructor parameter properties) so Node's type
	// stripping can load this module in unit tests.
	readonly stderr: string;
	readonly cause?: unknown;

	constructor(message: string, stderr = "", cause?: unknown) {
		super(message);
		this.name = "BdError";
		this.stderr = stderr;
		this.cause = cause;
	}
}

/**
 * What to show the user for a failed bd call: bd's own `Error: …` line when
 * it printed one. The BdError message also carries the whole command line,
 * which for a comment repeats the comment.
 */
export function bdErrorText(e: unknown): string {
	if (!(e instanceof BdError)) return String(e instanceof Error ? e.message : e);
	const err = e.stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("Error:"))
		.pop();
	return err ? err.slice("Error:".length).trim() : e.message;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 16 * 1024 * 1024; // 16 MB — plenty for JSON of a large repo

export interface BdOptions {
	/** Path to the bd binary (or just "bd" to resolve via PATH). */
	bdPath: string;
	/** Working directory — the project root containing `.beads`. */
	cwd: string;
	timeoutMs?: number;
	/** Environment for the bd process (default: inherit Obsidian's). */
	env?: NodeJS.ProcessEnv;
	/** Cancels the call: it never starts if still queued, and is killed if running. */
	signal?: AbortSignal;
}

// --- Global concurrency guard --------------------------------------------
// Cap simultaneous bd processes plugin-wide. `active` counts slots in use.
const MAX_CONCURRENT = 4;
let active = 0;
const waiters: Array<() => void> = [];

function acquire(): Promise<void> {
	if (active < MAX_CONCURRENT) {
		active++;
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => waiters.push(resolve));
}

function release(): void {
	const next = waiters.shift();
	if (next) next(); // hand the slot straight to the next waiter (active unchanged)
	else active--;
}

function rawExec(args: string[], opts: BdOptions): Promise<BdResult> {
	return new Promise((resolve, reject) => {
		execFile(
			opts.bdPath,
			args,
			{
				cwd: opts.cwd,
				timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				maxBuffer: MAX_BUFFER,
				windowsHide: true,
				env: opts.env,
				signal: opts.signal,
			},
			(err, stdout, stderr) => {
				if (err) {
					const msg =
						err.code === "ENOENT"
							? `bd binary not found at "${opts.bdPath}". Set the path in Beads settings.`
							: `bd ${args[0] ?? ""} failed: ${err.message}`;
					// Keep stdout on the cause: some failures (journal
					// truncation) put their structured payload there.
					reject(
						new BdError(msg, String(stderr), Object.assign(err, { stdout: String(stdout) })),
					);
					return;
				}
				resolve({ stdout: String(stdout), stderr: String(stderr) });
			},
		);
	});
}

/** Run a bd command through the global concurrency cap. */
async function run(args: string[], opts: BdOptions): Promise<BdResult> {
	await acquire();
	try {
		// Cancelled while waiting for a slot: don't spawn it at all.
		if (opts.signal?.aborted) throw new BdError(`bd ${args[0] ?? ""} cancelled`);
		return await rawExec(args, opts);
	} finally {
		release();
	}
}

/**
 * bd's JSON envelope: with `BD_JSON_ENVELOPE=1` (the default from bd v2.0)
 * every `--json` command prints `{"schema_version": n, "data": <payload>}`
 * instead of the bare payload. Accept both, so the plugin works on bd 1.x
 * and 2.x alike. (Legacy object commands like `create` also carry a top-level
 * `schema_version`, but never a `data` key, so they pass through unchanged.)
 */
export function unwrapEnvelope(parsed: unknown): unknown {
	if (
		parsed &&
		typeof parsed === "object" &&
		!Array.isArray(parsed) &&
		"schema_version" in parsed &&
		"data" in parsed
	) {
		return (parsed as { data: unknown }).data;
	}
	return parsed;
}

/** Parse bd `--json` output (either format) — throws BdError on invalid JSON. */
function parseJson(stdout: string, what: string): unknown {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	try {
		return unwrapEnvelope(JSON.parse(trimmed) as unknown);
	} catch (e) {
		throw new BdError(`Could not parse bd ${what} JSON: ${String(e)}`);
	}
}

/** Issue-list or single-issue output → issues. Exported for unit tests. */
export function parseIssues(stdout: string): BeadIssue[] {
	const parsed = parseJson(stdout, "issue");
	if (Array.isArray(parsed)) return parsed as BeadIssue[];
	if (parsed && typeof parsed === "object") return [parsed as BeadIssue];
	return [];
}

// --- Code-block read cache -----------------------------------------------
// The pane always reads fresh. ONLY the `beads` code block uses this cache
// (guardrail: "no local caches except the code-block's explicit TTL"), so many
// embedded blocks re-rendering don't hammer bd. Cleared on any mutation.
const READ_TTL_MS = 4_000;
const CODEBLOCK_LIMIT_MAX = 50;
const READ_CACHE_MAX = 64;
interface CacheEntry {
	at: number;
	issues: BeadIssue[];
}
const readCache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<BeadIssue[]>>();
// Serialize code-block reads to at most ONE at a time (design guardrail), on top
// of the global cap. Identical concurrent queries still share one process via
// `pending`; repeats within the TTL are served from `readCache`.
let readGate: Promise<unknown> = Promise.resolve();

function cacheKey(opts: BdOptions, args: string[]): string {
	return JSON.stringify([opts.bdPath, opts.cwd, args]);
}

/**
 * Clear the code-block read cache — call after any bd mutation (ours, or via
 * the `.beads` watcher an external one).
 */
export function invalidateReadCache(): void {
	readCache.clear();
	pending.clear();
}

function clampLimit(limit: number): number {
	if (!Number.isFinite(limit) || limit <= 0) return CODEBLOCK_LIMIT_MAX;
	return Math.min(Math.floor(limit), CODEBLOCK_LIMIT_MAX);
}

/** De-duplicated, TTL-cached, singly-serialized read for the code block. */
async function readCached(args: string[], opts: BdOptions): Promise<BeadIssue[]> {
	const key = cacheKey(opts, args);
	const hit = readCache.get(key);
	if (hit) {
		if (Date.now() - hit.at < READ_TTL_MS) return hit.issues;
		readCache.delete(key); // evict stale so the map can't grow unbounded
	}
	const inflight = pending.get(key);
	if (inflight) return inflight;
	const p = (async () => {
		// Wait our turn behind any other code-block read (max 1 concurrent).
		const prev = readGate;
		let done!: () => void;
		readGate = new Promise<void>((r) => (done = r));
		await prev.catch(() => undefined);
		try {
			const { stdout } = await run(args, opts);
			const issues = parseIssues(stdout);
			if (readCache.size >= READ_CACHE_MAX) readCache.clear();
			readCache.set(key, { at: Date.now(), issues });
			return issues;
		} finally {
			pending.delete(key);
			done();
		}
	})();
	pending.set(key, p);
	return p;
}

// --- Pane reads (always fresh) -------------------------------------------

/**
 * `bd ready --json` — unblocked, actionable work (deps satisfied). This is the
 * "what can I do right now" set; bd computes it, we only display it.
 */
export async function bdReady(
	opts: BdOptions,
	limit: number,
	filterArgs: string[] = [],
): Promise<BeadIssue[]> {
	const { stdout } = await run(
		["ready", "--json", "--limit", String(limit), ...filterArgs],
		opts,
	);
	return parseIssues(stdout);
}

/**
 * `bd blocked --json` — issues waiting on unsatisfied dependencies. NOTE:
 * dependency-blocked issues keep `status=open`, so they can only be found via
 * this command — never by subtracting `ready` from `list`.
 */
export async function bdBlocked(opts: BdOptions): Promise<BeadIssue[]> {
	const { stdout } = await run(["blocked", "--json"], opts);
	return parseIssues(stdout);
}

/**
 * `bd list --status <status> --json` — issues in one stored status.
 * `filterArgs` are bd filter flags (see filter.ts) — bd does the filtering.
 */
export async function bdByStatus(
	opts: BdOptions,
	status: string,
	limit: number,
	filterArgs: string[] = [],
): Promise<BeadIssue[]> {
	const { stdout } = await run(
		[
			"list",
			"--status",
			status,
			"--json",
			"--no-pager",
			"--limit",
			String(limit),
			...filterArgs,
		],
		opts,
	);
	return parseIssues(stdout);
}

/** `bd list --json --limit 0` — every issue that isn't closed (the blocker picker's choices). */
export async function bdListOpen(opts: BdOptions): Promise<BeadIssue[]> {
	const { stdout } = await run(["list", "--json", "--no-pager", "--limit", "0"], opts);
	return parseIssues(stdout);
}

/** `bd count --status <status> [filters] --json` → the number of matching issues. */
export async function bdCount(
	opts: BdOptions,
	status: string,
	filterArgs: string[] = [],
): Promise<number> {
	const { stdout } = await run(["count", "--status", status, ...filterArgs, "--json"], opts);
	return parseCount(stdout);
}

// --- filter options (for the pane's filter dropdowns) ---------------------

/** `bd label list-all --json` → label names, most used first. */
export async function bdLabelNames(opts: BdOptions): Promise<string[]> {
	const { stdout } = await run(["label", "list-all", "--json"], opts);
	return parseLabelNames(stdout);
}

/** `bd count --by-assignee --json` → assignee names, most used first. */
export async function bdAssigneeNames(opts: BdOptions): Promise<string[]> {
	const { stdout } = await run(["count", "--by-assignee", "--json"], opts);
	return parseAssigneeNames(stdout);
}

/** `bd types --json` → every valid issue type (core + `types.custom`). */
export async function bdTypeNames(opts: BdOptions): Promise<string[]> {
	const { stdout } = await run(["types", "--json"], opts);
	return parseTypeNames(stdout);
}

/** `{"count": n}` → n. */
export function parseCount(stdout: string): number {
	const d = parseJson(stdout, "count") as { count?: unknown } | null;
	return typeof d?.count === "number" ? d.count : 0;
}

/** `[{"label": "x", "count": n}, …]` → names sorted by count desc, then name. */
export function parseLabelNames(stdout: string): string[] {
	const d = parseJson(stdout, "label");
	if (!Array.isArray(d)) return [];
	return (d as { label?: unknown; count?: unknown }[])
		.filter((r) => typeof r?.label === "string" && r.label !== "")
		.sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0) || String(a.label).localeCompare(String(b.label)))
		.map((r) => r.label as string);
}

/**
 * `{"groups": [{"group": "alice", "count": n}, …]}` → assignee names sorted by
 * count desc. bd's "(unassigned)" group is dropped — the pane offers
 * "Unassigned" as its own option.
 */
export function parseAssigneeNames(stdout: string): string[] {
	const d = parseJson(stdout, "count") as { groups?: unknown } | null;
	if (!Array.isArray(d?.groups)) return [];
	return (d.groups as { group?: unknown; count?: unknown }[])
		.filter((g) => typeof g?.group === "string" && g.group !== "" && g.group !== "(unassigned)")
		.sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0) || String(a.group).localeCompare(String(b.group)))
		.map((g) => g.group as string);
}

/** `{"core_types": [{"name": …}], "custom_types": ["…"]}` → core then custom names. */
export function parseTypeNames(stdout: string): string[] {
	const d = parseJson(stdout, "types") as { core_types?: unknown; custom_types?: unknown } | null;
	const names: string[] = [];
	for (const t of Array.isArray(d?.core_types) ? d.core_types : []) {
		const name = typeof t === "string" ? t : (t as { name?: unknown })?.name;
		if (typeof name === "string" && name) names.push(name);
	}
	for (const t of Array.isArray(d?.custom_types) ? d.custom_types : []) {
		const name = typeof t === "string" ? t : (t as { name?: unknown })?.name;
		if (typeof name === "string" && name) names.push(name);
	}
	return [...new Set(names)];
}

/** `bd show --json -- <id>` → the single issue (or null if not found). */
export async function bdShow(
	opts: BdOptions,
	id: string,
): Promise<BeadIssue | null> {
	const { stdout } = await run(["show", "--json", "--", id], opts);
	const issues = parseIssues(stdout);
	return issues[0] ?? null;
}

/**
 * `bd dep list --json [--direction=up] -- <id>` — the issues on one side of an
 * issue's dependency edges. `down` (default) = what this issue depends on (its
 * blockers); `up` = what depends on this issue (its dependents). bd returns
 * full issue records here, so no extra title lookup is needed.
 */
export async function bdDepList(
	opts: BdOptions,
	id: string,
	direction: "down" | "up",
): Promise<BeadIssue[]> {
	const args = ["dep", "list", "--json"];
	if (direction === "up") args.push("--direction=up");
	args.push("--", id);
	const { stdout } = await run(args, opts);
	return parseIssues(stdout);
}

/**
 * Exactly these beads, in any status (`bd list --id`). Unlike `bd show`, an ID
 * that doesn't exist is left out instead of failing the call, and a partial ID
 * never resolves to a longer one, so the result says which IDs are real.
 */
export async function bdIssuesById(opts: BdOptions, ids: string[]): Promise<BeadIssue[]> {
	if (ids.length === 0) return [];
	const { stdout } = await run(
		["list", "--json", "--no-pager", "--all", "--limit", "0", `--id=${ids.join(",")}`],
		opts,
	);
	return parseIssues(stdout);
}

/** `bd config get issue_prefix` → the workspace's ID prefix, or "" if unset. */
export async function bdIssuePrefix(opts: BdOptions): Promise<string> {
	const { stdout } = await run(["config", "get", "issue_prefix"], opts);
	const out = stdout.trim();
	return /\(not set\)$/.test(out) ? "" : out;
}

// --- Code-block reads (cached, clamped, serialized) ----------------------

export async function bdReadyCached(
	opts: BdOptions,
	limit: number,
): Promise<BeadIssue[]> {
	return readCached(["ready", "--json", "--limit", String(clampLimit(limit))], opts);
}

export async function bdListCached(
	opts: BdOptions,
	limit: number,
): Promise<BeadIssue[]> {
	return readCached(
		["list", "--json", "--no-pager", "--limit", String(clampLimit(limit))],
		opts,
	);
}

export async function bdBlockedCached(opts: BdOptions): Promise<BeadIssue[]> {
	return readCached(["blocked", "--json"], opts);
}

export async function bdQueryCached(
	opts: BdOptions,
	expr: string,
	limit: number,
): Promise<BeadIssue[]> {
	// The whole expression is ONE argv element after `--` — bd parses its own
	// query language; no shell, no flag confusion, no injection.
	return readCached(
		["query", "--json", "--limit", String(clampLimit(limit)), "--", expr],
		opts,
	);
}

// --- Mutations (clear the code-block cache) ------------------------------

export interface BdCreateFields {
	title: string;
	type: string;
	priority: number;
	description?: string;
	assignee?: string;
	labels?: string[];
}

/**
 * `bd create --title=<t> -t <type> -p <n> [...] --json` → new id.
 * Free-text fields use the `--flag=value` form so a value starting with `-`
 * is taken verbatim and never parsed as a flag.
 */
export async function bdCreate(
	opts: BdOptions,
	f: BdCreateFields,
): Promise<string> {
	const args = [
		"create",
		`--title=${f.title}`,
		`--type=${f.type}`,
		`--priority=${f.priority}`,
	];
	if (f.description) args.push(`--description=${f.description}`);
	if (f.assignee) args.push(`--assignee=${f.assignee}`);
	if (f.labels && f.labels.length) args.push(`--labels=${f.labels.join(",")}`);
	args.push("--json");
	const { stdout } = await run(args, opts);
	invalidateReadCache();
	const id = parseIssues(stdout)[0]?.id;
	if (!id) throw new BdError("bd create did not return an issue id.");
	return id;
}

export interface BdUpdateFields {
	title?: string;
	description?: string;
	design?: string;
	notes?: string;
	/** Acceptance criteria (`--acceptance`). Empty string clears any text field. */
	acceptance?: string;
	priority?: number;
	type?: string;
	status?: string;
	/** New assignee; empty string clears it. `undefined` = leave unchanged. */
	assignee?: string;
	/** Labels to add / remove (diff form — `--set-labels=` can't clear). */
	addLabels?: string[];
	removeLabels?: string[];
}

/** `bd update <flags> -- <id>` — change any subset of an issue's fields. */
export async function bdUpdate(
	opts: BdOptions,
	id: string,
	f: BdUpdateFields,
): Promise<void> {
	await run(buildUpdateArgs(id, f), opts);
	invalidateReadCache();
}

/** The argv for `bd update` — exported so the flag mapping is unit-testable. */
export function buildUpdateArgs(id: string, f: BdUpdateFields): string[] {
	const args = ["update"];
	// `--flag=value` form keeps every value a single argv token, so a value
	// starting with `-` (or containing spaces/newlines) is taken verbatim.
	if (f.title !== undefined) args.push(`--title=${f.title}`);
	if (f.description !== undefined) args.push(`--description=${f.description}`);
	if (f.design !== undefined) args.push(`--design=${f.design}`);
	if (f.notes !== undefined) args.push(`--notes=${f.notes}`);
	if (f.acceptance !== undefined) args.push(`--acceptance=${f.acceptance}`);
	if (f.priority !== undefined) args.push(`--priority=${f.priority}`);
	if (f.type !== undefined) args.push(`--type=${f.type}`);
	if (f.status !== undefined) args.push(`--status=${f.status}`);
	if (f.assignee !== undefined) args.push(`--assignee=${f.assignee}`);
	for (const l of f.addLabels ?? []) args.push(`--add-label=${l}`);
	for (const l of f.removeLabels ?? []) args.push(`--remove-label=${l}`);
	args.push("--", id);
	return args;
}

export interface BdComment {
	id?: string;
	issue_id?: string;
	author?: string;
	text?: string;
	created_at?: string;
}

/**
 * `bd comments --json -- <id>` — the comment thread on an issue, oldest first.
 * Read-only: the editor renders each comment's text as markdown.
 */
export async function bdComments(
	opts: BdOptions,
	id: string,
): Promise<BdComment[]> {
	const { stdout } = await run(["comments", "--json", "--", id], opts);
	return parseComments(stdout);
}

export function parseComments(stdout: string): BdComment[] {
	const parsed = parseJson(stdout, "comments");
	return Array.isArray(parsed) ? (parsed as BdComment[]) : [];
}

/** `bd comments add -- <id> <text>` — append a comment (markdown) to an issue. */
export async function bdCommentAdd(opts: BdOptions, id: string, text: string): Promise<void> {
	await run(buildCommentAddArgs(id, text), opts);
	invalidateReadCache();
}

/**
 * The argv for `bd comments add`. The text is positional, so it goes after
 * `--` with the id: text starting with `-` is then never parsed as a flag.
 */
export function buildCommentAddArgs(id: string, text: string): string[] {
	return ["comments", "add", "--", id, text];
}

/** `bd dep add --type=blocks -- <id> <blocker>` — `id` becomes blocked by `blocker`. */
export async function bdDepAdd(opts: BdOptions, id: string, blocker: string): Promise<void> {
	await run(buildDepArgs("add", id, blocker), opts);
	invalidateReadCache();
}

/** `bd dep remove -- <id> <dependsOn>` — drop the edge from `id` to `dependsOn`. */
export async function bdDepRemove(opts: BdOptions, id: string, dependsOn: string): Promise<void> {
	await run(buildDepArgs("remove", id, dependsOn), opts);
	invalidateReadCache();
}

/** The argv for `bd dep add|remove`, both ids after `--`. */
export function buildDepArgs(op: "add" | "remove", id: string, dependsOn: string): string[] {
	return op === "add"
		? ["dep", "add", "--type=blocks", "--", id, dependsOn]
		: ["dep", "remove", "--", id, dependsOn];
}

/** Cheap probe used to validate settings: `bd --version`. */
export async function bdVersion(opts: BdOptions): Promise<string> {
	const { stdout } = await run(["--version"], { ...opts, timeoutMs: 5_000 });
	return stdout.trim();
}

/** `[major, minor, patch]` from `bd --version` output, or null if unparseable. */
export function parseBdVersion(text: string): [number, number, number] | null {
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `v` is at least `min` (both `[major, minor, patch]`). */
export function versionAtLeast(
	v: [number, number, number],
	min: [number, number, number],
): boolean {
	for (let i = 0; i < 3; i++) {
		if (v[i] !== min[i]) return v[i] > min[i];
	}
	return true;
}

// --- Events journal (bd >= 1.3.0) ------------------------------------------

/** `bd config get events-journal` → whether the workspace journal is on. */
export async function bdJournalEnabled(opts: BdOptions): Promise<boolean> {
	const { stdout } = await run(["config", "get", "events-journal"], opts);
	return stdout.trim() === "true";
}

/**
 * `bd config set events-journal true`. This writes `.beads/config.yaml`, so it
 * turns the journal on for EVERY bd user of the workspace — only call it after
 * the user has explicitly agreed.
 */
export async function bdEnableJournal(opts: BdOptions): Promise<void> {
	await run(["config", "set", "events-journal", "true"], opts);
}

/**
 * The Dolt commit the workspace is on (`bd vc status --json`). Changes that
 * bypass the journal (`bd dolt pull`, `bd sql`, a clone switch) still move it,
 * so it is the cheap signal for "rebuild from current state".
 */
export async function bdHeadCommit(opts: BdOptions): Promise<string> {
	const { stdout } = await run(["vc", "status", "--json"], opts);
	try {
		const d = parseJson(stdout, "vc status") as { commit?: string } | null;
		return d?.commit ?? "";
	} catch {
		return "";
	}
}

/** Result of reading one record past a checkpoint. */
export type JournalProbe =
	| { kind: "record"; seq: number }
	| { kind: "none" }
	| { kind: "truncated"; head: number };

/**
 * Read the journal after `since` (up to `limit` records) and report the
 * highest seq returned. A checkpoint below the retained window fails with
 * `events_journal_truncated`, whose payload names the head.
 */
async function readJournalAfter(
	opts: BdOptions,
	since: number,
	limit: number,
): Promise<JournalProbe> {
	let stdout: string;
	try {
		({ stdout } = await run(
			["events", "tail", "--json", "--since", String(since), "--limit", String(limit)],
			opts,
		));
	} catch (e) {
		const head = truncatedHead(e);
		if (head !== null) return { kind: "truncated", head };
		throw e;
	}
	// One bare JSON record per line. BD_JSON_ENVELOPE=1 wraps only the
	// truncation payload, never the records, so they skip `parseJson`.
	const lines = stdout.trim().split("\n").filter((l) => l.startsWith("{"));
	if (lines.length === 0) return { kind: "none" };
	const last = JSON.parse(lines[lines.length - 1]) as { seq?: number };
	return typeof last.seq === "number" ? { kind: "record", seq: last.seq } : { kind: "none" };
}

/**
 * The head seq from a failed `bd events tail --json`, if it failed because the
 * checkpoint is below the retained window. bd exits 1 and prints
 * `{"code": "events_journal_truncated", "since", "floor", "head"}` on stdout,
 * inside the `data` envelope when BD_JSON_ENVELOPE=1. Exported for unit tests.
 */
export function truncatedHead(e: unknown): number | null {
	const cause = e instanceof BdError ? (e.cause as { stdout?: unknown }) : undefined;
	if (typeof cause?.stdout !== "string") return null;
	try {
		const d = unwrapEnvelope(JSON.parse(cause.stdout)) as { code?: unknown; head?: unknown } | null;
		if (d?.code === "events_journal_truncated" && typeof d.head === "number") return d.head;
	} catch {
		/* not the truncation payload */
	}
	return null;
}

/**
 * The highest journal seq, without reading the whole journal (it can hold
 * 100k+ records). bd has no "head" query, so gallop with one-record probes
 * until one comes back empty, then bisect down to the head. Every read is a
 * single record: a wider final read can hold thousands of full issues and
 * overflow the output cap. About 2·log2(head) cheap calls, once per (re)start.
 */
export async function bdJournalHead(opts: BdOptions): Promise<number> {
	const first = await readJournalAfter(opts, 0, 1);
	if (first.kind === "truncated") return first.head;
	if (first.kind === "none") return 0;
	let lo = first.seq; // a seq known to exist
	let hi = 0; // a checkpoint known to have nothing after it
	for (let s = lo; !hi; s *= 2) {
		const p = await readJournalAfter(opts, s, 1);
		if (p.kind === "truncated") return p.head;
		if (p.kind === "none") hi = s;
		else lo = p.seq;
	}
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		const p = await readJournalAfter(opts, mid, 1);
		if (p.kind === "truncated") return p.head;
		if (p.kind === "none") hi = mid;
		else lo = p.seq;
	}
	return lo;
}

/**
 * Ready-issue count (for the status bar): the length of `bd ready --limit 0`,
 * so it matches the Ready tab. Not `bd status`'s ready_issues, which
 * undercounts (see `tabCounts` in filter.ts).
 */
export async function bdReadyCount(opts: BdOptions): Promise<number> {
	return (await bdReady(opts, 0)).length;
}

/**
 * The `summary` block of `bd status --json` — per-status counts in one cheap
 * call (keys like `ready_issues`, `blocked_issues`, `closed_issues`, ...).
 *
 * ⚠️ Not for the pane or the status bar: `ready_issues` is `open - blocked`,
 * and "blocked" also counts blocked *deferred* and *in_progress* beads that
 * were never in `open`, so it undercounts. Use `bdReadyCount` / `tabCounts`.
 * Kept because it is the only one-call source of stored-status totals, and
 * the integration suite uses it to pin the bd behaviour we work around.
 */
export async function bdStatusCounts(
	opts: BdOptions,
): Promise<Record<string, number>> {
	const { stdout } = await run(["status", "--json"], opts);
	const d = parseJson(stdout, "status") as {
		summary?: Record<string, number>;
	} | null;
	return d?.summary ?? {};
}
