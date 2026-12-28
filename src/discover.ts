import { readdir } from "fs/promises";
import { dirname, join, resolve } from "path";
import { projectFor, projectRoot } from "./projects";
import type { BeadsProject } from "./projects";

/**
 * Files only a bd workspace's `.beads/` holds. bd also keeps its own data in
 * `~/.beads/`, which has none of them and is not a project.
 */
const WORKSPACE_MARKERS = ["metadata.json", "config.yaml", "redirect"];

/** Folders under the vault that never hold a project worth offering. */
const SKIP_DIRS = new Set(["node_modules"]);

export interface FindOptions {
	/** How many folder levels below the vault to look (default 2). */
	depth?: number;
	/** Stop after reading this many folders below the vault (default 2000). */
	maxDirs?: number;
}

/** True if `dir` has a `.beads/` that bd would use as a workspace. */
export async function isWorkspace(dir: string): Promise<boolean> {
	let entries: string[];
	try {
		entries = await readdir(join(dir, ".beads"));
	} catch {
		return false;
	}
	return WORKSPACE_MARKERS.some((m) => entries.includes(m));
}

/**
 * Folders that hold a bd workspace, nearest first: the vault folder, then
 * the folders above it (a vault kept inside a project's repo), then folders
 * inside the vault, breadth first and by name. Dot-folders and node_modules
 * inside the vault are skipped, as are symlinked folders and anything past
 * `depth` or `maxDirs`.
 */
export async function findWorkspaces(vault: string, opts: FindOptions = {}): Promise<string[]> {
	const depth = opts.depth ?? 2;
	const maxDirs = opts.maxDirs ?? 2000;
	const root = resolve(vault);
	const found: string[] = [];

	for (let dir = root; ; dir = dirname(dir)) {
		if (await isWorkspace(dir)) found.push(dir);
		if (dirname(dir) === dir) break;
	}

	let level = [root];
	let read = 0;
	for (let d = 1; d <= depth && level.length > 0; d++) {
		const next: string[] = [];
		for (const dir of level) {
			if (read >= maxDirs) break;
			read++;
			let names: string[];
			try {
				// Symlinked folders don't count as directories here, so a link loop can't recur.
				names = (await readdir(dir, { withFileTypes: true }))
					.filter((e) => e.isDirectory())
					.map((e) => e.name)
					.sort();
			} catch {
				continue;
			}
			for (const name of names) {
				if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
				const child = join(dir, name);
				if (await isWorkspace(child)) found.push(child);
				next.push(child);
			}
		}
		level = next;
	}
	return found;
}

/**
 * Projects for the `found` folders not already in `projects`, each named
 * after its folder. A project counts as present when its path, or the folder
 * above its `.beads/`, is the same folder.
 */
export function newProjects(projects: BeadsProject[], found: string[]): BeadsProject[] {
	const have = new Set(projects.map((p) => resolve(projectRoot(p.path) ?? p.path)));
	const names = projects.map((p) => p.name);
	const added: BeadsProject[] = [];
	for (const dir of found) {
		const root = resolve(dir);
		if (have.has(root)) continue;
		have.add(root);
		const p = projectFor(root, names);
		names.push(p.name);
		added.push(p);
	}
	return added;
}
