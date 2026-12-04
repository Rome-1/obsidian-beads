import type { BeadIssue } from "./types";

/**
 * One line of `bd events tail` (bd >= 1.3.0). `issue` is the bead's full state
 * AFTER the change, or null on delete; `is_blocked` appears only when true.
 * Records also carry `ts`, `actor`, and `dep` or `comment` for those ops; the
 * views need only the new state.
 */
export interface JournalRecord {
	seq: number;
	op: string;
	issue_id: string;
	issue?: BeadIssue | null;
}

export function parseRecord(line: string): JournalRecord | null {
	try {
		const r = JSON.parse(line) as Partial<JournalRecord>;
		if (typeof r.seq !== "number" || typeof r.issue_id !== "string") return null;
		// A record whose issue lacks an id/status can't be placed; drop it
		// rather than let one malformed synced row break rendering.
		if (r.issue && (typeof r.issue.id !== "string" || typeof r.issue.status !== "string")) {
			return null;
		}
		return r as JournalRecord;
	} catch {
		return null;
	}
}

export type TabKey = "ready" | "in_progress" | "blocked" | "closed";

export interface TabList {
	issues: BeadIssue[];
	/** bd returned a full page, so more rows exist beyond what is loaded. */
	hasMore: boolean;
	loaded: boolean;
}

export function byPriority(issues: BeadIssue[]): BeadIssue[] {
	return issues
		.slice()
		.sort(
			(a, b) =>
				(a.priority ?? 9) - (b.priority ?? 9) || a.id.localeCompare(b.id),
		);
}

// Built-in statuses that are never ready. Not "anything but open": since bd
// 1.3.1, Ready also holds custom statuses in the `active` category.
const NOT_READY = new Set(["in_progress", "blocked", "deferred", "closed", "pinned", "hooked"]);

/**
 * Does an issue belong in a tab? "yes" and "no" are exact. "maybe" means the
 * tab is computed by bd from more than the record carries (Ready also hides
 * gates, templates, children of deferred parents, ...), so only bd can say.
 */
function fits(tab: TabKey, i: BeadIssue, now: number): "yes" | "maybe" | "no" {
	const blocked = i.is_blocked === true;
	switch (tab) {
		case "closed":
			return i.status === "closed" ? "yes" : "no";
		case "in_progress":
			return i.status === "in_progress" ? "yes" : "no";
		case "blocked":
			return blocked && i.status !== "closed" ? "maybe" : "no";
		case "ready": {
			const deferred = !!i.defer_until && Date.parse(i.defer_until) > now;
			if (NOT_READY.has(i.status) || blocked || deferred || i.ephemeral || i.pinned) {
				return "no";
			}
			return "maybe";
		}
	}
}

/**
 * Apply one journal record to the loaded tab lists in place. Exact outcomes
 * (edit a row, drop a row that no longer belongs, insert into a fully loaded
 * status list) happen here with no bd call. Returns the tabs whose membership
 * only bd can settle; the caller re-reads those.
 *
 * `inScope` is the pane's filter (assignee / labels / type). The lists it
 * patches were read with that filter applied as bd flags, so a bead the filter
 * excludes doesn't belong in any tab — same outcome as not fitting the tab.
 * Without it, a record for a filtered-out bead would be inserted on screen.
 */
export function applyRecord(
	tabs: Record<TabKey, TabList>,
	rec: JournalRecord,
	inScope: (issue: BeadIssue) => boolean = () => true,
	now = Date.now(),
): Set<TabKey> {
	const stale = new Set<TabKey>();
	for (const key of Object.keys(tabs) as TabKey[]) {
		const tab = tabs[key];
		if (!tab.loaded) continue;
		const at = tab.issues.findIndex((i) => i.id === rec.issue_id);
		if (!rec.issue) {
			if (at !== -1) tab.issues.splice(at, 1);
			continue;
		}
		const fit = inScope(rec.issue) ? fits(key, rec.issue, now) : "no";
		if (fit === "no") {
			if (at !== -1) tab.issues.splice(at, 1);
		} else if (at !== -1) {
			// Records carry full state but omit list-only counts; keep only those,
			// so a field bd dropped (is_blocked, a cleared assignee) stays dropped.
			const old = tab.issues[at];
			tab.issues[at] = {
				...rec.issue,
				blocked_by_count: old.blocked_by_count,
				dependency_count: old.dependency_count,
			};
			tab.issues = byPriority(tab.issues);
			if (rec.op === "dep_add" || rec.op === "dep_remove") stale.add(key);
			// A new status may be a custom one whose category only bd knows
			// (`triaged:active` -> `qa_testing:wip` leaves Ready).
			if (fit === "maybe" && old.status !== rec.issue.status) stale.add(key);
		} else if (fit === "yes" && !tab.hasMore) {
			tab.issues = byPriority([...tab.issues, rec.issue]);
		} else {
			stale.add(key);
		}
	}
	return stale;
}

/**
 * Whether a record can move the per-status counts. `seen` holds the last
 * count-relevant state per id and is updated here; a first sighting counts
 * as a change, so this errs toward re-counting.
 *
 * `inScope` is the pane's filter: a bead entering or leaving it (reassigned,
 * relabelled, retyped) moves that pane's counts, and changes to a bead outside
 * it move none.
 */
export function affectsCounts(
	rec: JournalRecord,
	seen: Map<string, string>,
	inScope: (issue: BeadIssue) => boolean = () => true,
): boolean {
	if (!rec.issue) {
		seen.delete(rec.issue_id);
		return true;
	}
	const i = rec.issue;
	const key = inScope(i) ? `${i.status}|${i.is_blocked === true}|${i.defer_until ?? ""}` : "out";
	const prev = seen.get(rec.issue_id);
	seen.set(rec.issue_id, key);
	return prev !== key;
}
