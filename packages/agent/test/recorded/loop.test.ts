import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOOP_DIR, loopCases, loopJson, readLoopCase } from "./loop-record.ts";

describe("recorded agent loop behavior", () => {
	it("has a file for each case and no others", () => {
		expect(readdirSync(LOOP_DIR).sort()).toEqual(
			loopCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of loopCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readLoopCase(testCase.name)).toBe(await loopJson(testCase));
		});
	}
});
