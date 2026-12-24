import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENT_DIR, agentCases, agentJson, readAgentCase } from "./agent-record.ts";

describe("recorded Agent class behavior", () => {
	it("has a file for each case and no others", () => {
		expect(readdirSync(AGENT_DIR).sort()).toEqual(
			agentCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of agentCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readAgentCase(testCase.name)).toBe(await agentJson(testCase));
		});
	}
});
