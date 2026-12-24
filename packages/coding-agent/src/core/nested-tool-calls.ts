/**
 * Tool calls that a tool makes while it runs (`ctx.executeTool()`), for example from codemode
 * scripts. The agent loop does not know about them: the session runs each one through the agent's
 * tool pipeline (`runToolCall`) with its own hooks, emits `tool_execution_*` events with
 * `parentToolCallId`, and records the calls and their usage on the model-issued call's tool result
 * message.
 *
 * Nothing here runs until a tool calls `ctx.executeTool()`.
 */

import type {
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@relay-harness/agent-core";
import type { JsonObject, NestedToolCallRecord, NestedToolCalls, TextContent, Usage } from "@relay-harness/ai";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { combineUsage } from "./usage-totals.ts";

/**
 * Limits of the nested-call record on a tool result: arguments
 * over the per-call or total size are omitted, calls beyond the count are dropped, and the record
 * is marked incomplete when any of that happens.
 */
export const NESTED_CALL_LIMITS = {
	maxCalls: 256,
	maxArgumentBytesPerCall: 8 * 1024,
	maxArgumentBytesTotal: 32 * 1024,
	maxErrorChars: 500,
} as const;

const encoder = new TextEncoder();

/** What the nested calls of one model-issued tool call leave on its tool result message. */
export interface NestedCallSummary {
	/** Becomes `nestedCalls`. Undefined when no nested call was made. */
	calls: NestedToolCalls | undefined;
	/** Summed `usage` of the nested results, added to the message's `usage`. */
	usage: Usage | undefined;
}

/**
 * Collects the nested calls of one model-issued tool call, including calls made by nested tools.
 * The snapshot becomes `nestedCalls` on the tool result message.
 */
export class NestedCallRecorder {
	private readonly calls: NestedToolCallRecord[] = [];
	private readonly startedAt = new Map<NestedToolCallRecord, number>();
	private complete = true;
	private argumentBytes = 0;
	/** Summed usage of every nested result, including calls dropped from the record. */
	private usage: Usage | undefined;

	/** Record a call as it starts. Returns undefined when the call is dropped. */
	start(toolCall: AgentToolCall): NestedToolCallRecord | undefined {
		if (this.calls.length >= NESTED_CALL_LIMITS.maxCalls) {
			this.complete = false;
			return undefined;
		}
		const record: NestedToolCallRecord = { id: toolCall.id, name: toolCall.name, status: "unfinished" };
		const json = JSON.stringify(toolCall.arguments ?? {});
		const bytes = encoder.encode(json).length;
		if (
			bytes > NESTED_CALL_LIMITS.maxArgumentBytesPerCall ||
			this.argumentBytes + bytes > NESTED_CALL_LIMITS.maxArgumentBytesTotal
		) {
			record.argumentsBytes = bytes;
			this.complete = false;
		} else {
			record.arguments = JSON.parse(json) as JsonObject;
			this.argumentBytes += bytes;
		}
		this.calls.push(record);
		this.startedAt.set(record, performance.now());
		return record;
	}

	finish(record: NestedToolCallRecord | undefined, isError: boolean, errorText: string): void {
		if (!record) return;
		record.status = isError ? "error" : "ok";
		record.durationMs = Math.round(performance.now() - (this.startedAt.get(record) ?? performance.now()));
		this.startedAt.delete(record);
		if (isError && errorText) record.error = errorText.slice(0, NESTED_CALL_LIMITS.maxErrorChars);
	}

	addUsage(usage: Usage): void {
		this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
	}

	get totalUsage(): Usage | undefined {
		return this.usage;
	}

	/** Copy of the record so far, or undefined when no nested call was made. */
	snapshot(): NestedToolCalls | undefined {
		if (this.calls.length === 0 && this.complete) return undefined;
		const calls = this.calls.map((call) => ({ ...call }));
		return { calls, complete: this.complete && calls.every((call) => call.status !== "unfinished") };
	}
}

export interface NestedToolCallOptions {
	/** Defaults to the calling tool's signal. */
	signal?: AbortSignal;
	/** Receives partial results of the nested tool, in addition to `tool_execution_update` events. */
	onUpdate?: AgentToolUpdateCallback;
}

/** `tool_execution_*` events of nested calls. */
export type NestedToolExecutionEvent =
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown; parentToolCallId: string }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: unknown;
			partialResult: AgentToolResult<unknown>;
			parentToolCallId: string;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: AgentToolResult<unknown>;
			isError: boolean;
			parentToolCallId: string;
	  };

export interface NestedToolCallHost {
	/** Tools nested calls resolve against. */
	getTools(): readonly AgentTool[];
	/** Whether every nested call runs exclusively, as when the agent executes tool calls sequentially. */
	isSequential(): boolean;
	/** Run the call through the tool pipeline, with hooks that report `parentToolCallId`. */
	runToolCall(
		toolCall: AgentToolCall,
		parentToolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate: (partialResult: AgentToolResult<unknown>) => Promise<void>,
	): Promise<AgentToolCallOutcome>;
	emit(event: NestedToolExecutionEvent): Promise<void>;
}

/** Calls below one model-issued call share its recorder. */
interface CallScope {
	recorder: NestedCallRecorder;
	/** Set while the nested call that owns the scope runs. Its own calls need the scope until it ends. */
	running: boolean;
	/** Set inside a call that holds the exclusive queue, so its own nested calls do not wait on it. */
	holdsQueue: boolean;
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function failedOutcome(toolCall: AgentToolCall, message: string): AgentToolCallOutcome {
	return { toolCall, result: { content: [{ type: "text", text: message }], details: {} }, isError: true };
}

export class NestedToolCallRunner {
	private readonly host: NestedToolCallHost;
	/** Scopes by the id of the calling tool call. */
	private readonly scopes = new Map<string, CallScope>();
	/**
	 * How many calls each caller has made. It outlives the scopes: a caller can make calls after its record
	 * was taken, and the harness and the event listeners tell running calls apart by their id.
	 */
	private readonly callCounts = new Map<string, number>();
	/** Serializes nested calls that must not run concurrently. */
	private queueTail: Promise<void> = Promise.resolve();

	constructor(host: NestedToolCallHost) {
		this.host = host;
	}

	/**
	 * Run `name` on behalf of the call `callerId`. The nested call gets the id `<callerId>/<n>`, which no
	 * other call of the session gets. Never rejects for tool failures: they come back as `isError: true`.
	 */
	async execute(
		callerId: string,
		name: string,
		args: unknown,
		options: NestedToolCallOptions = {},
	): Promise<AgentToolCallOutcome> {
		let scope = this.scopes.get(callerId);
		if (!scope) {
			scope = { recorder: new NestedCallRecorder(), running: false, holdsQueue: false };
			this.scopes.set(callerId, scope);
		}
		const count = (this.callCounts.get(callerId) ?? 0) + 1;
		this.callCounts.set(callerId, count);
		const toolCall: AgentToolCall = {
			type: "toolCall",
			id: `${callerId}/${count}`,
			name,
			arguments: (args ?? {}) as AgentToolCall["arguments"],
		};
		const record = scope.recorder.start(toolCall);
		let failure: { error: unknown } | undefined;
		// Nobody handles an event that fails while the tool runs, which would end the process. The tool
		// goes on and the call gets its result; the caller gets the first error once the call has ended.
		const deliver = async (send: () => unknown) => {
			try {
				await send();
			} catch (error) {
				failure ??= { error };
			}
		};
		await deliver(() =>
			this.host.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: name,
				args: toolCall.arguments,
				parentToolCallId: callerId,
			}),
		);

		const exclusive =
			failure === undefined &&
			!scope.holdsQueue &&
			(this.host.isSequential() ||
				this.host.getTools().find((tool) => tool.name === name)?.executionMode === "sequential");
		let release: (() => void) | undefined;
		let stopped = false;
		if (exclusive) {
			const previous = this.queueTail;
			const own = new Promise<void>((resolve) => {
				release = resolve;
			});
			// A call that stops waiting ends before the one it waited for, and must not let others pass that one.
			this.queueTail = previous.then(() => own);
			stopped = await raceWithAbortSignal(previous, options.signal).then(
				() => false,
				() => true,
			);
		}
		this.scopes.set(toolCall.id, {
			recorder: scope.recorder,
			running: true,
			holdsQueue: scope.holdsQueue || exclusive,
		});
		let outcome: AgentToolCallOutcome;
		try {
			// A call whose start could not be announced does not run its tool, but it ends like any other.
			if (failure) throw failure.error;
			outcome = stopped
				? failedOutcome(toolCall, "Operation aborted")
				: await this.host.runToolCall(toolCall, callerId, options.signal, async (partialResult) => {
						// Not awaited: a caller whose promise never settles would hold the call, and the queue with it.
						void deliver(() => options.onUpdate?.(partialResult));
						await deliver(() =>
							this.host.emit({
								type: "tool_execution_update",
								toolCallId: toolCall.id,
								toolName: name,
								args: toolCall.arguments,
								partialResult,
								parentToolCallId: callerId,
							}),
						);
					});
		} catch (error) {
			// Not a failure of the tool, for example a workspace that cannot be measured. The call ends all the same.
			failure ??= { error };
			outcome = failedOutcome(toolCall, error instanceof Error ? error.message : String(error));
		} finally {
			this.scopes.delete(toolCall.id);
			release?.();
		}

		scope.recorder.finish(record, outcome.isError, textOf(outcome.result));
		// Nested results are not persisted, so their usage is only counted through the recorder.
		if (outcome.result.usage) scope.recorder.addUsage(outcome.result.usage);
		// A listener that fails here must not replace the first error.
		await deliver(() =>
			this.host.emit({
				type: "tool_execution_end",
				toolCallId: toolCall.id,
				toolName: name,
				result: outcome.result,
				isError: outcome.isError,
				parentToolCallId: callerId,
			}),
		);
		if (failure) throw failure.error;
		return outcome;
	}

	/** Remove and return the record of the nested calls a model-issued call made. */
	takeRecord(toolCallId: string): NestedCallSummary | undefined {
		const scope = this.scopes.get(toolCallId);
		this.scopes.delete(toolCallId);
		if (!scope) return undefined;
		return { calls: scope.recorder.snapshot(), usage: scope.recorder.totalUsage };
	}

	/** Drop the scopes of the calls that ended. A nested call that still runs keeps its own until it ends. */
	clear(): void {
		for (const [callerId, scope] of this.scopes) {
			if (!scope.running) this.scopes.delete(callerId);
		}
	}
}
