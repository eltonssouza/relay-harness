import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GOOGLE_DIR, googleCases, googleJson, readGoogleCase } from "./google-record.ts";

describe("recorded Google Gemini requests", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(GOOGLE_DIR).sort();
		expect(files).toEqual(
			googleCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of googleCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readGoogleCase(testCase.name)).toBe(await googleJson(testCase));
		});
	}
});
