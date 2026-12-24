import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@relay-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@relay-harness/ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { loadSkillsFromDir } from "../../src/core/skills.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getAssistantTexts, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const bashParameters = Type.Object({ command: Type.String() });
const bashTool: AgentTool<typeof bashParameters> = {
	name: "bash",
	label: "bash",
	description: "bash tool",
	parameters: bashParameters,
	execute: async (_id, { command }) => ({ content: [{ type: "text", text: `ran ${command}` }], details: {} }),
};

/** The harness reads each message for what the developer asked; a long one must not stop the session. */
describe("AgentSession with large developer messages", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	async function setup(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createHarness({
			// Large enough that the session does not compact the message first.
			models: [{ id: "faux-1", contextWindow: 10_000_000 }],
			tools: [bashTool],
			initialActiveToolNames: ["bash"],
			...options,
		});
		cleanups.push(harness.cleanup);
		return harness;
	}

	/** Sends `message`, then checks the answer, a tool call, and that the harness still decides. */
	async function expectAnswer(harness: Harness, message: string): Promise<void> {
		const bash = (command: string) =>
			fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
		harness.setResponses([
			bash("ls"),
			fauxAssistantMessage("First answer."),
			bash("git push"),
			fauxAssistantMessage("Second answer."),
		]);
		const start = performance.now();
		await harness.session.prompt(message);
		expect(getToolResult(harness, "bash")).toMatchObject({ isError: false, content: [{ text: "ran ls" }] });
		expect(getAssistantTexts(harness).at(-1)).toBe("First answer.");

		await harness.session.prompt("Summarize it. Never edit the tests.");
		expect(getToolResult(harness, "bash").isError).toBe(true);
		expect(getAssistantTexts(harness).at(-1)).toBe("Second answer.");
		expect(harness.session.harnessCore.snapshot().constraints.map((constraint) => constraint.text)).toEqual([
			"Never edit the tests.",
		]);
		// About 1 s at most.
		expect(performance.now() - start).toBeLessThan(20_000);
	}

	it.each([
		["100,000 characters of tags without a closing tag", "<li>a ".repeat(100_000 / 6)],
		["600 generic types", "Promise<string>\n".repeat(600)],
	])(
		"answers a message with %s",
		async (_case, message) => {
			await expectAnswer(await setup(), message);
		},
		60_000,
	);

	it("answers /skill: with a file of more than 1,000,000 characters", async () => {
		const root = mkdtempSync(join(tmpdir(), "relay-large-skill-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		// The developer did not type the skill, so its text states no constraint.
		const body = "Never commit. <li>\n".repeat(60_000);
		writeFileSync(join(root, "SKILL.md"), `---\nname: big\ndescription: Use for tests.\n---\n\n${body}`);
		const { skills } = loadSkillsFromDir({ dir: root, source: "test" });
		const resourceLoader = {
			...createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([]) }),
			getSkills: () => ({ skills, diagnostics: [] }),
		};
		const harness = await setup({ resourceLoader });

		await expectAnswer(harness, "/skill:big now");

		const [first] = harness.session.messages.filter((message) => message.role === "user");
		expect(JSON.stringify(first).length).toBeGreaterThan(1_000_000);
	}, 60_000);
});
