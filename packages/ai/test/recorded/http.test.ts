import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HTTP_DIR, httpCases, httpJson, readHttpCase } from "./http-record.ts";

describe("recorded HTTP requests and errors", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(HTTP_DIR).sort();
		expect(files).toEqual(
			httpCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of httpCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readHttpCase(testCase.name)).toBe(await httpJson(testCase));
		});
	}
});
