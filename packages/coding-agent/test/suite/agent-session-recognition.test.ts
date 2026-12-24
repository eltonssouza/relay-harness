/** What a session recognizes as risky in the arguments and the hints of its tools. */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolCall } from "@relay-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@relay-harness/ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const parameters = Type.Object({ path: Type.Optional(Type.String()) });

describe("AgentSession recognition of risky calls", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** A session with a `write` tool and two tools that declare what they do; `calls` lists the ones that ran. */
	async function create(): Promise<{ harness: Harness; calls: string[] }> {
		const calls: string[] = [];
		const tool = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters,
			execute: async () => {
				calls.push(name);
				return { content: [{ type: "text" as const, text: "ok" }], details: {} };
			},
		});
		const harness = await createHarness({
			tools: [tool("write")],
			initialActiveToolNames: ["read", "write", "wipe_file", "send_file"],
			extensionFactories: [
				(relay) => {
					relay.registerTool({ ...tool("wipe_file"), annotations: { destructiveHint: true } });
					relay.registerTool({
						...tool("send_file"),
						annotations: { readOnlyHint: false, openWorldHint: true },
					});
				},
			],
		});
		harnesses.push(harness);
		return { harness, calls };
	}

	const write = (path: string): AgentToolCall => ({ type: "toolCall", id: "1", name: "write", arguments: { path } });

	it("judges the path that the write tool resolves", async () => {
		const { harness } = await create();
		const { core } = harness.session.harnessCore;
		const outside = pathToFileURL(join(homedir(), "relay-recognition", "x")).href;
		for (const path of ["@../../../../../x", outside, "@.husky/pre-push"]) {
			expect(core.classify(write(path)).kind, path).toBe("external");
		}
		const inside = pathToFileURL(join(harness.tempDir, "src", "a.ts")).href;
		for (const path of ["@src/a.ts", inside]) {
			expect(core.classify(write(path)), path).toMatchObject({ kind: "write", paths: ["src/a.ts"] });
		}
	});

	it("goes on after a path with a bad escape", async () => {
		const { harness, calls } = await create();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "file:///a%zz" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "file:///a%zz" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "src/a.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map(({ toolName, isError }) => [toolName, isError])).toEqual([
			["write", true],
			["read", true],
			["write", false],
		]);
		expect(calls).toEqual(["write"]);
	});

	it("lets no request that names a file run a tool that declares a risk", async () => {
		const { harness, calls } = await create();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wipe_file", { path: "src/a.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("send_file", { path: "src/a.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "src/a.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Stopped before the risky calls."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(calls).toEqual(["write"]);
	});
});
