import { App, Keymap, sanitizeHTMLToDom } from "obsidian";
import { isExternalUrl, linkPath, untrustedMarkdownToHtml } from "./untrusted-html";

/**
 * Render markdown that anyone could have written (bead text arrives from
 * teammates, agents and `bd dolt pull`) without letting it act on the vault.
 *
 * It does not go through `MarkdownRenderer.render`: that hands the text to
 * every installed plugin's code-block and post-processors (Dataview runs
 * `= …` and `$= …` inline queries and `dataviewjs` blocks), transcludes
 * `![[embeds]]` from the vault, and lets a processor add links after any
 * scrub. A bundled parser with raw HTML shown as text builds the HTML
 * instead (see `untrustedMarkdownToHtml`), Obsidian's sanitizer turns it
 * into DOM, and this checks links and images once more on the result.
 *
 * Text the parser won't or can't take (very long, or nested too deep) shows
 * as plain text instead.
 *
 * Internal links open only when they resolve to a vault file; clicking an
 * unresolved one does nothing rather than create a note.
 *
 * Markdown images (`![](https://...)`) still load, as they do in any note.
 */
export function renderUntrustedMarkdown(
	app: App,
	text: string,
	el: HTMLElement,
): void {
	const html = untrustedMarkdownToHtml(text);
	if (html !== null) {
		try {
			renderHtml(app, html, el);
			return;
		} catch {
			// A failure here must cost only this field or comment, not the
			// ones rendered after it.
			el.empty();
		}
	}
	el.createDiv({ cls: "beads-md-plain", text });
}

function renderHtml(app: App, html: string, el: HTMLElement): void {
	el.appendChild(sanitizeHTMLToDom(html));
	for (const a of Array.from(el.querySelectorAll("a"))) {
		if (a.hasClass("internal-link")) {
			a.removeAttribute("href");
			const target = a.getAttr("data-href") ?? "";
			if (!app.metadataCache.getFirstLinkpathDest(linkPath(target), "")) {
				a.addClass("is-unresolved");
			}
		} else if (!isExternalUrl(a.getAttr("href") ?? "")) {
			a.replaceWith(a.textContent ?? "");
		}
	}
	for (const img of Array.from(el.querySelectorAll("img"))) {
		if (!/^https?:/i.test(img.getAttr("src") ?? "")) {
			img.replaceWith(img.getAttr("alt") ?? "");
		}
	}
	// The listener lives and dies with `el`, which the caller owns.
	el.addEventListener("click", (e) => {
		const link = (e.target as HTMLElement).closest("a.internal-link");
		if (!link) return;
		e.preventDefault();
		const target = link.getAttr("data-href") ?? "";
		if (app.metadataCache.getFirstLinkpathDest(linkPath(target), "")) {
			void app.workspace.openLinkText(target, "", Keymap.isModEvent(e));
		}
	});
}
