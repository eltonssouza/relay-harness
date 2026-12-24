import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	COMPLETIONS_STREAM_DIR,
	completionsStreamCases,
	completionsStreamJson,
	readCompletionsStreamCase,
} from "./openai-completions-stream-record.ts";

describe("recorded OpenAI Chat Completions stream decoding", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(COMPLETIONS_STREAM_DIR).sort();
		expect(files).toEqual(
			completionsStreamCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of completionsStreamCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readCompletionsStreamCase(testCase.name)).toBe(await completionsStreamJson(testCase));
		});
	}
});
