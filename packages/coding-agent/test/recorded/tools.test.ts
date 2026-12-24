import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readToolFile, TOOLS_DIR, toolFiles } from "./tools-record.ts";

describe("recorded tool outputs", () => {
	it("match the file and shell tools; run `npm run record` after a deliberate change", async () => {
		const files = await toolFiles();
		expect(readdirSync(TOOLS_DIR).sort()).toEqual(Object.keys(files).sort());
		for (const [name, content] of Object.entries(files)) expect(readToolFile(name), name).toBe(content);
	});
});
