import { describe, expect, it } from "vitest";
import { readScenario, record, SCENARIOS, scenarioJson } from "./record.ts";

describe("recorded agent scenarios", () => {
	for (const scenario of SCENARIOS) {
		it(`${scenario.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readScenario(scenario.name)).toBe(scenarioJson(await record(scenario)));
		});
	}
});
