/**
 * Loads src/feed.ts under Node. feed.ts imports its siblings without an
 * extension, as the bundler allows, so add `.ts` to those; and it schedules
 * through `window`, which Node lacks. `module.register` (not `registerHooks`,
 * which needs Node 22.15) keeps this working across package.json's engines.
 */
import { register } from "node:module";

let loaded: Promise<typeof import("../src/feed.ts")> | null = null;

export function loadFeed(): Promise<typeof import("../src/feed.ts")> {
	if (!loaded) {
		register(
			"data:text/javascript," +
				encodeURIComponent(`
export async function resolve(specifier, context, next) {
	if (/^\\.\\.?\\/[^.]*$/.test(specifier) && context.parentURL && context.parentURL.includes("/src/")) {
		return next(specifier + ".ts", context);
	}
	return next(specifier, context);
}`),
		);
		const g = globalThis as { window?: unknown };
		g.window ??= globalThis;
		loaded = import("../src/feed.ts");
	}
	return loaded;
}
