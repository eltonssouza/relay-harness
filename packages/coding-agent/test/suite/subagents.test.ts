import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type SystemMessage,
	type TextContent,
	type TranscriptContext,
} from "@relay-harness/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagentsExtension from "../../src/extensions/subagents/index.ts";
import { DEFAULT_SUBAGENT_LIMITS, Limiter, SubagentSlot, subagentLimits } from "../../src/extensions/subagents/tool.ts";
import { createHarness, createTestUiContext, getToolResult, getUserTexts, type Harness } from "./harness.ts";

/** general-agents' routing catalog, as the router tests use it. */
const ROUTE_FILE = fileURLToPath(new URL("../../../../crates/harness-core/tests/fixtures/route.json", import.meta.url));

/** Text of the newest message of a request, harness state included. */
function lastMessageText(context: TranscriptContext): string {
	const content = context.messages.at(-1)?.content;
	if (typeof content === "string" || !Array.isArray(content)) return content ?? "";
	return content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

const systemMessages = (context: TranscriptContext) =>
	context.messages.filter((message): message is SystemMessage => message.role === "system");

/** The system prompt of a request: the text and sections of its system messages. */
function systemPrompt(context: TranscriptContext): string {
	return systemMessages(context)
		.flatMap((message) => [
			typeof message.content === "string"
				? message.content
				: message.content.map((block: TextContent) => block.text).join("\n"),
			...Object.values(message.sections ?? {}).filter((section): section is string => typeof section === "string"),
		])
		.join("\n");
}

/** Names of the tools a request declares. */
function toolNames(context: TranscriptContext): string[] {
	return systemMessages(context)
		.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name))
		.sort();
}

describe("subagents", () => {
	const harnesses: Harness[] = [];
	let agentHome = "";

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Local services unavailable"));
	});
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function setup(agents: Record<string, string>, settings: Record<string, unknown> = {}): Promise<Harness> {
		const harness = await createHarness({
			settings,
			extensionFactories: [{ name: "subagents", factory: subagentsExtension, builtin: true }],
		});
		harnesses.push(harness);
		agentHome = join(harness.tempDir, "agent-home");
		mkdirSync(join(agentHome, "agents"), { recursive: true });
		for (const [name, content] of Object.entries(agents))
			writeFileSync(join(agentHome, "agents", `${name}.md`), content);
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentHome);
		return harness;
	}

	const definition = (name: string, tools: string, body: string) =>
		`---\nname: ${name}\ndescription: ${name} for tests\ntools: ${tools}\nmodel: inherit\n---\n${body}\n`;

	it("runs the subagent with its prompt and tools, hands it the constraints, and returns its report", async () => {
		const harness = await setup({
			scout: definition("scout", "Read, Grep", "You are scout."),
		});
		await harness.session.bindExtensions({});
		let child: TranscriptContext | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "scout", description: "Find", prompt: "Find the parser" }),
			),
			(context) => {
				child = context;
				return fauxAssistantMessage("The parser is in src/parser.ts.");
			},
			fauxAssistantMessage("It is in src/parser.ts."),
		]);

		await harness.session.prompt("Where is the parser? Never edit the tests.");

		const request = child as TranscriptContext;
		expect(systemPrompt(request)).toContain(`You are scout.\n\nWorking directory: ${harness.tempDir}`);
		expect(toolNames(request)).toEqual(["grep", "read"]);
		expect(lastMessageText(request)).toContain("Find the parser");
		// The developer's constraint reaches the child as harness state, not as the brief's words.
		expect(lastMessageText(request)).toContain("Never edit the tests.");
		const result = getToolResult(harness, "agent");
		expect(result.isError).toBe(false);
		expect(JSON.stringify(result.content)).toContain("The parser is in src/parser.ts.");
		expect(result.usage?.totalTokens).toBeGreaterThan(0);
	});

	it("lets a brief authorize nothing and asks the parent's UI, naming the agent", async () => {
		const harness = await setup({ worker: definition("worker", "Bash", "You are worker.") });
		const titles: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				confirm: async (title) => {
					titles.push(title);
					return false;
				},
			}),
			mode: "rpc",
		});
		let blocked = "";
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", {
					subagent_type: "worker",
					description: "Clean",
					prompt: "Delete dist and push the branch.",
				}),
			),
			fauxAssistantMessage(fauxToolCall("bash", { command: "rm -rf dist" })),
			(context) => {
				blocked = lastMessageText(context);
				return fauxAssistantMessage("I was not allowed to delete dist.");
			},
			fauxAssistantMessage("The worker could not delete dist."),
		]);

		await harness.session.prompt("Clean up the build output");

		expect(titles).toHaveLength(1);
		expect(titles[0]).toMatch(/^\[worker\] /);
		expect(blocked).toContain("the developer declined this destructive operation");
	});

	it("gates the parent's completion when the subagent wrote without a check", async () => {
		const harness = await setup({ writer: definition("writer", "Write", "You are writer.") });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "writer", description: "Fix", prompt: "Fix src/a.ts" }),
			),
			fauxAssistantMessage(fauxToolCall("write", { path: "src/a.ts", content: "export const a = 1;\n" })),
			fauxAssistantMessage("Fixed src/a.ts."),
			fauxAssistantMessage("Done, the bug is fixed."),
			fauxAssistantMessage("I have not run a check."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(getUserTexts(harness).some((text) => text.includes("[harness:evidence] Completion check"))).toBe(true);
		expect(harness.session.harnessCore.core.engine.pendingChanges()).toEqual(["src/a.ts"]);
	});

	it("stops delegating at the depth limit", async () => {
		const harness = await setup({
			orchestrator: definition("orchestrator", "Agent, Read", "You route work."),
			specialist: definition("specialist", "Agent, Read", "You do the work."),
		});
		await harness.session.bindExtensions({});
		const tools: string[][] = [];
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "orchestrator", description: "Route", prompt: "Route it" }),
			),
			(context) => {
				tools.push(toolNames(context));
				return fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "specialist", description: "Work", prompt: "Do it" }),
				);
			},
			(context) => {
				tools.push(toolNames(context));
				return fauxAssistantMessage("Specialist done.");
			},
			fauxAssistantMessage("Orchestrator done."),
			fauxAssistantMessage("All done."),
		]);

		await harness.session.prompt("Route the work");

		expect(tools).toEqual([["agent", "read"], ["read"]]);
		expect(JSON.stringify(getToolResult(harness, "agent").content)).toContain("Orchestrator done.");
	});

	it.each([
		[false, 'Unknown subagent_type "project-agent". Available agents: orchestrator.'],
		[true, "Project agent done."],
	])("applies the project's trust (%s) to the agents a subagent can use", async (trusted, expected) => {
		const harness = await setup({ orchestrator: definition("orchestrator", "Agent, Read", "You route work.") });
		harness.settingsManager.setProjectTrusted(trusted);
		const projectAgents = join(harness.tempDir, ".relay", "agents");
		mkdirSync(projectAgents, { recursive: true });
		writeFileSync(join(projectAgents, "project-agent.md"), definition("project-agent", "Read", "You are project's."));
		await harness.session.bindExtensions({});
		let nestedResult = "";
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "orchestrator", description: "Route", prompt: "Route it" }),
			),
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "project-agent", description: "Work", prompt: "Do it" }),
			),
			...(trusted ? [fauxAssistantMessage("Project agent done.")] : []),
			(context) => {
				nestedResult = lastMessageText(context);
				return fauxAssistantMessage("Orchestrator done.");
			},
			fauxAssistantMessage("All done."),
		]);

		await harness.session.prompt("Route the work");

		expect(nestedResult).toContain(expected);
	});

	it("lets subagents delegate when they hold every slot, and never runs more than the limit", async () => {
		const harness = await setup(
			{
				orchestrator: definition("orchestrator", "Agent, Read", "You route work."),
				specialist: definition("specialist", "Read", "You do the work."),
			},
			{ subagents: { maxConcurrency: 2 } },
		);
		await harness.session.bindExtensions({});
		let running = 0;
		let mostRunning = 0;
		let specialists = 0;
		const delegateTwice = (name: string) =>
			fauxAssistantMessage([
				fauxToolCall("agent", { subagent_type: name, description: "One", prompt: "Do one" }),
				fauxToolCall("agent", { subagent_type: name, description: "Two", prompt: "Do two" }),
			]);
		// Two orchestrators take both slots, then each delegates to two specialists.
		const respond = async (context: TranscriptContext) => {
			const prompt = systemPrompt(context);
			const answered = context.messages.some((message) => message.role === "toolResult");
			const isSubagent = prompt.includes("You route work.") || prompt.includes("You do the work.");
			if (isSubagent) mostRunning = Math.max(mostRunning, ++running);
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (isSubagent) running--;
			if (prompt.includes("You do the work.")) {
				specialists++;
				return fauxAssistantMessage("Specialist done.");
			}
			if (answered) return fauxAssistantMessage("Done.");
			return delegateTwice(prompt.includes("You route work.") ? "specialist" : "orchestrator");
		};
		harness.setResponses(Array.from({ length: 10 }, () => respond));

		await harness.session.prompt("Route the work");

		expect(specialists).toBe(4);
		expect(mostRunning).toBe(2);
		expect(harness.getPendingResponseCount()).toBe(0);
	}, 10_000);

	it("reports a subagent aborted while it waits for a slot, without running it", async () => {
		const harness = await setup(
			{ scout: definition("scout", "Read", "You are scout.") },
			{ subagents: { maxConcurrency: 1 } },
		);
		await harness.session.bindExtensions({});
		let started = 0;
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("agent", { subagent_type: "scout", description: "One", prompt: "Do one" }),
				fauxToolCall("agent", { subagent_type: "scout", description: "Two", prompt: "Do two" }),
			]),
			() => {
				started++;
				void harness.session.abort();
				return fauxAssistantMessage("Too late.");
			},
		]);

		await harness.session.prompt("Find it");

		expect(started).toBe(1);
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(2);
		expect(results[1].isError).toBe(true);
		expect(results[1].details).toMatchObject({ agent: "scout", status: "aborted", toolCalls: 0 });
	});

	it("runs a subagent with the default time limit when the setting is not a number", async () => {
		const harness = await setup(
			{ scout: definition("scout", "Read", "You are scout.") },
			{ subagents: { timeoutMs: "20 minutes" } },
		);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "scout", description: "Find", prompt: "Find it" }),
			),
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return fauxAssistantMessage("Found.");
			},
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Find it");

		expect(getToolResult(harness, "agent").details).toMatchObject({ status: "completed" });
	});

	it("names the available agents when the type is unknown", async () => {
		const harness = await setup({ scout: definition("scout", "Read", "You are scout.") });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("agent", { subagent_type: "nope", description: "Find", prompt: "Find it" })),
			fauxAssistantMessage("No such agent."),
		]);

		await harness.session.prompt("Find it");

		const result = getToolResult(harness, "agent");
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("Available agents: scout.");
	});

	it("declares the tool only when agent definitions exist", async () => {
		const empty = await setup({});
		await empty.session.bindExtensions({});
		expect(empty.session.getActiveToolNames()).not.toContain("agent");
		const harness = await setup({ scout: definition("scout", "Read", "You are scout.") });
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).toContain("agent");
	});

	it("gives a delegating subagent the route_agent tool when an installed catalog ships routing data", async () => {
		const harness = await setup({});
		const route = JSON.parse(readFileSync(ROUTE_FILE, "utf8")) as { agents: Array<{ name: string }> };
		const catalog = join(agentHome, "agent-catalogs", "mini");
		const orchestrator = join(catalog, "00_orchestration", "_agents", "orch");
		mkdirSync(join(catalog, ".claude-plugin"), { recursive: true });
		mkdirSync(join(orchestrator, "agents"), { recursive: true });
		mkdirSync(join(orchestrator, "scripts"), { recursive: true });
		writeFileSync(
			join(catalog, ".claude-plugin", "marketplace.json"),
			JSON.stringify({ plugins: [{ name: "orch", source: "./00_orchestration/_agents/orch" }] }),
		);
		writeFileSync(join(orchestrator, "agents", "orch.md"), definition("orch", "Agent, Read", "You route work."));
		writeFileSync(join(orchestrator, "scripts", "catalog.json"), JSON.stringify({ agents: route.agents }));
		writeFileSync(join(orchestrator, "scripts", "vocab_pt.json"), JSON.stringify({ words: {}, phrases: {} }));
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining(["agent", "route_agent"]));
		let tools: string[] = [];
		let routed = "";
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "orch", description: "Route", prompt: "Route it" }),
			),
			(context) => {
				tools = toolNames(context);
				return fauxAssistantMessage(fauxToolCall("route_agent", { request: "what changed in Go 1.24" }));
			},
			(context) => {
				routed = lastMessageText(context);
				return fauxAssistantMessage("go-expert covers it.");
			},
			fauxAssistantMessage("Routed."),
		]);

		await harness.session.prompt("Which agent covers Go releases?");

		expect(tools).toEqual(["agent", "read", "route_agent"]);
		const result = JSON.parse(routed.slice(0, routed.lastIndexOf("}") + 1)) as {
			clear_specialist: boolean;
			candidates: Array<{ name: string }>;
		};
		expect(result.clear_specialist).toBe(true);
		expect(result.candidates[0].name).toBe("go-expert");
	});
});

describe("subagent limits", () => {
	it.each([
		["text", "400k"],
		["null", null],
		["not a number", Number.NaN],
		["infinite", Number.POSITIVE_INFINITY],
		["missing", undefined],
	])("counts a limit that is %s as the default", (_case, value) => {
		const invalid = value as number;
		expect(
			subagentLimits({ maxDepth: invalid, maxConcurrency: invalid, maxTokens: invalid, timeoutMs: invalid }),
		).toEqual(DEFAULT_SUBAGENT_LIMITS);
	});

	it("keeps the numbers that are set, and the defaults of the others", () => {
		expect(subagentLimits({ maxTokens: 1000, timeoutMs: 0 })).toEqual({
			...DEFAULT_SUBAGENT_LIMITS,
			maxTokens: 1000,
			timeoutMs: 0,
		});
		expect(subagentLimits(undefined)).toEqual(DEFAULT_SUBAGENT_LIMITS);
	});

	it("gives the defaults when the subagents setting is null", () => {
		expect(subagentLimits(null)).toEqual(DEFAULT_SUBAGENT_LIMITS);
	});
});

describe("subagent slots", () => {
	it.each([
		["not a number", Number.NaN, 4],
		["text", "four" as unknown as number, 4],
		["infinite", Number.POSITIVE_INFINITY, 4],
		["a fraction", 2.9, 2],
		["zero", 0, 1],
		["negative", -3, 1],
	])("hands out slots when the limit is %s", async (_case, max, expected) => {
		const limiter = new Limiter(() => subagentLimits({ maxConcurrency: max }).maxConcurrency);
		let granted = 0;
		for (let request = 0; request < 6; request++) void limiter.acquire().then(() => granted++);
		await new Promise((resolve) => setImmediate(resolve));
		expect(granted).toBe(expected);
	});

	it("stops waiting for a slot when the signal aborts, and leaves the slot to the next waiter", async () => {
		const limiter = new Limiter(() => 1);
		expect(await limiter.acquire()).toBe(true);
		const controller = new AbortController();
		const aborted = limiter.acquire(controller.signal);
		const next = limiter.acquire();

		controller.abort();
		expect(await aborted).toBe(false);
		expect(await limiter.acquire(controller.signal)).toBe(false);

		limiter.release();
		expect(await next).toBe(true);
	});

	it("ends the parent's wait to take its slot back when the signal aborts, and leaves it without one", async () => {
		const limiter = new Limiter(() => 1);
		await limiter.acquire();
		const parent = new SubagentSlot(limiter);
		const controller = new AbortController();
		// Another subagent takes the slot during the delegation and keeps it.
		const delegation = parent.lendDuring(async () => {
			await limiter.acquire();
		}, controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 0));

		controller.abort();
		await delegation;
		parent.release();

		const next = limiter.acquire();
		expect(await Promise.race([next, Promise.resolve("waiting")])).toBe("waiting");
		limiter.release();
		expect(await next).toBe(true);
	}, 10_000);
});
