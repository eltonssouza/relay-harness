/** Text the developer did not type: how it goes into the developer's message and onto the terminal. */

import { stripAnsi } from "./ansi.ts";
import { sanitizeBinaryOutput } from "./shell.ts";

/**
 * Most characters of one `@file` in the developer's message, as `renderTaggedBlock` counts them. The
 * whole text goes to the model, and 900,000 characters are about 225,000 tokens; the `read` tool reads a
 * longer file in parts.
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

/**
 * Characters that leave no mark on the screen, that look like a space, or that a terminal or the order of
 * the text acts on: control and format characters, fillers and spaces other than U+0020.
 */
const UNSEEN_CHARACTERS = /[^\P{C}\t\n]|[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu;

/**
 * `text` for a question whose answer lets it run. A character that does not show stands there as its code
 * point, `<U+001B>`: {@link multiLineText} alone drops whole escape sequences, and a shell runs what they hold.
 */
export function revealedText(text: string): string {
	const codePoint = (character: string) => character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
	return multiLineText(text.replace(UNSEEN_CHARACTERS, (character) => `<U+${codePoint(character)}>`));
}

/** `text` for the terminal, on one line and without escape sequences or other control characters. */
export function singleLineText(text: string): string {
	// The helpers keep tabs, line breaks and the C1 controls, which some terminals act on.
	return sanitizeBinaryOutput(stripAnsi(text)).replace(/[\t\n\r\x7f-\x9f\u2028\u2029]+/g, " ");
}
