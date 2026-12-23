/** Text the developer did not type: how it goes into the developer's message and onto the terminal. */

import { stripAnsi } from "./ansi.ts";
import { sanitizeBinaryOutput } from "./shell.ts";

/**
 * Most characters of one file in the developer's message, as `renderTaggedBlock` counts them. The harness
 * finds where a block ends with one regular expression search, and the Rust engine traps, for the rest of
 * the process, when a search passes about 1,000,000 characters.
 */
export const MAX_BLOCK_CHARS = 900_000;

export interface TaggedBlock {
	tag: string;
	/** The opening tag and what precedes the body. */
	header: string;
	body: string;
	/** What stands between the body and the closing tag. Default: a line break. */
	end?: string;
	/** Throw when the body, as it is sent, has more characters. Default: no limit. */
	maxChars?: number;
}

/**
 * A `<tag ...>` block for the developer's message.
 *
 * The harness drops the block when it reads what the developer asked for, removing ``` fences first and
 * tagged blocks after. A closing tag in the text is escaped, a fence in the header is broken up and an open
 * fence in the body is closed: each would hide one of the block's tags or end the block early, and the text
 * would count as the developer's words.
 */
export function renderTaggedBlock({
	tag,
	header,
	body,
	end = "\n",
	maxChars = Number.POSITIVE_INFINITY,
}: TaggedBlock): string {
	const closingTag = `</${tag}>`;
	const escapeTag = (text: string) => text.replaceAll(closingTag, `<\\/${tag}>`);
	const content = escapeTag(body);
	if (content.length > maxChars) {
		const count = (chars: number) => chars.toLocaleString("en-US");
		throw new Error(`the text is too long: ${count(content.length)} characters, the limit is ${count(maxChars)}`);
	}
	const text = `${escapeTag(header.replace(/`(?=``)/g, "`\\"))}${content}`;
	const fences = text.match(/```/g)?.length ?? 0;
	return `${text}${fences % 2 === 1 ? "\n```" : ""}${end}${closingTag}`;
}

/** `text` for the terminal, without escape sequences or other control characters than tabs and line breaks. */
export function multiLineText(text: string): string {
	// The helpers keep DEL and the C1 controls, which some terminals act on.
	return sanitizeBinaryOutput(stripAnsi(text)).replace(/[\r\x7f-\x9f]/g, "");
}

/** `text` for the terminal, on one line and without escape sequences or other control characters. */
export function singleLineText(text: string): string {
	// The helpers keep tabs, line breaks and the C1 controls, which some terminals act on.
	return sanitizeBinaryOutput(stripAnsi(text)).replace(/[\t\n\r\x7f-\x9f\u2028\u2029]+/g, " ");
}
