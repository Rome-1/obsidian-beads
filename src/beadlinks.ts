import { HoverParent, HoverPopover, MarkdownRenderChild, editorLivePreviewField } from "obsidian";
import { Extension, RangeSetBuilder, StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import type BeadsPlugin from "./main";
import { BeadIdMatch, findBeadIds, findBeadIdsInMarkdown } from "./beadid";

const LINK_CLS = "beads-id-link";
const ID_ATTR = "data-bead-id";
const PROJECT_ATTR = "data-bead-project";
/** Rendered elements whose text is not ours to link. */
const SKIP_SELECTOR =
	"code, pre, a, .internal-link, .external-link, .tag, .math, .frontmatter, .metadata-container, .beads-embed, .beads-id";
const HOVER_DELAY_MS = 300;

/**
 * Bead IDs in notes become links that open the bead's editor, with its title
 * and status on hover: in reading view through a post processor, in Live
 * Preview through an editor extension. Which IDs are real comes from
 * `plugin.beadIndex`, which batches and caches the bd reads.
 */
export function registerBeadLinks(plugin: BeadsPlugin): void {
	plugin.registerMarkdownPostProcessor((el, ctx) => decorateRendered(plugin, el, ctx));
	plugin.registerEditorExtension(livePreviewLinks(plugin));
}

// --- Reading view -----------------------------------------------------------

async function decorateRendered(
	plugin: BeadsPlugin,
	el: HTMLElement,
	ctx: { addChild(child: MarkdownRenderChild): void },
): Promise<void> {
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
		const found = findBeadIds(value, re).filter((m) => index.projectFor(m.prefix));
		if (found.length === 0) continue;
		const frag = createFragment();
		let at = 0;
		for (const m of found) {
			frag.append(value.slice(at, m.from));
			// Unstyled until the bead is known to exist; an unknown ID stays plain text.
			const span = frag.createSpan({ text: m.id });
			span.setAttribute(ID_ATTR, m.id);
			span.setAttribute(PROJECT_ATTR, index.projectFor(m.prefix) ?? "");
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
			const project = span.getAttribute(PROJECT_ATTR) ?? "";
			const info = index.get(project, id);
			span.toggleClass(LINK_CLS, on && !!info);
			if (on && info === undefined) wanted.set(project, [...(wanted.get(project) ?? []), id]);
		}
		for (const [project, ids] of wanted) index.want(project, ids);
	};
	child.onload = () => {
		child.register(index.onChange(refresh));
		child.registerDomEvent(el, "click", (evt) => {
			const link = linkAt(evt.target);
			if (!link) return;
			evt.preventDefault();
			openLink(plugin, link);
		});
		child.registerDomEvent(el, "mouseover", (evt) => {
			const link = linkAt(evt.target);
			if (link) showHover(plugin, link);
		});
		refresh();
	};
	ctx.addChild(child);
}

// --- Live Preview -----------------------------------------------------------

/** Re-decorate: the bead set or the setting changed, not the document. */
const refreshLinks = StateEffect.define<null>();

function livePreviewLinks(plugin: BeadsPlugin): Extension {
	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet = Decoration.none;
			/** IDs in the document up to `scannedTo`, outside code, links and frontmatter. */
			private matches: BeadIdMatch[] = [];
			private scannedTo = -1;
			private off: () => void;

			constructor(private view: EditorView) {
				this.off = plugin.beadIndex.onChange(() => {
					this.view.dispatch({ effects: refreshLinks.of(null) });
				});
				this.decorations = this.build();
			}

			update(u: ViewUpdate): void {
				if (u.docChanged) this.scannedTo = -1;
				const refresh = u.transactions.some((t) => t.effects.some((e) => e.is(refreshLinks)));
				if (
					refresh ||
					u.docChanged ||
					u.viewportChanged ||
					u.selectionSet ||
					u.startState.field(editorLivePreviewField) !== u.state.field(editorLivePreviewField)
				) {
					if (refresh) this.scannedTo = -1;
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
				const doc = view.state.doc;
				const visible = view.visibleRanges;
				if (visible.length === 0) return Decoration.none;
				// Scan from the top so fences and frontmatter above the viewport
				// count, and to a line end so an ID is never cut in half.
				const end = doc.lineAt(visible[visible.length - 1].to).to;
				if (end > this.scannedTo) {
					this.matches = findBeadIdsInMarkdown(doc.sliceString(0, end), re);
					this.scannedTo = end;
				}
				const sel = view.state.selection.ranges;
				const builder = new RangeSetBuilder<Decoration>();
				const wanted = new Map<string, string[]>();
				for (const m of this.matches) {
					if (!visible.some((r) => r.from <= m.from && m.to <= r.to)) continue;
					// The ID being typed or selected stays plain, as Obsidian shows a link's source.
					if (sel.some((r) => r.from <= m.to && r.to >= m.from)) continue;
					const project = index.projectFor(m.prefix);
					if (!project) continue;
					const info = index.get(project, m.id);
					if (info === undefined) wanted.set(project, [...(wanted.get(project) ?? []), m.id]);
					if (!info) continue;
					builder.add(
						m.from,
						m.to,
						Decoration.mark({
							class: LINK_CLS,
							attributes: { [ID_ATTR]: m.id, [PROJECT_ATTR]: project },
						}),
					);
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
					openLink(plugin, link);
					return true;
				},
				mouseover(evt: MouseEvent) {
					const link = linkAt(evt.target);
					if (link) showHover(plugin, link);
					return false;
				},
			},
		},
	);
}

// --- Shared -----------------------------------------------------------------

function linkAt(target: EventTarget | null): HTMLElement | null {
	return target instanceof HTMLElement ? target.closest<HTMLElement>(`.${LINK_CLS}`) : null;
}

function openLink(plugin: BeadsPlugin, link: HTMLElement): void {
	const id = link.getAttribute(ID_ATTR);
	const project = link.getAttribute(PROJECT_ATTR);
	if (id && project) void plugin.openBead(id, project);
}

/** One owner for every bead-link popover, so a new hover replaces the last. */
const hoverParent: HoverParent = { hoverPopover: null };
let hoverLink: HTMLElement | null = null;

/** Title, status and ID in a native hover popover. */
function showHover(plugin: BeadsPlugin, link: HTMLElement): void {
	const id = link.getAttribute(ID_ATTR) ?? "";
	const project = link.getAttribute(PROJECT_ATTR) ?? "";
	const info = plugin.beadIndex.get(project, id);
	// mouseover fires again on every re-entry; one popover per link is enough.
	if (!info || (hoverParent.hoverPopover && hoverLink === link)) return;
	hoverLink = link;
	const pop = new HoverPopover(hoverParent, link, HOVER_DELAY_MS);
	pop.hoverEl.addClass("beads-hover");
	pop.hoverEl.createDiv({ cls: "beads-hover-title", text: info.title || id });
	const meta = pop.hoverEl.createDiv({ cls: "beads-hover-meta" });
	meta.createSpan({ cls: `beads-hover-status is-${info.status.replace(/[^a-z_]/g, "")}`, text: info.status.replace(/_/g, " ") });
	meta.createSpan({ cls: "beads-id", text: id });
	if (plugin.settings.projects.length > 1) meta.createSpan({ text: project });
}
