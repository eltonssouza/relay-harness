import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSimpleCase, SIMPLE_DIR, simpleCases, simpleJson } from "./simple-record.ts";

describe("recorded streamSimple results", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(SIMPLE_DIR).sort();
		expect(files).toEqual(
			simpleCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of simpleCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readSimpleCase(testCase.name)).toBe(await simpleJson(testCase));
		});
	}
});
