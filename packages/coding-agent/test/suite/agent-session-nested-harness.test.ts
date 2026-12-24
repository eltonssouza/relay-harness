/** The harness around calls that a tool makes with `ctx.executeTool()`, also when they outlive the tool or the run. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool, AgentToolCallOutcome } from "@relay-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@relay-harness/ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	createHarness,
	createTestUiContext,
	getMessageText,
	getToolResult,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const targetSchema = Type.Object({ command: Type.Optional(Type.String()), path: Type.Optional(Type.String()) });
type Execute = AgentTool<typeof targetSchema>["execute"];

const ok = (text = "ok") => ({ content: [{ type: "text" as const, text }], details: {} });

function targetTool(name: string, execute: Execute): AgentTool {
	return { name, label: name, description: name, parameters: targetSchema, execute } as unknown as AgentTool;
}

describe("the harness and calls that tools make", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** A session with `tools` and one tool per entry of `callers`, which gets the context to call them. */
	async function setup(
		tools: AgentTool[],
		callers: Record<string, (ctx: ExtensionToolContext) => Promise<string>>,
		settings: HarnessOptions["settings"] = {},
	) {
		const harness = await createHarness({
			tools,
			settings,
			initialActiveToolNames: [...tools.map((tool) => tool.name), ...Object.keys(callers)],
			extensionFactories: [
				(relay) => {
					for (const [name, run] of Object.entries(callers)) {
						relay.registerTool({
							name,
							label: name,
							description: name,
							parameters: Type.Object({}),
							execute: async (_id, _params, _signal, _onUpdate, ctx) => ok(await run(ctx)),
						});
					}
				},
			],
		});
		harnesses.push(harness);
		return harness;
	}

	const calling = (name: string) => fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });

	/** Dialogs that stay open until the test answers them or their signal aborts. */
	async function dialogs(harness: Harness) {
		const open: Array<(answer: boolean) => void> = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				confirm: (_title, _message, options) =>
					new Promise((resolve) => {
						const answer = (value: boolean) => {
							open.splice(open.indexOf(answer), 1);
							resolve(value);
						};
						open.push(answer);
						options?.signal?.addEventListener("abort", () => answer(false), { once: true });
					}),
			}),
		});
		return open;
	}

	it("does not let a check that still runs cover an edit of a call that ended", async () => {
		const editing = Promise.withResolvers<void>();
		const testing = Promise.withResolvers<void>();
		const started: string[] = [];
		const waiting = (name: string, until: Promise<void>) =>
			targetTool(name, async (id) => {
				started.push(id);
				await until;
				return ok();
			});
		let kept: ExtensionToolContext | undefined;
		let edit: Promise<AgentToolCallOutcome> | undefined;
		const harness = await setup([waiting("edit", editing.promise), waiting("bash", testing.promise)], {
			loose: async (ctx) => {
				kept = ctx;
				edit = ctx.executeTool("edit", { path: "src/a.ts" });
				return "left the edit running";
			},
			later: async () => {
				const check = kept?.executeTool("bash", { command: "npm test" });
				await vi.waitFor(() => expect(started).toHaveLength(2));
				editing.resolve();
				await edit;
				testing.resolve();
				await check;
				return "done";
			},
		});
		harness.setResponses([calling("loose"), calling("later"), fauxAssistantMessage("I have not verified it.")]);

		await harness.session.prompt("Fix the bug in src/a.ts");

		expect(new Set(started).size).toBe(2);
		const { engine } = harness.session.harnessCore.core;
		expect(engine.pendingChanges()).toEqual(["src/a.ts"]);
	});

	it("lets a call finish whose updates its caller cannot take, records its result, and passes the error on", async () => {
		const harness = await setup(
			[
				targetTool("bash", async (_id, _params, _signal, onUpdate) => {
					onUpdate?.(ok("half"));
					// Long enough for Node to report a rejection that nobody handles, which fails the test run.
					await new Promise((resolve) => setTimeout(resolve, 20));
					return ok();
				}),
			],
			{
				broken: (ctx) =>
					ctx
						.executeTool(
							"bash",
							{ command: "npm test" },
							{
								onUpdate: () => {
									throw new Error("no place to show it");
								},
							},
						)
						.then(
							() => "returned",
							(error: Error) => `threw: ${error.message}`,
						),
			},
		);
		harness.setResponses([calling("broken"), fauxAssistantMessage("The tests ran.")]);

		await harness.session.prompt("Run the tests");

		expect(getMessageText(getToolResult(harness, "broken"))).toBe("threw: no place to show it");
		const report = harness.session.harnessCore.core.engine.latestReport();
		expect(report?.verifications.map((check) => check.passed)).toEqual([true]);
	});

	it("checks, asks about and approves the arguments that the tool runs with", async () => {
		const ran: unknown[] = [];
		const push = {
			...targetTool("bash", async (_id, params) => {
				ran.push(params);
				return ok();
			}),
			parameters: Type.Object({ command: Type.String(), times: Type.Number() }),
			prepareArguments: (args: unknown) => {
				const { argv, ...rest } = args as { argv?: string[] };
				return argv ? { ...rest, command: argv.join(" ") } : args;
			},
		} as unknown as AgentTool;
		const run = async (ctx: ExtensionToolContext, args: Record<string, unknown>) =>
			getMessageText({ content: (await ctx.executeTool("bash", args)).result.content });
		const harness = await setup([push], {
			written: (ctx) => run(ctx, { argv: ["git", "push"], times: "2" }),
			converted: (ctx) => run(ctx, { command: "git push", times: 2 }),
		});
		const asked: string[] = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				confirm: async (_title, message) => {
					asked.push(message);
					return true;
				},
			}),
		});
		harness.setResponses([calling("written"), fauxAssistantMessage("Pushed.")]);
		await harness.session.prompt("Update the changelog");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("\n\ngit push\n\n");
		expect(asked[0]).toContain('"times": 2');
		expect(ran).toEqual([{ command: "git push", times: 2 }]);

		// Without a dialog the developer approves in the chat, and the approval holds for the converted call.
		await harness.session.bindExtensions({ mode: "print" });
		harness.setResponses([calling("written"), fauxAssistantMessage("May I push?")]);
		await harness.session.prompt("Update the changelog");
		expect(harness.session.harnessCore.snapshot().pendingAuthorizations).toEqual(['bash:git push {"times":2}']);
		harness.setResponses([calling("converted"), fauxAssistantMessage("Pushed.")]);
		await harness.session.prompt("yes");
		expect(ran).toHaveLength(2);
	});

	it("closes the question of a nested call when the session is disposed, and runs nothing", async () => {
		const ran: string[] = [];
		const harness = await setup(
			[
				targetTool("bash", async (_id, params) => {
					ran.push(params.command ?? "");
					return ok();
				}),
			],
			{
				push: async (ctx) =>
					getMessageText({ content: (await ctx.executeTool("bash", { command: "git push" })).result.content }),
			},
		);
		const open = await dialogs(harness);
		harness.setResponses([calling("push")]);
		const run = harness.session.prompt("Update the changelog");
		await vi.waitFor(() => expect(open).toHaveLength(1));

		harness.session.dispose();
		await run;

		expect(open).toEqual([]);
		expect(ran).toEqual([]);
		expect(harness.session.harnessCore.snapshot().pendingAuthorizations).toEqual([]);
	});

	it("carries no approval or refusal of a question to another branch", async () => {
		const ran: string[] = [];
		const outcomes: Array<Promise<AgentToolCallOutcome>> = [];
		const harness = await setup(
			[
				targetTool("bash", async (_id, params) => {
					ran.push(params.command ?? "");
					return ok();
				}),
			],
			{
				loose: async (ctx) => {
					// Its own signal, so the question stays open after the run.
					const { signal } = new AbortController();
					for (const name of ["a", "b"]) {
						outcomes.push(ctx.executeTool("bash", { command: `git push origin ${name}` }, { signal }));
					}
					return "left the pushes waiting";
				},
			},
		);
		const open = await dialogs(harness);
		harness.setResponses([fauxAssistantMessage("Hello."), calling("loose"), fauxAssistantMessage("Waiting.")]);
		await harness.session.prompt("Say hello");
		const target = harness.sessionManager.getLeafId() as string;
		await harness.session.prompt("Update the changelog");
		await vi.waitFor(() => expect(open).toHaveLength(1));

		await harness.session.navigateTree(target);
		open[0](false);
		await vi.waitFor(() => expect(open).toHaveLength(1));
		open[0](true);

		expect((await outcomes[0]).isError).toBe(true);
		expect((await outcomes[1]).isError).toBe(false);
		// Each answer decides its own call and nothing else.
		expect(ran).toEqual(["git push origin b"]);
		expect(harness.session.harnessCore.snapshot().pendingAuthorizations).toEqual([]);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "git push origin b" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Declined."),
		]);
		const next = harness.session.prompt("ok");
		await vi.waitFor(() => expect(open).toHaveLength(1));
		open[0](false);
		await next;
		expect(ran).toEqual(["git push origin b"]);
	});

	it("measures the change size and the file size around the edit of a nested call", async () => {
		const harness = await setup(
			[
				targetTool("write", async (_id, params) => {
					writeFileSync(join(harness.tempDir, params.path ?? ""), "line\n".repeat(30));
					return ok();
				}),
			],
			{
				generate: async (ctx) => {
					await ctx.executeTool("write", { path: "new.ts" });
					return "generated";
				},
			},
			{ harnessCore: { maxChangedLines: 20, maxFileLines: 25 } },
		);
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
				cwd: harness.tempDir,
			});
		git("init", "--quiet");
		writeFileSync(join(harness.tempDir, "old.ts"), "line\n");
		git("add", "old.ts");
		git("commit", "--quiet", "--no-gpg-sign", "-m", "start");
		// Changed before the request, so it does not count.
		writeFileSync(join(harness.tempDir, "old.ts"), "line\n".repeat(200));
		harness.setResponses([calling("generate"), fauxAssistantMessage("I have not verified it.")]);

		await harness.session.prompt("Generate new.ts");

		const status = harness.session.harnessCore.core.slices?.status();
		expect(status).toMatchObject({ changedLines: 30, changedFiles: 1 });
		expect([...(status?.oversizedFiles ?? [])]).toEqual([["new.ts", 30]]);
	});
});
