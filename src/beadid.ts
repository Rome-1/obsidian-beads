import type { BeadIssue } from "./types";
import type { JournalRecord } from "./journal";

/**
 * Bead IDs in note text: finding them, and knowing which exist. No Obsidian and
 * no bd here (the index reaches bd through its host), so it is unit-tested
 * directly. The reading view runs `findBeadIds` on rendered text nodes; Live
 * Preview runs it on visible lines and drops matches inside the syntax-tree
 * nodes `isSkipNode` names.
 */

/** One bead ID in a string: `text.slice(from, to) === id`. */
export interface BeadIdMatch {
	from: number;
	to: number;
	id: string;
	prefix: string;
}

/**
 * A matcher for IDs that start with one of `prefixes`, e.g. `demo-a1b` and its
 * children `demo-a1b.1.2`. The ID must stand alone: not inside a longer word,
 * a path, a tag, a dotted name or a file name (`demo-a1b.md`). The part after
 * the prefix has no hyphen, so `my-app-x1` is `my-app`'s even when `my` is a
 * prefix too. null when there are no prefixes.
 */
export function beadIdMatcher(prefixes: Iterable<string>): RegExp | null {
	const list = [...new Set(prefixes)].filter((p) => p);
	if (list.length === 0) return null;
	const alt = list.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	return new RegExp(
		`(?<![\\p{L}\\p{N}_.#/@\\\\-])(${alt})-[a-z0-9]+(?:\\.\\d+)*(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`,
		"gu",
	);
}

/** The prefix of an ID the matcher found: everything before its last hyphen. */
export function prefixOf(id: string): string {
	return id.slice(0, id.lastIndexOf("-"));
}

/** Every bead ID in plain text. */
export function findBeadIds(text: string, re: RegExp | null): BeadIdMatch[] {
	if (!re) return [];
	const out: BeadIdMatch[] = [];
	re.lastIndex = 0;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		out.push({ from: m.index, to: m.index + m[0].length, id: m[0], prefix: m[1] });
	}
	return out;
}

/**
 * Tokens of Obsidian's Live Preview syntax-tree node names (a name is its
 * tokens joined by "_", e.g. `formatting_formatting-code_inline-code`) whose
 * text is not ours to link: frontmatter, code of every kind (inline, fenced,
 * fences opened on a list line, and indented, which Obsidian also tags
 * `inline-code`), links and URLs, math, and comments.
 */
const SKIP_TOKENS = new Set([
	"hmd-frontmatter",
	"inline-code",
	"hmd-codeblock",
	"HyperMD-codeblock",
	"hmd-internal-link",
	"link",
	"url",
	"hmd-barelink",
	"math",
	"HyperMD-math",
	"comment",
	"hashtag",
]);

/** Whether a syntax-tree node, by name, covers text a bead link must not appear in. */
export function isSkipNode(name: string): boolean {
	return name.split("_").some((t) => SKIP_TOKENS.has(t));
}

/** `matches` minus those overlapping any of the sorted, half-open `skip` ranges. */
export function outside(matches: BeadIdMatch[], skip: Array<[number, number]>): BeadIdMatch[] {
	let k = 0;
	return matches.filter((m) => {
		while (k < skip.length && skip[k][1] <= m.from) k++;
		return !(k < skip.length && skip[k][0] < m.to);
	});
}

// --- Which IDs exist --------------------------------------------------------

/** What a bead link shows on hover. */
export interface BeadInfo {
	title: string;
	status: string;
}

export interface BeadIndexHost {
	/** Configured project names, in settings order. */
	projects(): string[];
	activeProject(): string;
	/** The project's issue prefix ("" if none); throws when bd can't be run there. */
	readPrefix(project: string, signal: AbortSignal): Promise<string>;
	/** Exactly these beads, any status; IDs that don't exist are left out. */
	readIssues(project: string, ids: string[], signal: AbortSignal): Promise<BeadIssue[]>;
	/** Run `fn` after `ms`; returns a cancel function. */
	delay(fn: () => void, ms: number): () => void;
	/** Milliseconds since some fixed point (Date.now in the plugin). */
	now(): number;
	/** Which prefix belongs to which project changed after the first load. */
	prefixesChanged(): void;
}

/** IDs per bd call: keeps argv short while a 500-ID note still takes few calls. */
const ID_CHUNK = 100;
const BATCH_MS = 30;
/** After a failed read, a project's IDs wait this long before bd is asked again. */
export const RETRY_MS = 10_000;
/** A project's cache is dropped past this many IDs, so it can't grow without bound. */
const CACHE_MAX = 10_000;

/**
 * Which bead IDs exist, and their title and status, for linking IDs in notes.
 *
 * Renderers ask with `get` (sync) and `want` (queue the unknown ones). Wanted
 * IDs are batched for a moment, then read with one `bd list --id` per
 * `ID_CHUNK` IDs, one call at a time, so a note full of IDs costs a handful of
 * bd processes once, not one per ID per render. Results stay cached until
 * beads change: a journal record patches its bead in place (even mid-read: a
 * read that started before the record never overwrites it); any other change
 * drops the cache, and listeners re-render and re-ask for what they still
 * show. A failed read caches nothing; the project's IDs are asked again on a
 * later render, no sooner than `RETRY_MS`, or at once after an invalidate.
 * After a failure, listeners are prompted once more when the pause ends, so
 * IDs that nothing re-renders are retried once, not forever.
 *
 * A prefix belongs to the project whose `issue_prefix` it is. When projects
 * share a prefix (two clones of one workspace), the active project wins, then
 * the first in settings order.
 */
export class BeadIndex {
	private prefixOf = new Map<string, string>();
	private projectOfPrefix = new Map<string, string>();
	private prefixKey: string | null = null;
	private re: RegExp | null = null;
	private prefixesLoaded: Promise<void> | null = null;
	/** project → id → info, or null when the bead doesn't exist. */
	private cache = new Map<string, Map<string, BeadInfo | null>>();
	private queued = new Map<string, Set<string>>();
	private inflight = new Set<string>();
	/** Per in-flight ID, the record tick of a journal record that arrived during its read. */
	private recordTick = new Map<string, number>();
	private tick = 0;
	private retryAt = new Map<string, number>();
	/** Projects whose one post-failure retry prompt is used up, until a read works. */
	private retried = new Set<string>();
	private cancelRetries = new Set<() => void>();
	private cancelBatch: (() => void) | null = null;
	private abort = new AbortController();
	private chain: Promise<void> = Promise.resolve();
	private gen = 0;
	private listeners = new Set<() => void>();
	// An explicit field (not a parameter property) so Node's type stripping can load this module in unit tests.
	private host: BeadIndexHost;

	constructor(host: BeadIndexHost) {
		this.host = host;
	}

	/** Read every project's prefix, then apply the ownership rule. */
	loadPrefixes(): Promise<void> {
		const load = async () => {
			const next = new Map<string, string>();
			for (const name of this.host.projects()) {
				if (this.abort.signal.aborted) return;
				try {
					const p = (await this.host.readPrefix(name, this.abort.signal)).trim();
					if (p) next.set(name, p);
				} catch {
					// No usable root or no bd: that project's IDs stay text until a refresh.
				}
			}
			if (this.abort.signal.aborted) return;
			this.prefixOf = next;
			this.applyOwnership();
		};
		this.prefixesLoaded = (this.prefixesLoaded ?? Promise.resolve()).then(load, load);
		return this.prefixesLoaded;
	}

	/**
	 * Decide which project owns each known prefix, now: synchronous, so a click
	 * right after an active-project switch already opens in the new project.
	 */
	applyOwnership(): void {
		const active = this.host.activeProject();
		const byPrefix = new Map<string, string>();
		for (const name of this.host.projects()) {
			const p = this.prefixOf.get(name);
			if (p && (!byPrefix.has(p) || name === active)) byPrefix.set(p, name);
		}
		const key = JSON.stringify([...byPrefix]);
		const first = this.prefixKey === null;
		if (key === this.prefixKey) return;
		this.prefixKey = key;
		this.projectOfPrefix = byPrefix;
		this.re = beadIdMatcher(byPrefix.keys());
		this.notify();
		if (!first) this.host.prefixesChanged();
	}

	/** Resolves once the first prefix load has finished. */
	ready(): Promise<void> {
		return this.prefixesLoaded ?? this.loadPrefixes();
	}

	/** The matcher for every linked prefix, or null when there is none. */
	matcher(): RegExp | null {
		return this.re;
	}

	/** The project an ID opens in, by its prefix as configured now. */
	projectOf(id: string): string | undefined {
		return this.projectOfPrefix.get(prefixOf(id));
	}

	/** A bead's info; null if it doesn't exist; undefined if not read yet. */
	get(project: string, id: string): BeadInfo | null | undefined {
		return this.cache.get(project)?.get(id);
	}

	/** Queue the IDs not yet known for one batched read. */
	want(project: string, ids: Iterable<string>): void {
		if (this.abort.signal.aborted) return;
		if ((this.retryAt.get(project) ?? 0) > this.host.now()) return;
		let q = this.queued.get(project);
		for (const id of ids) {
			if (this.get(project, id) !== undefined || this.inflight.has(key(project, id))) continue;
			if (!q) this.queued.set(project, (q = new Set()));
			q.add(id);
		}
		if (!q || q.size === 0 || this.cancelBatch) return;
		this.cancelBatch = this.host.delay(() => {
			this.cancelBatch = null;
			this.chain = this.chain.then(() => this.flush());
		}, BATCH_MS);
	}

	/** Call `fn` whenever what `get` returns may have changed. Returns an unsubscribe. */
	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Patch beads from journal records of `project`, with no bd call. */
	applyRecords(project: string, recs: JournalRecord[]): void {
		let changed = false;
		for (const r of recs) {
			const k = key(project, r.issue_id);
			const pending = this.inflight.has(k) || !!this.queued.get(project)?.delete(r.issue_id);
			let known = this.cache.get(project);
			if (!pending && !known?.has(r.issue_id)) continue;
			if (!known) this.cache.set(project, (known = new Map<string, BeadInfo | null>()));
			const next = r.issue ? info(r.issue) : null;
			if (this.inflight.has(k)) this.recordTick.set(k, ++this.tick);
			const prev = known.get(r.issue_id);
			if (prev !== undefined && prev?.title === next?.title && prev?.status === next?.status) continue;
			known.set(r.issue_id, next);
			changed = true;
		}
		if (changed) this.notify();
	}

	/** One bead changed (e.g. saved here): forget it, and let no read already under way restore it. */
	forget(project: string, id: string): void {
		const k = key(project, id);
		if (this.inflight.has(k)) this.recordTick.set(k, ++this.tick);
		if (this.cache.get(project)?.delete(id)) this.notify();
	}

	/** Forget what is known about `project` (default: every project); listeners re-ask. */
	invalidate(project?: string): void {
		this.gen++;
		if (project === undefined) {
			this.cache.clear();
			this.retryAt.clear();
			this.retried.clear();
		} else {
			this.cache.delete(project);
			this.retryAt.delete(project);
			this.retried.delete(project);
		}
		this.notify();
	}

	/** Tell listeners to re-render, e.g. after the feature was turned on or off. */
	notify(): void {
		for (const fn of this.listeners) fn();
	}

	/** Stop for good: cancel the pending batch and kill reads in flight. */
	dispose(): void {
		this.abort.abort();
		this.cancelBatch?.();
		this.cancelBatch = null;
		for (const cancel of this.cancelRetries) cancel();
		this.cancelRetries.clear();
		this.queued.clear();
		this.listeners.clear();
	}

	private async flush(): Promise<void> {
		const batches = [...this.queued];
		this.queued.clear();
		for (const [project, ids] of batches) {
			const all = [...ids];
			for (const id of all) this.inflight.add(key(project, id));
			for (let i = 0; i < all.length; i += ID_CHUNK) {
				const chunk = all.slice(i, i + ID_CHUNK);
				if (this.abort.signal.aborted) return;
				const gen = this.gen;
				const startTick = this.tick;
				let found: BeadIssue[] | null = null;
				try {
					found = await this.host.readIssues(project, chunk, this.abort.signal);
				} catch {
					// Absence is cached only from a read that worked.
				}
				const newer = new Set<string>();
				for (const id of chunk) {
					const k = key(project, id);
					if ((this.recordTick.get(k) ?? -1) > startTick) newer.add(id);
					this.recordTick.delete(k);
					this.inflight.delete(k);
				}
				if (this.abort.signal.aborted) return;
				if (!found) {
					for (let j = i + ID_CHUNK; j < all.length; j++) this.inflight.delete(key(project, all[j]));
					// A failure from before an invalidate (a manual refresh) must not hold off the new reads.
					if (gen !== this.gen) {
						this.notify();
						break;
					}
					this.retryAt.set(project, this.host.now() + RETRY_MS);
					if (!this.retried.has(project)) {
						this.retried.add(project);
						const cancel = this.host.delay(() => {
							this.cancelRetries.delete(cancel);
							this.notify();
						}, RETRY_MS);
						this.cancelRetries.add(cancel);
					}
					break;
				}
				this.retried.delete(project);
				// Beads changed mid-read, so this answer may be stale. Listeners re-asked
				// while these IDs were in flight; prompt them again so they re-queue.
				if (gen !== this.gen) {
					this.notify();
					continue;
				}
				let known = this.cache.get(project);
				if (!known || known.size > CACHE_MAX) this.cache.set(project, (known = new Map<string, BeadInfo | null>()));
				const byId = new Map(found.map((issue) => [issue.id, issue]));
				for (const id of chunk) {
					if (newer.has(id)) continue;
					const issue = byId.get(id);
					known.set(id, issue ? info(issue) : null);
				}
				this.notify();
			}
		}
	}
}

function key(project: string, id: string): string {
	return `${project}\n${id}`;
}

function info(issue: BeadIssue): BeadInfo {
	return { title: issue.title ?? "", status: issue.status ?? "" };
}
