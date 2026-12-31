import {
	App,
	Editor,
	FileSystemAdapter,
	MarkdownFileInfo,
	MarkdownView,
	Notice,
	Plugin,
	SuggestModal,
	TFile,
	WorkspaceLeaf,
} from "obsidian";
import { findWorkspaces, newProjects } from "./discover";
import {
	BeadsSettings,
	DEFAULT_SETTINGS,
	BeadsSettingTab,
} from "./settings";
import { BeadsView } from "./view";
import { BeadEditorView } from "./editor";
import { BeadLineageView } from "./lineage-view";
import {
	VIEW_TYPE_BEADS,
	VIEW_TYPE_BEADS_EDITOR,
	VIEW_TYPE_BEADS_LINEAGE,
} from "./types";
import { BdError, BdOptions, bdCreate, bdIssuePrefix, bdIssuesById, bdReadyCount, invalidateReadCache } from "./bd";
import { draftFromSelection, replacementText, trimSelection } from "./selection";
import { currentRange, overlapsPending, pendingField, trackEffect, untrackEffect } from "./pending";
import type { EditorView } from "@codemirror/view";
import { registerBeadsCodeBlock } from "./codeblock";
import { BeadIndex } from "./beadid";
import { BeadLinks } from "./beadlinks";
import { BeadsFeed, FeedStatus } from "./feed";
import { JournalRecord, affectsCounts } from "./journal";
import { parsePatterns, parseSavedAssignees } from "./filter";
import { BeadsProject, migrateProjects, projectRoot } from "./projects";

export default class BeadsPlugin extends Plugin {
	settings!: BeadsSettings;

	feed!: BeadsFeed;
	/**
	 * The status bar's ready count, from `bd ready --limit 0` — the same command
	 * the Ready tab lists, NOT `bd status` (its `ready_issues` undercounts; see
	 * `tabCounts` in filter.ts). null = not read yet, or the read failed.
	 *
	 * The pane's tab counts are per-view, because they follow that pane's
	 * filter. An unfiltered pane already lists the same set, so while one is
	 * open its count is used (`setReadyCount`) and this reads nothing.
	 */
	readyCount: number | null = null;
	/** Why the last count read failed (bd missing, broken store), if it did. */
	private countsError = "";

	private statusBarEl: HTMLElement | null = null;
	private countsTimer: number | null = null;
	private countsInFlight = false;
	private countsAgain = false;
	private restartTimer: number | null = null;
	private feedRoot = "";
	/** Last count-relevant state per bead id, to skip needless recounts. */
	private seen = new Map<string, string>();
	/** Re-render callbacks of the `beads` code blocks currently on screen. */
	readonly embeds = new Set<() => void>();
	private embedTimer: number | null = null;
	private pendingSeq = 0;
	/** Set on unload so a bd call still in flight never touches a note, view or notice afterward. */
	private unloaded = false;
	/** Cancels queued and running creates from a selection when the plugin unloads. */
	private readonly createAbort = new AbortController();
	/** Which bead IDs in notes are real, for linking them. */
	readonly beadIndex = new BeadIndex({
		projects: () => this.settings.projects.map((p) => p.name),
		activeProject: () => this.settings.activeProject,
		readPrefix: (name, signal) => bdIssuePrefix({ ...this.requireBdOptions(name), signal }),
		readIssues: (name, ids, signal) => bdIssuesById({ ...this.requireBdOptions(name), signal }, ids),
		delay: (fn, ms) => {
			const t = window.setTimeout(fn, ms);
			return () => window.clearTimeout(t);
		},
		now: () => Date.now(),
		prefixesChanged: () => this.rerenderNotes(),
	});
	private linksOn = true;
	/** The bd path and projects the bead index's prefixes were read with. */
	private linkSourceLoaded = "";
	private prefixTimer: number | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		// A first run starts with the projects found around the vault.
		if (this.settings.projects.length === 0 && (await this.findProjects()).length > 0) {
			await this.saveData(this.settings);
		}

		this.registerView(
			VIEW_TYPE_BEADS,
			(leaf) => new BeadsView(leaf, this),
		);

		this.registerView(
			VIEW_TYPE_BEADS_EDITOR,
			(leaf) => new BeadEditorView(leaf, this),
		);

		this.registerView(
			VIEW_TYPE_BEADS_LINEAGE,
			(leaf) => new BeadLineageView(leaf, this),
		);

		this.addRibbonIcon("list-checks", "Open Beads pane", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-pane",
			name: "Open pane",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "new-bead",
			name: "New bead",
			callback: () => void this.newBead(),
		});

		this.addCommand({
			id: "create-from-selection",
			name: "Create bead from selection",
			editorCheckCallback: (checking, editor, ctx) => {
				if (!editor.getSelection().trim() || !ctx.file) return false;
				if (!checking) void this.createFromSelection(editor, ctx);
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, ctx) => {
				if (!editor.getSelection().trim() || !ctx.file) return;
				menu.addItem((item) =>
					item
						.setTitle("Create bead from selection")
						.setIcon("list-checks")
						.onClick(() => void this.createFromSelection(editor, ctx)),
				);
			}),
		);

		this.addCommand({
			id: "show-lineage",
			name: "Show lineage of current bead",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(BeadEditorView);
				const id = view?.beadId;
				if (!id) return false;
				if (!checking) void this.openLineage(id);
				return true;
			},
		});

		this.addCommand({
			id: "switch-project",
			name: "Switch project",
			checkCallback: (checking) => {
				if (this.settings.projects.length < 2) return false;
				if (!checking) new ProjectSuggestModal(this.app, this).open();
				return true;
			},
		});

		this.addCommand({
			id: "refresh",
			name: "Refresh pane",
			callback: () => this.refreshAll(),
		});

		this.addSettingTab(new BeadsSettingTab(this.app, this));

		registerBeadsCodeBlock(this);
		this.registerEditorExtension(pendingField);
		this.linksOn = this.settings.beadLinks;
		this.linkSourceLoaded = this.linkSource();
		void this.beadIndex.loadPrefixes();
		this.addChild(new BeadLinks(this));

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("beads-statusbar");

		this.feed = new BeadsFeed({
			bdOptions: () => this.bdOptions(),
			refreshIntervalSec: () => this.settings.refreshIntervalSec,
			onRecords: (recs) => this.onRecords(recs),
			onRebuild: (reason) => this.onRebuild(reason),
			onStatus: (st) => this.onFeedStatus(st),
		});
		this.feedRoot = this.activeRoot();
		// The pane may read before the follower's checkpoint is set; a write in
		// that gap would be missed, so rebuild once the feed is running.
		void this.feed.start().then(() => this.onRebuild("start"));
		// Quitting Obsidian doesn't always unload plugins; stop the follower anyway.
		this.registerDomEvent(window, "beforeunload", () => this.feed.stop());
		this.scheduleCounts(0);
	}

	onunload(): void {
		this.unloaded = true;
		this.createAbort.abort();
		this.feed.stop();
		this.beadIndex.dispose();
		for (const t of [this.countsTimer, this.restartTimer, this.embedTimer, this.prefixTimer]) {
			if (t !== null) window.clearTimeout(t);
		}
	}

	/** A project by name, or the active one when no name is given; null if there is none. */
	project(name?: string): BeadsProject | null {
		const want = name ?? this.settings.activeProject;
		return this.settings.projects.find((p) => p.name === want) ?? null;
	}

	/** The active project's root ("" when there is none). */
	activeRoot(): string {
		return this.project()?.path ?? "";
	}

	/**
	 * Options for a bd call in a project (default: the active one), or null
	 * when it has no usable root.
	 */
	bdOptions(name?: string): BdOptions | null {
		const root = projectRoot(this.project(name)?.path);
		if (!root) return null;
		return { bdPath: this.settings.bdPath, cwd: root };
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<BeadsSettings> & {
			projectRoot?: unknown;
		};
		this.settings = { ...DEFAULT_SETTINGS, ...data, ...migrateProjects(data) };
		this.settings.savedAssignees = parseSavedAssignees(this.settings.savedAssignees);
		this.settings.hiddenAssignees = parsePatterns(this.settings.hiddenAssignees);
		// Drop the single-root setting once it lives in the project list.
		if ("projectRoot" in this.settings) {
			delete (this.settings as { projectRoot?: unknown }).projectRoot;
			await this.saveData(this.settings);
		}
	}

	private linkSource(): string {
		return JSON.stringify([this.settings.bdPath, this.settings.projects]);
	}

	/**
	 * Re-read prefixes and forget known IDs after a project or bd path change.
	 * Debounced, since settings text fields save on every keystroke.
	 */
	private reloadLinkPrefixes(): void {
		this.linkSourceLoaded = this.linkSource();
		if (this.prefixTimer !== null) window.clearTimeout(this.prefixTimer);
		this.prefixTimer = window.setTimeout(() => {
			this.prefixTimer = null;
			this.beadIndex.invalidate();
			void this.beadIndex.loadPrefixes();
		}, 600);
	}

	private requireBdOptions(name: string): BdOptions {
		const opts = this.bdOptions(name);
		if (!opts) throw new BdError(`Project "${name}" has no bd database.`);
		return opts;
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		if (this.linkSource() !== this.linkSourceLoaded) this.reloadLinkPrefixes();
		if (this.settings.beadLinks !== this.linksOn) {
			this.linksOn = this.settings.beadLinks;
			this.rerenderNotes();
		}
		// A new root is a different workspace (and journal): start over.
		if (this.activeRoot() !== this.feedRoot) this.restartFeed();
		for (const view of this.panes()) view.onProjectsChange();
		this.renderStatusBar();
	}

	/**
	 * Make `name` the active project: the feed, status bar, and panes follow
	 * it at once. Editors and lineage views keep the project they were opened in.
	 */
	async setActiveProject(name: string): Promise<void> {
		if (!this.project(name) || name === this.settings.activeProject) return;
		this.settings.activeProject = name;
		this.readyCount = null;
		this.countsError = "";
		await this.saveData(this.settings);
		for (const view of this.panes()) view.onProjectsChange();
		this.renderStatusBar();
		this.restartFeed(0);
		// Shared prefixes open in the active project.
		this.beadIndex.invalidate();
		this.beadIndex.applyOwnership();
	}

	/** A project was renamed in settings: open editors and lineage views follow it. */
	renameProject(from: string, to: string): void {
		for (const v of [...this.editors(), ...this.lineages()]) v.renameProject(from, to);
	}

	/**
	 * Re-detect bd and restart the feed, then rebuild. Debounced, since
	 * settings text fields save on every keystroke.
	 */
	restartFeed(delayMs = 600): void {
		if (this.restartTimer !== null) window.clearTimeout(this.restartTimer);
		this.restartTimer = window.setTimeout(() => {
			this.restartTimer = null;
			this.feedRoot = this.activeRoot();
			this.seen.clear();
			void this.feed.start().then(() => this.onRebuild("settings"));
		}, delayMs);
	}

	/** Open (or reveal) the Beads pane in the right sidebar. */
	async activateView(): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_BEADS);
		let leaf: WorkspaceLeaf | null;
		if (existing.length > 0) {
			leaf = existing[0];
		} else {
			leaf = workspace.getRightLeaf(false);
			await leaf?.setViewState({
				type: VIEW_TYPE_BEADS,
				active: true,
			});
		}
		if (leaf) await workspace.revealLeaf(leaf);
	}

	/**
	 * Open a bead in the embedded editor as a main-area tab (like opening a
	 * note). If an editor for the same bead is already open, reveal it instead
	 * of stacking another tab.
	 */
	async openBead(id: string, project = this.settings.activeProject): Promise<void> {
		const { workspace } = this.app;
		for (const leaf of workspace.getLeavesOfType(VIEW_TYPE_BEADS_EDITOR)) {
			const state = leaf.getViewState().state as { id?: string; project?: string } | undefined;
			if (state?.id === id && (state.project ?? this.settings.activeProject) === project) {
				await workspace.revealLeaf(leaf);
				return;
			}
		}
		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({
			type: VIEW_TYPE_BEADS_EDITOR,
			active: true,
			state: { id, project },
		});
		await workspace.revealLeaf(leaf);
	}

	/**
	 * Show a bead's lineage graph. Re-uses an open lineage view (re-centring it,
	 * so Back returns to the previous bead); otherwise opens one in a split
	 * beside the current tab.
	 */
	async openLineage(id: string, project = this.settings.activeProject): Promise<void> {
		const { workspace } = this.app;
		// setViewState (not view.focus) so a deferred, not-yet-loaded tab works
		// too; the view's setState re-centres and records Back history.
		const leaf =
			workspace.getLeavesOfType(VIEW_TYPE_BEADS_LINEAGE)[0] ??
			workspace.getLeaf("split", "vertical");
		await leaf.setViewState({
			type: VIEW_TYPE_BEADS_LINEAGE,
			active: true,
			state: { id, project },
		});
		await workspace.revealLeaf(leaf);
	}

	/** Open a blank editor tab to create a new bead (same surface as editing). */
	async newBead(): Promise<void> {
		const { workspace } = this.app;
		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({
			type: VIEW_TYPE_BEADS_EDITOR,
			active: true,
			state: { create: true, project: this.settings.activeProject },
		});
		await workspace.revealLeaf(leaf);
	}

	/**
	 * Turn the selected text into a bead in the active project and swap the
	 * selection for the new id. Created at once, not through the editor form:
	 * the form is a tab that outlives this call, and the point is to stay in
	 * the note; type and priority are one click away in the bead's own tab.
	 *
	 * bd takes a while, so the range is tracked through the edits made
	 * meanwhile (`pendingField`). The note is written only through the
	 * originating editor, only after bd succeeds, and only if that editor is
	 * still open, the range was not edited, and the plugin is still loaded.
	 */
	private async createFromSelection(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
		const file = ctx.file;
		const view = (editor as unknown as { cm?: EditorView }).cm;
		if (!file || !view || !view.state.field(pendingField, false)) return;
		const sel = view.state.selection.main;
		const raw = view.state.sliceDoc(sel.from, sel.to);
		const { text, lead } = trimSelection(raw);
		if (!text) return;
		const from = sel.from + lead;
		const to = from + text.length;
		if (overlapsPending(view.state, from, to)) {
			new Notice("Beads: a bead is already being created from this text.");
			return;
		}
		const opts = this.bdOptions();
		if (!opts) {
			new Notice("Beads: open settings and set a project path that contains a .beads folder.");
			return;
		}
		// The untrimmed selection, so an indented first line keeps its indent.
		const draft = draftFromSelection(raw, this.app.vault.getName(), file.path);
		if (!draft) {
			new Notice("Beads: the selection has no text to use as a title.");
			return;
		}
		const key = ++this.pendingSeq;
		view.dispatch({ effects: trackEffect(key, from, to) });
		const untrack = () => {
			if (view.dom.isConnected) view.dispatch({ effects: untrackEffect(key) });
		};
		let id: string;
		try {
			id = await bdCreate(
				{ ...opts, signal: this.createAbort.signal },
				{ ...draft, type: "task", priority: 2 },
			);
		} catch (e) {
			if (this.unloaded) return;
			untrack();
			new Notice(`Beads: ${e instanceof BdError ? e.message : `Create failed: ${String(e)}`}`, 8000);
			return;
		}
		if (this.unloaded) return;
		this.refreshViews();
		// Same TFile object, not the same path: a rename keeps the object, and
		// the backlink already in the bead is left as written.
		const range =
			view.dom.isConnected && this.fileOf(editor) === file ? currentRange(view.state, key, text) : null;
		if (!range) {
			untrack();
			new Notice(`Beads: created ${id}, but the note changed or closed meanwhile, so the selection was left as is.`, 8000);
			return;
		}
		try {
			view.dispatch({
				changes: { from: range.from, to: range.to, insert: replacementText(text, id) },
				effects: untrackEffect(key),
			});
			new Notice(`Beads: created ${id}`);
		} catch (e) {
			new Notice(`Beads: created ${id}, but writing it into the note failed: ${String(e)}`, 8000);
		}
	}

	/** The file a markdown editor shows right now, or null if no open view owns it. */
	private fileOf(editor: Editor): TFile | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			if (leaf.view instanceof MarkdownView && leaf.view.editor === editor) return leaf.view.file;
		}
		return null;
	}

	private panes(): BeadsView[] {
		return this.app.workspace
			.getLeavesOfType(VIEW_TYPE_BEADS)
			.map((l) => l.view)
			.filter((v): v is BeadsView => v instanceof BeadsView);
	}

	private editors(): BeadEditorView[] {
		return this.app.workspace
			.getLeavesOfType(VIEW_TYPE_BEADS_EDITOR)
			.map((l) => l.view)
			.filter((v): v is BeadEditorView => v instanceof BeadEditorView);
	}

	private lineages(): BeadLineageView[] {
		return this.app.workspace
			.getLeavesOfType(VIEW_TYPE_BEADS_LINEAGE)
			.map((l) => l.view)
			.filter((v): v is BeadLineageView => v instanceof BeadLineageView);
	}

	/** An editor wrote to these beads in `project`: their open editors re-read. */
	beadsWritten(project: string, ids: readonly string[]): void {
		if (ids.length === 0) return;
		const set = new Set(ids);
		for (const ed of this.editors()) ed.onOwnWrite(project, set);
	}

	/** Manual refresh: re-read the panes and counts, and re-check bead links in notes. */
	refreshAll(): void {
		this.refreshViews();
		this.beadIndex.invalidate();
		// A prefix that failed to read (bd missing, store broken) gets another chance.
		void this.beadIndex.loadPrefixes();
	}

	/** Re-read every open Beads pane and the counts (own writes; refreshAll for a manual refresh). */
	refreshViews(): void {
		invalidateReadCache();
		// Each pane re-reads its own counts.
		for (const view of this.panes()) void view.refresh();
		if (this.countsTimer !== null) window.clearTimeout(this.countsTimer);
		this.countsTimer = null;
		if (!this.hasUnfilteredPane()) void this.loadCounts();
	}

	/** An unfiltered pane's ready count, so the status bar needs no `bd ready` of its own. */
	setReadyCount(n: number): void {
		if (n === this.readyCount && !this.countsError) return;
		this.readyCount = n;
		this.countsError = "";
		this.renderStatusBar();
	}

	private hasUnfilteredPane(): boolean {
		return this.panes().some((v) => v.isUnfiltered());
	}

	/** Journal records: patch what is on screen instead of re-listing. */
	private onRecords(recs: JournalRecord[]): void {
		// Each pane recounts its own tabs when a record can move them.
		for (const view of this.panes()) view.applyRecords(recs);
		let recount = false;
		for (const r of recs) recount = affectsCounts(r, this.seen) || recount;
		if (recount && !this.hasUnfilteredPane()) this.scheduleCounts();
		const ids = new Set(recs.map((r) => r.issue_id));
		for (const ed of this.editors()) ed.onExternalChange(ids);
		this.scheduleEmbeds();
		this.beadIndex.applyRecords(this.settings.activeProject, recs);
	}

	private onRebuild(reason: string): void {
		this.seen.clear();
		this.refreshViews();
		// Embeds never re-read on a timer (many blocks × a timer is a process
		// storm); editors follow real changes only.
		if (reason === "timer") return;
		this.scheduleEmbeds();
		// Other projects have no feed, so this is also when their links catch up.
		this.beadIndex.invalidate();
		if (reason !== "change") {
			for (const ed of this.editors()) ed.onExternalChange(null);
		}
	}

	private onFeedStatus(st: FeedStatus): void {
		for (const view of this.panes()) view.onFeedStatus(st);
		this.renderStatusBar();
	}

	/** Coalesce status-bar count reads: one per burst of changes. */
	scheduleCounts(delayMs = 300): void {
		if (this.countsTimer !== null) window.clearTimeout(this.countsTimer);
		this.countsTimer = window.setTimeout(() => {
			this.countsTimer = null;
			void this.loadCounts();
		}, delayMs);
	}

	private async loadCounts(): Promise<void> {
		if (this.countsInFlight) {
			this.countsAgain = true;
			return;
		}
		const opts = this.bdOptions();
		if (!opts) {
			this.readyCount = null;
			this.countsError = "";
			this.renderStatusBar();
			return;
		}
		this.countsInFlight = true;
		try {
			this.readyCount = await bdReadyCount(opts);
			this.countsError = "";
		} catch (e) {
			this.readyCount = null;
			this.countsError = (e as Error).message;
		} finally {
			this.countsInFlight = false;
		}
		this.renderStatusBar();
		if (this.countsAgain) {
			this.countsAgain = false;
			void this.loadCounts();
		}
	}

	/**
	 * Re-render open notes in reading view, so turning bead links on or off
	 * shows at once (Live Preview follows the index's change event).
	 */
	private rerenderNotes(): void {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			if (leaf.view instanceof MarkdownView) leaf.view.previewMode.rerender(true);
		}
		this.beadIndex.notify();
	}

	/** Re-render on-screen `beads` code blocks, at most twice a second. */
	private scheduleEmbeds(): void {
		if (this.embeds.size === 0 || this.embedTimer !== null) return;
		this.embedTimer = window.setTimeout(() => {
			this.embedTimer = null;
			for (const render of this.embeds) render();
		}, 500);
	}

	/** The vault's folder on disk, or null where the vault has none (mobile). */
	vaultPath(): string | null {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
	}

	/**
	 * Add the bd workspaces found in, above and inside the vault folder that
	 * aren't projects yet to the settings, unsaved, and return them. With no
	 * project before, the nearest one found becomes active.
	 */
	async findProjects(): Promise<BeadsProject[]> {
		const vault = this.vaultPath();
		if (!vault) return [];
		const added = newProjects(this.settings.projects, await findWorkspaces(vault));
		if (added.length === 0) return [];
		const first = this.settings.projects.length === 0;
		this.settings.projects = [...this.settings.projects, ...added];
		if (first) this.settings.activeProject = added[0].name;
		return added;
	}

	/** Ambient "● N ready" in the status bar (works even with the pane closed). */
	private renderStatusBar(): void {
		const el = this.statusBarEl;
		if (!el) return;
		const n = this.readyCount;
		// "…" while a project's first count is in flight (e.g. just after a switch).
		const text = this.countsError
			? "● bd error"
			: typeof n === "number"
				? `● ${n} ready`
				: this.bdOptions()
					? "● …"
					: "";
		// Name the project only when there is more than one to tell apart.
		const name = this.settings.projects.length > 1 ? this.settings.activeProject : "";
		el.setText(text && name ? `${name.length > 16 ? `${name.slice(0, 15)}…` : name} ${text}` : text);
		el.toggleClass("is-error", !!this.countsError);
		const st = this.feed?.current;
		el.setAttribute(
			"aria-label",
			this.countsError
				? `Beads: ${this.countsError}`
				: st?.mode === "journal"
					? "Beads: live"
					: `Beads: ${st?.detail ?? ""}`,
		);
		el.toggleClass("is-live", st?.mode === "journal");
	}
}

/** "Switch project": pick the active project by name. */
class ProjectSuggestModal extends SuggestModal<BeadsProject> {
	constructor(
		app: App,
		private plugin: BeadsPlugin,
	) {
		super(app);
		this.setPlaceholder("Switch to project…");
	}

	getSuggestions(query: string): BeadsProject[] {
		const q = query.toLowerCase();
		return this.plugin.settings.projects.filter((p) => p.name.toLowerCase().includes(q));
	}

	renderSuggestion(p: BeadsProject, el: HTMLElement): void {
		el.createDiv({ text: p.name });
		el.createEl("small", { cls: "beads-suggest-path", text: p.path });
	}

	onChooseSuggestion(p: BeadsProject): void {
		void this.plugin.setActiveProject(p.name);
	}
}
