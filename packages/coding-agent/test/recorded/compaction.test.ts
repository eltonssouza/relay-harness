import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPACTION_DIR, compactionFiles, readCompactionFile } from "./compaction-record.ts";

describe("recorded compaction behavior", () => {
	it("matches compaction and the retry loop; run `npm run record` after a deliberate change", async () => {
		const files = await compactionFiles();
		expect(readdirSync(COMPACTION_DIR).sort()).toEqual(Object.keys(files).sort());
		for (const [name, content] of Object.entries(files)) expect(readCompactionFile(name), name).toBe(content);
	});
});
