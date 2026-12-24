import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RESOURCES_DIR, readResourcesFile, resourcesFiles } from "./resources-record.ts";

describe("recorded system prompt and resources", () => {
	it("match the resource loader and the prompt builder; run `npm run record` after a deliberate change", async () => {
		const files = await resourcesFiles();
		expect(readdirSync(RESOURCES_DIR).sort()).toEqual(Object.keys(files).sort());
		for (const [name, content] of Object.entries(files)) expect(readResourcesFile(name), name).toBe(content);
	});
});
