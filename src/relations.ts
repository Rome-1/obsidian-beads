import { App, Component } from "obsidian";
import type { BeadIssue } from "./types";
import { renderPriorityDot } from "./row";
import { renderUntrustedMarkdown } from "./untrusted";
import { bdComments, bdDepList, BdOptions } from "./bd";

export interface RelationsContext {
	app: App;
	/** The bead whose dependencies and comments are shown. */
	id: string;
	/** Current bd options, or null when the tab's project has no usable path. */
	opts(): BdOptions | null;
	openBead(id: string): void;
	/** Read on each render: the "Render bead text with Obsidian's renderer" setting. */
	obsidianRenderer(): boolean;
}

/**
 * An existing bead's dependencies ("Blocked by" / "Blocks") and comment
 * thread, below the editor's fields. Each section re-reads from bd in place
 * on `refresh()`, without touching the rest of the editor.
 */
export class BeadRelations {
	private readonly depsEl: HTMLElement;
	private readonly commentsEl: HTMLElement;
	/** Owns the comment markdown renders; replaced on every comments refresh. */
	private md: Component | null = null;
	private depsSeq = 0;
	private commentsSeq = 0;

	constructor(
		parent: HTMLElement,
		private readonly owner: Component,
		private readonly ctx: RelationsContext,
	) {
		this.depsEl = parent.createDiv({ cls: "beads-editor-deps" });
		this.commentsEl = parent.createDiv({ cls: "beads-editor-comments" });
	}

	refresh(): Promise<void> {
		return Promise.all([this.refreshDeps(), this.refreshComments()]).then(() => undefined);
	}

	dispose(): void {
		this.dropMarkdown();
		// Any read still in flight finds a newer seq and drops its result.
		this.depsSeq++;
		this.commentsSeq++;
	}

	private dropMarkdown(): void {
		if (this.md) this.owner.removeChild(this.md);
		this.md = null;
	}

	// --- dependencies ------------------------------------------------------

	async refreshDeps(): Promise<void> {
		const opts = this.ctx.opts();
		if (!opts) return;
		const seq = ++this.depsSeq;
		const el = this.depsEl;
		try {
			const [blockedBy, blocks] = await Promise.all([
				bdDepList(opts, this.ctx.id, "down"), // what this depends on
				bdDepList(opts, this.ctx.id, "up"), // what depends on this
			]);
			if (seq !== this.depsSeq) return;
			el.empty();
			this.renderDepSection(el, "Blocked by", blockedBy);
			this.renderDepSection(el, "Blocks", blocks);
		} catch (e) {
			if (seq !== this.depsSeq) return;
			el.empty();
			el.createDiv({
				cls: "beads-editor-cerr",
				text: `Couldn't load dependencies: ${(e as Error).message}`,
			});
		}
	}

	private renderDepSection(container: HTMLElement, label: string, deps: BeadIssue[]): void {
		if (deps.length === 0) return;
		container.createEl("h4", { cls: "beads-editor-section", text: label });
		const list = container.createDiv({ cls: "beads-dep-list" });
		for (const d of deps) {
			const item = list.createDiv({ cls: "beads-dep-item" });
			if (d.status === "closed") item.addClass("beads-row-closed");
			renderPriorityDot(item, d.priority ?? 2);
			item.createSpan({ cls: "beads-dep-id", text: d.id });
			item.createSpan({ cls: "beads-dep-title", text: d.title });
			item.onclick = () => this.ctx.openBead(d.id);
		}
	}

	// --- comments (markdown) -------------------------------------------------

	async refreshComments(): Promise<void> {
		const opts = this.ctx.opts();
		if (!opts) return;
		const seq = ++this.commentsSeq;
		const el = this.commentsEl;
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
		if (comments.length === 0) return;
		const md = (this.md = this.owner.addChild(new Component()));
		el.createEl("h4", {
			cls: "beads-editor-section",
			text: `Comments (${comments.length})`,
		});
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
}
