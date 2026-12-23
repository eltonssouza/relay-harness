import type { ImageContent } from "@relay-harness/ai";
import type { Args } from "./args.ts";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
}

/**
 * Combine @file text, stdin content, and the first CLI message into a single
 * initial prompt for non-interactive mode.
 *
 * The file blocks come first: a code fence or a tag left open before them would hide where a block starts or
 * ends from the harness, and the file's text would count as the developer's words.
 */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	const parts: string[] = [];
	if (fileText) {
		parts.push(fileText);
	}
	if (stdinContent !== undefined) {
		parts.push(stdinContent);
	}

	if (parsed.messages.length > 0) {
		// Piped stdin arrives without its last line break: keep its last word apart from the message's first.
		if (fileText && stdinContent !== undefined && !stdinContent.endsWith("\n")) {
			parts.push("\n");
		}
		parts.push(parsed.messages[0]);
		parsed.messages.shift();
	}

	return {
		initialMessage: parts.length > 0 ? parts.join("") : undefined,
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
	};
}
