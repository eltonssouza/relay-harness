import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_STREAM_DIR, readStreamCase, streamCaseJson, streamCases } from "./anthropic-stream-record.ts";
import { jsonFixtureText, readJsonFixture } from "./json-record.ts";

describe("recorded Anthropic stream decoding", () => {
	it("has a file for each case and no others", () => {
		const files = readdirSync(ANTHROPIC_STREAM_DIR).sort();
		expect(files).toEqual(
			streamCases()
				.map((testCase) => `${testCase.name}.json`)
				.sort(),
		);
	});

	for (const testCase of streamCases()) {
		it(`${testCase.name} matches its recorded results; run \`npm run record\` after a deliberate change`, async () => {
			expect(readStreamCase(testCase.name)).toBe(await streamCaseJson(testCase));
		});
	}
});

describe("recorded JSON helper results", () => {
	it("match parseStreamingJson and parseJsonWithRepair; run `npm run record` after a deliberate change", () => {
		expect(readJsonFixture()).toBe(jsonFixtureText());
	});
});
