import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	completionsCases,
	completionsJson,
	OPENAI_COMPLETIONS_DIR,
	readCompletionsCase,
} from "./openai-completions-record.ts";

describe("recorded OpenAI Chat Completions request bodies", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(OPENAI_COMPLETIONS_DIR).sort();
		expect(files).toEqual(
			completionsCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of completionsCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readCompletionsCase(testCase.name)).toBe(await completionsJson(testCase));
		});
	}
});
