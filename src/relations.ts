import { App, Component, Notice, setIcon } from "obsidian";
import type { BeadIssue } from "./types";
import { renderPriorityDot } from "./row";
import { renderUntrustedMarkdown } from "./untrusted";
import { BeadSuggest } from "./bead-suggest";
import { DepGroup, groupDeps } from "./depgroups";
import {
	bdCommentAdd,
	bdComments,
	bdDepAdd,
	bdDepList,
	bdDepRemove,
	bdErrorText,
	bdIssuesById,
	bdListOpen,
	BdError,
	BdOptions,
} from "./bd";

export interface RelationsContext {
	app: App;
	/** The bead whose dependencies and comments are shown. */
	id: string;
	/** The options the bead was read with; every read here uses them. */
	opts: BdOptions;
	/** Options for a write, or null (after a notice) if the project has moved. */
	writeOpts(): BdOptions | null;
	openBead(id: string): void;
	/** Read on each render: the "Render bead text with Obsidian's renderer" setting. */
	obsidianRenderer(): boolean;
	/**
	 * After a successful write: let the panes, embeds and any open editor for
	 * `others` (the far end of an edge) re-read.
	 */
	afterWrite(others: string[]): void;
	/** The unsent comment, kept by the editor so a re-render doesn't drop it. */
	draft: {
		get(): string;
		set(text: string): void;
		/** Bumped on every change, from this panel or a later one. */
		rev(): number;
	};
}

/**
 * An existing bead's dependencies and comment thread, below the editor's
 * fields. Edges are grouped by type (see depgroups.ts). "Blocked by" rows can
 * be removed and a blocker added; every other group is read-only: "Blocks"
 * edges belong to the other bead, one click away, and the editor only makes
 * `blocks` edges, so it doesn't remove other kinds. Comments can be added. Each write re-reads its own section in place,
 * without touching the rest of the editor.
 */
export class BeadRelations {
	private readonly blockedByList: HTMLElement;
	/** Every dependency group other than "Blocked by". */
	private readonly otherDepsEl: HTMLElement;
	private readonly commentsHead: HTMLElement;
	private readonly commentsList: HTMLElement;
	/** Owns the comment markdown renders; replaced on every comments refresh. */
	private md: Component | null = null;
	private disposed = false;
	/** Closed on dispose: a re-render can remove the input under an open popup. */
	private suggest: BeadSuggest | null = null;
	private depsSeq = 0;
	private commentsSeq = 0;
	/** Ids that may not be added as blockers: this bead and its current blockers. */
	private blockerIds = new Set<string>();
	private candidates: BeadIssue[] = [];
	private candidatesLoad: Promise<void> | null = null;

	constructor(
		parent: HTMLElement,
		private readonly owner: Component,
		private readonly ctx: RelationsContext,
	) {
		this.blockerIds.add(ctx.id);
		const deps = parent.createDiv({ cls: "beads-editor-deps" });
		deps.createEl("h4", { cls: "beads-editor-section", text: "Blocked by" });
		this.blockedByList = deps.createDiv({ cls: "beads-dep-list" });
		this.renderBlockerInput(deps);
		this.otherDepsEl = deps.createDiv();

		const comments = parent.createDiv({ cls: "beads-editor-comments" });
		this.commentsHead = comments.createEl("h4", { cls: "beads-editor-section", text: "Comments" });
		this.commentsList = comments.createDiv();
		this.renderComposer(comments);
	}

	refresh(): Promise<void> {
		return Promise.all([this.refreshDeps(), this.refreshComments()]).then(() => undefined);
	}

	dispose(): void {
		this.disposed = true;
		this.suggest?.close();
		this.dropMarkdown();
		// Any read still in flight finds a newer seq and drops its result.
		this.depsSeq++;
		this.commentsSeq++;
	}

	private dropMarkdown(): void {
		if (this.md) this.owner.removeChild(this.md);
		this.md = null;
	}

	/** Run one bd write; on failure show bd's message and leave the UI as it was. */
	private async write(
		what: string,
		others: string[],
		fn: (opts: BdOptions) => Promise<void>,
	): Promise<boolean> {
		const opts = this.ctx.writeOpts();
		if (!opts) return false;
		try {
			await fn(opts);
		} catch (e) {
			new Notice(`Beads: couldn't ${what}: ${bdErrorText(e)}`, 8000);
			return false;
		}
		this.ctx.afterWrite(others);
		return true;
	}

	// --- dependencies ------------------------------------------------------

	async refreshDeps(): Promise<void> {
		const opts = this.ctx.opts;
		const seq = ++this.depsSeq;
		try {
			const [blockedBy, blocks] = await Promise.all([
				bdDepList(opts, this.ctx.id, "down"), // what this depends on
				bdDepList(opts, this.ctx.id, "up"), // what depends on this
			]);
			if (seq !== this.depsSeq) return;
			const [blockers, ...down] = groupDeps(blockedBy, "down");
			this.blockerIds = new Set([this.ctx.id, ...blockers.deps.map((d) => d.id)]);
			this.blockedByList.empty();
			for (const d of blockers.deps) this.renderDep(this.blockedByList, d, blockers);
			this.otherDepsEl.empty();
			for (const g of [...down, ...groupDeps(blocks, "up")]) {
				this.otherDepsEl.createEl("h4", { cls: "beads-editor-section", text: g.label });
				const list = this.otherDepsEl.createDiv({ cls: "beads-dep-list" });
				for (const d of g.deps) this.renderDep(list, d, g);
			}
		} catch (e) {
			if (seq !== this.depsSeq) return;
			this.blockedByList.empty();
			this.otherDepsEl.empty();
			this.blockedByList.createDiv({
				cls: "beads-editor-cerr",
				text: `Couldn't load dependencies: ${(e as Error).message}`,
			});
		}
	}

	private renderDep(list: HTMLElement, d: BeadIssue, group: DepGroup): void {
		const item = list.createDiv({ cls: "beads-dep-item" });
		if (d.status === "closed") item.addClass("beads-row-closed");
		renderPriorityDot(item, d.priority ?? 2);
		item.createSpan({ cls: "beads-dep-id", text: d.id });
		item.createSpan({ cls: "beads-dep-title", text: d.title });
		if (group.showType && d.dependency_type) {
			item.createSpan({ cls: "beads-dep-type", text: d.dependency_type });
		}
		item.onclick = () => this.ctx.openBead(d.id);
		if (!group.removable) return;
		const x = item.createEl("button", {
			cls: "clickable-icon beads-dep-remove",
			attr: { "aria-label": `Remove blocker ${d.id}` },
		});
		setIcon(x, "x");
		x.onclick = (e) => {
			e.stopPropagation();
			void this.removeBlocker(d.id, x);
		};
	}

	private async removeBlocker(id: string, btn: HTMLButtonElement): Promise<void> {
		btn.disabled = true;
		if (await this.write("remove blocker", [id], (o) => bdDepRemove(o, this.ctx.id, id))) {
			await this.refreshDeps();
		} else {
			btn.disabled = false;
		}
	}

	private renderBlockerInput(parent: HTMLElement): void {
		const input = parent.createEl("input", {
			cls: "beads-dep-add",
			type: "text",
			attr: { placeholder: "Search for a blocker", "aria-label": "Add blocker" },
		});
		const suggest = (this.suggest = new BeadSuggest(this.ctx.app, input, {
			beads: () => this.candidates,
			exclude: () => this.blockerIds,
			pick: (id) => void this.addBlocker(id, input),
		}));
		// Re-list on every focus, so beads created since show up.
		input.addEventListener("focus", () => {
			this.candidatesLoad ??= this.loadCandidates().then(() => {
				this.candidatesLoad = null;
				if (input.isActiveElement()) suggest.rerun();
			});
		});
	}

	private async loadCandidates(): Promise<void> {
		const opts = this.ctx.opts;
		try {
			this.candidates = await bdListOpen(opts);
		} catch (e) {
			// Still usable by typing an id.
			new Notice(`Beads: couldn't list beads: ${bdErrorText(e)}`);
		}
	}

	private async addBlocker(id: string, input: HTMLInputElement): Promise<void> {
		if (id === this.ctx.id) {
			new Notice("Beads: a bead can't block itself.");
			return;
		}
		input.disabled = true;
		const ok = await this.write("add blocker", [id], async (o) => {
			// bd stores an edge to any id, even one with no bead (it reads as an
			// external ref), and `dep list` never shows it, so it couldn't be removed here.
			if (!(await bdIssuesById(o, [id])).some((b) => b.id === id)) {
				throw new BdError(`there is no bead ${id} in this project`);
			}
			await bdDepAdd(o, this.ctx.id, id);
		});
		input.disabled = false;
		if (!ok) {
			input.value = id;
			return;
		}
		await this.refreshDeps();
	}

	// --- comments (markdown) -------------------------------------------------

	async refreshComments(): Promise<void> {
		const opts = this.ctx.opts;
		const seq = ++this.commentsSeq;
		const el = this.commentsList;
		let comments;
		try {
			comments = await bdComments(opts, this.ctx.id);
		} catch (e) {
			if (seq !== this.commentsSeq) return;
			this.dropMarkdown();
			el.empty();
			el.createDiv({
				cls: "beads-editor-cerr",
				text: `Couldn't load comments: ${(e as Error).message}`,
			});
			return;
		}
		if (seq !== this.commentsSeq) return;
		this.dropMarkdown();
		el.empty();
		this.commentsHead.setText(comments.length ? `Comments (${comments.length})` : "Comments");
		const md = (this.md = this.owner.addChild(new Component()));
		for (const c of comments) {
			const card = el.createDiv({ cls: "beads-comment" });
			const head = card.createDiv({ cls: "beads-comment-head" });
			head.createSpan({ cls: "beads-comment-author", text: c.author ?? "unknown" });
			if (c.created_at) head.createSpan({ cls: "beads-comment-date", text: c.created_at });
			const bodyEl = card.createDiv({ cls: "beads-comment-body markdown-rendered" });
			await renderUntrustedMarkdown(this.ctx.app, c.text ?? "", bodyEl, {
				obsidianRenderer: this.ctx.obsidianRenderer(),
				owner: md,
			});
			if (seq !== this.commentsSeq) return;
		}
	}

	private renderComposer(parent: HTMLElement): void {
		const wrap = parent.createDiv({ cls: "beads-comment-new" });
		const area = wrap.createEl("textarea", {
			cls: "beads-comment-input",
			attr: { placeholder: "Add a comment (markdown)", "aria-label": "New comment", rows: "3" },
		});
		area.value = this.ctx.draft.get();
		const btn = wrap.createEl("button", { text: "Comment" });
		const sync = () => (btn.disabled = !area.value.trim());
		sync();
		area.addEventListener("input", () => {
			this.ctx.draft.set(area.value);
			sync();
		});
		const send = async () => {
			// Leading blank lines and trailing whitespace only; leading spaces can be markdown.
			const text = area.value.replace(/^(\s*\n)+/, "").trimEnd();
			if (!text || btn.disabled) return;
			btn.disabled = true;
			area.disabled = true;
			const rev = this.ctx.draft.rev();
			const ok = await this.write("add comment", [], (o) => bdCommentAdd(o, this.ctx.id, text));
			// The tab re-rendered (Revert, a reload) while this was in flight: the
			// draft and the DOM now belong to a newer composer.
			if (this.disposed || this.ctx.draft.rev() !== rev) return;
			area.disabled = false;
			if (ok) {
				area.value = "";
				this.ctx.draft.set("");
				await this.refreshComments();
			}
			sync();
		};
		btn.onclick = () => void send();
		area.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				void send();
			}
		});
	}
}
