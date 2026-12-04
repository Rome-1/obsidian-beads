import type { BeadIssue } from "./types";

export interface DepGroup {
	label: string;
	/** Only `blocks` edges are offered for removal (the editor adds only those). */
	removable: boolean;
	/** Show each row's dependency type (the heading doesn't say it). */
	showType: boolean;
	deps: BeadIssue[];
}

/**
 * Split one side of `bd dep list` by edge type, so a `related` or `tracks`
 * link is never shown (or removed) as a blocker. `down` is what this bead
 * depends on, `up` what depends on it. Empty groups are left out, except
 * "Blocked by", which holds the add-a-blocker box.
 */
export function groupDeps(deps: readonly BeadIssue[], direction: "down" | "up"): DepGroup[] {
	const blocks = deps.filter((d) => d.dependency_type === "blocks");
	const parent = deps.filter((d) => d.dependency_type === "parent-child");
	const other = deps.filter((d) => d.dependency_type !== "blocks" && d.dependency_type !== "parent-child");
	const down = direction === "down";
	const groups: DepGroup[] = [
		{ label: down ? "Blocked by" : "Blocks", removable: down, showType: false, deps: blocks },
		{ label: down ? "Parent" : "Children", removable: false, showType: false, deps: parent },
		{ label: down ? "Linked" : "Linked from", removable: false, showType: true, deps: other },
	];
	return groups.filter((g) => g.deps.length > 0 || (down && g.label === "Blocked by"));
}
