/** Loads src/feed.ts under Node, which also needs a `window` to schedule through. */
import { resolveSrcImports } from "./src-imports.mts";

let loaded: Promise<typeof import("../src/feed.ts")> | null = null;

export function loadFeed(): Promise<typeof import("../src/feed.ts")> {
	if (!loaded) {
		resolveSrcImports();
		const g = globalThis as { window?: unknown };
		g.window ??= globalThis;
		loaded = import("../src/feed.ts");
	}
	return loaded;
}
