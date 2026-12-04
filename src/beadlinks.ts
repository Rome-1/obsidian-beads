import {
	Component,
	HoverParent,
	HoverPopover,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
	editorLivePreviewField,
} from "obsidian";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Extension, RangeSetBuilder, StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import type BeadsPlugin from "./main";
import { BeadIdMatch, findBeadIds, isSkipNode, outside } from "./beadid";

const LINK_CLS = "beads-id-link";
const ID_ATTR = "data-bead-id";
/** Rendered elements whose text is not ours to link. */
const SKIP_SELECTOR =
	"code, pre, a, .internal-link, .external-link, .tag, .math, .frontmatter, .metadata-container, .beads-embed, .beads-id";
const HOVER_DELAY_MS = 300;
/** How long one decoration pass may spend parsing the visible part of a note. */
const PARSE_BUDGET_MS = 25;

/** Re-decorate: the bead set or the setting changed, not the document. */
const refreshLinks = StateEffect.define<null>();

/**
 * Bead IDs in notes become links that open the bead's editor, with its title
 * and status on hover: in reading view through a post processor, in Live
 * Preview through an editor extension. Which IDs are real comes from
 * `plugin.beadIndex`, which batches and caches the bd reads. An ID's project
 * is looked up when it is used, so a project switch or prefix change never
 * opens a stale one.
 */
export class BeadLinks extends Component {
	/** Owner of the one bead popover on screen, so a new hover replaces the last. */
	private hoverParent: HoverParent = { hoverPopover: null };
	/** The popover this owns, still waiting out its delay or shown, and its link. */
	private hover: HoverPopover | null = null;
	private hoverLink: HTMLElement | null = null;
	/** Reading-view sections decorated while this is loaded. */
	private rendered = new Set<MarkdownRenderChild>();

	constructor(private plugin: BeadsPlugin) {
		super();
	}

	onload(): void {
		this.plugin.registerMarkdownPostProcessor((el, ctx) => this.decorateRendered(el, ctx));
		this.plugin.registerEditorExtension(this.livePreview());
	}

	onunload(): void {
		this.closeHover();
		// Rendered notes outlive the plugin; their listeners and link styling must not.
		for (const child of [...this.rendered]) child.unload();
	}

	// --- Reading view -------------------------------------------------------

	private async decorateRendered(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
		const { plugin } = this;
		if (!plugin.settings.beadLinks) return;
		const index = plugin.beadIndex;
		await index.ready();
		const re = index.matcher();
		if (!re) return;

		const spans: HTMLElement[] = [];
		const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		const texts: Text[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if (!n.parentElement?.closest(SKIP_SELECTOR)) texts.push(n as Text);
		}
		for (const text of texts) {
			const value = text.data;
			const found = findBeadIds(value, re);
			if (found.length === 0) continue;
			const frag = createFragment();
			let at = 0;
			for (const m of found) {
				frag.append(value.slice(at, m.from));
				// Unstyled until the bead is known to exist; an unknown ID stays plain text.
				const span = frag.createSpan({ text: m.id });
				span.setAttribute(ID_ATTR, m.id);
				spans.push(span);
				at = m.to;
			}
			frag.append(value.slice(at));
			text.replaceWith(frag);
		}
		if (spans.length === 0) return;

		const child = new MarkdownRenderChild(el);
		const refresh = () => {
			const on = plugin.settings.beadLinks;
			const wanted = new Map<string, string[]>();
			for (const span of spans) {
				const id = span.getAttribute(ID_ATTR) ?? "";
				const project = index.projectOf(id);
				const info = project === undefined ? undefined : index.get(project, id);
				span.toggleClass(LINK_CLS, on && !!info);
				if (on && project !== undefined && info === undefined) {
					wanted.set(project, [...(wanted.get(project) ?? []), id]);
				}
			}
			for (const [project, ids] of wanted) index.want(project, ids);
		};
		child.onload = () => {
			child.register(index.onChange(refresh));
			child.registerDomEvent(el, "click", (evt) => {
				const link = linkAt(evt.target);
				if (!link) return;
				evt.preventDefault();
				this.open(link);
			});
			child.registerDomEvent(el, "mouseover", (evt) => {
				const link = linkAt(evt.target);
				if (link) this.showHover(link);
			});
			this.rendered.add(child);
			refresh();
		};
		child.onunload = () => {
			this.rendered.delete(child);
			for (const span of spans) span.removeClass(LINK_CLS);
		};
		ctx.addChild(child);
	}

	// --- Live Preview -------------------------------------------------------

	private livePreview(): Extension {
		const plugin = this.plugin;
		const open = (link: HTMLElement) => this.open(link);
		const hover = (link: HTMLElement) => this.showHover(link);
		return ViewPlugin.fromClass(
			class {
				decorations: DecorationSet = Decoration.none;
				private off: () => void;

				constructor(private view: EditorView) {
					this.off = plugin.beadIndex.onChange(() => {
						this.view.dispatch({ effects: refreshLinks.of(null) });
					});
					this.decorations = this.build();
				}

				update(u: ViewUpdate): void {
					if (
						u.docChanged ||
						u.viewportChanged ||
						u.selectionSet ||
						syntaxTree(u.startState) !== syntaxTree(u.state) ||
						u.startState.field(editorLivePreviewField) !== u.state.field(editorLivePreviewField) ||
						u.transactions.some((t) => t.effects.some((e) => e.is(refreshLinks)))
					) {
						this.decorations = this.build();
					}
				}

				destroy(): void {
					this.off();
				}

				private build(): DecorationSet {
					const { view } = this;
					const index = plugin.beadIndex;
					const re = index.matcher();
					if (!plugin.settings.beadLinks || !re || !view.state.field(editorLivePreviewField)) {
						return Decoration.none;
					}
					const { doc } = view.state;
					const visible = view.visibleRanges;
					if (visible.length === 0) return Decoration.none;
					// Parse what is on screen if that is quick; past what is parsed, the
					// tree can't say what is code, so those IDs wait for the next parse.
					const tree =
						ensureSyntaxTree(view.state, visible[visible.length - 1].to, PARSE_BUDGET_MS) ??
						syntaxTree(view.state);
					const parsedTo = tree.length;
					const sel = view.state.selection.ranges;
					const builder = new RangeSetBuilder<Decoration>();
					const wanted = new Map<string, string[]>();
					for (const { from, to } of visible) {
						const skip: Array<[number, number]> = [];
						tree.iterate({
							from,
							to,
							enter: (node) => {
								if (!isSkipNode(node.name)) return;
								skip.push([node.from, node.to]);
								return false;
							},
						});
						skip.sort((a, b) => a[0] - b[0]);
						const ids: BeadIdMatch[] = [];
						// Whole lines, so the matcher sees what stands around an ID.
						for (let pos = from; pos <= to; ) {
							const line = doc.lineAt(pos);
							for (const m of findBeadIds(line.text, re)) {
								ids.push({ ...m, from: line.from + m.from, to: line.from + m.to });
							}
							pos = line.to + 1;
						}
						for (const m of outside(ids, skip)) {
							if (m.from < from || m.to > to || m.to > parsedTo) continue;
							// The ID being typed or selected stays plain, as Obsidian shows a link's source.
							if (sel.some((r) => r.from <= m.to && r.to >= m.from)) continue;
							const project = index.projectOf(m.id);
							if (project === undefined) continue;
							const info = index.get(project, m.id);
							if (info === undefined) wanted.set(project, [...(wanted.get(project) ?? []), m.id]);
							if (!info) continue;
							builder.add(m.from, m.to, Decoration.mark({ class: LINK_CLS, attributes: { [ID_ATTR]: m.id } }));
						}
					}
					for (const [project, ids] of wanted) index.want(project, ids);
					return builder.finish();
				}
			},
			{
				decorations: (v) => v.decorations,
				eventHandlers: {
					// mousedown, not click: a click would first move the cursor into
					// the ID, which turns the link back into plain text.
					mousedown(evt: MouseEvent) {
						const link = evt.button === 0 ? linkAt(evt.target) : null;
						if (!link) return false;
						evt.preventDefault();
						open(link);
						return true;
					},
					mouseover(evt: MouseEvent) {
						const link = linkAt(evt.target);
						if (link) hover(link);
						return false;
					},
				},
			},
		);
	}

	// --- Shared -------------------------------------------------------------

	private open(link: HTMLElement): void {
		const id = link.getAttribute(ID_ATTR) ?? "";
		const project = this.plugin.beadIndex.projectOf(id);
		if (id && project !== undefined) void this.plugin.openBead(id, project);
	}

	private closeHover(): void {
		if (this.hover) hidePopover(this.hover);
		this.hover = null;
		this.hoverLink = null;
	}

	/** Title, status and ID in a native hover popover. */
	private showHover(link: HTMLElement): void {
		const { plugin } = this;
		const id = link.getAttribute(ID_ATTR) ?? "";
		const project = plugin.beadIndex.projectOf(id);
		const info = project === undefined ? null : plugin.beadIndex.get(project, id);
		if (!info) return;
		// mouseover fires again on every re-entry; a shown popover for this link stays.
		if (this.hover && this.hoverLink === link && this.hover.hoverEl.isConnected) return;
		this.closeHover();
		const pop = new HoverPopover(this.hoverParent, link, HOVER_DELAY_MS);
		this.hover = pop;
		this.hoverLink = link;
		pop.hoverEl.addClass("beads-hover");
		pop.hoverEl.createDiv({ cls: "beads-hover-title", text: info.title || id });
		const meta = pop.hoverEl.createDiv({ cls: "beads-hover-meta" });
		meta.createSpan({
			cls: `beads-hover-status is-${info.status.replace(/[^a-z_]/g, "")}`,
			text: info.status.replace(/_/g, " "),
		});
		meta.createSpan({ cls: "beads-id", text: id });
		if (plugin.settings.projects.length > 1) meta.createSpan({ text: project });
	}
}

/**
 * Close a popover in any state. HoverPopover's runtime `hide()` (untyped) clears
 * its show timer, its target listeners and its document-wide listeners, and
 * detaches it; unload and detach are the fallback if it is ever missing.
 */
function hidePopover(pop: HoverPopover): void {
	const hide = (pop as unknown as { hide?: () => void }).hide;
	if (typeof hide === "function") {
		hide.call(pop);
	} else {
		pop.unload();
		pop.hoverEl.detach();
	}
}

/** The bead link an event hit, if any. instanceOf, not instanceof: pop-out windows have their own HTMLElement. */
function linkAt(target: EventTarget | null): HTMLElement | null {
	const node = target as Node | null;
	if (!node?.instanceOf?.(HTMLElement)) return null;
	return node.closest<HTMLElement>(`.${LINK_CLS}`);
}
