import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HARNESS_DIR, harnessCases, harnessJson, readHarnessCase } from "./harness-record.ts";

describe("recorded HarnessCore behavior on an agent", () => {
	it("has a file for each case and no others", () => {
		expect(readdirSync(HARNESS_DIR).sort()).toEqual(
			harnessCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of harnessCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readHarnessCase(testCase.name)).toBe(await harnessJson(testCase));
		});
	}
});
