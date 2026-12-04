import { AbstractInputSuggest, App } from "obsidian";
import type { BeadIssue } from "./types";
import { BeadPick, suggestBlockers } from "./beadpick";
import { renderPriorityDot } from "./row";

export interface BeadSuggestSource {
	/** Beads to offer (loaded when the box is first used; empty until then). */
	beads(): readonly BeadIssue[];
	/** Ids never to offer (this bead, its current blockers). */
	exclude(): ReadonlySet<string>;
	pick(id: string): void;
}

/** Suggestion popup that picks a bead by id or title words (the "add blocker" box). */
export class BeadSuggest extends AbstractInputSuggest<BeadPick> {
	constructor(
		app: App,
		private readonly input: HTMLInputElement,
		private readonly source: BeadSuggestSource,
	) {
		super(app, input);
		this.limit = 30;
	}

	/** Re-run the current query (after the bead list arrives). */
	rerun(): void {
		this.input.dispatchEvent(new Event("input"));
	}

	protected getSuggestions(query: string): BeadPick[] {
		return suggestBlockers(query, this.source.beads(), this.source.exclude(), this.limit);
	}

	renderSuggestion(s: BeadPick, el: HTMLElement): void {
		el.addClass("beads-bead-suggestion");
		if (s.kind === "id") {
			el.createSpan({ cls: "beads-assignee-special", text: `Use ID “${s.id}”` });
			return;
		}
		renderPriorityDot(el, s.bead.priority ?? 2);
		el.createSpan({ cls: "beads-dep-id", text: s.bead.id });
		el.createSpan({ cls: "beads-dep-title", text: s.bead.title });
	}

	selectSuggestion(s: BeadPick): void {
		this.setValue("");
		this.close();
		this.source.pick(s.kind === "id" ? s.id : s.bead.id);
	}
}
