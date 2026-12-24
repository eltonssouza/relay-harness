import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AUTH_DIR, authCases, authJson, readAuthCase } from "./auth-record.ts";

describe("recorded provider auth resolution", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(AUTH_DIR).sort();
		expect(files).toEqual(
			authCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of authCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readAuthCase(testCase.name)).toBe(await authJson(testCase));
		});
	}
});
