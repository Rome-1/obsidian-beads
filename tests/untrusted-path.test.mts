/**
 * The "Render bead text with Obsidian's renderer" setting picks the path.
 * src/untrusted.ts imports the Obsidian API, which has no code outside the
 * app, so a stub records which renderer each call reached.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

const stub = `
const calls = (globalThis.__obsidianCalls ??= []);
export class Component {}
export const Keymap = { isModEvent: () => false };
export const MarkdownRenderer = {
	render: async (_app, text) => { calls.push({ path: "obsidian", text }); },
};
export function sanitizeHTMLToDom(html) {
	calls.push({ path: "bundled", text: html });
	return {};
}`;

register(
	"data:text/javascript," +
		encodeURIComponent(`
export async function resolve(specifier, context, next) {
	if (specifier === "obsidian") {
		return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
	}
	if (/^\\.\\.?\\/[^.]*$/.test(specifier) && context.parentURL?.includes("/src/")) {
		return next(specifier + ".ts", context);
	}
	return next(specifier, context);
}`),
);

const { renderUntrustedMarkdown } = await import("../src/untrusted.ts");
const calls = (globalThis as { __obsidianCalls?: { path: string; text: string }[] }).__obsidianCalls!;

const fakeEl = () =>
	({
		appendChild() {},
		querySelectorAll: () => [],
		addEventListener() {},
		empty() {},
		createDiv() {},
	}) as unknown as HTMLElement;

const TEXT = "```dataviewjs\nx\n```\n<b>hi</b>";

test("by default bead text skips Obsidian's renderer", async () => {
	calls.length = 0;
	await renderUntrustedMarkdown({} as never, TEXT, fakeEl(), { obsidianRenderer: false, owner: {} as never });
	assert.deepEqual(calls.map((c) => c.path), ["bundled"]);
	assert.doesNotMatch(calls[0].text, /dataviewjs|<b>/);
});

test("with the setting on, bead text goes to Obsidian's renderer, scrubbed", async () => {
	calls.length = 0;
	await renderUntrustedMarkdown({} as never, TEXT, fakeEl(), { obsidianRenderer: true, owner: {} as never });
	assert.deepEqual(calls, [{ path: "obsidian", text: "```\nx\n```\n&lt;b>hi&lt;/b>" }]);
});
