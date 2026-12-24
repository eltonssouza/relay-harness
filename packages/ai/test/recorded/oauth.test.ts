import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OAUTH_DIR, oauthCases, oauthJson, readOAuthCase } from "./oauth-record.ts";

describe("recorded OAuth refreshes", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(OAUTH_DIR).sort();
		expect(files).toEqual(
			oauthCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of oauthCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readOAuthCase(testCase.name)).toBe(await oauthJson(testCase));
		});
	}
});
