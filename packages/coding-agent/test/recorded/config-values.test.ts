import { describe, expect, it } from "vitest";
import { configValuesJson, readConfigValues } from "./config-value-record.ts";

describe("recorded config values", () => {
	it("match the coding agent; run `npm run record` after a deliberate change", () => {
		expect(readConfigValues()).toBe(configValuesJson());
	});
});
