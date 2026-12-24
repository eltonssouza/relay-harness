import { describe, expect, it } from "vitest";
import { goldenJson, readGolden } from "./golden.ts";
import { pillarsJson, readPillars } from "./golden-pillars.ts";

describe("reference decisions of the harness", () => {
	it("match the classifications; run `npm run harness:golden` after changing a rule", () => {
		expect(readGolden()).toBe(goldenJson());
	});

	it("match the alignment, evidence and context pillars", async () => {
		expect(readPillars()).toBe(await pillarsJson());
	});
});
