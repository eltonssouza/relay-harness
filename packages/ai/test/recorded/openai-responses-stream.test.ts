import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	RESPONSES_STREAM_DIR,
	readResponsesStreamCase,
	responsesStreamCases,
	responsesStreamJson,
} from "./openai-responses-stream-record.ts";

describe("recorded OpenAI Responses stream decoding", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(RESPONSES_STREAM_DIR).sort();
		expect(files).toEqual(
			responsesStreamCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of responsesStreamCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readResponsesStreamCase(testCase.name)).toBe(await responsesStreamJson(testCase));
		});
	}
});
