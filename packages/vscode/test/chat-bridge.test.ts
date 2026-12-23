import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ChatBridge,
	type ChatBridgeDeps,
	pickWorkspaceFolder,
	sanitizeCommand,
	type WebviewPort,
} from "../src/host/chat-bridge.ts";
import { type ExitInfo, type RelayChannel, RelayRequestError, type RelayResponse } from "../src/host/relay-process.ts";
import type { ResolveResult } from "../src/host/resolve-command.ts";
import { COMMAND_SHAPES, type HostToWebview, type RelayStatus } from "../src/shared/protocol.ts";

interface PendingRequest {
	type: string;
	timeoutMs: number | undefined;
	resolve(): void;
	reject(error: RelayRequestError): void;
}

class FakeChannel implements RelayChannel {
	started = false;
	pid: number | undefined = 4321;
	sent: object[] = [];
	requests: PendingRequest[] = [];
	stops: (number | undefined)[] = [];
	accepts = true;
	finishStop: (() => void) | undefined;
	holdStop = false;
	private message: (message: unknown) => void = () => {};
	private exit: (info: ExitInfo) => void = () => {};
	private stderr: (line: string) => void = () => {};

	start(): void {
		this.started = true;
	}
	send(command: object): boolean {
		if (this.accepts) this.sent.push(command);
		return this.accepts;
	}
	request(command: { type: string }, timeoutMs?: number): Promise<RelayResponse> {
		return new Promise((resolve, reject) => {
			if (timeoutMs !== undefined) {
				setTimeout(() => reject(new RelayRequestError("timeout", `${command.type} timed out`)), timeoutMs);
			}
			this.requests.push({
				type: command.type,
				timeoutMs,
				resolve: () => resolve({ type: "response", command: command.type, success: true }),
				reject,
			});
		});
	}
	onMessage(listener: (message: unknown) => void): void {
		this.message = listener;
	}
	onExit(listener: (info: ExitInfo) => void): void {
		this.exit = listener;
	}
	onStderr(listener: (line: string) => void): void {
		this.stderr = listener;
	}
	stop(graceMs?: number): Promise<void> {
		this.stops.push(graceMs);
		if (!this.holdStop) return Promise.resolve();
		return new Promise((resolve) => {
			this.finishStop = resolve;
		});
	}

	emit(message: unknown): void {
		this.message(message);
	}
	emitExit(info: Partial<ExitInfo> = {}): void {
		this.exit({ code: 1, signal: null, stderrTail: [], requested: false, ...info });
	}
	emitStderr(line: string): void {
		this.stderr(line);
	}
}

class FakePort implements WebviewPort {
	posted: HostToWebview[] = [];
	visible = true;
	result: "true" | "false" | "reject" = "true";

	post(message: HostToWebview): Promise<boolean> {
		this.posted.push(message);
		if (this.result === "reject") return Promise.reject(new Error("disposed"));
		return Promise.resolve(this.result === "true");
	}
	statuses(): RelayStatus[] {
		return this.posted.flatMap((message) => (message.kind === "status" ? [message.status] : []));
	}
	records(): unknown[] {
		return this.posted.flatMap((message) => (message.kind === "rpc" ? [message.message] : []));
	}
	notices(): string[] {
		return this.posted.flatMap((message) => (message.kind === "notice" ? [message.text] : []));
	}
	clear(): void {
		this.posted = [];
	}
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const found: ResolveResult = { ok: true, command: "/usr/bin/relay", args: ["--mode", "rpc"], source: "path" };
const confirm = { type: "extension_ui_request", id: "c1", method: "confirm", title: "Allow?", message: "why\n\nls" };

function setup(overrides: Partial<ChatBridgeDeps> = {}) {
	const channels: FakeChannel[] = [];
	const logs: string[] = [];
	const deps = {
		resolveFolder: vi.fn<() => string | undefined>(() => "/work"),
		resolveCommand: vi.fn<() => ResolveResult>(() => found),
		createProcess: vi.fn<ChatBridgeDeps["createProcess"]>(() => {
			const channel = new FakeChannel();
			channels.push(channel);
			return channel;
		}),
		log: (line: string) => logs.push(line),
		notifyApproval: vi.fn(),
		...overrides,
	};
	const bridge = new ChatBridge(deps);
	const port = new FakePort();
	const channel = () => channels[channels.length - 1];
	const rpc = (command: Record<string, unknown>) => bridge.handle({ kind: "rpc", command });
	return { bridge, deps, port, channels, channel, logs, rpc };
}

async function answerProbe(channel: FakeChannel) {
	for (const request of channel.requests) request.resolve();
	await flush();
}

async function ready(overrides: Partial<ChatBridgeDeps> = {}) {
	const context = setup(overrides);
	context.bridge.attach(context.port);
	await answerProbe(context.channel());
	context.port.clear();
	return context;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("start-up probe and status", () => {
	it("a probe that succeeds sets ready and posts the status", async () => {
		const { bridge, port, channel, deps } = setup();

		bridge.attach(port);
		expect(channel().started).toBe(true);
		expect(channel().requests.map((r) => [r.type, r.timeoutMs])).toEqual([
			["get_state", 15_000],
			["list_sessions", 15_000],
		]);
		await answerProbe(channel());

		expect(deps.createProcess).toHaveBeenCalledWith("/usr/bin/relay", ["--mode", "rpc"], "/work");
		expect(port.statuses()).toEqual([{ state: "starting" }, { state: "ready", cwd: "/work" }]);
		expect(bridge.status).toEqual({ state: "ready", cwd: "/work" });
	});

	it("a success:false answer to a probe command sets failed/incompatible with relay's error text", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		channel().requests[0].reject(new RelayRequestError("failed", "Unknown command: get_state"));
		await flush();

		expect(bridge.status).toEqual({ state: "failed", reason: "incompatible", detail: "Unknown command: get_state" });
	});

	it("a second probe command that fails sets failed/incompatible", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		channel().requests[0].resolve();
		channel().requests[1].reject(new RelayRequestError("failed", "Unknown command: list_sessions"));
		await flush();

		expect(bridge.status).toMatchObject({ state: "failed", reason: "incompatible" });
		expect(port.statuses()).toHaveLength(2);
	});

	it("a probe with no answer in 15 s kills relay and sets failed/spawn_error", async () => {
		vi.useFakeTimers();
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		await vi.advanceTimersByTimeAsync(14_999);
		expect(bridge.status).toEqual({ state: "starting" });
		await vi.advanceTimersByTimeAsync(1);

		expect(bridge.status).toEqual({ state: "failed", reason: "spawn_error", detail: "did not answer" });
		expect(channel().stops).toEqual([0]);
	});

	it("a probe timeout increases the generation, posts one failed/spawn_error and stops the channel with grace 0", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);
		port.clear();

		channel().requests[0].reject(new RelayRequestError("timeout", "get_state timed out"));
		await flush();
		// Everything the old process still reports belongs to an earlier generation.
		channel().requests[1].reject(new RelayRequestError("timeout", "list_sessions timed out"));
		channel().emitExit({ requested: true });
		channel().emit({ type: "agent_start" });
		await flush();

		expect(port.posted).toEqual([
			{ kind: "status", status: { state: "failed", reason: "spawn_error", detail: "did not answer" } },
		]);
		expect(channel().stops).toEqual([0]);
	});

	it("an exit during starting sets failed/spawn_error with the stderr tail and posts one status", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);
		port.clear();

		channel().emitExit({ code: 4, stderrTail: ["first", "second"] });
		for (const request of channel().requests) {
			request.reject(new RelayRequestError("closed", "relay is not running"));
		}
		await flush();

		expect(port.statuses()).toEqual([{ state: "failed", reason: "spawn_error", detail: "first\nsecond" }]);
	});

	it("an exit with an empty tail names the exit code", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		channel().emitExit({ code: 7 });

		expect(bridge.status).toEqual({ state: "failed", reason: "spawn_error", detail: "process exited with code 7" });
	});

	it("probe answers that settle just before the exit report do not set ready", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		for (const request of channel().requests) request.resolve();
		channel().emitExit({ code: 2 });
		await flush();

		expect(bridge.status).toMatchObject({ state: "failed", reason: "spawn_error" });
	});

	it("an exit during starting with spawnError ENOENT sets failed/not_found", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);

		channel().emitExit({ code: null, spawnError: "ENOENT" });

		expect(bridge.status).toEqual({ state: "failed", reason: "not_found", detail: "/usr/bin/relay" });
	});

	it("a resolveCommand miss sets failed/not_found with the tried paths", async () => {
		const { bridge, port, channels } = setup({
			resolveCommand: () => ({ ok: false, reason: "not_found", tried: ["/a", "/b"], missing: "relay" }),
		});

		bridge.attach(port);

		expect(bridge.status).toEqual({ state: "failed", reason: "not_found", detail: "/a\n/b" });
		expect(channels).toHaveLength(0);
	});

	it("a resolveCommand miss for node says which setting needs it", () => {
		const { bridge, port } = setup({
			resolveCommand: () => ({
				ok: false,
				reason: "not_found",
				tried: ["/a"],
				missing: "node",
				setting: "/src/cli.js",
			}),
		});

		bridge.attach(port);

		expect(bridge.status).toMatchObject({
			detail: "Node was not found on PATH (needed to run /src/cli.js).\n/a",
		});
	});

	it("no folder sets failed/no_folder without spawning", () => {
		const { bridge, port, deps } = setup({ resolveFolder: () => undefined });

		bridge.attach(port);

		expect(bridge.status).toMatchObject({ state: "failed", reason: "no_folder" });
		expect(deps.createProcess).not.toHaveBeenCalled();
	});

	it("a createProcess that throws sets failed/spawn_error", () => {
		const { bridge, port } = setup({
			createProcess: () => {
				throw new Error("bad options");
			},
		});

		bridge.attach(port);

		expect(bridge.status).toEqual({ state: "failed", reason: "spawn_error", detail: "bad options" });
	});
});

describe("workspace folders", () => {
	const file = { scheme: "file", fsPath: "/work" };
	const remote = { scheme: "untitled", fsPath: "/other" };

	it("pickWorkspaceFolder gives no path for a non-file first folder even when the second is a file", () => {
		const folders = [remote, file];

		expect(pickWorkspaceFolder(folders[0])).toBeUndefined();
		expect(pickWorkspaceFolder(undefined)).toBeUndefined();
	});

	it("pickWorkspaceFolder gives the path of a file first folder", () => {
		expect(pickWorkspaceFolder(file)).toBe("/work");
	});
});

describe("allowlist", () => {
	it("commands outside the allowlist are answered with an error and never sent", async () => {
		const { port, channel, rpc } = await ready();

		for (const type of ["bash", "export_html", "login", "set_harness_setting", "get_settings", "toString"]) {
			port.clear();
			rpc({ id: "ui-9", type, command: "rm -rf /" });

			expect(port.records()).toEqual([
				{ type: "response", id: "ui-9", command: type, success: false, error: "Command not allowed" },
			]);
		}
		expect(channel().sent).toEqual([]);
	});

	it("a non-string type is rejected and answered with an empty command", async () => {
		const { port, channel, rpc, bridge } = await ready();

		rpc({ id: "ui-1", type: 7 });
		bridge.handle({ kind: "rpc", command: null });

		expect(port.records()).toEqual([
			{ type: "response", id: "ui-1", command: "", success: false, error: "Command not allowed" },
			{ type: "response", command: "", success: false, error: "Command not allowed" },
		]);
		expect(channel().sent).toEqual([]);
	});

	it("an allowed command while not ready is answered relay is not running", () => {
		const { port, channel, rpc, bridge } = setup();
		bridge.attach(port);
		port.clear();

		rpc({ id: "ui-1", type: "get_state" });

		expect(port.records()).toEqual([
			{ type: "response", id: "ui-1", command: "get_state", success: false, error: "relay is not running" },
		]);
		expect(channel().sent).toEqual([]);
	});

	it("an allowed command that relay cannot take is answered relay is not running", async () => {
		const { port, channel, rpc } = await ready();
		channel().accepts = false;

		rpc({ id: "ui-1", type: "abort" });

		expect(port.records()).toMatchObject([{ success: false, error: "relay is not running" }]);
	});

	it("every allowlisted command type appears in rpc-types.ts (the file is read as text)", () => {
		const source = readFileSync(new URL("../../coding-agent/src/modes/rpc/rpc-types.ts", import.meta.url), "utf8");

		expect(Object.keys(COMMAND_SHAPES)).toHaveLength(12);
		for (const type of Object.keys(COMMAND_SHAPES)) expect(source).toContain(`type: "${type}"`);
	});

	it("extra fields on an allowlisted command are dropped", async () => {
		const { channel, rpc } = await ready();

		rpc({ id: "ui-1", type: "prompt", message: "", streamingBehavior: "steer", extra: true });
		rpc({ type: "set_model", provider: "p", modelId: "m", more: 1 });

		expect(channel().sent).toEqual([
			{ id: "ui-1", type: "prompt", message: "" },
			{ type: "set_model", provider: "p", modelId: "m" },
		]);
	});

	it("a command with images or parentSession is rejected", () => {
		expect(sanitizeCommand({ type: "prompt", message: "a", images: [] })).toEqual({ ok: false, command: "prompt" });
		expect(sanitizeCommand({ type: "new_session", parentSession: "/x" })).toEqual({
			ok: false,
			command: "new_session",
		});
		expect(sanitizeCommand({ type: "abort", images: [] })).toMatchObject({ ok: false });
		expect(sanitizeCommand({ type: "get_state", parentSession: "/x" })).toMatchObject({ ok: false });
	});

	it("a command with a missing required field or a field of the wrong type is rejected", () => {
		const invalid = [
			{ type: "prompt" },
			{ type: "steer", message: 1 },
			{ type: "set_model", provider: "p" },
			{ type: "set_model", provider: "", modelId: "m" },
			{ type: "set_thinking_level", level: "" },
			{ type: "switch_session", sessionPath: 3 },
		];

		for (const command of invalid) {
			expect(sanitizeCommand(command)).toEqual({ ok: false, command: command.type });
		}
		expect(sanitizeCommand({ type: "switch_session", sessionPath: "/s" })).toEqual({
			ok: true,
			command: { type: "switch_session", sessionPath: "/s" },
		});
	});

	it("steer keeps only message and rejects images", () => {
		expect(sanitizeCommand({ id: "ui-1", type: "steer", message: "go", other: 1 })).toEqual({
			ok: true,
			command: { id: "ui-1", type: "steer", message: "go" },
		});
		expect(sanitizeCommand({ type: "steer", message: "go", images: [] })).toMatchObject({ ok: false });
	});

	it("a webview id that starts with host- is rejected", async () => {
		const { channel, rpc } = await ready();

		rpc({ id: "host-1", type: "get_state" });

		expect(channel().sent).toEqual([]);
	});

	it("a rejection answer carries the id only when it is a string without the host- prefix", () => {
		expect(sanitizeCommand({ id: "ui-1", type: "bash" })).toEqual({ ok: false, id: "ui-1", command: "bash" });
		expect(sanitizeCommand({ id: "host-1", type: "abort" })).toEqual({ ok: false, command: "abort" });
		expect(sanitizeCommand({ id: 5, type: "abort" })).toEqual({ ok: false, command: "abort" });
	});

	it("a message with an unknown kind is dropped and logged", async () => {
		const { bridge, port, channel, logs } = await ready();
		logs.length = 0;

		bridge.handle({ kind: "exec" });
		bridge.handle("ready");
		bridge.handle(null);

		expect(port.posted).toEqual([]);
		expect(channel().sent).toEqual([]);
		expect(logs).toHaveLength(3);
	});
});

describe("UI requests and approvals", () => {
	const answer = (id: unknown, rest: Record<string, unknown> = {}) => ({ kind: "ui_response", id, ...rest });

	it("a confirm request is forwarded and stored, and re-sent when the webview posts ready again", async () => {
		const { bridge, port, channel } = await ready();

		channel().emit(confirm);
		bridge.handle({ kind: "ready" });

		expect(port.posted).toEqual([
			{ kind: "rpc", message: confirm },
			{ kind: "status", status: { state: "ready", cwd: "/work" } },
			{ kind: "rpc", message: confirm },
		]);
	});

	it("ui_response for an unknown id is dropped; for a known id builds extension_ui_response with only id and confirmed", async () => {
		const { bridge, channel } = await ready();
		channel().emit(confirm);

		bridge.handle(answer("other", { confirmed: true }));
		bridge.handle(answer("c1", { confirmed: true, value: "x" }));
		bridge.handle(answer("c1", { confirmed: true }));

		expect(channel().sent).toEqual([{ type: "extension_ui_response", id: "c1", confirmed: true }]);
	});

	it("ui_response confirms only on confirmed === true; cancelled true yields cancelled; both absent denies", async () => {
		const { bridge, channel } = await ready();
		const cases: [Record<string, unknown>, Record<string, unknown>][] = [
			[{ confirmed: true }, { confirmed: true }],
			[{ confirmed: "true" }, { confirmed: false }],
			[{ confirmed: true, cancelled: true }, { cancelled: true }],
			[{}, { confirmed: false }],
		];

		for (const [input, expected] of cases) {
			channel().sent = [];
			channel().emit(confirm);
			bridge.handle(answer("c1", input));

			expect(channel().sent).toEqual([{ type: "extension_ui_response", id: "c1", ...expected }]);
		}
	});

	it("ui_response with a non-string id is dropped", async () => {
		const { bridge, channel } = await ready();
		channel().emit(confirm);

		bridge.handle(answer(1, { confirmed: true }));

		expect(channel().sent).toEqual([]);
	});

	it("a late ui_response after a restart is discarded", async () => {
		const { bridge, channels, channel } = await ready();
		channel().emit(confirm);
		await bridge.restart();
		await answerProbe(channel());

		bridge.handle(answer("c1", { confirmed: true }));

		expect(channels.map((each) => each.sent)).toEqual([[], []]);
	});

	it("select, input and editor requests are answered cancelled by the host and the webview gets a notice", async () => {
		const { port, channel } = await ready();

		for (const method of ["select", "input", "editor"]) {
			channel().emit({ type: "extension_ui_request", id: method, method, title: "t" });
		}

		expect(channel().sent).toEqual(
			["select", "input", "editor"].map((id) => ({ type: "extension_ui_response", id, cancelled: true })),
		);
		expect(port.notices()).toEqual(Array(3).fill("An extension asked for input; cancelled"));
		expect(port.records()).toEqual([]);
	});

	it("setStatus, setWidget, setTitle and set_editor_text are dropped", async () => {
		const { port, channel } = await ready();

		for (const method of ["setStatus", "setWidget", "setTitle", "set_editor_text"]) {
			channel().emit({ type: "extension_ui_request", id: method, method, text: "x" });
		}

		expect(port.posted).toEqual([]);
		expect(channel().sent).toEqual([]);
	});

	it("an unlisted ui method is logged and dropped", async () => {
		const { port, channel, logs } = await ready();
		logs.length = 0;

		channel().emit({ type: "extension_ui_request", id: "u", method: "openUrl" });

		expect(port.posted).toEqual([]);
		expect(logs).toEqual([expect.stringContaining("openUrl")]);
	});

	it("a confirm that carries timeout is stored and forwarded like any other", async () => {
		const { bridge, port, channel } = await ready();
		const timed = { ...confirm, timeout: 5 };

		channel().emit(timed);
		bridge.handle({ kind: "ready" });

		expect(port.records()).toEqual([timed, timed]);
	});

	it("notify is forwarded as a toast record", async () => {
		const { port, channel } = await ready();
		const notify = { type: "extension_ui_request", id: "n", method: "notify", message: "hi" };

		channel().emit(notify);

		expect(port.records()).toEqual([notify]);
	});

	it("a confirm raised when the view is not visible calls notifyApproval", async () => {
		const { bridge, port, channel, deps } = await ready();
		channel().emit(confirm);
		expect(deps.notifyApproval).not.toHaveBeenCalled();

		port.visible = false;
		channel().emit({ ...confirm, id: "c2" });
		bridge.attach(undefined);
		channel().emit({ ...confirm, id: "c3" });

		expect(deps.notifyApproval).toHaveBeenCalledTimes(2);
	});

	it("agent_end clears pending approvals, so the next ready message does not re-send them", async () => {
		const { bridge, port, channel } = await ready();
		channel().emit(confirm);
		channel().emit({ type: "agent_end" });
		port.clear();

		bridge.handle({ kind: "ready" });
		bridge.handle(answer("c1", { confirmed: true }));

		expect(port.records()).toEqual([]);
		expect(channel().sent).toEqual([]);
	});

	it("a successful abort response clears pending approvals", async () => {
		const { bridge, port, channel } = await ready();
		channel().emit(confirm);
		channel().emit({ type: "response", id: "ui-1", command: "abort", success: false, error: "no" });
		port.clear();
		bridge.handle({ kind: "ready" });
		expect(port.records()).toEqual([confirm]);

		const aborted = { type: "response", id: "ui-2", command: "abort", success: true };
		channel().emit(aborted);
		port.clear();
		bridge.handle({ kind: "ready" });

		expect(port.records()).toEqual([]);
	});

	it("a response without an id is forwarded", async () => {
		const { port, channel } = await ready();
		const response = { type: "response", command: "parse", success: false, error: "bad line" };

		channel().emit(response);

		expect(port.records()).toEqual([response]);
	});

	it("host- ids are consumed; ui- ids are forwarded", async () => {
		const { port, channel } = await ready();
		const ui = { type: "response", id: "ui-1", command: "get_state", success: true };

		channel().emit({ ...ui, id: "host-9" });
		channel().emit(ui);

		expect(port.records()).toEqual([ui]);
	});

	it("open_settings reaching the bridge is logged and dropped", async () => {
		const { bridge, port, channel, logs } = await ready();
		logs.length = 0;

		bridge.handle({ kind: "open_settings" });

		expect(logs).toEqual([expect.stringContaining("open_settings")]);
		expect(port.posted).toEqual([]);
		expect(channel().sent).toEqual([]);
	});
});

const notRunning = (id: string, command: string) => ({
	type: "response",
	id,
	command,
	success: false,
	error: "relay is not running",
});

describe("pending webview commands", () => {
	it("a crash answers every unanswered command with relay is not running, before the exited status", async () => {
		const { port, channel, rpc } = await ready();
		rpc({ id: "ui-1", type: "get_state" });
		rpc({ id: "ui-2", type: "prompt", message: "hi" });
		rpc({ id: "ui-3", type: "abort" });
		rpc({ type: "get_messages" });
		channel().emit({ type: "response", id: "ui-1", command: "get_state", success: true });
		port.clear();

		channel().emitExit({ code: 3 });

		expect(port.records()).toEqual([notRunning("ui-2", "prompt"), notRunning("ui-3", "abort")]);
		expect(port.posted.map((message) => message.kind)).toEqual(["rpc", "rpc", "status"]);
	});

	it("stop() answers every unanswered command once", async () => {
		const { bridge, port, channel, rpc } = await ready();
		rpc({ id: "ui-1", type: "abort" });
		port.clear();

		await bridge.stop();
		channel().emitExit({ requested: true });
		await bridge.stop();

		expect(port.records()).toEqual([notRunning("ui-1", "abort")]);
	});

	it("a command that was refused is not answered again at the exit", async () => {
		const { port, channel, rpc } = await ready();
		channel().accepts = false;
		rpc({ id: "ui-1", type: "abort" });
		port.clear();

		channel().emitExit();

		expect(port.records()).toEqual([]);
	});
});

describe("late delivery failures and throwing ports", () => {
	/** A port whose first post stays pending until the test settles it. */
	function deferredPort() {
		const port = new FakePort();
		let settle: (delivered: boolean) => void = () => {};
		const post = port.post.bind(port);
		let first = true;
		port.post = (message) => {
			const delivered = post(message);
			if (!first) return delivered;
			first = false;
			return new Promise((resolve) => {
				settle = resolve;
			});
		};
		return { port, fail: () => settle(false) };
	}

	it("a post() that resolves false after a newer ready, resend or attach does not mark the port stale", async () => {
		for (const renew of ["ready", "resend", "attach"] as const) {
			const { bridge, channel } = await ready();
			const { port, fail } = deferredPort();
			bridge.attach(port);
			channel().emit({ type: "agent_start" });

			if (renew === "ready") bridge.handle({ kind: "ready" });
			else if (renew === "resend") bridge.resend();
			else bridge.attach(port);
			fail();
			await flush();
			channel().emit({ type: "message_end" });

			expect(port.records()).toContainEqual({ type: "message_end" });
		}
	});

	it("a post() that throws does not stop stop() or the exit handling", async () => {
		const { bridge, port, channel, channels, rpc, logs } = await ready();
		rpc({ id: "ui-1", type: "abort" });
		rpc({ id: "ui-2", type: "get_state" });
		const attempted: HostToWebview[] = [];
		port.post = (message) => {
			attempted.push(message);
			throw new Error("Webview is disposed");
		};

		await bridge.stop();

		expect(channel().stops).toHaveLength(1);
		expect(bridge.status).toEqual({ state: "idle" });
		expect(logs).toContainEqual(expect.stringContaining("Webview is disposed"));

		await bridge.restart();
		await answerProbe(channels[1]);
		bridge.handle({ kind: "ready" });
		rpc({ id: "ui-3", type: "abort" });
		expect(() => channel().emitExit()).not.toThrow();
		expect(bridge.status).toMatchObject({ state: "exited" });
	});

	it("every pending command is attempted even when post() throws", async () => {
		const { bridge, port, rpc } = await ready();
		rpc({ id: "ui-1", type: "abort" });
		rpc({ id: "ui-2", type: "get_state" });
		const attempted: HostToWebview[] = [];
		port.post = (message) => {
			attempted.push(message);
			throw new Error("Webview is disposed");
		};
		await bridge.stop();

		expect(attempted.filter((message) => message.kind === "rpc")).toHaveLength(2);
	});
});

describe("approvals while failed", () => {
	it("a confirm that arrives in failed/incompatible is not stored, posted or notified", async () => {
		const { bridge, port, channel, deps } = setup();
		bridge.attach(port);
		channel().requests[0].reject(new RelayRequestError("failed", "old"));
		await flush();
		port.visible = false;
		port.clear();

		channel().emit(confirm);
		bridge.handle({ kind: "ui_response", id: "c1", confirmed: true });

		expect(port.posted).toEqual([]);
		expect(channel().sent).toEqual([]);
		expect(deps.notifyApproval).not.toHaveBeenCalled();
	});

	it("a confirm stored while starting is dropped when the probe fails", async () => {
		const { bridge, port, channel } = setup();
		bridge.attach(port);
		channel().emit(confirm);

		channel().requests[0].reject(new RelayRequestError("failed", "old"));
		await flush();
		bridge.handle({ kind: "ui_response", id: "c1", confirmed: true });

		expect(channel().sent).toEqual([]);
	});
});

describe("lifecycle", () => {
	it("logs relay's pid", async () => {
		const { logs } = await ready();

		expect(logs).toContain("relay pid 4321");
	});

	it("an unrequested exit sets exited, clears pending approvals and does not restart", async () => {
		const { bridge, port, channel, channels } = await ready();
		channel().emit(confirm);
		port.clear();

		channel().emitExit({ code: 3, stderrTail: ["boom"] });
		bridge.handle({ kind: "ready" });
		bridge.handle({ kind: "ui_response", id: "c1", confirmed: true });

		const exited = { state: "exited", code: 3, signal: null, stderrTail: ["boom"] };
		expect(port.posted).toEqual([
			{ kind: "status", status: exited },
			{ kind: "status", status: exited },
		]);
		expect(channel().sent).toEqual([]);
		expect(channels).toHaveLength(1);
	});

	it("a requested stop sets idle with no exited status", async () => {
		const { bridge, port, channel } = await ready();
		channel().holdStop = true;

		const stopped = bridge.stop();
		channel().emitExit({ code: 0, requested: true });
		channel().finishStop?.();
		await stopped;

		expect(port.statuses()).toEqual([{ state: "idle" }]);
		expect(channel().stops).toEqual([undefined]);
	});

	it("the restart message calls restart()", async () => {
		const { bridge } = await ready();
		const restart = vi.spyOn(bridge, "restart");

		bridge.handle({ kind: "restart" });

		expect(restart).toHaveBeenCalledTimes(1);
	});

	it("restart() stops then starts and probes again", async () => {
		const { bridge, port, channels } = await ready();

		await bridge.restart();
		await answerProbe(channels[1]);

		expect(channels[0].stops).toHaveLength(1);
		expect(channels[1].requests).toHaveLength(2);
		expect(port.statuses().map((status) => status.state)).toEqual(["idle", "starting", "ready"]);
	});

	it("two restarts at once start one process", async () => {
		const { bridge, channel, channels } = await ready();
		channel().holdStop = true;

		const both = [bridge.restart(), bridge.restart()];
		channels[0].finishStop?.();
		await Promise.all(both);

		expect(channels).toHaveLength(2);
	});

	it("restart during starting ignores the late probe result of the old process", async () => {
		const { bridge, port, channels } = setup();
		bridge.attach(port);

		await bridge.restart();
		await answerProbe(channels[0]);
		channels[0].emitExit();

		expect(bridge.status).toEqual({ state: "starting" });
		await answerProbe(channels[1]);
		expect(bridge.status).toEqual({ state: "ready", cwd: "/work" });
	});

	it("attach(undefined) keeps relay running and stops posting", async () => {
		const { bridge, port, channel } = await ready();

		bridge.attach(undefined);
		channel().emit({ type: "agent_start" });

		expect(port.posted).toEqual([]);
		expect(channel().stops).toEqual([]);
		expect(bridge.status.state).toBe("ready");
	});

	it("attach(port) while idle starts relay", () => {
		const { bridge, port, channels } = setup();

		bridge.attach(port);

		expect(channels).toHaveLength(1);
		expect(channels[0].started).toBe(true);
	});

	it("attach during stop stores the port and does not start", async () => {
		const { bridge, channel, channels } = await ready();
		channel().holdStop = true;
		const stopped = bridge.stop();
		const next = new FakePort();

		bridge.attach(next);
		channel().finishStop?.();
		await stopped;

		expect(channels).toHaveLength(1);
		expect(next.posted).toEqual([{ kind: "status", status: { state: "idle" } }]);
	});

	it("attach(port) while ready stores the port and posts nothing until the ready message", async () => {
		const { bridge, channels } = await ready();
		const next = new FakePort();

		bridge.attach(next);
		expect(next.posted).toEqual([]);
		bridge.handle({ kind: "ready" });

		expect(next.statuses()).toEqual([{ state: "ready", cwd: "/work" }]);
		expect(channels).toHaveLength(1);
	});

	it("a stop during a restart keeps relay stopped", async () => {
		const { bridge, channel, channels } = await ready();
		channel().holdStop = true;

		const restarted = bridge.restart();
		const stopped = bridge.stop();
		channels[0].finishStop?.();
		await Promise.all([restarted, stopped]);
		await flush();

		expect(channels).toHaveLength(1);
		expect(bridge.status).toEqual({ state: "idle" });
	});

	it("a configuration change restarts only from failed or exited", async () => {
		const { bridge, channel, channels } = await ready();

		bridge.configurationChanged();
		await flush();
		expect(channels).toHaveLength(1);

		channel().emitExit();
		bridge.configurationChanged();
		await flush();
		expect(channels).toHaveLength(2);

		channel().requests[0].reject(new RelayRequestError("failed", "old"));
		await flush();
		bridge.configurationChanged();
		await flush();
		expect(channels).toHaveLength(3);
		expect(channels[1].stops).toHaveLength(1);

		await bridge.stop();
		bridge.configurationChanged();
		await flush();
		expect(channels).toHaveLength(3);
	});

	it("a post() that resolves false or rejects stops posting until the next ready", async () => {
		for (const result of ["false", "reject"] as const) {
			const { bridge, port, channel } = await ready();
			port.result = result;
			channel().emit({ type: "agent_start" });
			await flush();
			channel().emit({ type: "message_start" });
			expect(port.records()).toEqual([{ type: "agent_start" }]);

			port.result = "true";
			port.clear();
			bridge.handle({ kind: "ready" });
			await flush();
			channel().emit({ type: "message_end" });

			expect(port.statuses()).toHaveLength(1);
			expect(port.records()).toEqual([{ type: "message_end" }]);
		}
	});

	it("resend() posts the status and every pending confirm once", async () => {
		const { bridge, port, channel } = await ready();
		channel().emit(confirm);
		channel().emit({ ...confirm, id: "c2" });
		port.result = "false";
		channel().emit({ type: "agent_start" });
		await flush();
		port.result = "true";
		port.clear();

		bridge.resend();

		expect(port.posted).toEqual([
			{ kind: "status", status: { state: "ready", cwd: "/work" } },
			{ kind: "rpc", message: confirm },
			{ kind: "rpc", message: { ...confirm, id: "c2" } },
		]);
	});

	it("resend() with no port attached does nothing", async () => {
		const { bridge, port, channel } = await ready();
		channel().emit(confirm);
		bridge.attach(undefined);
		port.clear();

		bridge.resend();

		expect(port.posted).toEqual([]);
	});

	it("logs relay's stderr and the command line without the environment", async () => {
		const { channel, logs } = await ready();

		channel().emitStderr("warning: x");

		expect(logs).toContain("warning: x");
		expect(logs.some((line) => line.includes("/usr/bin/relay --mode rpc"))).toBe(true);
	});
});
