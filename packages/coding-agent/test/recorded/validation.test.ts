import { describe, expect, it } from "vitest";
import { readValidation, validationJson } from "./validation-record.ts";

describe("recorded tool-argument validation", () => {
	it("matches validateToolArguments; run `npm run record` after a deliberate change", () => {
		expect(readValidation()).toBe(validationJson());
	});
});
