import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSessionFile, SESSION_DIR, sessionFiles } from "./session-record.ts";

describe("recorded session manager behavior", () => {
	it("matches the session manager; run `npm run record` after a deliberate change", async () => {
		const files = await sessionFiles();
		expect(readdirSync(SESSION_DIR).sort()).toEqual(Object.keys(files).sort());
		for (const [name, content] of Object.entries(files)) expect(readSessionFile(name), name).toBe(content);
	});
});
