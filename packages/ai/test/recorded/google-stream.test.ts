import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	GOOGLE_STREAM_DIR,
	googleStreamCases,
	googleStreamJson,
	readGoogleStreamCase,
} from "./google-stream-record.ts";

describe("recorded Google Gemini stream decoding", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(GOOGLE_STREAM_DIR).sort();
		expect(files).toEqual(
			googleStreamCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of googleStreamCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readGoogleStreamCase(testCase.name)).toBe(await googleStreamJson(testCase));
		});
	}
});
