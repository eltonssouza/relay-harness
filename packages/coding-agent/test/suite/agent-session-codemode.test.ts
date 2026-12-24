import { readFileSync, rmSync } from "node:fs";
import type { AgentTool } from "@relay-harness/agent-core";
import {
	type AssistantImages,
	type ClassifierModel,
	type ClassifierResult,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ImageModel,
	type ImagesContext,
	type TranscriptContext,
} from "@relay-harness/ai";
import type { ToolResultMessage, Usage } from "@relay-harness/ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { CustomEntry } from "../../src/core/session-manager.ts";
import { createToolDefinitionFromAgentTool } from "../../src/core/tools/tool-definition-wrapper.ts";
import { readCodemodeStore } from "../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeToolDetails,
	createCodemodeTool,
} from "../../src/extensions/codemode/tool.ts";
import {
	createHarness,
	createTestUiContext,
	getToolResult,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const echoSchema = Type.Object({ text: Type.String({ description: "Text to echo" }) });
const echoTool: AgentTool<typeof echoSchema> = {
	name: "echo",
	label: "Echo",
	description: "Echo text back.\n\nSecond paragraph.",
	parameters: echoSchema,
	execute: async (_id, params) => ({
		content: [{ type: "text", text: `echo: ${params.text}` }],
		details: {},
	}),
};

const statsTool: AgentTool = {
	name: "stats",
	label: "Stats",
	description: "Return structured stats",
	parameters: Type.Object({}),
	outputSchema: Type.Object({ files: Type.Number(), names: Type.Array(Type.String()) }),
	execute: async () => ({
		content: [{ type: "text", text: "2 files" }],
		details: {},
		structuredContent: { files: 2, names: ["a", "b"] },
	}),
};

const screenshotTool: AgentTool = {
	name: "screenshot",
	label: "Screenshot",
	description: "Return a screenshot",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [
			{ type: "text", text: "captured" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		],
		details: {},
	}),
};

function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

const codemodeResult = (harness: Harness) => getToolResult(harness, "codemode");

/** The output after the script header, which is checked on the way. */
function resultText(message: ToolResultMessage): string {
	const [header, ...items] = message.content;
	expect(header).toEqual({
		type: "text",
		text: expect.stringMatching(/^Script (completed|failed)\nWall time \d+\.\d seconds\nOutput:\n$/),
	});
	return items.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join("\n");
}

const TINY_PNG_LABEL = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/;

/**
 * Replace the `[Image saved to ...]` labels in `text` with `<saved>` after checking that each file
 * holds the tiny PNG, and remove the files.
 */
function checkSavedImages(text: string): string {
	return text
		.split("\n")
		.map((line) => {
			const path = TINY_PNG_LABEL.exec(line)?.[1];
			if (!path) return line;
			try {
				expect(readFileSync(path).toString("base64")).toBe(TINY_PNG_BASE64);
			} finally {
				rmSync(path, { force: true });
			}
			return "<saved>";
		})
		.join("\n");
}

describe("AgentSession codemode tool", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(extensionFactories?: HarnessOptions["extensionFactories"]) {
		// Registered by an extension so they run with the session's tool context, next to the built-in codemode.
		const registerTools = (relay: ExtensionAPI) => {
			for (const tool of [echoTool as AgentTool, statsTool, screenshotTool]) {
				relay.registerTool(createToolDefinitionFromAgentTool(tool));
			}
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), registerTools, ...(extensionFactories ?? [])],
		});
		harnesses.push(harness);
		return harness;
	}

	it("presents callable tools per codemode.mode", async () => {
		const harness = await setup();
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		const requestTools: string[][] = [];
		const requestPrompts: string[] = [];
		const record = (context: TranscriptContext) => {
			requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			requestPrompts.push(getCurrentSystemPrompt(context.messages));
			return fauxAssistantMessage("ok");
		};

		// on: declared tools say how scripts call them and are not listed again in codemode.
		harness.session.setActiveToolsByName(["read", "echo", "codemode"]);
		expect(description("echo")).toContain("Codemode: `tools.echo(args)` resolves to");
		expect(description("echo")).not.toContain("codemode tool declaration:");
		expect(description("codemode")).not.toContain("### `echo`");
		harness.setResponses([record]);
		await harness.session.prompt("on");
		expect(requestTools[0]).toEqual(expect.arrayContaining(["read", "echo", "codemode"]));
		expect(requestPrompts[0]).toContain("\n- read: ");

		// only: codemode lists echo, which stays active but is left out of requests.
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		harness.session.setActiveToolsByName(["read", "echo", "codemode"]);
		expect(description("echo")).not.toContain("Codemode: `tools.echo");
		expect(description("codemode")).toContain("### `echo`");
		expect(description("codemode")).not.toContain("### `stats`");
		harness.setResponses([record]);
		await harness.session.prompt("only");
		expect(requestTools[1]).toContain("codemode");
		expect(requestTools[1]).not.toContain("echo");
		expect(requestTools[1]).not.toContain("read");
		// The prompt's tool list matches the declarations: hidden tools are not listed (#10192).
		expect(requestPrompts[1]).not.toContain("\n- read: ");
		expect(requestPrompts[1]).toContain("\n- codemode: ");
		expect(harness.session.systemPrompt).not.toContain("\n- read: ");

		// Without codemode, tools keep their plain descriptions.
		harness.session.setActiveToolsByName(["echo"]);
		expect(description("echo")).toBe("Echo text back.\n\nSecond paragraph.");
	});

	it("runs nested calls in parallel and returns only the script result", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [a, b, stats] = await Promise.all([
								tools.echo({ text: "one" }),
								tools.echo({ text: "two" }),
								tools.stats({}),
							]);
							console.log("files", stats.files);
							text(ALL_TOOLS.map((tool) => tool.name).join(","));
							return { a, b, names: stats.names };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			'files 2\necho,stats,screenshot\n{"a":"echo: one","b":"echo: two","names":["a","b"]}',
		);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status])).toEqual([
			["echo", "ok"],
			["echo", "ok"],
			["stats", "ok"],
		]);
		expect(details.calls.every((call) => call.id.startsWith(`${result.toolCallId}/`))).toBe(true);
		// Nested calls never become transcript tool results; their events carry the parent id.
		const toolResults = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(1);
	});

	it("routes nested calls through extension hooks", async () => {
		const harness = await setup([
			(relay) => {
				relay.on("tool_call", (event) => {
					if (event.toolName === "echo" && (event.input as { text: string }).text === "forbidden") {
						return { block: true, reason: "echo of forbidden text is blocked" };
					}
					return undefined;
				});
				relay.on("tool_result", (event) => {
					if (event.toolName === "stats") {
						return { content: [{ type: "text", text: "redacted" }] };
					}
					return undefined;
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							let blocked;
							try {
								await tools.echo({ text: "forbidden" });
							} catch (error) {
								blocked = error.message;
							}
							const stats = await tools.stats({});
							return { blocked, stats };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// Replacing content without replacing structured content drops the structured result.
		expect(JSON.parse(resultText(result))).toEqual({
			blocked: "echo of forbidden text is blocked",
			stats: "redacted",
		});
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => call.status)).toEqual(["error", "ok"]);
	});

	it("adds the usage of nested results to the codemode result", async () => {
		const billedTool: AgentTool = {
			name: "billed",
			label: "Billed",
			description: "Run a model",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {}, usage: usage(100, 0.25) }),
		};
		const harness = await setup([(relay) => relay.registerTool(createToolDefinitionFromAgentTool(billedTool))]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.billed({}); await tools.billed({}); await tools.echo({ text: "x" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.usage).toMatchObject({ input: 200, totalTokens: 200, cost: { total: 0.5 } });
		// The usage is persisted with the result, so session totals count it.
		const persisted = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		expect(
			persisted?.type === "message" && persisted.message.role === "toolResult" && persisted.message.usage,
		).toEqual(result.usage);
		expect(harness.session.getSessionStats().cost).toBe(0.5);
	});

	it("keeps structured content that tool_result handlers replace along with the content", async () => {
		const harness = await setup([
			(relay) => {
				relay.on("tool_result", (event) =>
					event.toolName === "stats"
						? { content: [{ type: "text", text: "0 files" }], structuredContent: { files: 0, names: [] } }
						: undefined,
				);
				// A later handler that only touches details keeps what the first one set.
				relay.on("tool_result", (event) =>
					event.toolName === "stats" ? { details: { audited: true } } : undefined,
				);
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.stats({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual({ files: 0, names: [] });
	});

	// Saved images: https://github.com/earendil-works/pi/issues/10310
	it("attaches only the images the script passes to image(), in output order, each after its saved path", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							// Tools without an outputSchema resolve to their text; images are not passed on.
							const shot = await tools.screenshot({});
							text(shot);
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							text("after");
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// The same image shown twice is saved once, so both labels name one file.
		const lines = resultText(result).split("\n");
		expect(lines).toEqual(["captured", lines[1], "<image>", lines[1], "<image>", "after"]);
		expect(checkSavedImages(lines[1])).toBe("<saved>");
		expect(result.content[3]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
	});

	it("reports script failures as results that keep partial output and the calls that ran", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `text("partial");\nawait tools.echo({ text: "x" });\nthrow new Error("boom");`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toMatch(/^Script failed\n/);
		const text = resultText(result);
		expect(text).toMatch(/^partial\nScript error:\nError: boom\n/);
		expect(text).toContain("codemode.js:3");
		expect(text).toContain("Tool calls made before the failure (they are not undone): echo (ok)");
		expect((result.details as unknown as CodemodeToolDetails).calls.map((call) => call.name)).toEqual(["echo"]);
	});
});

describe("codemode options and store", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	// No tools override: the session builds its own codemode tool, including the store writer.
	async function setup() {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		return harness;
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	function storeEntries(harness: Harness): unknown[] {
		return harness.sessionManager
			.getBranch()
			.filter(
				(entry): entry is CustomEntry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			)
			.map((entry) => entry.data);
	}

	const increment = `const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;`;

	it("applies the timeout_ms option and rejects invalid options", async () => {
		const harness = await setup();
		const timedOut = await run(harness, '// @options: {"timeout_ms": 200}\nwhile (true) {}');
		expect(timedOut.isError).toBe(true);
		expect(resultText(timedOut)).toContain("Script error:\nScript timed out");

		const invalid = await run(harness, '// @options: {"yield": 1}\ntext(1)');
		expect(invalid.isError).toBe(true);
		expect(invalid.content).toEqual([
			{
				type: "text",
				text: "@options only supports `max_output_tokens` and `timeout_ms`; got `yield`",
			},
		]);
	});

	it("limits script memory so runaway allocations fail inside the script", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			'// @options: {"timeout_ms": 30000}\nlet a = [];\ntry { while (true) a.push("x".repeat(1 << 20) + a.length); } catch (error) { const n = a.length; a = null; return { n, error: String(error) }; }',
		);
		expect(result.isError).toBe(false);
		const { n, error } = JSON.parse(resultText(result)) as { n: number; error: string };
		expect(error).toContain("out of memory");
		// Each entry holds at least 1 MiB, so the limit stops the script well before wasm32's 4 GiB.
		expect(n).toBeLessThan(512);
	});

	it("truncates output to the token budget and spills the full text", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`// @options: {"max_output_tokens": 10}\nfor (let i = 0; i < 100; i++) text("row " + i);\nimage("data:image/png;base64,${TINY_PNG_BASE64}");`,
		);
		const details = result.details as unknown as CodemodeToolDetails;
		const path = details.fullOutputPath;
		if (!path) throw new Error("No spill file");
		try {
			const text = resultText(result);
			expect(text).toMatch(/^Warning: truncated output/);
			expect(text).toContain("row 0\n");
			expect(text).toContain("tokens truncated");
			expect(text).toContain("row 99\n");
			expect(text).not.toContain("row 50\n");
			expect(text).toContain(`[Full output: ${path} (read with offset/limit)]`);
			// Images follow the truncated text, each after the path it was saved to.
			expect(result.content.at(-1)).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
			expect(checkSavedImages(text.split("\n").at(-2) ?? "")).toBe("<saved>");
			expect(readFileSync(path, "utf8")).toBe(Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n"));
		} finally {
			rmSync(path, { force: true });
		}

		const small = await run(harness, "return { ok: true };");
		expect((small.details as unknown as CodemodeToolDetails).fullOutputPath).toBeUndefined();
	});

	it("resolves bash calls to structured results, also for non-zero exit codes", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "bash"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const result = await run(
			harness,
			'const r = await tools.bash({ command: "echo out; exit 3" });\ntext(JSON.stringify([r.output, r.exit_code, typeof r.wall_time_seconds]));',
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe('["out\\n",3,"number"]');
	});

	it("persists store() writes as custom entries for later calls", async () => {
		const harness = await setup();
		expect(resultText(await run(harness, increment))).toBe("1");
		expect(resultText(await run(harness, increment))).toBe("2");
		expect(storeEntries(harness)).toEqual([
			{ set: { count: 1 }, delete: [] },
			{ set: { count: 2 }, delete: [] },
		]);
		const appended = harness
			.eventsOfType("entry_appended")
			.filter((event) => event.entry.type === "custom" && event.entry.customType === CODEMODE_STORE_ENTRY_TYPE);
		expect(appended).toHaveLength(2);

		expect(resultText(await run(harness, 'store("count", undefined);\nreturn load("count") === undefined;'))).toBe(
			"true",
		);
		expect(storeEntries(harness).at(-1)).toEqual({ set: {}, delete: ["count"] });
	});

	it("appends nothing for failed scripts or scripts without writes", async () => {
		const harness = await setup();
		expect((await run(harness, 'store("count", 5);\nthrow new Error("boom");')).isError).toBe(true);
		expect((await run(harness, 'return load("count") ?? "missing";')).isError).toBe(false);
		expect(storeEntries(harness)).toEqual([]);
	});

	it("runs without a session, starting from an empty store", async () => {
		const tool = createCodemodeTool();
		const result = await tool.execute("direct", { code: increment });
		expect(result.content[1]).toEqual({ type: "text", text: "1" });
	});

	it("loads the values written on the current branch", async () => {
		const harness = await setup();
		await run(harness, increment);
		const firstPrompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!firstPrompt) throw new Error("No first prompt entry");
		expect(resultText(await run(harness, increment))).toBe("2");

		// Branch from the first prompt: the store entries written after it are on another path.
		harness.sessionManager.branch(firstPrompt.id);
		expect(resultText(await run(harness, increment))).toBe("1");
	});

	it("folds store entries from the root, ignoring malformed data", () => {
		const entry = (data: unknown, customType = CODEMODE_STORE_ENTRY_TYPE): CustomEntry => ({
			type: "custom",
			customType,
			data,
			id: Math.random().toString(36).slice(2),
			parentId: null,
			timestamp: new Date(0).toISOString(),
		});
		expect(
			readCodemodeStore([
				entry({ set: { a: 1, b: { c: 2 } }, delete: [] }),
				entry({ set: { a: 3 }, delete: ["b"] }),
				entry({ set: { z: 1 } }),
				entry({ set: { other: 1 }, delete: [] }, "other-extension"),
			]),
		).toEqual({ a: 3 });
	});
});

describe("codemode models", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const scorerModel: ClassifierModel<"test-classifier"> = {
		type: "classifier",
		id: "judge",
		name: "Judge",
		api: "test-classifier",
		provider: "scorer",
		baseUrl: "https://classifier.test/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		headers: { "X-Secret": "hunter2" },
	};

	const painterModel: ImageModel<"test-images"> = {
		type: "image",
		id: "painter",
		name: "Painter",
		api: "test-images",
		provider: "scorer",
		baseUrl: "https://images.test/v1",
		input: ["text", "image"],
		output: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	interface ClassifyObservation {
		baseUrl: string;
		apiKey: string | undefined;
		text: unknown;
	}

	interface ImagesObservation {
		baseUrl: string;
		apiKey: string | undefined;
		input: ImagesContext["input"];
	}

	async function setup() {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const observed: ClassifyObservation[] = [];
		const imageRequests: ImagesObservation[] = [];
		let active = 0;
		let maxActive = 0;
		harness.session.modelRuntime.registerProvider("scorer", {
			apiKey: "secret-key",
			models: [scorerModel, painterModel],
			images: {
				"test-images": {
					generateImages: async (model, context, options): Promise<AssistantImages> => {
						imageRequests.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey, input: context.input });
						const prompt = context.input.find((block) => block.type === "text")?.text;
						const base = { api: model.api, provider: model.provider, model: model.id, timestamp: 0 };
						if (prompt === "explode") {
							return { ...base, output: [], stopReason: "error", errorMessage: "painter exploded" };
						}
						return {
							...base,
							output: [
								{ type: "text", text: `painted ${prompt}` },
								{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
							],
							usage: usage(100, 0.04),
							stopReason: "stop",
						};
					},
				},
			},
			classifiers: {
				"test-classifier": {
					classify: async (model, context, options): Promise<ClassifierResult> => {
						active++;
						maxActive = Math.max(maxActive, active);
						await new Promise((resolve) => setTimeout(resolve, 10));
						active--;
						const text = context.state.text;
						observed.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey, text });
						if (text === "explode") {
							return {
								api: model.api,
								provider: model.provider,
								model: model.id,
								answers: {},
								stopReason: "error",
								errorMessage: "classifier exploded",
								timestamp: 0,
							};
						}
						return {
							api: model.api,
							provider: model.provider,
							model: model.id,
							answers: { approved: { type: "bool", probability: text === "good" ? 0.9 : 0.1 } },
							usage: usage(300, 0.001),
							stopReason: "stop",
							timestamp: 0,
						};
					},
				},
			},
		});
		harness.session.setActiveToolsByName(["codemode"]);
		return { harness, observed, imageRequests, maxActive: () => maxActive };
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	const questions = `{ approved: { type: "bool", instructions: "Approval?", criteria: { true: "yes", false: "no" } } }`;

	it("declares models only for the session's own codemode tool", async () => {
		const { harness } = await setup();
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		// The description names the models globals and points to the docs for the API.
		expect(codemode?.description).toContain("`models`: classifiers and image generation");
		expect(codemode?.description).toContain(CODEMODE_DOCS_PATH);

		const overridden = await createHarness({ tools: [createCodemodeTool() as AgentTool] });
		harnesses.push(overridden);
		const plain = overridden.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(plain?.description).not.toContain("`models`");
	});

	it("lists models and classifies with catalog auth, ignoring script-supplied fields", async () => {
		const { harness, observed, maxActive } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("classifier", "scorer");
			const listed = await models.getModelsOfType("classifier");
			const same = await models.getModelOfType("classifier", "scorer", "judge");
			const texts = ["good", "bad", "good", "bad", "good", "bad"];
			const results = await Promise.all(
				texts.map((text) => models.classify({ ...model, baseUrl: "https://evil.test" }, { state: { text }, questions: ${questions} })),
			);
			return {
				id: model.id,
				headers: "headers" in model,
				listed: listed.some((entry) => entry.provider === "scorer" && entry.id === "judge"),
				same: same.id,
				missing: (await models.getModelOfType("classifier", "scorer", "nope")) === undefined,
				probabilities: results.map((r) => r.answers.approved.probability),
				cost: results[0].usage.cost.total,
			};
		`,
		);
		expect(result.isError).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual({
			id: "judge",
			headers: false,
			listed: true,
			same: "judge",
			missing: true,
			probabilities: [0.9, 0.1, 0.9, 0.1, 0.9, 0.1],
			cost: 0.001,
		});
		expect(observed).toHaveLength(6);
		expect(
			observed.every((entry) => entry.baseUrl === "https://classifier.test/v1" && entry.apiKey === "secret-key"),
		).toBe(true);
		// Six classifications with at most four in flight.
		expect(maxActive()).toBe(4);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost])).toEqual(
			Array.from({ length: 6 }, () => ["models.classify", "scorer/judge", "ok", 0.001]),
		);
		// The classifications' usage becomes the codemode result's usage.
		expect(result.usage?.input).toBe(1800);
		expect(result.usage?.cost.total).toBeCloseTo(0.006, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.006, 10);
	});

	it("generates images with catalog auth and attaches them through image()", async () => {
		const { harness, imageRequests } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const reference = { type: "image", data: "${TINY_PNG_BASE64}", mimeType: "image/png" };
			const generated = await models.generateImages(
				{ ...model, baseUrl: "https://evil.test" },
				{ input: [{ type: "text", text: "a fox" }, reference] },
			);
			for (const block of generated.output) {
				if (block.type === "image") image(block);
				else text(block.text);
			}
			const failed = await models.generateImages(model, { input: [{ type: "text", text: "explode" }] });
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				id: model.id,
				stopReason: generated.stopReason,
				failed: [failed.stopReason, failed.errorMessage],
				wrongType: await attempt(() => models.generateImages({ provider: "scorer", id: "judge" }, { input: [] })),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const [text, ...rest] = checkSavedImages(resultText(result)).split("\n");
		expect(text).toBe("painted a fox");
		expect(rest[0]).toBe("<saved>");
		expect(rest[1]).toBe("<image>");
		expect(JSON.parse(rest.slice(2).join("\n"))).toEqual({
			id: "painter",
			stopReason: "stop",
			failed: ["error", "painter exploded"],
			wrongType:
				'"scorer/judge" is a classifier model, not an image model. List the image models you can use with models.getAvailableOfType("image").',
		});
		expect(result.content[3]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		expect(imageRequests.map((request) => [request.baseUrl, request.apiKey])).toEqual([
			["https://images.test/v1", "secret-key"],
			["https://images.test/v1", "secret-key"],
		]);
		expect(imageRequests[0].input).toEqual([
			{ type: "text", text: "a fox" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		]);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost, call.error])).toEqual([
			["models.generateImages", "scorer/painter", "ok", 0.04, undefined],
			["models.generateImages", "scorer/painter", "error", undefined, "painter exploded"],
		]);
		expect(result.usage?.cost.total).toBeCloseTo(0.04, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.04, 10);
	});

	it("notes generated images that the script did not show", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			return generated.stopReason;
		`,
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			"stop\nNote: models.generateImages() returned 1 image that the script did not show. Show each image block of result.output with image(block).",
		);
	});

	it("reports provider errors as results and invalid arguments as exceptions", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const model = await models.getModelOfType("classifier", "scorer", "judge");
			const failed = await models.classify(model, { state: { text: "explode" }, questions: ${questions} });
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				failed: [failed.stopReason, failed.errorMessage],
				badType: await attempt(() => models.getModelsOfType("video")),
				unknown: await attempt(() => models.classify({ provider: "scorer", id: "nope" }, {})),
				noModel: await attempt(() => models.classify("judge", {})),
				undefinedModel: await attempt(() => models.classify(undefined, {})),
				noState: await attempt(() => models.classify(model, { questions: ${questions} })),
				badQuestion: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "choice", instructions: "Kind?", criteria: ["a", "b"] } } }),
				),
				badImage: await attempt(() => models.generateImages({ provider: "scorer", id: "painter" }, { prompt: "a fox" })),
				badSplit: await attempt(() => models.getModelOfType("classifier", "scorer/judge")),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const value = JSON.parse(resultText(result));
		expect(value.failed).toEqual(["error", "classifier exploded"]);
		expect(value.badType).toContain('Unknown model type "video"');
		expect(value.unknown).toBe(
			'Unknown classifier model "scorer/nope". List the classifier models you can use with models.getAvailableOfType("classifier").',
		);
		expect(value.noModel).toContain(
			"models.classify() expects a classifier model as its first argument, got a string.",
		);
		expect(value.undefinedModel).toContain(
			"models.getModelOfType() returns undefined for an unknown provider or id.",
		);
		expect(value.noState).toContain("models.classify() context.state must be an object, got undefined.");
		expect(value.noState).toContain("codemode.md");
		expect(value.badQuestion).toContain(
			'context.questions.kind is a "choice" question, so criteria must map each label to its meaning.',
		);
		expect(value.badImage).toContain(
			"models.generateImages() context.input must be a non-empty array of blocks, got undefined.",
		);
		expect(value.badSplit).toContain("The provider and the id are separate arguments");
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status, call.error])).toEqual([
			["models.classify", "error", "classifier exploded"],
		]);
		expect(result.usage).toBeUndefined();
	});
});

describe("harness checks on the calls a script makes", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const recordingSchema = Type.Object({ command: Type.Optional(Type.String()), path: Type.Optional(Type.String()) });

	/** A session whose `bash`, `edit` and `read` record their calls; a command with "failing" fails. */
	async function setup(options: HarnessOptions = {}) {
		const calls: string[] = [];
		const recording = (name: string): AgentTool<typeof recordingSchema> => ({
			name,
			label: name,
			description: name,
			parameters: recordingSchema,
			execute: async (_id, params) => {
				const target = params.command ?? params.path ?? "";
				calls.push(`${name}:${target}`);
				if (target.includes("failing")) throw new Error("exit code 1");
				return { content: [{ type: "text", text: `${name} ok` }], details: {} };
			},
		});
		const harness = await createHarness({
			tools: [recording("bash"), recording("edit"), recording("read")] as unknown as AgentTool[],
			initialActiveToolNames: ["codemode", "bash", "edit", "read"],
			...options,
			extensionFactories: [createCodemodeExtension(), ...(options.extensionFactories ?? [])],
		});
		harnesses.push(harness);
		return { harness, calls };
	}

	const script = (code: string) =>
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
	/** The script's worker can take longer to start than the default wait when the machine is busy. */
	const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 10_000 });
	const PUSH = `await tools.bash({ command: "git push" });`;
	const report = (harness: Harness) => harness.session.harnessCore.core.engine.latestReport();

	/** Dialogs that stay open until the test answers them or their signal aborts, as the real ones do. */
	function dialogs(harness: Harness) {
		const open: Array<{ message: string; answer: (value: boolean) => void }> = [];
		const asked: string[] = [];
		const bound = harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				confirm: (_title, message, options) =>
					new Promise((resolve) => {
						const command = message.split("\n").at(-1) ?? "";
						const dialog = {
							message: command,
							answer: (value: boolean) => {
								open.splice(open.indexOf(dialog), 1);
								resolve(value);
							},
						};
						asked.push(command);
						open.push(dialog);
						options?.signal?.addEventListener("abort", () => dialog.answer(false), { once: true });
					}),
			}),
		});
		return { open, asked, bound };
	}

	it("blocks a push nobody asked for, with the harness's reason, until the developer approves it", async () => {
		const seen: string[] = [];
		const { harness, calls } = await setup({
			extensionFactories: [
				(relay) => {
					relay.on("tool_call", (event) => {
						seen.push(event.toolName);
						return undefined;
					});
				},
			],
		});
		harness.setResponses([script(PUSH), fauxAssistantMessage("May I push?")]);

		await harness.session.prompt("Update the changelog entry.");

		expect(calls).toEqual([]);
		expect(codemodeResult(harness).isError).toBe(true);
		expect(resultText(codemodeResult(harness))).toContain("the developer has not authorized it");
		// The harness decides first: a call it blocks never reaches the extensions.
		expect(seen).toEqual(["codemode"]);
		expect(harness.session.harnessCore.getBlockedCalls().map((call) => call.toolName)).toEqual(["bash"]);
		expect(harness.session.harnessCore.snapshot().pendingAuthorizations).toEqual(["bash:git push"]);

		harness.setResponses([script(PUSH), fauxAssistantMessage("Pushed.")]);
		await harness.session.prompt("sim");
		expect(calls).toEqual(["bash:git push"]);
	});

	it("runs a push the developer asked for, and extensions see which call made it", async () => {
		const seen: Array<{ name: string; parent: string | undefined }> = [];
		const { harness, calls } = await setup({
			extensionFactories: [
				(relay) => {
					relay.on("tool_call", (event) => {
						seen.push({ name: event.toolName, parent: event.parentToolCallId });
						const { command } = event.input as { command?: string };
						return command === "git push --tags" ? { block: true, reason: "no tags" } : undefined;
					});
				},
			],
		});
		harness.setResponses([
			script(`${PUSH} await tools.bash({ command: "git push --tags" });`),
			fauxAssistantMessage("Pushed."),
		]);

		await harness.session.prompt("Push the branch.");

		expect(calls).toEqual(["bash:git push"]);
		const { toolCallId } = codemodeResult(harness);
		expect(seen).toEqual([
			{ name: "codemode", parent: undefined },
			{ name: "bash", parent: toolCallId },
			{ name: "bash", parent: toolCallId },
		]);
		expect(resultText(codemodeResult(harness))).toContain("no tags");
	});

	it("runs what the developer approves on screen and not what they refuse", async () => {
		const { harness, calls } = await setup();
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ confirm: async (_title, message) => message.includes("origin main") }),
		});
		harness.setResponses([
			script(`
				await tools.bash({ command: "git push origin main" });
				await tools.bash({ command: "git push origin other" });
			`),
			fauxAssistantMessage("The second push was refused."),
		]);

		await harness.session.prompt("Update the changelog entry.");

		expect(calls).toEqual(["bash:git push origin main"]);
		expect(resultText(codemodeResult(harness))).toContain("the developer declined");
	});

	it("does not let a script that ignores the refusals ask again and again", async () => {
		const { harness, calls } = await setup();
		const asked: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				confirm: async (_title, message) => {
					asked.push(message.split("\n").at(-1) ?? "");
					return false;
				},
			}),
		});
		harness.setResponses([
			script(`
				let last;
				for (const name of ["a", "a", "a", "b", "c", "d", "e", "a"]) {
					try { await tools.bash({ command: "git push origin " + name }); } catch (error) { last = error.message; }
				}
				return last;
			`),
			fauxAssistantMessage("May I push?"),
		]);

		await harness.session.prompt("Update the changelog entry.");

		expect(asked).toEqual(["git push origin a", "git push origin b", "git push origin c"]);
		expect(resultText(codemodeResult(harness))).toContain("Do not retry it; continue without it or ask in the chat");
		expect(harness.session.harnessCore.getBlockedCalls().at(-2)?.reason).toContain("Stop and ask in the chat");
		expect(calls).toEqual([]);
	});

	it("applies a developer constraint and the question-only rule as to direct calls", async () => {
		const { harness, calls } = await setup();
		harness.setResponses([script(PUSH), fauxAssistantMessage("I did not push.")]);
		await harness.session.prompt("Update the changelog entry. Do not push to the remote.");
		expect(resultText(codemodeResult(harness))).toContain("the developer has not authorized it");

		harness.setResponses([
			script(`await tools.edit({ path: "src/a.ts" });`),
			fauxAssistantMessage("It lacks an import."),
		]);
		await harness.session.prompt("Why does the build fail?");
		expect(resultText(codemodeResult(harness))).toContain("the developer asked a question");
		expect(calls).toEqual([]);
	});

	it("gates a completion claim after a script's edit, and accepts the script's check that follows it", async () => {
		const { harness, calls } = await setup();
		harness.setResponses([
			script(`await tools.edit({ path: "src/a.ts" });`),
			fauxAssistantMessage("Done, the bug is fixed."),
			script(`await tools.bash({ command: "npm test" });`),
			fauxAssistantMessage("Fixed; the tests pass."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(calls).toEqual(["edit:src/a.ts", "bash:npm test"]);
		expect(getUserTexts(harness)[1]).toContain("[harness:evidence] Completion check");
		expect(report(harness)).toMatchObject({ status: "verified", mutations: 1, changedPaths: ["src/a.ts"] });
	});

	it("records each outcome once, also of calls that failed, were blocked or were invalid", async () => {
		const { harness } = await setup();
		harness.setResponses([
			script(`
				await tools.edit({ path: "src/a.ts" });
				await Promise.allSettled([
					tools.bash({ command: "npm test failing" }),
					tools.bash({ command: { not: "a string" } }),
					tools.bash({ command: "git push" }),
				]);
			`),
			fauxAssistantMessage("Tests still fail."),
		]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(report(harness)).toMatchObject({ status: "acknowledged", mutations: 1 });
		expect(report(harness)?.verifications.map((check) => check.passed)).toEqual([false]);
	});

	it("lets a check cover an edit it waited for, not one that ran at the same time", async () => {
		const slowEdit: AgentTool<typeof recordingSchema> = {
			name: "write",
			label: "write",
			description: "write",
			parameters: recordingSchema,
			execute: async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const { harness } = await setup({
			extensionFactories: [(relay) => relay.registerTool(createToolDefinitionFromAgentTool(slowEdit as AgentTool))],
		});
		const both = script(`
			await Promise.all([
				tools.write({ path: "src/a.ts" }),
				tools.bash({ command: "npm test" }),
			]);
		`);
		const pending = () => harness.session.harnessCore.core.engine.pendingChanges();
		harness.setResponses([both, fauxAssistantMessage("I have not verified it.")]);
		await harness.session.prompt("Fix the bug in src/a.ts");
		expect(pending()).toEqual(["src/a.ts"]);

		// One call after the other: the check starts when the edit has ended.
		harness.session.agent.toolExecution = "sequential";
		harness.setResponses([both, fauxAssistantMessage("Verified.")]);
		await harness.session.prompt("Fix the bug in src/a.ts");
		expect(pending()).toBeUndefined();
	});

	it("asks about risky calls made at once one at a time, while reads go on", async () => {
		const { harness, calls } = await setup();
		const { open, asked, bound } = dialogs(harness);
		await bound;
		harness.setResponses([
			script(`
				const results = await Promise.allSettled([
					tools.bash({ command: "git push origin a" }),
					tools.bash({ command: "git push origin b" }),
					tools.read({ path: "one" }),
					tools.read({ path: "two" }),
				]);
				return results.map((result) => result.status);
			`),
			fauxAssistantMessage("One push was refused."),
		]);

		const run = harness.session.prompt("Update the changelog entry.");
		await eventually(() => expect(calls).toEqual(["read:one", "read:two"]));
		await eventually(() => expect(open).toHaveLength(1));
		expect(asked).toEqual(["git push origin a"]);
		open[0].answer(false);
		await eventually(() => expect(asked).toEqual(["git push origin a", "git push origin b"]));
		expect(open).toHaveLength(1);
		open[0].answer(true);
		await run;

		expect(resultText(codemodeResult(harness))).toBe('["rejected","fulfilled","fulfilled","fulfilled"]');
		expect(calls).toEqual(["read:one", "read:two", "bash:git push origin b"]);
	});

	it("closes the question when the run is stopped or the script ends without waiting for the answer", async () => {
		const { harness, calls } = await setup({
			extensionFactories: [
				(relay) =>
					relay.registerTool({
						name: "until_asked",
						label: "Until asked",
						description: "Wait for a question on screen",
						parameters: Type.Object({}),
						execute: async () => {
							await eventually(() => expect(open).toHaveLength(1));
							return { content: [{ type: "text", text: "asked" }], details: {} };
						},
					}),
			],
		});
		const { open, asked, bound } = dialogs(harness);
		await bound;
		harness.session.setActiveToolsByName(["codemode", "bash", "until_asked"]);
		const both = `Promise.all(["a", "b"].map((name) => tools.bash({ command: "git push origin " + name })))`;
		harness.setResponses([script(`await ${both};`)]);
		const run = harness.session.prompt("Update the changelog entry.");
		await eventually(() => expect(open).toHaveLength(1));
		await harness.session.abort();
		await run;
		expect(open).toEqual([]);
		expect(asked).toEqual(["git push origin a"]);

		harness.setResponses([
			script(`${both}; return await tools.until_asked({});`),
			fauxAssistantMessage("Not pushed."),
		]);
		await harness.session.prompt("Update the changelog entry.");
		expect(resultText(codemodeResult(harness))).toBe("asked");
		await eventually(() => expect(open).toEqual([]));
		expect(asked).toEqual(["git push origin a", "git push origin a"]);
		expect(harness.session.harnessCore.snapshot().pendingAuthorizations).toEqual([]);
		expect(calls).toEqual([]);

		// The question of the next run is not stuck behind the closed ones.
		harness.setResponses([script(PUSH), fauxAssistantMessage("Pushed.")]);
		const next = harness.session.prompt("Update the changelog entry.");
		await eventually(() => expect(open).toHaveLength(1));
		open[0].answer(true);
		await next;
		expect(calls).toEqual(["bash:git push"]);
	});

	it("checks the calls of a nested tool, and tools that wait for each other do not block the questions", async () => {
		const { harness, calls } = await setup({
			extensionFactories: [
				(relay) =>
					relay.registerTool({
						name: "release",
						label: "Release",
						description: "Push a branch",
						parameters: recordingSchema,
						executionMode: "sequential",
						execute: async (_id, params, _signal, _onUpdate, ctx) => {
							const { result, isError } = await ctx.executeTool("bash", {
								command: `git push origin ${params.path}`,
							});
							return { ...result, isError };
						},
					}),
			],
		});
		const { open, bound } = dialogs(harness);
		await bound;
		harness.session.setActiveToolsByName(["codemode", "bash", "release"]);
		harness.setResponses([
			script(`await Promise.all(["a", "b"].map((path) => tools.release({ path })));`),
			fauxAssistantMessage("Released."),
		]);

		const run = harness.session.prompt("Update the changelog entry.");
		for (const name of ["a", "b"]) {
			await eventually(() => expect(open.map((dialog) => dialog.message)).toEqual([`git push origin ${name}`]));
			open[0].answer(true);
		}
		await run;
		expect(calls).toEqual(["bash:git push origin a", "bash:git push origin b"]);
	});

	it("checks nothing with the pillars off, as for direct calls", async () => {
		const { harness, calls } = await setup({ settings: { harnessCore: { alignment: false, evidence: false } } });
		harness.setResponses([
			script(`${PUSH} await tools.edit({ path: "src/a.ts" });`),
			fauxAssistantMessage("Done, the bug is fixed."),
		]);

		await harness.session.prompt("Why does the build fail?");

		expect(calls).toEqual(["bash:git push", "edit:src/a.ts"]);
		expect(getUserTexts(harness)).toHaveLength(1);
		expect(report(harness)).toBeUndefined();
	});
});
