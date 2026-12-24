import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSettingsFile, SETTINGS_DIR, settingsFiles } from "./settings-record.ts";

describe("recorded settings manager behavior", () => {
	it("matches the settings manager; run `npm run record` after a deliberate change", async () => {
		const files = await settingsFiles();
		expect(readdirSync(SETTINGS_DIR).sort()).toEqual(Object.keys(files).sort());
		for (const [name, content] of Object.entries(files)) expect(readSettingsFile(name), name).toBe(content);
	});
});
