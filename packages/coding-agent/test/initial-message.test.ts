import { describe, expect, test } from "vitest";
import type { Args } from "../src/cli/args.ts";
import { buildInitialMessage } from "../src/cli/initial-message.ts";

function createArgs(messages: string[] = []): Args {
	return {
		messages: [...messages],
		fileArgs: [],
		unknownFlags: new Map(),
		diagnostics: [],
	};
}

describe("buildInitialMessage", () => {
	test("merges piped stdin with the first CLI message into one prompt", () => {
		const parsed = createArgs(["Summarize the text given"]);
		const result = buildInitialMessage({
			parsed,
			stdinContent: "README contents\n",
		});

		expect(result.initialMessage).toBe("README contents\nSummarize the text given");
		expect(parsed.messages).toEqual([]);
	});

	test("uses stdin as the initial prompt when no CLI message is present", () => {
		const parsed = createArgs();
		const result = buildInitialMessage({
			parsed,
			stdinContent: "README contents",
		});

		expect(result.initialMessage).toBe("README contents");
		expect(parsed.messages).toEqual([]);
	});

	// Piped stdin arrives trimmed.
	test.each(["stdin", "stdin\n"])(
		"combines file text, stdin %j, and first CLI message in one prompt",
		(stdinContent) => {
			const parsed = createArgs(["Explain it", "Second message"]);
			const result = buildInitialMessage({ parsed, stdinContent, fileText: "file\n" });

			expect(result.initialMessage).toBe("file\nstdin\nExplain it");
			expect(parsed.messages).toEqual(["Second message"]);
		},
	);

	test("puts stdin after the file text when no CLI message is present", () => {
		const result = buildInitialMessage({ parsed: createArgs(), stdinContent: "stdin", fileText: "file\n" });

		expect(result.initialMessage).toBe("file\nstdin");
	});
});
