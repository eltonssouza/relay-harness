import { describe, expect, it } from "vitest";
import { readRetryCases, retryJson } from "./retry-record.ts";

describe("recorded retry policy", () => {
	it("matches retryProviderRequest; run `npm run record` after a deliberate change", async () => {
		expect(readRetryCases()).toBe(await retryJson());
	});
});
