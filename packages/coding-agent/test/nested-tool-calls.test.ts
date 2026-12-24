import type { AgentTool, AgentToolCall } from "@relay-harness/agent-core";
import type { Usage } from "@relay-harness/ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	NESTED_CALL_LIMITS,
	NestedCallRecorder,
	type NestedToolCallHost,
	NestedToolCallRunner,
	type NestedToolExecutionEvent,
} from "../src/core/nested-tool-calls.ts";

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

function createRunner(
	tools: AgentTool[],
	options: {
		sequential?: boolean;
		onStartEvent?: () => void;
		onUpdateEvent?: () => void;
		onEndEvent?: () => void;
	} = {},
) {
	const events: NestedToolExecutionEvent[] = [];
	const host: NestedToolCallHost = {
		getTools: () => tools,
		isSequential: () => options.sequential ?? false,
		runToolCall: async (toolCall, _parentId, signal, onUpdate) => {
			const tool = tools.find((candidate) => candidate.name === toolCall.name);
			if (!tool) {
				return {
					toolCall,
					result: { content: [{ type: "text", text: `Tool ${toolCall.name} not found` }], details: {} },
					isError: true,
				};
			}
			// The agent's tool pipeline waits for the updates too.
			const updates: Promise<void>[] = [];
			const result = await tool.execute(
				toolCall.id,
				toolCall.arguments,
				signal,
				(partial) => void updates.push(onUpdate(partial)),
			);
			await Promise.all(updates);
			return { toolCall, result, isError: result.isError === true };
		},
		emit: async (event) => {
			if (event.type === "tool_execution_start") options.onStartEvent?.();
			if (event.type === "tool_execution_update") options.onUpdateEvent?.();
			events.push(event);
			if (event.type === "tool_execution_end") options.onEndEvent?.();
		},
	};
	return { runner: new NestedToolCallRunner(host), events };
}

describe("NestedToolCallRunner", () => {
	it("assigns ids below the caller, emits events with the parent id, and records the calls", async () => {
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: Type.Object({}),
			async execute(_id, _params, _signal, onUpdate) {
				onUpdate?.({ content: [{ type: "text", text: "partial" }], details: {} });
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const { runner, events } = createRunner([echo]);
		const updates: unknown[] = [];

		const first = await runner.execute("call", "echo", { a: 1 }, { onUpdate: (partial) => updates.push(partial) });
		const missing = await runner.execute("call", "missing", {});

		expect(first.toolCall.id).toBe("call/1");
		expect(missing).toMatchObject({ toolCall: { id: "call/2" }, isError: true });
		expect(updates).toHaveLength(1);
		expect(events.map((event) => [event.type, event.toolCallId, event.parentToolCallId])).toEqual([
			["tool_execution_start", "call/1", "call"],
			["tool_execution_update", "call/1", "call"],
			["tool_execution_end", "call/1", "call"],
			["tool_execution_start", "call/2", "call"],
			["tool_execution_end", "call/2", "call"],
		]);
		expect(runner.takeRecord("call")?.calls).toEqual({
			calls: [
				{ id: "call/1", name: "echo", arguments: { a: 1 }, status: "ok", durationMs: expect.any(Number) },
				{
					id: "call/2",
					name: "missing",
					arguments: {},
					status: "error",
					durationMs: expect.any(Number),
					error: "Tool missing not found",
				},
			],
			complete: true,
		});
		// The record is taken once.
		expect(runner.takeRecord("call")).toBeUndefined();
		expect(runner.takeRecord("other")).toBeUndefined();
	});

	it("records calls of nested tools on the model-issued call", async () => {
		const leaf: AgentTool = {
			name: "leaf",
			label: "Leaf",
			description: "Leaf",
			parameters: Type.Object({}),
			async execute() {
				return { content: [], details: {} };
			},
		};
		const tools: AgentTool[] = [leaf];
		const { runner } = createRunner(tools);
		tools.push({
			name: "middle",
			label: "Middle",
			description: "Calls leaf",
			parameters: Type.Object({}),
			async execute(toolCallId) {
				await runner.execute(toolCallId, "leaf", {});
				return { content: [], details: {} };
			},
		});

		await runner.execute("call", "middle", {});

		expect(runner.takeRecord("call")?.calls?.calls.map((call) => call.id)).toEqual(["call/1", "call/1/1"]);
	});

	it("sums the usage of nested results at every depth", async () => {
		const leaf: AgentTool = {
			name: "leaf",
			label: "Leaf",
			description: "Leaf",
			parameters: Type.Object({}),
			async execute() {
				return { content: [], details: {}, usage: usage(10, 0.01) };
			},
		};
		const plain: AgentTool = { ...leaf, name: "plain", execute: async () => ({ content: [], details: {} }) };
		const tools: AgentTool[] = [leaf, plain];
		const { runner } = createRunner(tools);
		tools.push({
			name: "middle",
			label: "Middle",
			description: "Calls leaf",
			parameters: Type.Object({}),
			async execute(toolCallId) {
				await runner.execute(toolCallId, "leaf", {});
				// Its own usage only: the leaf's usage is counted once, by the recorder.
				return { content: [], details: {}, usage: usage(5, 0.005) };
			},
		});

		await runner.execute("call", "middle", {});
		await runner.execute("call", "leaf", {});
		await runner.execute("call", "plain", {});
		await runner.execute("free", "plain", {});

		const summary = runner.takeRecord("call");
		expect(summary?.usage?.input).toBe(25);
		expect(summary?.usage?.cost.total).toBeCloseTo(0.025, 10);
		expect(runner.takeRecord("free")).toMatchObject({ calls: { complete: true }, usage: undefined });
	});

	it("serializes concurrent calls to sequential tools", async () => {
		let active = 0;
		let maxActive = { sequential: 0, parallel: 0 };
		const makeTool = (name: "sequential" | "parallel"): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			executionMode: name === "sequential" ? "sequential" : undefined,
			async execute() {
				active++;
				maxActive = { ...maxActive, [name]: Math.max(maxActive[name], active) };
				await new Promise((resolve) => setTimeout(resolve, 5));
				active--;
				return { content: [], details: {} };
			},
		});
		const { runner } = createRunner([makeTool("sequential"), makeTool("parallel")]);

		await Promise.all([1, 2, 3].map(() => runner.execute("call", "sequential", {})));
		await Promise.all([1, 2, 3].map(() => runner.execute("call", "parallel", {})));

		expect(maxActive).toEqual({ sequential: 1, parallel: 3 });
	});
});

describe("nested calls that outlive the call or the run that made them", () => {
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const done = { content: [], details: {} };
	function tool(name: string, execute: AgentTool["execute"], executionMode?: "sequential"): AgentTool {
		return { name, label: name, description: name, parameters: Type.Object({}), executionMode, execute };
	}

	it.each(["takeRecord", "clear"] as const)("never gives an id twice after %s", async (end) => {
		const { runner } = createRunner([]);
		const ids: string[] = [];
		const run = async (callerId: string) => ids.push((await runner.execute(callerId, "missing", {})).toolCall.id);
		await run("call");
		await run("call/1");
		if (end === "clear") runner.clear();
		else runner.takeRecord("call");
		await run("call");
		await run("call/1");
		await run("other");
		expect(ids).toEqual(["call/1", "call/1/1", "call/2", "call/1/2", "other/1"]);
	});

	it("lets a sequential call that outlives the run make its own sequential calls", async () => {
		const tools: AgentTool[] = [];
		const { runner } = createRunner(tools);
		let goOn: () => void = () => {};
		const ran: string[] = [];
		tools.push(
			tool(
				"outer",
				async (id) => {
					await new Promise<void>((resolve) => {
						goOn = resolve;
					});
					await runner.execute(id, "inner", {});
					ran.push("outer");
					return done;
				},
				"sequential",
			),
			tool(
				"inner",
				async () => {
					ran.push("inner");
					return done;
				},
				"sequential",
			),
		);

		const outer = runner.execute("call", "outer", {});
		await settle();
		runner.takeRecord("call");
		runner.clear();
		const next = runner.execute("next", "inner", {});
		goOn();
		await Promise.all([outer, next]);

		// The call of the next run still waits for its turn.
		expect(ran).toEqual(["inner", "outer", "inner"]);
	});

	it("stops waiting for its turn when the signal aborts, and lets nobody pass the call that runs", async () => {
		let finish: () => void = () => {};
		const started: string[] = [];
		const { runner, events } = createRunner([
			tool(
				"slow",
				async (id) => {
					started.push(id);
					if (id === "a/1") {
						await new Promise<void>((resolve) => {
							finish = resolve;
						});
					}
					return done;
				},
				"sequential",
			),
		]);
		const stop = new AbortController();
		const running = runner.execute("a", "slow", {});
		const waiting = runner.execute("b", "slow", {}, { signal: stop.signal });
		const last = runner.execute("c", "slow", {});
		await settle();
		stop.abort();

		expect(await waiting).toMatchObject({
			isError: true,
			result: { content: [{ type: "text", text: "Operation aborted" }] },
		});
		expect(events.filter((event) => event.toolCallId === "b/1").map((event) => event.type)).toEqual([
			"tool_execution_start",
			"tool_execution_end",
		]);
		await settle();
		expect(started).toEqual(["a/1"]);
		finish();
		await Promise.all([running, last]);
		expect(started).toEqual(["a/1", "c/1"]);
		// A signal that is already aborted does not wait either.
		expect((await runner.execute("d", "slow", {}, { signal: stop.signal })).isError).toBe(true);
		expect(started).toEqual(["a/1", "c/1"]);
	});

	it("ends a call that threw as a failed one, and throws on", async () => {
		const { runner, events } = createRunner([
			tool("broken", async () => {
				throw new Error("lost the connection");
			}),
		]);
		await expect(runner.execute("call", "broken", {})).rejects.toThrow("lost the connection");
		expect(events.at(-1)).toMatchObject({ type: "tool_execution_end", toolCallId: "call/1", isError: true });
		expect(runner.takeRecord("call")?.calls).toMatchObject({
			calls: [{ id: "call/1", status: "error", error: "lost the connection" }],
			complete: true,
		});
	});
});

describe("a nested call whose updates cannot be delivered", () => {
	const rejected = vi.fn();
	beforeEach(() => void process.on("unhandledRejection", rejected));
	afterEach(() => {
		process.off("unhandledRejection", rejected);
		rejected.mockClear();
	});

	const lost = (name: string) => () => {
		throw new Error(`lost the ${name}`);
	};
	it.each([
		["the caller throws", { onUpdate: lost("screen") }, undefined, "lost the screen"],
		["the caller rejects", { onUpdate: async () => lost("screen")() }, undefined, "lost the screen"],
		["a listener throws", {}, lost("listener"), "lost the listener"],
		["both throw", { onUpdate: lost("screen") }, lost("listener"), "lost the screen"],
	])("lets the tool finish, ends the call once and throws on when %s", async (_when, options, listener, message) => {
		let finished = false;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: Type.Object({}),
			async execute(_id, _params, _signal, onUpdate) {
				onUpdate?.({ content: [{ type: "text", text: "1" }], details: {} });
				await new Promise((resolve) => setTimeout(resolve, 20));
				onUpdate?.({ content: [{ type: "text", text: "2" }], details: {} });
				finished = true;
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const { runner, events } = createRunner([slow], { onUpdateEvent: listener });

		await expect(runner.execute("call", "slow", {}, options)).rejects.toThrow(message);

		expect(finished).toBe(true);
		expect(rejected).not.toHaveBeenCalled();
		expect(events.filter((event) => event.type === "tool_execution_end")).toMatchObject([
			{ toolCallId: "call/1", isError: false, result: { content: [{ type: "text", text: "done" }] } },
		]);
		expect(runner.takeRecord("call")?.calls).toMatchObject({
			calls: [{ id: "call/1", status: "ok" }],
			complete: true,
		});
	});

	/** A tool that reports two updates and ends. */
	const reporting: AgentTool = {
		name: "reporting",
		label: "reporting",
		description: "reporting",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_id, _params, _signal, onUpdate) {
			for (const text of ["1", "2"]) onUpdate?.({ content: [{ type: "text", text }], details: {} });
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};

	it.each([
		["an update and the final event fail", { onUpdate: lost("screen") }, "lost the screen"],
		["only the final event fails", {}, "lost the end"],
	])("throws the first error when %s", async (_when, options, message) => {
		const { runner, events } = createRunner([reporting], { onEndEvent: lost("end") });
		await expect(runner.execute("call", "reporting", {}, options)).rejects.toThrow(message);
		expect(events.filter((event) => event.type === "tool_execution_end")).toHaveLength(1);
	});

	it("ends a call whose start could not be announced, without running its tool", async () => {
		const execute = vi.fn(reporting.execute);
		let isLost = true;
		const { runner, events } = createRunner([{ ...reporting, execute }], {
			onStartEvent: () => {
				if (isLost) lost("listener")();
			},
		});

		await expect(runner.execute("call", "reporting", {})).rejects.toThrow("lost the listener");

		expect(execute).not.toHaveBeenCalled();
		expect(events).toMatchObject([{ type: "tool_execution_end", toolCallId: "call/1", isError: true }]);
		expect(runner.takeRecord("call")?.calls).toMatchObject({
			calls: [{ id: "call/1", status: "error", error: "lost the listener" }],
			complete: true,
		});
		// The queue of sequential tools is free for the next call.
		isLost = false;
		expect((await runner.execute("call", "reporting", {})).isError).toBe(false);
	}, 2_000);

	it("does not wait for a caller whose update never settles, and keeps the updates in order", async () => {
		const { runner, events } = createRunner([reporting]);
		const received: unknown[] = [];
		const onUpdate = (partial: { content: unknown }) => {
			received.push(partial.content);
			return new Promise<void>(() => {});
		};

		// The second call waits for its turn in the queue.
		const outcomes = await Promise.all(["a", "b"].map((id) => runner.execute(id, "reporting", {}, { onUpdate })));

		expect(outcomes.map((outcome) => outcome.isError)).toEqual([false, false]);
		const texts = ["1", "2", "1", "2"].map((text) => [{ type: "text", text }]);
		expect(received).toEqual(texts);
		const updates = events.filter((event) => event.type === "tool_execution_update");
		expect(updates.map((event) => event.partialResult.content)).toEqual(texts);
	}, 2_000);

	it("handles an update that rejects after the call has ended", async () => {
		const { runner } = createRunner([reporting]);
		let reject: (error: Error) => void = () => {};
		const onUpdate = () =>
			new Promise<void>((_resolve, rejectUpdate) => {
				reject = rejectUpdate;
			});

		expect((await runner.execute("call", "reporting", {}, { onUpdate })).isError).toBe(false);
		reject(new Error("lost the screen"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(rejected).not.toHaveBeenCalled();
	}, 2_000);
});

describe("NestedCallRecorder", () => {
	const call = (id: string, args: AgentToolCall["arguments"]): AgentToolCall => ({
		type: "toolCall",
		id,
		name: "t",
		arguments: args,
	});

	it("omits oversized arguments and drops calls beyond the limit", () => {
		const recorder = new NestedCallRecorder();
		expect(recorder.snapshot()).toBeUndefined();
		const small = recorder.start(call("a", { x: 1 }));
		recorder.finish(small, false, "");
		expect(recorder.snapshot()).toEqual({
			calls: [{ id: "a", name: "t", arguments: { x: 1 }, status: "ok", durationMs: expect.any(Number) }],
			complete: true,
		});

		const big = recorder.start(call("b", { text: "x".repeat(NESTED_CALL_LIMITS.maxArgumentBytesPerCall) }));
		recorder.finish(big, true, "e".repeat(1000));
		const snapshot = recorder.snapshot();
		expect(snapshot?.complete).toBe(false);
		expect(snapshot?.calls[1]).toMatchObject({ id: "b", status: "error" });
		expect(snapshot?.calls[1].arguments).toBeUndefined();
		expect(snapshot?.calls[1].argumentsBytes).toBeGreaterThan(NESTED_CALL_LIMITS.maxArgumentBytesPerCall);
		expect(snapshot?.calls[1].error).toHaveLength(NESTED_CALL_LIMITS.maxErrorChars);

		for (let i = 0; i < NESTED_CALL_LIMITS.maxCalls; i++)
			recorder.finish(recorder.start(call(`c${i}`, {})), false, "");
		expect(recorder.snapshot()?.calls).toHaveLength(NESTED_CALL_LIMITS.maxCalls);
	});

	it("caps the total argument size and marks unfinished calls incomplete", () => {
		const recorder = new NestedCallRecorder();
		const chunk = { text: "x".repeat(7000) };
		const records = Array.from({ length: 6 }, (_, i) => recorder.start(call(`c${i}`, chunk)));
		const snapshot = recorder.snapshot();
		// 32 KiB fits four 7000-byte argument objects.
		expect(snapshot?.calls.filter((entry) => entry.arguments !== undefined)).toHaveLength(4);
		expect(snapshot?.calls.every((entry) => entry.status === "unfinished")).toBe(true);
		expect(snapshot?.complete).toBe(false);
		expect(records).toHaveLength(6);
	});
});
