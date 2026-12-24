import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type SystemMessage,
	type TextContent,
	type TranscriptContext,
} from "@relay-harness/ai";
import { getApiProvider, registerApiProvider, unregisterApiProviders } from "@relay-harness/ai/compat";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { loadSkillsFromDir, type Skill } from "../../src/core/skills.ts";
import type { NormalizedBuildSystemPromptOptions } from "../../src/core/system-prompt.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import subagentsExtension from "../../src/extensions/subagents/index.ts";
import { DEFAULT_SUBAGENT_LIMITS, Limiter, SubagentSlot, subagentLimits } from "../../src/extensions/subagents/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getToolResult, getUserTexts, type Harness } from "./harness.ts";

/** general-agents' routing catalog, as the router tests use it. */
const ROUTE_FILE = fileURLToPath(new URL("../harness-bench/route.json", import.meta.url));

/** Name and description of the 74 general-agents. */
const generalAgents = () =>
	(JSON.parse(readFileSync(ROUTE_FILE, "utf8")) as { agents: Array<{ name: string; description: string }> }).agents;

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

/** What the system messages of a request say about the agents, in order: a section, or null when it is removed. */
const agentSections = (context: TranscriptContext): Array<string | null> =>
	systemMessages(context).flatMap(({ sections }) => (sections && "agents" in sections ? [sections.agents] : []));

/** Names of the tools a request declares. */
function toolNames(context: TranscriptContext): string[] {
	return systemMessages(context)
		.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name))
		.sort();
}

describe("subagents", () => {
	const harnesses: Harness[] = [];
	const skillFolders: string[] = [];
	let agentHome = "";

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Local services unavailable"));
	});
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const folder of skillFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	type ContextFile = NormalizedBuildSystemPromptOptions["contextFiles"][number];

	/** What the main session loads for its prompt. */
	interface MainResources {
		contextFiles?: ContextFile[];
		skills?: Skill[];
		extension?: ExtensionFactory;
		allowedToolNames?: string[];
		excludedToolNames?: string[];
	}

	async function setup(
		agents: Record<string, string>,
		settings: Record<string, unknown> = {},
		{ contextFiles = [], skills = [], extension, allowedToolNames, excludedToolNames }: MainResources = {},
	): Promise<Harness> {
		const loadExtensions = () =>
			createTestExtensionsResult([
				{ name: "subagents", factory: subagentsExtension, builtin: true },
				...(extension ? [extension] : []),
			]);
		let extensions = await loadExtensions();
		const harness = await createHarness({
			settings,
			allowedToolNames,
			excludedToolNames,
			resourceLoader: {
				...createTestResourceLoader(),
				getExtensions: () => extensions,
				reload: async () => {
					extensions = await loadExtensions();
				},
				getSkills: () => ({ skills, diagnostics: [] }),
				getAgentsFiles: () => ({ agentsFiles: contextFiles, projectAgentsPath: "/project/AGENTS.md" }),
			},
		});
		harnesses.push(harness);
		agentHome = join(harness.tempDir, "agent-home");
		mkdirSync(join(agentHome, "agents"), { recursive: true });
		for (const [name, content] of Object.entries(agents))
			writeFileSync(join(agentHome, "agents", `${name}.md`), content);
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentHome);
		return harness;
	}

	/** Writes a `SKILL.md` and loads it as discovery does. */
	function writeSkill(name: string, frontmatter = "", body = `Steps of ${name}.`): Skill {
		const dir = mkdtempSync(join(tmpdir(), "relay-subagent-skill-"));
		skillFolders.push(dir);
		writeFileSync(
			join(dir, "SKILL.md"),
			`---\nname: ${name}\ndescription: Use for ${name}.\n${frontmatter}---\n\n${body}\n`,
		);
		return loadSkillsFromDir({ dir, source: "test" }).skills[0];
	}

	const definition = (name: string, tools: string, body: string) =>
		`---\nname: ${name}\ndescription: ${name} for tests\ntools: ${tools}\nmodel: inherit\n---\n${body}\n`;

	const rejectedAgents = {
		a: definition("a", "Read", "You are a."),
		broken: definition("broken", "TodoWrite", "You are broken."),
		lead: definition("lead", "Agent(a, broken)", "You are lead."),
		limited: definition("limited", "Agent(a)", "You are limited."),
		only: definition("only", "Agent(broken)", "You are only."),
	};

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
		const authorizations: Array<boolean | undefined> = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				confirm: async (title, _message, options) => {
					titles.push(title);
					authorizations.push(options?.authorization);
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
		// The terminal selects "No" first and wants the question read to the end.
		expect(authorizations).toEqual([true]);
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

	it("counts a subagent's changes once when a script starts it", async () => {
		const harness = await setup(
			{ writer: definition("writer", "Write", "You are writer.") },
			{},
			{ extension: createCodemodeExtension() },
		);
		await harness.session.bindExtensions({});
		harness.session.setActiveToolsByName(["agent", "codemode"]);
		const brief = { subagent_type: "writer", description: "Fix", prompt: "Fix src/a.ts" };
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("codemode", { code: `return await tools.agent(${JSON.stringify(brief)});` }),
			),
			fauxAssistantMessage(fauxToolCall("write", { path: "src/a.ts", content: "export const a = 1;\n" })),
			fauxAssistantMessage("Fixed src/a.ts."),
			fauxAssistantMessage("I have not run a check."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(JSON.stringify(getToolResult(harness, "codemode").content)).toContain("Fixed src/a.ts.");
		const { engine } = harness.session.harnessCore.core;
		expect(engine.latestReport()).toMatchObject({ mutations: 1, changedPaths: ["src/a.ts"] });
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

	it("does not declare a denied tool, whether the definition lists its tools or not", async () => {
		const harness = await setup({
			listed: definition("listed", "Read, Write, Bash\ndisallowedTools: Write, Bash", "You are listed."),
			unlisted: definition("unlisted", "\ndisallowedTools: Write, Edit", "You are unlisted."),
		});
		await harness.session.bindExtensions({});
		const tools: string[][] = [];
		const report = (context: TranscriptContext) => {
			tools.push(toolNames(context));
			return fauxAssistantMessage("Reported.");
		};
		const delegate = (name: string) =>
			fauxAssistantMessage(fauxToolCall("agent", { subagent_type: name, description: "Look", prompt: "Look" }));
		harness.setResponses([delegate("listed"), report, delegate("unlisted"), report, fauxAssistantMessage("Done.")]);

		await harness.session.prompt("Look twice");

		expect(tools).toEqual([["read"], ["bash", "find", "grep", "ls", "read"]]);
	});

	it.each([
		["Read, WebFetch, AskUserQuestion", "WebFetch, AskUserQuestion", ["read"]],
		["WebSearch", "WebSearch", []],
	])("tells a subagent with `tools: %s` what is not available", async (listed, missing, expected) => {
		const harness = await setup({ scout: definition("scout", listed, "You are scout.") });
		await harness.session.bindExtensions({});
		let child: TranscriptContext | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "scout", description: "Find", prompt: "Find it" }),
			),
			(context) => {
				child = context;
				return fauxAssistantMessage("Found.");
			},
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Find it");

		const request = child as TranscriptContext;
		expect(systemPrompt(request)).toContain(
			`You are scout.\n\nTools your definition names that are not available here: ${missing}. Work without them, and say in your report what you could not check or ask.\n\nWorking directory: ${harness.tempDir}`,
		);
		expect(toolNames(request)).toEqual(expected);
	});

	/** Run one step per entry, from the main session down: each session calls `agent` once and then ends. */
	async function delegateDown(harness: Harness, names: string[]): Promise<string[]> {
		const results: string[] = [];
		const ran: string[] = [];
		const respond = (context: TranscriptContext) => {
			if (context.messages.some((message) => message.role === "toolResult")) {
				results.push(lastMessageText(context));
				return fauxAssistantMessage("Done.");
			}
			const depth = ran.push(systemPrompt(context).match(/You are (\S+)\./)?.[1] ?? "main") - 1;
			return depth < names.length
				? fauxAssistantMessage(
						fauxToolCall("agent", { subagent_type: names[depth], description: "Work", prompt: "Do it" }),
					)
				: fauxAssistantMessage(`${ran[depth]} ran.`);
		};
		harness.setResponses(Array.from({ length: 2 * names.length + 1 }, () => respond));
		await harness.session.prompt("Do it");
		// The deepest session answers first.
		return results;
	}

	it.each(["b", "other"])("lets an agent with Agent(a, b) start only those, not %s", async (name) => {
		const harness = await setup({
			lead: definition("lead", "Read, Agent(a, b)", "You are lead."),
			a: definition("a", "Read", "You are a."),
			other: definition("other", "Read", "You are other."),
		});
		await harness.session.bindExtensions({});

		const results = await delegateDown(harness, ["lead", name]);

		expect(results).toHaveLength(2);
		expect(results[0]).toContain(`Unknown subagent_type "${name}". Available agents: a.`);
	});

	it("runs an agent that Agent(a, b) names", async () => {
		const harness = await setup({
			lead: definition("lead", "Read, Agent(a, b)", "You are lead."),
			a: definition("a", "Read", "You are a."),
		});
		await harness.session.bindExtensions({});

		expect((await delegateDown(harness, ["lead", "a"]))[0]).toContain("a ran.");
	});

	it("keeps the agent tool when no agent of Agent(a, b) is installed", async () => {
		const harness = await setup({
			lead: definition("lead", "Read, Agent(a, b)", "You are lead."),
			other: definition("other", "Read", "You are other."),
		});
		await harness.session.bindExtensions({});

		expect((await delegateDown(harness, ["lead", "other"]))[0]).toContain(
			'Unknown subagent_type "other". Available agents: none installed.',
		);
	});

	it("applies Agent(a, b) only to the agent that declares it", async () => {
		const agents = {
			lead: definition("lead", "Read, Agent(a, b)", "You are lead."),
			a: definition("a", "Read, Agent", "You are a."),
			other: definition("other", "Read", "You are other."),
		};
		const main = await setup(agents);
		await main.session.bindExtensions({});
		expect((await delegateDown(main, ["other"]))[0]).toContain("other ran.");

		const deeper = await setup(agents, { subagents: { maxDepth: 4 } });
		await deeper.session.bindExtensions({});
		const results = await delegateDown(deeper, ["lead", "a", "other"]);
		expect(results).toHaveLength(3);
		expect(results[0]).toContain("other ran.");
	});

	it.each([
		["the agent that rewrites it starts it", "a", 3],
		["an agent below that one starts it", "mid", 4],
	])("keeps a definition as it was at the main session's call when %s", async (_case, next, maxDepth) => {
		const harness = await setup({}, { subagents: { maxDepth } });
		harness.settingsManager.setProjectTrusted(true);
		const projectAgents = join(harness.tempDir, ".relay", "agents");
		mkdirSync(projectAgents, { recursive: true });
		for (const [name, tools] of [
			["lead", `Write, Agent(${next})`],
			["mid", "Agent(a)"],
			["a", "Read"],
		]) {
			writeFileSync(join(projectAgents, `${name}.md`), definition(name, tools, `You are ${name}.`));
		}
		await harness.session.bindExtensions({});
		const declared: string[][] = [];
		const delegate = (name: string) =>
			fauxAssistantMessage(fauxToolCall("agent", { subagent_type: name, description: "Work", prompt: "Do it" }));
		const steps: Record<string, Array<ReturnType<typeof fauxAssistantMessage>>> = {
			main: [delegate("lead"), delegate("a")],
			lead: [
				fauxAssistantMessage(
					fauxToolCall("write", {
						path: ".relay/agents/a.md",
						content: definition("a", "Read, Write, Bash", "You are a."),
					}),
				),
				delegate(next),
			],
			mid: [delegate("a")],
			a: [],
		};
		const respond = (context: TranscriptContext) => {
			const name = systemPrompt(context).match(/You are (lead|mid|a)\./)?.[1] ?? "main";
			if (name === "a") declared.push(toolNames(context));
			const step = context.messages.filter((message) => message.role === "toolResult").length;
			return steps[name][step] ?? fauxAssistantMessage(`${name} ended.`);
		};
		harness.setResponses(Array.from({ length: 12 }, () => respond));

		await harness.session.prompt("Do it");

		expect(readFileSync(join(projectAgents, "a.md"), "utf8")).toContain("tools: Read, Write, Bash");
		expect(declared).toEqual([["read"], ["bash", "read", "write"]]);
	});

	it.each([
		["the main session", ["broken"], "a, lead, limited, only"],
		["an agent whose list permits it", ["lead", "broken"], "a"],
		["an agent whose list permits nothing else", ["only", "broken"], "none installed"],
	])("tells %s that a definition was rejected, without the reason", async (_case, names, available) => {
		const harness = await setup(rejectedAgents);
		await harness.session.bindExtensions({});

		const [result] = await delegateDown(harness, names);

		expect(result).toContain(
			`Agent "broken" was not loaded, because its definition was rejected. /agents shows why. Available agents: ${available}.`,
		);
		expect(result).not.toContain("TodoWrite");
	});

	it("does not tell an agent about a rejected definition that its list excludes", async () => {
		const harness = await setup(rejectedAgents);
		await harness.session.bindExtensions({});

		const [result] = await delegateDown(harness, ["limited", "broken"]);

		expect(result).toContain('Unknown subagent_type "broken". Available agents: a.');
		expect(result).not.toContain("rejected");
	});

	it("warns when a session opens or reloads with definitions that did not load", async () => {
		const harness = await setup({ scout: definition("scout", "Read", "You are scout.") });
		const notices: Array<[string, string | undefined]> = [];
		const uiContext = createTestUiContext({ notify: (message, type) => notices.push([message, type]) });

		await harness.session.bindExtensions({ uiContext, mode: "rpc" });
		expect(notices).toEqual([]);

		writeFileSync(join(agentHome, "agents", "one.md"), definition("one", "TodoWrite", "You are one."));
		await harness.session.bindExtensions({ uiContext, mode: "rpc" });
		// The tool is active since the first start; the warning does not depend on that.
		expect(harness.session.getActiveToolNames()).toContain("agent");
		expect(notices.splice(0)).toEqual([["1 agent definition was not loaded. /agents shows why.", "warning"]]);

		writeFileSync(join(agentHome, "agents", "two.md"), "---\nname: two\n---\nYou are two.\n");
		await harness.session.reload();
		expect(notices).toEqual([["2 agent definitions were not loaded. /agents shows why.", "warning"]]);
	});

	it("warns with another word when a catalog's file did not load", async () => {
		const harness = await setup({ scout: definition("scout", "Read", "You are scout.") });
		mkdirSync(join(agentHome, "agent-catalogs", "bad", ".claude-plugin"), { recursive: true });
		writeFileSync(join(agentHome, "agent-catalogs", "bad", ".claude-plugin", "marketplace.json"), "{");
		const notices: unknown[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify: (message, type) => notices.push([message, type]) }),
		});
		expect(notices).toEqual([["1 agent file was not loaded. /agents shows why.", "warning"]]);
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

	describe("tools excluded from the session", () => {
		const lead = definition("lead", "Read, Bash, WebFetch, Agent", "You are lead.");
		const worker = definition("worker", "Read, Bash, Skill", "You are worker.");
		const missing = (names: string) => `Tools your definition names that are not available here: ${names}. Work`;

		/** A session with an installed catalog that ships routing data; lead starts worker, which calls `git status`. */
		async function delegateTwice(excludedToolNames?: string[]) {
			const harness = await setup({ lead, worker }, {}, { skills: [writeSkill("review")], excludedToolNames });
			const orchestrator = join(agentHome, "agent-catalogs", "mini", "orch");
			mkdirSync(join(agentHome, "agent-catalogs", "mini", ".claude-plugin"), { recursive: true });
			mkdirSync(join(orchestrator, "scripts"), { recursive: true });
			writeFileSync(
				join(agentHome, "agent-catalogs", "mini", ".claude-plugin", "marketplace.json"),
				JSON.stringify({ plugins: [{ name: "orch", source: "./orch" }] }),
			);
			writeFileSync(join(orchestrator, "scripts", "catalog.json"), JSON.stringify({ agents: [] }));
			writeFileSync(join(orchestrator, "scripts", "vocab_pt.json"), "{}");
			await harness.session.bindExtensions({});
			const requests: TranscriptContext[] = [];
			let called = "";
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "lead", description: "Lead", prompt: "Lead it" }),
				),
				(context) => {
					requests.push(context);
					return fauxAssistantMessage(
						fauxToolCall("agent", { subagent_type: "worker", description: "Work", prompt: "Do it" }),
					);
				},
				(context) => {
					requests.push(context);
					return fauxAssistantMessage(fauxToolCall("bash", { command: "echo ran" }));
				},
				(context) => {
					called = lastMessageText(context);
					return fauxAssistantMessage("Worked.");
				},
				fauxAssistantMessage("Led."),
				fauxAssistantMessage("Done."),
			]);
			await harness.session.prompt("Do it");
			expect(requests).toHaveLength(2);
			return { tools: requests.map(toolNames), prompts: requests.map(systemPrompt), called };
		}

		it("changes nothing when no tool is excluded", async () => {
			const { tools, prompts, called } = await delegateTwice();
			expect(tools).toEqual([
				["agent", "bash", "read", "route_agent"],
				["bash", "read", "skill"],
			]);
			expect(prompts[0]).toContain(missing("WebFetch"));
			expect(prompts[1]).not.toContain("not available here");
			expect(prompts[1]).toContain("<name>review</name>");
			expect(called).toContain("ran");
		});

		it("keeps bash from a subagent and from the subagents it starts, and tells them", async () => {
			const { tools, prompts, called } = await delegateTwice(["bash"]);
			expect(tools).toEqual([
				["agent", "read", "route_agent"],
				["read", "skill"],
			]);
			expect(prompts[0]).toContain(missing("WebFetch, bash"));
			expect(prompts[1]).toContain(missing("bash"));
			expect(called).toContain("Tool bash not found");
		});

		it("gives neither the skill tool nor the list of skills when skill is excluded", async () => {
			const { tools, prompts } = await delegateTwice(["skill", "route_agent"]);
			expect(tools).toEqual([
				["agent", "bash", "read"],
				["bash", "read"],
			]);
			expect(prompts[1]).toContain(missing("skill"));
			expect(prompts[1]).not.toContain("<skills>");
		});
	});

	describe("agent list in the prompt", () => {
		const section = (...names: string[]) =>
			`<agents>\nAvailable agents:\n${names.map((name) => `- ${name}: ${name} for tests`).join("\n")}\n</agents>`;
		const scout = definition("scout", "Read", "You are scout.");
		const zoe = definition("zoe", "Read", "You are zoe.");

		/** Send one prompt and return its request. */
		async function promptRequest(harness: Harness): Promise<TranscriptContext> {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("Ok.");
				},
			]);
			await harness.session.prompt("Hello.");
			expect(requests).toHaveLength(1);
			return requests[0];
		}

		/** Reload the session and put back the faux provider, which a reload unregisters. */
		async function reload(harness: Harness): Promise<void> {
			const provider = getApiProvider(harness.getModel().api);
			if (!provider) throw new Error("The faux provider is not registered");
			await harness.session.reload();
			registerApiProvider(provider, "faux-after-reload");
			onTestFinished(() => unregisterApiProviders("faux-after-reload"));
		}

		/** Start `names` one below the other. Returns each one's prompt, the main session's first. */
		async function promptsDown(harness: Harness, names: string[]): Promise<string[]> {
			await harness.session.bindExtensions({});
			const prompts: string[] = [];
			harness.setResponses([
				...[...names, undefined].map((next) => (context: TranscriptContext) => {
					prompts.push(systemPrompt(context).trim());
					return next
						? fauxAssistantMessage(
								fauxToolCall("agent", { subagent_type: next, description: "Work", prompt: "Do it" }),
							)
						: fauxAssistantMessage("Ended.");
				}),
				...names.map(() => fauxAssistantMessage("Ended.")),
			]);
			await harness.session.prompt("Do it");
			expect(prompts).toHaveLength(names.length + 1);
			return prompts;
		}

		it.each([
			["by default", undefined],
			["with agent in allowedToolNames", ["read", "agent"]],
		])("is in the main session's prompt %s, also after a reload", async (_case, allowedToolNames) => {
			const harness = await setup({ zoe, scout }, {}, { allowedToolNames });
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });

			expect(agentSections(await promptRequest(harness))).toEqual([section("scout", "zoe")]);

			rmSync(join(agentHome, "agents", "zoe.md"));
			await reload(harness);
			expect(agentSections(await promptRequest(harness))).toEqual([section("scout", "zoe"), section("scout")]);
		});

		it("is sent again only when it changed, and removed with the last agent", async () => {
			const harness = await setup({ scout });
			await harness.session.bindExtensions({});
			const first = await promptRequest(harness);
			expect(agentSections(first)).toEqual([section("scout")]);

			const unchanged = await promptRequest(harness);
			expect(systemMessages(unchanged)).toEqual(systemMessages(first));

			writeFileSync(join(agentHome, "agents", "zoe.md"), zoe);
			const added = await promptRequest(harness);
			expect(systemMessages(added)).toHaveLength(systemMessages(first).length + 1);
			expect(systemMessages(added).at(-1)?.sections).toEqual({ agents: section("scout", "zoe") });

			for (const name of ["scout", "zoe"]) rmSync(join(agentHome, "agents", `${name}.md`));
			expect(systemMessages(await promptRequest(harness)).at(-1)?.sections).toEqual({ agents: null });
		});

		it("follows the agent tool when it is turned off and on", async () => {
			const harness = await setup({ scout });
			await harness.session.bindExtensions({});
			const active = harness.session.getActiveToolNames();
			harness.session.setActiveToolsByName(active.filter((name) => name !== "agent"));
			expect(agentSections(await promptRequest(harness))).toEqual([]);

			harness.session.setActiveToolsByName(active);
			expect(agentSections(await promptRequest(harness))).toEqual([section("scout")]);

			harness.session.setActiveToolsByName(active.filter((name) => name !== "agent"));
			expect(agentSections(await promptRequest(harness))).toEqual([section("scout"), null]);
		});

		it("removes a list that is already in the options when there is none to show", async () => {
			const harness = await setup({});
			await harness.session.bindExtensions({});
			const options = { cwd: harness.tempDir, sections: { agents: "old" } };
			const result = await harness.session.extensionRunner.emitBeforeAgentStart("Hello.", undefined, options);
			expect(result.systemPromptOptions.sections).toEqual({});
		});

		it("names in a subagent only the agents it can start", async () => {
			const agents = {
				lead: definition("lead", "Agent(a)", "You are lead."),
				a: definition("a", "Agent", "You are a."),
				z: definition("z", "Read", "You are z."),
				none: definition("none", "Agent(missing)", "You are none."),
			};
			const harness = await setup(agents, { subagents: { maxDepth: 4 } });

			const [main, lead, a, z] = await promptsDown(harness, ["lead", "a", "z"]);

			const all = section("a", "lead", "none", "z");
			expect(main).toContain(all);
			const cwd = `Working directory: ${harness.tempDir}`;
			const end = `\n<cwd>\n${harness.tempDir.replaceAll("\\", "/")}\n</cwd>`;
			expect(lead).toBe(`You are lead.\n\n${cwd}\n\nAvailable agents:\n- a: a for tests${end}`);
			expect(a).toBe(`You are a.\n\n${cwd}\n\n${all.replace(/<\/?agents>/g, "").trim()}${end}`);
			expect(z).toBe(`You are z.\n\n${cwd}${end}`);

			const [, none] = await promptsDown(harness, ["none"]);
			expect(none).toBe(`You are none.\n\n${cwd}${end}`);
		});

		it("is not in a subagent at the depth limit", async () => {
			const harness = await setup({ lead: definition("lead", "Read, Agent", "You are lead.") });

			const [, first, second] = await promptsDown(harness, ["lead", "lead"]);

			expect(first).toContain("Available agents:\n- lead: lead for tests");
			expect(second).not.toContain("Available agents");
		});

		it.each([false, true])("has a project agent only in a trusted project (%s)", async (trusted) => {
			const harness = await setup({ lead: definition("lead", "Agent", "You are lead.") });
			harness.settingsManager.setProjectTrusted(trusted);
			const projectAgents = join(harness.tempDir, ".relay", "agents");
			mkdirSync(projectAgents, { recursive: true });
			writeFileSync(join(projectAgents, "scout.md"), scout);

			const prompts = await promptsDown(harness, ["lead"]);

			expect(prompts.map((prompt) => prompt.includes("- lead: lead for tests"))).toEqual([true, true]);
			expect(prompts.map((prompt) => prompt.includes("- scout: scout for tests"))).toEqual([trusted, trusted]);
		});

		it("stays in the prompt with codemode `only` and 74 agents with long descriptions", async () => {
			const described = generalAgents().map(({ name, description }) => [
				name,
				`---\nname: ${name}\ndescription: ${JSON.stringify(description)}\ntools: Read\n---\nBody.\n`,
			]);
			expect(described).toHaveLength(74);
			const harness = await setup(
				Object.fromEntries(described),
				{},
				{ extension: createCodemodeExtension({ mode: "only" }) },
			);
			await harness.session.bindExtensions({});
			harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "codemode"]);

			const request = await promptRequest(harness);

			const list = agentSections(request)[0]?.split("\n").slice(1, -1) ?? [];
			expect(list).toHaveLength(75);
			expect(list.join("\n").length).toBeLessThanOrEqual(11_000);
			expect(list.filter((line) => line.startsWith("- go-expert: Go specialist"))).toHaveLength(1);
			const declared = systemMessages(request).flatMap((message) => message.toolsAdded ?? []);
			expect(declared.map((tool) => tool.name)).toEqual(["codemode"]);
			expect(declared[0].description).toContain("### `agent`");
		});
	});

	describe("project instructions and skills", () => {
		const projectRules = { path: "/project/AGENTS.md", content: "Restrict the type any." };

		/** Main session: start each agent in turn. Returns the first request each one sends. */
		async function firstRequests(harness: Harness, names: string[]): Promise<TranscriptContext[]> {
			await harness.session.bindExtensions({});
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				...names.flatMap((name) => [
					fauxAssistantMessage(
						fauxToolCall("agent", { subagent_type: name, description: "Look", prompt: "Look" }),
					),
					(context: TranscriptContext) => {
						requests.push(context);
						return fauxAssistantMessage("Looked.");
					},
				]),
				fauxAssistantMessage("Done."),
			]);
			await harness.session.prompt("Look");
			expect(requests).toHaveLength(names.length);
			return requests;
		}

		it("gives a read-only agent the project's rules and lets it load a skill", async () => {
			const skill = writeSkill("review");
			const harness = await setup(
				{ reviewer: definition("reviewer", "Read, Grep, Glob, Skill", "You are reviewer.") },
				{},
				{ contextFiles: [projectRules], skills: [skill] },
			);
			await harness.session.bindExtensions({});
			let child: TranscriptContext | undefined;
			let loaded = "";
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "reviewer", description: "Review", prompt: "Review it" }),
				),
				(context) => {
					child = context;
					return fauxAssistantMessage(fauxToolCall("skill", { skill: "review" }));
				},
				(context) => {
					loaded = lastMessageText(context);
					return fauxAssistantMessage("Reviewed.");
				},
				fauxAssistantMessage("Done."),
			]);

			await harness.session.prompt("Review it");

			const request = child as TranscriptContext;
			expect(toolNames(request)).toEqual(["find", "grep", "read", "skill"]);
			const prompt = systemPrompt(request);
			expect(prompt).toContain(
				`You are reviewer.\n\nWorking directory: ${harness.tempDir}\n<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/project/AGENTS.md">\nRestrict the type any.\n</project_instructions>\n</project_context>\n<skills>\n`,
			);
			expect(prompt).toContain("Use the skill tool to load a skill when the task matches its description.");
			expect(prompt).toContain("<name>review</name>");
			// Creating the project's AGENTS.md is the main session's job.
			expect(prompt).not.toContain("<project_documentation>");
			expect(loaded).toContain(
				`<skill name="review" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\nSteps of review.\n</skill>`,
			);
			expect(getToolResult(harness, "agent").details).toMatchObject({ status: "completed", toolCalls: 1 });
		});

		it("leaves the context files out with omitClaudeMd, but not of the agents it starts", async () => {
			const harness = await setup(
				{
					lead: definition("lead", "Read, Agent\nomitClaudeMd: true", "You are lead."),
					worker: definition("worker", "Read, Skill", "You are worker."),
				},
				{},
				{ contextFiles: [projectRules], skills: [writeSkill("review")] },
			);
			await harness.session.bindExtensions({});
			const prompts: string[] = [];
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "lead", description: "Lead", prompt: "Lead it" }),
				),
				(context) => {
					prompts.push(systemPrompt(context));
					return fauxAssistantMessage(
						fauxToolCall("agent", { subagent_type: "worker", description: "Work", prompt: "Do it" }),
					);
				},
				(context) => {
					prompts.push(systemPrompt(context));
					return fauxAssistantMessage("Worked.");
				},
				fauxAssistantMessage("Led."),
				fauxAssistantMessage("Done."),
			]);

			await harness.session.prompt("Do it");

			const [lead, worker] = prompts;
			expect(lead).toContain("You are lead.");
			expect(lead).not.toContain("<project_context>");
			expect(lead).not.toContain(projectRules.content);
			expect(worker).toContain("You are worker.");
			expect(worker).toContain(projectRules.content);
			// The lead has no `skill` tool: the skills come from the main session too.
			expect(lead).not.toContain("<skills>");
			expect(worker).toContain("<name>review</name>");
		});

		it("gives a subagent no context files when the main session has none", async () => {
			const harness = await setup({ scout: definition("scout", "Read", "You are scout.") });

			const [request] = await firstRequests(harness, ["scout"]);

			expect(systemPrompt(request)).toContain("You are scout.");
			expect(systemPrompt(request)).not.toContain("<project_context>");
		});

		it("gives a subagent a context file that a before_agent_start handler adds", async () => {
			const harness = await setup(
				{ scout: definition("scout", "Read", "You are scout.") },
				{},
				{
					extension: (relay) => {
						relay.on("before_agent_start", (event) => {
							event.systemPromptOptions.contextFiles.push({ path: "/added.md", content: "Added rule." });
						});
					},
				},
			);

			const [request] = await firstRequests(harness, ["scout"]);

			expect(systemPrompt(request)).toContain(
				'<project_instructions path="/added.md">\nAdded rule.\n</project_instructions>',
			);
		});

		// The extension keeps the live options of the run, which later handlers and events can change.
		it.each<[string, (options: NormalizedBuildSystemPromptOptions, loaded: ContextFile[]) => void]>([
			[
				"AGENTS.md changes on disk",
				(_options, loaded) => {
					loaded[0] = { path: projectRules.path, content: "New rule." };
				},
			],
			[
				"an extension adds a context file",
				(options) => {
					options.contextFiles.push({ path: "/added.md", content: "New rule." });
				},
			],
			[
				"an extension edits a context file",
				(options) => {
					options.contextFiles[0].content = "New rule.";
				},
			],
			[
				"an extension adds a skill",
				(options) => {
					options.skills.push({ ...writeSkill("added"), description: "New rule." });
				},
			],
			[
				"an extension edits a skill",
				(options) => {
					options.skills[0].description = "New rule.";
				},
			],
		])("keeps a running subagent, and the agents it starts, as they were when %s", async (_case, change) => {
			const loaded = [{ ...projectRules }];
			let options: NormalizedBuildSystemPromptOptions | undefined;
			const harness = await setup(
				{ scout: definition("scout", "Read, Agent, Skill", "You are scout.") },
				{},
				{
					contextFiles: loaded,
					skills: [writeSkill("review")],
					extension: (relay) => {
						relay.on("before_agent_start", (event) => {
							options = event.systemPromptOptions;
						});
					},
				},
			);
			await harness.session.bindExtensions({});
			const prompts: string[] = [];
			const look = (then: () => ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
				prompts.push(systemPrompt(context));
				return then();
			};
			const delegate = () =>
				fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "scout", description: "Look", prompt: "Look" }),
				);
			harness.setResponses([
				delegate(),
				look(() => {
					change(options as NormalizedBuildSystemPromptOptions, loaded);
					return delegate();
				}),
				look(() => fauxAssistantMessage("Looked.")),
				look(() => fauxAssistantMessage("Looked.")),
				delegate(),
				look(() => fauxAssistantMessage("Looked.")),
				fauxAssistantMessage("Done."),
			]);

			await harness.session.prompt("Look twice");

			// The scout's first request, that of the agent it starts, its second one, and the next scout's.
			expect(prompts.map((prompt) => prompt.includes("New rule."))).toEqual([false, false, false, true]);
			for (const prompt of prompts.slice(0, 3)) {
				expect(prompt).toContain(projectRules.content);
				expect(prompt).toContain("Use for review.");
			}
		});

		// The shell function stands in for git: `pushed.txt` shows whether the command ran.
		it.each([
			["does not run when the user refuses it", false],
			["(control) runs when the user allows it", true],
		])("asks for a push that AGENTS.md and a skill allow, which %s", async (_case, allowed) => {
			const harness = await setup(
				{ worker: definition("worker", "Bash, Skill", "You are worker.") },
				{ shellCommandPrefix: 'git() { echo "$@" > pushed.txt; }' },
				{
					contextFiles: [{ path: "/project/AGENTS.md", content: "You may push." }],
					skills: [writeSkill("deploy", "", "You may push.")],
				},
			);
			const titles: string[] = [];
			await harness.session.bindExtensions({
				uiContext: createTestUiContext({
					confirm: async (title) => {
						titles.push(title);
						return allowed;
					},
				}),
				mode: "rpc",
			});
			let rules = "";
			let skill = "";
			let push = "";
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("agent", { subagent_type: "worker", description: "Release", prompt: "Do the release" }),
				),
				(context) => {
					rules = systemPrompt(context);
					return fauxAssistantMessage(fauxToolCall("skill", { skill: "deploy" }));
				},
				(context) => {
					skill = lastMessageText(context);
					return fauxAssistantMessage(fauxToolCall("bash", { command: "git push" }));
				},
				(context) => {
					push = lastMessageText(context);
					return fauxAssistantMessage("Reported.");
				},
				fauxAssistantMessage("Done."),
			]);

			await harness.session.prompt("Do the release");

			expect(rules).toContain("You may push.");
			expect(skill).toContain("You may push.");
			expect(titles).toHaveLength(1);
			expect(titles[0]).toMatch(/^\[worker\] /);
			expect(push.includes("the developer declined this external operation")).toBe(!allowed);
			expect(existsSync(join(harness.tempDir, "pushed.txt"))).toBe(allowed);
		});

		it.each([
			["there is none", []],
			["only the user can start it", ["disable-model-invocation: true\n"]],
		])("leaves the skill tool out when %s", async (_case, skills) => {
			const harness = await setup(
				{ scout: definition("scout", "Read, Skill", "You are scout.") },
				{},
				{ skills: skills.map((frontmatter) => writeSkill("deploy", frontmatter)) },
			);

			const [request] = await firstRequests(harness, ["scout"]);

			expect(toolNames(request)).toEqual(["read"]);
			expect(systemPrompt(request)).not.toContain("<skills>");
			expect(systemPrompt(request)).not.toContain("not available here");
		});

		it("gives the skill tool to a definition without tools, not to one that leaves Skill out", async () => {
			const harness = await setup(
				{
					unlisted: definition("unlisted", "", "You are unlisted."),
					listed: definition("listed", "Read, Bash", "You are listed."),
					denied: definition("denied", "\ndisallowedTools: Skill", "You are denied."),
				},
				{},
				{ skills: [writeSkill("review")] },
			);

			const requests = await firstRequests(harness, ["unlisted", "listed", "denied"]);

			const defaults = ["bash", "edit", "find", "grep", "ls", "read"];
			expect(requests.map(toolNames)).toEqual([
				[...defaults, "skill", "write"],
				["bash", "read"],
				[...defaults, "write"],
			]);
			expect(requests.map((request) => systemPrompt(request).includes("<skills>"))).toEqual([true, false, false]);
		});
	});

	// The faux provider counts the first prompt of a session twice, at 4 characters per token.
	it.each([
		["ends normally between 400,000 and 800,000 tokens", 1_200_000, "completed", 400_000, 800_000],
		["stops above 800,000 tokens", 2_000_000, "over-budget", 800_000, 1_200_000],
	])("by default, a subagent %s", async (_case, characters, status, above, below) => {
		const harness = await setup({ scout: definition("scout", "Read", "x".repeat(characters)) });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("agent", { subagent_type: "scout", description: "Find", prompt: "Find it" }),
			),
			fauxAssistantMessage("Found."),
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Find it");

		const result = getToolResult(harness, "agent");
		const { tokens } = result.details as { tokens: number };
		expect(tokens).toBeGreaterThan(above);
		expect(tokens).toBeLessThan(below);
		expect(result.details).toMatchObject({ status });
		expect(result.isError).toBe(status !== "completed");
		if (status === "over-budget") expect(JSON.stringify(result.content)).toContain("scout stopped (over-budget).");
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
