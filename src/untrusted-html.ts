import { Marked, type Tokens } from "marked";

/**
 * Markdown → HTML for text anyone could have written, kept free of the
 * Obsidian API so it can be tested on its own. `renderUntrustedMarkdown` runs
 * the result through Obsidian's sanitizer before it reaches the DOM.
 *
 * - Raw HTML is shown as text.
 * - Links keep their href only for http, https and mailto. `[[wikilinks]]` and
 *   scheme-less `[text](path)` links become internal links that carry their
 *   target in `data-href` and no href, so nothing but our click handler can
 *   follow them. Any other link is reduced to its text.
 * - Images load only from http(s); any other source shows its alt text.
 * - `![[embeds]]` are not supported: the `!` stays as text before a link.
 * - Fenced code keeps no language, which nothing downstream reads anyway.
 *
 * Returns null for text it won't or can't render (too long, or nested too
 * deep for the parser); the caller shows that as plain text.
 */
export function untrustedMarkdownToHtml(text: string): string | null {
	if (text.length > MAX_RENDERED_LENGTH) return null;
	try {
		return marked.parse(text, { async: false });
	} catch {
		// Deep nesting overflows marked's recursive parser.
		return null;
	}
}

/**
 * Longer text is shown as plain text. marked is quadratic on some inline runs
 * (`_a_a_a…`): about 0.5 s at this length, 15 s at 100,000 characters.
 */
export const MAX_RENDERED_LENGTH = 20_000;

/** Schemes a rendered link may keep as its href. */
export const EXTERNAL_SCHEMES = ["http", "https", "mailto"];

/** The lowercase scheme of a URL, or null when it has none. */
export function urlScheme(url: string): string | null {
	return /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? null;
}

export function isExternalUrl(url: string): boolean {
	const scheme = urlScheme(url);
	return scheme !== null && EXTERNAL_SCHEMES.includes(scheme);
}

/** A wikilink or link target without its `#heading` or `#^block` part. */
export function linkPath(target: string): string {
	const hash = target.indexOf("#");
	return hash === -1 ? target : target.slice(0, hash);
}

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function internalLink(target: string, inner: string): string {
	return `<a class="internal-link" data-href="${escapeHtml(target)}">${inner}</a>`;
}

interface WikilinkToken extends Tokens.Generic {
	type: "wikilink";
	target: string;
	display: string;
}

const marked = new Marked({
	gfm: true,
	// Obsidian's default: a single newline is a line break.
	breaks: true,
	extensions: [
		{
			name: "wikilink",
			level: "inline",
			tokenizer(src: string): WikilinkToken | undefined {
				const m = /^\[\[([^[\]\n]+)\]\]/.exec(src);
				if (!m) return undefined;
				const [target, alias] = m[1].split("|", 2).map((s) => s.trim());
				if (!target) return undefined;
				return { type: "wikilink", raw: m[0], target, display: alias || target };
			},
			renderer(token) {
				const t = token as WikilinkToken;
				return internalLink(t.target, escapeHtml(t.display));
			},
		},
	],
	renderer: {
		html({ text }) {
			return escapeHtml(text);
		},
		code({ text }) {
			return `<pre><code>${escapeHtml(text.replace(/\n$/, ""))}\n</code></pre>\n`;
		},
		link({ href, title, tokens }) {
			const inner = this.parser.parseInline(tokens);
			if (isExternalUrl(href)) {
				const t = title ? ` title="${escapeHtml(title)}"` : "";
				return `<a class="external-link" href="${escapeHtml(href)}"${t} target="_blank" rel="noopener nofollow">${inner}</a>`;
			}
			if (urlScheme(href) === null && !href.startsWith("#") && !href.startsWith("//")) {
				let target = href;
				try {
					target = decodeURI(href);
				} catch {
					// Keep a malformed escape as written.
				}
				return internalLink(target, inner);
			}
			return inner;
		},
		image({ href, title, text }) {
			if (!/^https?:/i.test(href)) return escapeHtml(text);
			const t = title ? ` title="${escapeHtml(title)}"` : "";
			return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${t}>`;
		},
		listitem(item) {
			const body = this.parser.parse(item.tokens);
			if (!item.task) return `<li>${body}</li>\n`;
			const cls = item.checked ? "task-list-item is-checked" : "task-list-item";
			return `<li class="${cls}" data-task="${item.checked ? "x" : " "}">${body}</li>\n`;
		},
		checkbox({ checked }) {
			return `<input class="task-list-item-checkbox" type="checkbox" disabled${checked ? " checked" : ""}>`;
		},
	},
});
