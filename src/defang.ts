/**
 * The text half of `renderUntrustedMarkdown`, kept free of the Obsidian API so
 * it can be tested on its own.
 *
 * - Every `<` is escaped, so no raw HTML reaches the parser.
 * - Everything after a run of three or more backticks or tildes is dropped, up
 *   to the end of its line, wherever in the line the run sits: a fence can open
 *   after any nesting of quote, list and callout markers. The whole rest goes,
 *   not one word, because Obsidian takes the first word left in the info
 *   string as the language. A lone `\r` ends a line for the parser too.
 */
export function defangMarkdown(text: string): string {
	return text.replace(/(`{3,}|~{3,})[^\r\n]*/g, "$1").replace(/</g, "&lt;");
}
