import { describe, expect, it } from "vitest";
import { anthropicCases, anthropicJson, readAnthropicCase } from "./anthropic-record.ts";

describe("recorded Anthropic request bodies", () => {
	for (const testCase of anthropicCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readAnthropicCase(testCase.name)).toBe(await anthropicJson(testCase));
		});
	}
});
