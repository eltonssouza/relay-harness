import { describe, expect, it } from "vitest";
import { type GoldenEntry, goldenJson, readGolden } from "./golden.ts";
import { pillarsJson, readPillars } from "./golden-pillars.ts";

describe("reference decisions of the harness", () => {
	it("match the classifications; run `npm run harness:golden` after changing a rule", () => {
		expect(readGolden()).toBe(goldenJson());
	});

	it("name at least one operation for every command that needs authorization", () => {
		// The alignment policy judges a command by its operations: one it cannot name could pass with another.
		const entries: GoldenEntry[] = JSON.parse(goldenJson()).entries;
		const gated = entries.filter((entry) => entry.kind === "destructive" || entry.kind === "external");
		expect(gated.length).toBeGreaterThan(100);
		expect(gated.filter((entry) => entry.operations.length === 0)).toEqual([]);
	});

	it("match the alignment, evidence and context pillars", async () => {
		expect(readPillars()).toBe(await pillarsJson());
	});
});
