/**
 * The source imports its siblings without an extension, as the bundler
 * allows; under Node, add `.ts` to those. `module.register` (not
 * `registerHooks`, which needs Node 22.15) keeps this working across
 * package.json's engines.
 */
import { register } from "node:module";

let registered = false;

export function resolveSrcImports(): void {
	if (registered) return;
	registered = true;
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
}
