import type { BeadIssue } from "./types";
import type { JournalRecord } from "./journal";

/**
 * Bead IDs in note text: finding them, and knowing which exist. No Obsidian and
 * no bd here (the index reaches bd through its host), so it is unit-tested
 * directly. The reading view walks rendered text nodes with `findBeadIds`; Live
 * Preview scans the markdown source with `findBeadIdsInMarkdown`, which also
 * leaves out the regions a link must not appear in.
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

const FENCE = /^[ \t>]*(`{3,}|~{3,})/;
/**
 * Inline spans a bead ID inside of is not ours to link, in the order a
 * left-to-right scan meets them: code spans (a closing run must be exactly as
 * long as the opening one), wikilinks and embeds, markdown links with their
 * text, autolinks, and bare URLs.
 */
const INLINE_SKIP =
	/(?<!`)(`+)(?!`)(?:.*?)(?<!`)\1(?!`)|!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|<[a-z][a-z0-9+.-]*:[^>\s]*>|\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]*/gi;

/**
 * Half-open `[from, to)` ranges of markdown source where a bead ID must not
 * become a link: frontmatter, fenced code blocks (an unclosed fence runs to the
 * end), inline code, existing links and URLs. Sorted and non-overlapping.
 */
export function skipRanges(md: string): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	const lines = md.split("\n");
	let start = 0;
	let i = 0;
	if (/^---\s*$/.test(lines[0] ?? "")) {
		const close = lines.findIndex((l, j) => j > 0 && /^(---|\.\.\.)\s*$/.test(l));
		if (close > 0) {
			for (; i <= close; i++) start += lines[i].length + 1;
			out.push([0, Math.min(start, md.length)]);
		}
	}
	let fence: { ch: string; len: number; from: number } | null = null;
	for (; i < lines.length; i++) {
		const line = lines[i];
		const end = start + line.length;
		const f = FENCE.exec(line);
		if (fence) {
			if (f && f[1][0] === fence.ch && f[1].length >= fence.len && line.slice(f[0].length).trim() === "") {
				out.push([fence.from, end]);
				fence = null;
			}
		} else if (f && !(f[1][0] === "`" && line.slice(f[0].length).includes("`"))) {
			fence = { ch: f[1][0], len: f[1].length, from: start };
		} else {
			INLINE_SKIP.lastIndex = 0;
			for (let m = INLINE_SKIP.exec(line); m; m = INLINE_SKIP.exec(line)) {
				out.push([start + m.index, start + m.index + m[0].length]);
			}
		}
		start = end + 1;
	}
	if (fence) out.push([fence.from, md.length]);
	return out;
}

/** Bead IDs in markdown source, leaving out those in `skipRanges`. */
export function findBeadIdsInMarkdown(md: string, re: RegExp | null): BeadIdMatch[] {
	const ids = findBeadIds(md, re);
	if (ids.length === 0) return ids;
	const skip = skipRanges(md);
	let k = 0;
	return ids.filter((m) => {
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
	readPrefix(project: string): Promise<string>;
	/** Exactly these beads, any status; IDs that don't exist are left out. */
	readIssues(project: string, ids: string[]): Promise<BeadIssue[]>;
	/** Run `fn` after `ms` (window.setTimeout in the plugin). */
	delay(fn: () => void, ms: number): void;
}

/** IDs per bd call: keeps argv short while a 500-ID note still takes few calls. */
const ID_CHUNK = 100;
const BATCH_MS = 30;
/** A project's cache is dropped past this many IDs, so it can't grow without bound. */
const CACHE_MAX = 10_000;

/**
 * Which bead IDs exist, and their title and status, for linking IDs in notes.
 *
 * Renderers ask with `get` (sync) and `want` (queue the unknown ones). Wanted
 * IDs are batched for a moment, then read with one `bd list --id` per
 * `ID_CHUNK` IDs, one call at a time, so a note full of IDs costs a handful of
 * bd processes once, not one per ID per render. Results stay cached until
 * beads change: a journal record patches its bead in place; any other change
 * drops the project's cache, and listeners re-render and re-ask for what they
 * still show.
 *
 * A prefix belongs to the project whose `issue_prefix` it is. When projects
 * share a prefix (two clones of one workspace), the active project wins, then
 * the first in settings order.
 */
export class BeadIndex {
	private prefixOf = new Map<string, string>();
	private projectOfPrefix = new Map<string, string>();
	private re: RegExp | null = null;
	private prefixesLoaded: Promise<void> | null = null;
	/** project → id → info, or null when the bead doesn't exist (or couldn't be read). */
	private cache = new Map<string, Map<string, BeadInfo | null>>();
	private queued = new Map<string, Set<string>>();
	private inflight = new Set<string>();
	private flushScheduled = false;
	private chain: Promise<void> = Promise.resolve();
	private gen = 0;
	private listeners = new Set<() => void>();
	// An explicit field (not a parameter property) so Node's type stripping can load this module in unit tests.
	private host: BeadIndexHost;

	constructor(host: BeadIndexHost) {
		this.host = host;
	}

	/** Read every project's prefix. `reread` false only re-applies the active-project rule. */
	loadPrefixes(reread = true): Promise<void> {
		const load = async () => {
			if (reread) {
				const next = new Map<string, string>();
				for (const name of this.host.projects()) {
					try {
						const p = (await this.host.readPrefix(name)).trim();
						if (p) next.set(name, p);
					} catch {
						// No usable root or no bd: that project's IDs stay text.
					}
				}
				this.prefixOf = next;
			}
			const active = this.host.activeProject();
			const byPrefix = new Map<string, string>();
			for (const name of this.host.projects()) {
				const p = this.prefixOf.get(name);
				if (p && (!byPrefix.has(p) || name === active)) byPrefix.set(p, name);
			}
			this.projectOfPrefix = byPrefix;
			this.re = beadIdMatcher(byPrefix.keys());
			this.notify();
		};
		this.prefixesLoaded = (this.prefixesLoaded ?? Promise.resolve()).then(load, load);
		return this.prefixesLoaded;
	}

	/** Resolves once the first prefix load has finished. */
	ready(): Promise<void> {
		return this.prefixesLoaded ?? this.loadPrefixes();
	}

	/** The matcher for every linked prefix, or null when there is none. */
	matcher(): RegExp | null {
		return this.re;
	}

	/** The project a prefix's IDs open in. */
	projectFor(prefix: string): string | undefined {
		return this.projectOfPrefix.get(prefix);
	}

	/** A bead's info; null if it doesn't exist; undefined if not read yet. */
	get(project: string, id: string): BeadInfo | null | undefined {
		return this.cache.get(project)?.get(id);
	}

	/** Queue the IDs not yet known for one batched read. */
	want(project: string, ids: Iterable<string>): void {
		let q = this.queued.get(project);
		for (const id of ids) {
			if (this.get(project, id) !== undefined || this.inflight.has(`${project}\n${id}`)) continue;
			if (!q) this.queued.set(project, (q = new Set()));
			q.add(id);
		}
		if (!q || q.size === 0 || this.flushScheduled) return;
		this.flushScheduled = true;
		this.host.delay(() => {
			this.flushScheduled = false;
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
		const known = this.cache.get(project);
		if (!known) return;
		let changed = false;
		for (const r of recs) {
			if (!known.has(r.issue_id)) continue;
			const next = r.issue ? info(r.issue) : null;
			const prev = known.get(r.issue_id);
			if (prev?.title === next?.title && prev?.status === next?.status) continue;
			known.set(r.issue_id, next);
			changed = true;
		}
		if (changed) this.notify();
	}

	/** Forget what is known about `project` (default: every project); listeners re-ask. */
	invalidate(project?: string): void {
		this.gen++;
		if (project === undefined) this.cache.clear();
		else this.cache.delete(project);
		this.notify();
	}

	/** Tell listeners to re-render, e.g. after the feature was turned on or off. */
	notify(): void {
		for (const fn of this.listeners) fn();
	}

	private async flush(): Promise<void> {
		const batches = [...this.queued];
		this.queued.clear();
		for (const [project, ids] of batches) {
			const all = [...ids];
			for (const id of all) this.inflight.add(`${project}\n${id}`);
			for (let i = 0; i < all.length; i += ID_CHUNK) {
				const chunk = all.slice(i, i + ID_CHUNK);
				const gen = this.gen;
				let found: BeadIssue[] = [];
				try {
					found = await this.host.readIssues(project, chunk);
				} catch {
					// Read as missing until beads change; retrying now would just fail again.
				}
				for (const id of chunk) this.inflight.delete(`${project}\n${id}`);
				// Beads changed mid-read, so this answer may be stale. Listeners re-asked
				// while these IDs were in flight; prompt them again so they re-queue.
				if (gen !== this.gen) {
					this.notify();
					continue;
				}
				let known = this.cache.get(project);
				if (!known || known.size > CACHE_MAX) this.cache.set(project, (known = new Map<string, BeadInfo | null>()));
				for (const id of chunk) known.set(id, null);
				for (const issue of found) {
					if (known.has(issue.id)) known.set(issue.id, info(issue));
				}
				this.notify();
			}
		}
	}
}

function info(issue: BeadIssue): BeadInfo {
	return { title: issue.title ?? "", status: issue.status ?? "" };
}
