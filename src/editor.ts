import {
	ItemView,
	WorkspaceLeaf,
	Notice,
	ViewStateResult,
	setIcon,
} from "obsidian";
import type BeadsPlugin from "./main";
import {
	BeadIssue,
	VIEW_TYPE_BEADS_EDITOR,
	ISSUE_TYPES,
	PRIORITIES,
	EDITABLE_STATUSES,
} from "./types";
import { renderMarkdownField, MarkdownFieldHandle } from "./mdfield";
import {
	EditModel,
	TEXT_FIELDS,
	TextField,
	blankModel,
	cloneModel,
	diffModel,
	modelFromIssue,
	modelsEqual,
} from "./editmodel";
import { BeadRelations } from "./relations";
import { bdShow, bdUpdate, bdCreate, BdError, BdOptions } from "./bd";

interface EditorState {
	id?: string;
	/** Open a blank editor to create a new bead (no id yet). */
	create?: boolean;
	/** The project the bead lives in (absent in states saved before projects). */
	project?: string;
}

/**
 * Embedded bead editor. Opens as a normal main-area tab (not a popup) and reads
 * like a native Obsidian note: a title, a Properties panel of typed controls
 * (status / priority / type / assignee / labels), then a markdown description
 * body. Save writes only the fields that changed via `bd update`. Dependencies
 * and the comment thread render below (see relations.ts).
 */
export class BeadEditorView extends ItemView {
	private id: string | null = null;
	private issue: BeadIssue | null = null;
	private creating = false;
	/** The project this tab was opened in; it stays there when the active one changes. */
	private project: string | null = null;
	private loadSeq = 0;
	/** Explicit loads and saves in flight; quiet reloads wait for them. */
	private explicitLoads = 0;
	private quietPending = false;

	private model: EditModel = blankModel();
	private orig: EditModel = blankModel();
	private saveBtn: HTMLButtonElement | null = null;
	private revertBtn: HTMLButtonElement | null = null;
	private textFields: MarkdownFieldHandle[] = [];
	private relations: BeadRelations | null = null;
	private metaEl: HTMLElement | null = null;
	/** The options the shown bead was read with; every write to it uses these. */
	private loadedOpts: BdOptions | null = null;
	/** The unsent comment; outlives re-renders of this tab. */
	private commentDraft = "";
	private commentDraftRev = 0;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: BeadsPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_BEADS_EDITOR;
	}
	/** The bead this tab edits (null while creating a new one). */
	get beadId(): string | null {
		return this.issue?.id ?? null;
	}
	getIcon(): string {
		return "list-checks";
	}
	getDisplayText(): string {
		if (this.issue) return this.issue.title || this.issue.id;
		if (this.creating) return "New bead";
		return this.id ?? "Bead";
	}

	getState(): Record<string, unknown> {
		return {
			id: this.id ?? undefined,
			create: this.creating && !this.id ? true : undefined,
			project: this.project ?? undefined,
		};
	}

	async setState(state: EditorState, result: ViewStateResult): Promise<void> {
		if (state && typeof state.project === "string") this.project = state.project;
		this.project ??= this.plugin.settings.activeProject;
		if (state && typeof state.id === "string" && state.id !== this.id) {
			this.id = state.id;
			this.setCommentDraft("");
		}
		if (state && state.create) this.creating = true;
		await super.setState(state, result);
		await this.reload();
	}

	async onOpen(): Promise<void> {
		// Save from anywhere in the view with Cmd/Ctrl-S. Registered once here
		// (not per-render) so revert/re-render can't stack duplicate handlers.
		this.registerDomEvent(this.contentEl, "keydown", (e) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				void this.save();
			}
		});
		// setState (which supplies the bead id or create flag) may land before
		// or after onOpen.
		if (this.id || this.creating) await this.reload();
		else this.message("Loading…");
	}

	onClose(): Promise<void> {
		this.disposeRendered();
		this.contentEl.empty();
		return Promise.resolve();
	}

	private resolveOpts(): BdOptions | null {
		return this.project === null ? null : this.plugin.bdOptions(this.project);
	}

	/**
	 * Options for a write to the shown bead: the ones it was read with, and only
	 * while the project still points there. A project repointed to another
	 * clone can hold the same ids, so a write must not follow it.
	 */
	private writeOpts(): BdOptions | null {
		const loaded = this.loadedOpts;
		if (loaded && sameTarget(loaded, this.resolveOpts())) return loaded;
		new Notice("Beads: this project's settings changed since the bead was loaded. Reopen the bead to edit it.");
		return null;
	}

	/** The project was renamed in settings. */
	renameProject(from: string, to: string): void {
		if (this.project === from) {
			this.project = to;
			this.app.workspace.requestSaveLayout();
		}
	}

	private message(text: string, isError = false): void {
		const root = this.contentEl;
		this.disposeRendered();
		root.empty();
		root.addClass("beads-editor");
		root.createDiv({
			cls: isError ? "beads-empty beads-error" : "beads-empty",
			text,
		});
	}

	/**
	 * A bead changed outside this editor (`ids`, or null for "anything").
	 * Re-read it if it is this bead (see `reload`).
	 */
	onExternalChange(ids: Set<string> | null): void {
		// Live records describe the active project only.
		if (!this.id || !this.issue || this.project !== this.plugin.settings.activeProject) return;
		if (ids && !ids.has(this.id)) return;
		void this.reload(true);
	}

	/**
	 * Another editor wrote to `ids` in `project` (the far end of an edge it
	 * added or removed). The journal names only the edge's own bead, and with
	 * the journal off nothing tells this tab, so re-read if it is one of them.
	 */
	onOwnWrite(project: string, ids: Set<string>): void {
		if (!this.id || !this.issue || this.project !== project || !ids.has(this.id)) return;
		void this.reload(true);
	}

	private markStale(): void {
		this.contentEl.querySelector(".beads-editor-stale")?.remove();
		const note = createDiv({
			cls: "beads-editor-stale",
			text: "This bead changed outside the editor. Revert to load the new version.",
		});
		this.contentEl.querySelector(".beads-editor-bar")?.after(note);
	}

	private isDirty(): boolean {
		return !modelsEqual(this.model, this.orig);
	}

	/**
	 * (Re)load the bead from bd and render it. Safe to call repeatedly.
	 * `quiet`: a background refresh — keep what is shown on error. When only
	 * comments, dependencies or timestamps moved, refresh those in place and
	 * keep the form; otherwise re-render, or with unsaved edits say the bead
	 * changed instead of discarding them.
	 *
	 * A quiet reload waits for any explicit one (or a save) in flight, then
	 * runs once: otherwise a journal record for our own save could supersede
	 * the save's reload, leaving "Saving…" up and the form marked stale.
	 */
	private reload(quiet = false): Promise<void> {
		if (!quiet) return this.explicitly(() => this.readBead(false));
		if (this.explicitLoads > 0) {
			this.quietPending = true;
			return Promise.resolve();
		}
		return this.readBead(true);
	}

	private async explicitly(fn: () => Promise<void>): Promise<void> {
		this.explicitLoads++;
		try {
			await fn();
		} finally {
			if (--this.explicitLoads === 0 && this.quietPending) {
				this.quietPending = false;
				void this.readBead(true);
			}
		}
	}

	private async readBead(quiet: boolean): Promise<void> {
		if (this.creating && !this.id) {
			this.issue = null;
			this.render(); // blank create form
			return;
		}
		if (!this.id) {
			this.message("No bead selected.");
			return;
		}
		const opts = this.resolveOpts();
		if (!opts) {
			this.message(
				this.project !== null && !this.plugin.project(this.project)
					? `There is no project named "${this.project}" in Beads settings.`
					: "Set a project path that contains a .beads/ database in Beads settings.",
			);
			return;
		}
		const seq = ++this.loadSeq;
		try {
			const issue = await bdShow(opts, this.id);
			if (seq !== this.loadSeq) return;
			if (!issue) {
				// Deleted: with unsaved edits, keep them on screen.
				if (!(quiet && this.isDirty())) this.message(`No issue found for ${this.id}.`, true);
				return;
			}
			if (quiet && this.issue && this.relations && sameTarget(opts, this.loadedOpts)) {
				if (modelsEqual(modelFromIssue(issue), modelFromIssue(this.issue))) {
					this.issue = issue;
					this.renderMeta(issue);
					void this.relations.refresh();
					return;
				}
				if (this.isDirty()) {
					this.markStale();
					return;
				}
			}
			this.issue = issue;
			this.loadedOpts = opts;
			this.render();
			const leaf = this.leaf as unknown as { updateHeader?: () => void };
			leaf.updateHeader?.();
		} catch (e) {
			if (seq !== this.loadSeq || quiet) return;
			this.message(e instanceof BdError ? e.message : String(e), true);
		}
	}

	// --- render ----------------------------------------------------------

	private render(): void {
		const creating = this.creating && !this.issue;
		const issue = this.issue;
		if (!creating && !issue) return;
		const root = this.contentEl;
		this.disposeRendered();
		root.empty();
		root.addClass("beads-editor");

		// Editable snapshot + a pristine copy to diff / revert against.
		this.model = issue ? modelFromIssue(issue) : blankModel();
		this.orig = cloneModel(this.model);

		// Toolbar: id/label + actions (Create for a new bead, Revert/Save to edit).
		const bar = root.createDiv({ cls: "beads-editor-bar" });
		const idWrap = bar.createDiv({ cls: "beads-editor-idwrap" });
		idWrap.createSpan({
			cls: "beads-editor-id",
			text: issue ? issue.id : "New bead",
		});
		if (issue) {
			const copy = idWrap.createEl("button", {
				cls: "clickable-icon beads-editor-copy",
				attr: { "aria-label": "Copy bead ID" },
			});
			setIcon(copy, "copy");
			copy.onclick = () => {
				navigator.clipboard.writeText(issue.id).then(
					() => new Notice(`Copied ${issue.id}`),
					(e) => new Notice(`Beads: couldn't copy: ${String(e)}`),
				);
			};
		}
		const actions = bar.createDiv({ cls: "beads-editor-actions" });
		if (creating) {
			this.revertBtn = null;
			this.saveBtn = actions.createEl("button", {
				cls: "mod-cta",
				text: "Create",
			});
			this.saveBtn.disabled = true;
			this.saveBtn.onclick = () => void this.save();
		} else {
			const lineage = actions.createEl("button", {
				cls: "clickable-icon",
				attr: { "aria-label": "Show lineage" },
			});
			setIcon(lineage, "git-fork");
			lineage.onclick = () => {
				if (issue) void this.plugin.openLineage(issue.id, this.project ?? undefined);
			};
			this.revertBtn = actions.createEl("button", { text: "Revert" });
			this.saveBtn = actions.createEl("button", { cls: "mod-cta", text: "Save" });
			this.saveBtn.disabled = true;
			this.revertBtn.disabled = true;
			this.saveBtn.onclick = () => void this.save();
			// Re-read from bd, so Revert also picks up outside changes.
			this.revertBtn.onclick = () => void this.reload();
		}

		// Title — prominent, like a note's inline title.
		const titleInput = root.createEl("input", {
			cls: "beads-editor-title",
			type: "text",
			attr: { placeholder: "Title", "aria-label": "Title" },
		});
		titleInput.value = this.model.title;
		titleInput.addEventListener("input", () => {
			this.model.title = titleInput.value;
			this.syncDirty();
		});

		// Properties panel — typed controls, styled like note Properties.
		const props = root.createDiv({ cls: "beads-props" });
		// Status isn't set at creation (a new bead starts "open").
		if (!creating) {
			this.propRow(props, "Status", (cell) => {
				const sel = this.select(
					cell,
					EDITABLE_STATUSES.map((s) => ({ value: s, label: s })),
					this.model.status,
				);
				sel.addEventListener("change", () => {
					this.model.status = sel.value;
					this.syncDirty();
				});
			});
		}
		this.propRow(props, "Priority", (cell) => {
			const sel = this.select(
				cell,
				PRIORITIES.map((p) => ({ value: String(p.value), label: p.label })),
				String(this.model.priority),
			);
			sel.addEventListener("change", () => {
				this.model.priority = Number(sel.value);
				this.syncDirty();
			});
		});
		this.propRow(props, "Type", (cell) => {
			const sel = this.select(
				cell,
				ISSUE_TYPES.map((t) => ({ value: t, label: t })),
				this.model.type,
			);
			sel.addEventListener("change", () => {
				this.model.type = sel.value;
				this.syncDirty();
			});
		});
		this.propRow(props, "Assignee", (cell) => {
			const inp = cell.createEl("input", {
				cls: "beads-prop-input",
				type: "text",
				attr: { placeholder: "unassigned" },
			});
			inp.value = this.model.assignee;
			inp.addEventListener("input", () => {
				this.model.assignee = inp.value;
				this.syncDirty();
			});
		});
		this.propRow(props, "Labels", (cell) => this.renderLabels(cell));

		// Text fields — rendered markdown like a note; click to edit the raw text.
		// A new bead only gets the description (straight into edit mode); an
		// existing one shows every non-empty field plus "+ add" for the rest.
		const text = root.createDiv({ cls: "beads-editor-text" });
		const addRow = root.createDiv({ cls: "beads-mdfield-add" });
		for (const field of TEXT_FIELDS) {
			const isDesc = field.key === "description";
			if (creating && !isDesc) continue;
			if (isDesc || this.model[field.key].trim()) {
				this.textField(text, field, creating);
				continue;
			}
			const btn = addRow.createEl("button", { text: `+ ${field.label}` });
			btn.onclick = () => {
				btn.remove();
				if (!addRow.childElementCount) addRow.remove();
				this.textField(text, field, true);
			};
		}
		if (!addRow.childElementCount) addRow.remove();

		// Provenance + dependencies + comments — only for an existing bead.
		const readOpts = this.loadedOpts;
		if (issue && readOpts) {
			this.metaEl = root.createDiv({ cls: "beads-editor-meta" });
			this.renderMeta(issue);
			this.relations = new BeadRelations(root, this, {
				app: this.app,
				id: issue.id,
				opts: readOpts,
				writeOpts: () => this.writeOpts(),
				openBead: (id) => void this.plugin.openBead(id, this.project ?? undefined),
				obsidianRenderer: () => this.plugin.settings.renderWithObsidian,
				afterWrite: (others) => {
					this.plugin.refreshViews();
					if (this.project !== null) this.plugin.beadsWritten(this.project, others);
				},
				draft: {
					get: () => this.commentDraft,
					set: (text) => this.setCommentDraft(text),
					rev: () => this.commentDraftRev,
				},
			});
			void this.relations.refresh();
		} else {
			titleInput.focus();
		}
	}

	private setCommentDraft(text: string): void {
		this.commentDraft = text;
		this.commentDraftRev++;
	}

	private renderMeta(issue: BeadIssue): void {
		const bits = [
			issue.owner ? `owner ${issue.owner}` : "",
			issue.created_at ? `created ${issue.created_at}` : "",
			issue.updated_at ? `updated ${issue.updated_at}` : "",
		].filter(Boolean);
		this.metaEl?.setText(bits.join("  ·  "));
		this.metaEl?.toggle(bits.length > 0);
	}

	/**
	 * Release every text field (preview components + edit-mode document
	 * listeners) and the relations' markdown. Call before anything empties
	 * `contentEl`.
	 */
	private disposeRendered(): void {
		for (const f of this.textFields) f.dispose();
		this.textFields = [];
		this.relations?.dispose();
		this.relations = null;
		this.metaEl = null;
	}

	private textField(
		parent: HTMLElement,
		field: TextField,
		startEditing: boolean,
	): void {
		this.textFields.push(
			renderMarkdownField(parent, {
				app: this.app,
				owner: this,
				obsidianRenderer: () => this.plugin.settings.renderWithObsidian,
				label: field.label,
				placeholder: field.placeholder,
				value: this.model[field.key],
				startEditing,
				// Creating: the title gets focus; the description opens ready to click into.
				focus: !(this.creating && !this.issue),
				onChange: (value) => {
					this.model[field.key] = value;
					this.syncDirty();
				},
			}),
		);
	}

	private propRow(
		grid: HTMLElement,
		label: string,
		build: (cell: HTMLElement) => void,
	): void {
		grid.createDiv({ cls: "beads-prop-key", text: label });
		build(grid.createDiv({ cls: "beads-prop-val" }));
	}

	private select(
		cell: HTMLElement,
		options: { value: string; label: string }[],
		current: string,
	): HTMLSelectElement {
		const sel = cell.createEl("select", { cls: "dropdown beads-prop-input" });
		// Preserve an out-of-set current value (e.g. an unusual stored status).
		if (!options.some((o) => o.value === current)) {
			sel.createEl("option", { value: current, text: current });
		}
		for (const o of options) sel.createEl("option", { value: o.value, text: o.label });
		sel.value = current;
		return sel;
	}

	private renderLabels(cell: HTMLElement): void {
		cell.empty();
		const wrap = cell.createDiv({ cls: "beads-labels" });
		for (const label of this.model.labels) {
			const chip = wrap.createSpan({ cls: "beads-label-chip" });
			chip.createSpan({ text: label });
			const x = chip.createSpan({ cls: "beads-label-x", text: "×" });
			x.setAttr("aria-label", `Remove ${label}`);
			x.onclick = () => {
				this.model.labels = this.model.labels.filter((l) => l !== label);
				this.renderLabels(cell);
				this.syncDirty();
			};
		}
		const add = wrap.createEl("input", {
			cls: "beads-label-add",
			type: "text",
			attr: { placeholder: "+ label", "aria-label": "Add label" },
		});
		add.addEventListener("keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			const v = add.value.trim();
			if (v && !this.model.labels.includes(v)) {
				this.model.labels.push(v);
				this.renderLabels(cell);
				this.syncDirty();
				cell.querySelector<HTMLInputElement>(".beads-label-add")?.focus();
			}
		});
	}

	private syncDirty(): void {
		// Creating: enabled once there's a title. Editing: enabled when changed.
		const canAct =
			this.creating && !this.issue
				? this.model.title.trim().length > 0
				: !modelsEqual(this.model, this.orig);
		if (this.saveBtn) this.saveBtn.disabled = !canAct;
		if (this.revertBtn) this.revertBtn.disabled = !canAct;
	}

	// --- save ------------------------------------------------------------

	private async save(): Promise<void> {
		const opts = this.resolveOpts();
		if (!opts) {
			new Notice("Beads: this bead's project has no usable path.");
			return;
		}
		if (this.creating && !this.issue) {
			await this.create(opts);
			return;
		}
		const issue = this.issue;
		if (!issue) return;
		const target = this.writeOpts();
		if (!target) return;
		if (modelsEqual(this.model, this.orig)) {
			new Notice("Beads: no changes.");
			return;
		}
		const title = this.model.title.trim();
		if (!title) {
			new Notice("Beads: a title is required.");
			return;
		}

		const f = diffModel(this.model, issue);

		if (Object.keys(f).length === 0) {
			new Notice("Beads: no changes.");
			return;
		}

		const saveBtn = this.saveBtn;
		if (saveBtn) {
			saveBtn.disabled = true;
			saveBtn.setText("Saving…");
		}
		try {
			await this.explicitly(async () => {
				await bdUpdate(target, issue.id, f);
				new Notice(`Beads: updated ${issue.id}`);
				// Bead links of an inactive project have no feed to tell them.
				if (this.project !== null) this.plugin.beadIndex.forget(this.project, issue.id);
				this.plugin.refreshViews();
				await this.readBead(false); // reflect canonical stored values (updated_at, etc.)
			});
		} catch (e) {
			new Notice(
				`Beads: ${e instanceof BdError ? e.message : `Update failed: ${String(e)}`}`,
				8000,
			);
			if (saveBtn) {
				saveBtn.disabled = false;
				saveBtn.setText("Save");
			}
		}
	}

	/** Create a brand-new bead from the form, then switch to editing it. */
	private async create(opts: BdOptions): Promise<void> {
		const title = this.model.title.trim();
		if (!title) {
			new Notice("Beads: a title is required.");
			return;
		}
		const btn = this.saveBtn;
		if (btn) {
			btn.disabled = true;
			btn.setText("Creating…");
		}
		try {
			const id = await bdCreate(opts, {
				title,
				type: this.model.type,
				priority: this.model.priority,
				description: this.model.description.trim() || undefined,
				assignee: this.model.assignee.trim() || undefined,
				labels: this.model.labels.length ? this.model.labels : undefined,
			});
			new Notice(`Beads: created ${id}`);
			if (this.project !== null) this.plugin.beadIndex.forget(this.project, id);
			this.plugin.refreshViews();
			// Switch this same tab into edit mode on the new bead.
			this.id = id;
			this.creating = false;
			await this.reload();
			const leaf = this.leaf as unknown as { updateHeader?: () => void };
			leaf.updateHeader?.();
		} catch (e) {
			new Notice(
				`Beads: ${e instanceof BdError ? e.message : `Create failed: ${String(e)}`}`,
				8000,
			);
			if (btn) {
				btn.disabled = false;
				btn.setText("Create");
			}
		}
	}
}

function sameTarget(a: BdOptions | null, b: BdOptions | null): boolean {
	return !!a && !!b && a.cwd === b.cwd && a.bdPath === b.bdPath;
}
