import { contentText } from "@relay-harness/ai";
import type { AgentMessage } from "../types.ts";

/** Prefix of user-role messages older code wrote for the harness before messages carried an origin. */
export const HARNESS_MESSAGE_PREFIX = "[harness";

/** Plain text of a user, assistant, or tool-result message. Other roles yield an empty string. */
export function messageText(message: AgentMessage): string {
	if (message.role === "user") return contentText(message.content);
	if (message.role === "toolResult") return contentText(message.content);
	if (message.role === "assistant") {
		return message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

export type MessageOrigin = "developer" | "extension" | "harness" | "agent";

/**
 * Who wrote a user-role message, or undefined for other roles. The typed `origin` decides; a
 * message without one that starts with the legacy harness prefix is still the harness's.
 */
export function messageOrigin(message: AgentMessage): MessageOrigin | undefined {
	if (message.role !== "user") return undefined;
	if (message.origin) return message.origin;
	return messageText(message).trimStart().startsWith(HARNESS_MESSAGE_PREFIX) ? "harness" : "developer";
}

/** Whether `message` was written by the developer rather than by an extension or the harness. */
export function isDeveloperMessage(message: AgentMessage): boolean {
	return messageOrigin(message) === "developer";
}

/**
 * `text` with each tagged block replaced by a space, as this replacement does:
 *
 *   text.replace(/<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/g, " ")
 *
 * That expression searches the rest of the text again for every tag that is never closed. This
 * reads the text about once: it first notes where each name is closed for the last time, so an
 * opening tag knows at once whether a closing tag follows. `harness-text.test.ts` compares the two.
 */
function dropTaggedBlocks(text: string): string {
	// The names that have a closing tag, as a tree with one character per edge, because a tag may also
	// close under a shorter name: `<a-b>x</a>` is a block. The key of an edge is its node and character.
	const edges = new Map<number, number>();
	const edgeKey = (node: number, position: number) => node * 128 + text.charCodeAt(position);
	/** Per node, where the name that ends there is closed for the last time, or -1. */
	const lastClosing = [-1];
	for (const { 0: tag, index } of text.matchAll(/<\/[A-Za-z][\w-]*>/g)) {
		let node = 0;
		for (let position = index + 2; position < index + tag.length - 1; position++) {
			const key = edgeKey(node, position);
			let child = edges.get(key);
			if (child === undefined) {
				child = lastClosing.push(-1) - 1;
				edges.set(key, child);
			}
			node = child;
		}
		lastClosing[node] = index;
	}

	const wordBoundary = /\b/y;
	let result = "";
	/** Where the text not yet in `result` starts. */
	let rest = 0;
	/** Just after the first `>` that follows `open`. */
	let bodyStart = 0;
	for (let open = text.indexOf("<"); open !== -1; open = text.indexOf("<", Math.max(open + 1, rest))) {
		if (bodyStart <= open) bodyStart = text.indexOf(">", open) + 1;
		if (bodyStart === 0) break;
		// The longest name that is closed after this tag.
		let nameEnd = -1;
		let node: number | undefined = 0;
		for (let position = open + 1; text.charCodeAt(position) < 128; position++) {
			node = edges.get(edgeKey(node, position));
			if (node === undefined) break;
			wordBoundary.lastIndex = position + 1;
			if (lastClosing[node] >= bodyStart && wordBoundary.test(text)) nameEnd = position + 1;
		}
		if (nameEnd === -1) continue;
		const closingTag = `</${text.slice(open + 1, nameEnd)}>`;
		result += `${text.slice(rest, open)} `;
		rest = text.indexOf(closingTag, bodyStart) + closingTag.length;
	}
	return result + text.slice(rest);
}

/**
 * Developer-authored prose of a message: drops fenced code and XML-like blocks such as expanded
 * skills (`<skill>`) or attached files (`<file>`), whose wording is not the developer's instruction.
 */
export function developerProse(text: string): string {
	return dropTaggedBlocks(text.replace(/```[\s\S]*?```/g, " ")).trim();
}

/** Word boundaries that also hold around accented letters, which `\b` treats as non-word characters. */
const WORD_START = String.raw`(?<![\p{L}\p{N}_])`;
const WORD_END = String.raw`(?![\p{L}\p{N}_])`;

/** Case-insensitive Unicode regex matching any of `words` as whole words. Entries may contain regex syntax. */
export function wordsPattern(words: readonly string[]): RegExp {
	return new RegExp(`${WORD_START}(?:${words.join("|")})${WORD_END}`, "iu");
}

/**
 * Case-insensitive Unicode regex for `lead` words, optionally one more word, then `verbs`:
 * "do not use", "não altere", "never directly push". The optional word is never one of
 * `excluded`, so "não consegui rodar" can be kept apart from "não deve rodar".
 */
export function phrasePattern(
	lead: readonly string[],
	verbs: readonly string[],
	excluded: readonly string[] = [],
): RegExp {
	const middle = excluded.length > 0 ? `(?!(?:${excluded.join("|")})${WORD_END})` : "";
	return new RegExp(
		`${WORD_START}(?:${lead.join("|")})\\s+(?:${middle}[\\p{L}']+\\s+)?(?:${verbs.join("|")})${WORD_END}`,
		"iu",
	);
}

/** Truncate to `max` characters with an ellipsis. */
export function clip(text: string, max: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length <= max ? singleLine : `${singleLine.slice(0, max - 3)}...`;
}
