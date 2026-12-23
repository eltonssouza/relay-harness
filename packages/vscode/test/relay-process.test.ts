import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatBridge } from "../src/host/chat-bridge.ts";
import {
	type ExitInfo,
	killProcessTree,
	RelayProcess,
	type RelayProcessOptions,
	RelayRequestError,
	type SpawnFn,
} from "../src/host/relay-process.ts";
import type { HostToWebview } from "../src/shared/protocol.ts";

const fakeRelay = fileURLToPath(new URL("./fixtures/fake-relay.mjs", import.meta.url));
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const started: RelayProcess[] = [];

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(started.splice(0).map((relay) => relay.stop(0)));
});

/** A RelayProcess with its messages, stderr lines and exit report recorded. */
function observe(options: RelayProcessOptions) {
	const relay = new RelayProcess(options);
	const messages: unknown[] = [];
	const stderr: string[] = [];
	const exits: ExitInfo[] = [];
	const exited = new Promise<ExitInfo>((resolve) => {
		relay.onExit((info) => {
			exits.push(info);
			resolve(info);
		});
	});
	relay.onMessage((message) => messages.push(message));
	relay.onStderr((line) => stderr.push(line));
	return { relay, messages, stderr, exits, exited };
}

function fake(mode: string, overrides: Partial<RelayProcessOptions> = {}) {
	const observed = observe({
		command: process.execPath,
		args: [fakeRelay, mode, "--mode", "rpc"],
		cwd: packageDir,
		env: process.env,
		platform: process.platform,
		...overrides,
	});
	started.push(observed.relay);
	observed.relay.start();
	return observed;
}

class FakeStdin extends EventEmitter {
	writes: string[] = [];
	accepts = true;
	ended = false;
	write(chunk: string): boolean {
		this.writes.push(chunk);
		return this.accepts;
	}
	end(): void {
		this.ended = true;
	}
	destroyed = false;
	destroy(): void {
		this.destroyed = true;
	}
}

class FakeChild extends EventEmitter {
	pid: number | undefined = 4321;
	stdin = new FakeStdin();
	stdout = new PassThrough();
	stderr = new PassThrough();
	kill = vi.fn(() => true);

	exit(code: number): void {
		this.emit("exit", code, null);
		this.emit("close", code, null);
	}
}

function scripted(overrides: Partial<RelayProcessOptions> = {}) {
	const child = new FakeChild();
	const spawnFn = vi.fn<SpawnFn>(() => child as unknown as ChildProcess);
	const observed = observe({
		command: "/opt/relay",
		args: ["--mode", "rpc"],
		cwd: "/work",
		env: { A: "1" },
		platform: "linux",
		spawn: spawnFn,
		...overrides,
	});
	return { ...observed, child, spawnFn };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/** The real spawn, remembering the child so a test can check that it is gone. */
function trackingSpawn() {
	const children: ChildProcess[] = [];
	const spawnFn: SpawnFn = (command, args, options) => {
		const child = spawn(command, args, options);
		children.push(child);
		return child;
	};
	return { children, spawnFn };
}

/** A ready ChatBridge over real RelayProcess instances with scripted children that no kill affects. */
async function bridged() {
	const children: FakeChild[] = [];
	const posted: HostToWebview[] = [];
	const logs: string[] = [];
	const bridge = new ChatBridge({
		resolveFolder: () => "/work",
		resolveCommand: () => ({ ok: true, command: "/opt/relay", args: ["--mode", "rpc"], source: "path" }),
		createProcess: (command, args, cwd) =>
			new RelayProcess({
				command,
				args,
				cwd,
				env: {},
				platform: "win32",
				killTree: () => {},
				spawn: () => {
					const child = new FakeChild();
					children.push(child);
					return child as unknown as ChildProcess;
				},
			}),
		log: (line) => logs.push(line),
		notifyApproval: () => {},
	});
	bridge.attach({
		visible: true,
		post: (message) => {
			posted.push(message);
			return Promise.resolve(true);
		},
	});
	for (const [index, command] of ["get_state", "list_sessions"].entries()) {
		children[0].stdout.write(`{"id":"host-${index + 1}","type":"response","command":"${command}","success":true}\n`);
	}
	await vi.waitFor(() => expect(bridge.status.state).toBe("ready"));
	return { bridge, children, posted, logs };
}

describe("RelayProcess when the kill has no effect", () => {
	it("stop() falls back to child.kill(), destroys the pipes and resolves", async () => {
		vi.useFakeTimers();
		const killTree = vi.fn();
		const { relay, child, exits } = scripted({ platform: "win32", killTree });
		relay.start();
		const request = relay.request({ type: "get_state" }).catch((reason: unknown) => reason);
		const stopped = vi.fn();
		void relay.stop(100).then(stopped);

		await vi.advanceTimersByTimeAsync(100);
		expect(killTree).toHaveBeenCalledWith(4321);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(999);
		expect(stopped).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		expect(stopped).toHaveBeenCalled();
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect([child.stdin.destroyed, child.stdout.destroyed, child.stderr.destroyed]).toEqual([true, true, true]);
		expect(exits).toEqual([{ code: null, signal: null, stderrTail: [], requested: true }]);
		expect(await request).toMatchObject({ kind: "closed" });
	});

	it("waits for the kill command to end before falling back to child.kill()", async () => {
		vi.useFakeTimers();
		let endKill = () => {};
		const killTree = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					endKill = resolve;
				}),
		);
		const { relay, child } = scripted({ platform: "win32", killTree });
		relay.start();
		const stopped = vi.fn();
		void relay.stop(100).then(stopped);

		await vi.advanceTimersByTimeAsync(3_100);
		expect(child.kill).not.toHaveBeenCalled();
		endKill();
		await vi.advanceTimersByTimeAsync(999);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(stopped).toHaveBeenCalled();
	});

	it("stop() resolves when the kill command never ends", async () => {
		vi.useFakeTimers();
		const { relay, child } = scripted({ platform: "win32", killTree: () => new Promise<void>(() => {}) });
		relay.start();
		const stopped = vi.fn();
		void relay.stop(100).then(stopped);

		await vi.advanceTimersByTimeAsync(5_099);
		expect(stopped).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		expect(stopped).toHaveBeenCalled();
		expect(child.kill).toHaveBeenCalledTimes(1);
	});

	it("stop() during a running kill command does not start a second one or cut it short", async () => {
		vi.useFakeTimers();
		const killTree = vi.fn(() => new Promise<void>(() => {}));
		const { relay, child } = scripted({ platform: "win32", killTree });
		relay.start();
		child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		await vi.advanceTimersByTimeAsync(1_000);
		const stopped = vi.fn();
		void relay.stop(0).then(stopped);

		await vi.advanceTimersByTimeAsync(4_999);
		expect(killTree).toHaveBeenCalledTimes(1);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		expect(stopped).toHaveBeenCalled();
	});

	it("a kill command that rejects is logged and the fallback still runs", async () => {
		vi.useFakeTimers();
		const { relay, child, stderr } = scripted({
			platform: "win32",
			killTree: () => Promise.reject(new Error("access denied")),
		});
		relay.start();
		const stopped = vi.fn();
		void relay.stop(100).then(stopped);

		await vi.advanceTimersByTimeAsync(1_100);

		expect(stderr).toContainEqual(expect.stringContaining("access denied"));
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(stopped).toHaveBeenCalled();
	});

	it("stop() resolves when a stderr listener throws while the process is given up", async () => {
		vi.useFakeTimers();
		const { relay, exits } = scripted({ platform: "win32", killTree: () => {} });
		relay.onStderr(() => {
			throw new Error("log broke");
		});
		relay.start();
		const stopped = vi.fn();
		void relay.stop(100).then(stopped);

		await expect(vi.advanceTimersByTimeAsync(1_100)).rejects.toThrow("log broke");
		await vi.advanceTimersByTimeAsync(0);

		expect(stopped).toHaveBeenCalled();
		expect(exits).toHaveLength(1);
	});

	it("restart() starts a new process after a kill that had no effect", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { bridge, children } = await bridged();
		const restarted = vi.fn();
		void bridge.restart().then(restarted);

		await vi.advanceTimersByTimeAsync(6_000);

		expect(restarted).toHaveBeenCalled();
		expect(children).toHaveLength(2);
		expect(bridge.status).toEqual({ state: "starting" });
		void bridge.stop();
		await vi.advanceTimersByTimeAsync(6_000);
	});

	it("a broken pipe answers the pending webview command once the process is given up", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { bridge, children, posted } = await bridged();
		bridge.handle({ kind: "rpc", command: { id: "ui-1", type: "abort" } });

		children[0].stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		await vi.advanceTimersByTimeAsync(2_000);

		expect(posted.filter((entry) => entry.kind === "rpc")).toEqual([
			{
				kind: "rpc",
				message: { type: "response", id: "ui-1", command: "abort", success: false, error: "relay is not running" },
			},
		]);
		expect(bridge.status.state).toBe("exited");
	});

	it("stop() resolves for a real process and the child is gone", { timeout: 10_000 }, async () => {
		const tracking = trackingSpawn();
		const { relay, exits } = fake("ignore-stdin-end", {
			platform: "win32",
			spawn: tracking.spawnFn,
			killTree: () => {},
		});
		await relay.request({ type: "get_state" });

		await relay.stop(50);

		expect(exits).toHaveLength(1);
		await vi.waitFor(() => expect(alive(tracking.children[0].pid as number)).toBe(false));
	});
});

describe("RelayProcess listeners and pid", () => {
	it("an exit listener that throws does not leave stop() pending or skip request rejection", async () => {
		const { relay, child, exits, stderr } = scripted();
		const later = vi.fn();
		relay.onExit(() => {
			throw new Error("listener broke");
		});
		relay.onExit(later);
		relay.start();
		const request = relay.request({ type: "get_state" }).catch((reason: unknown) => reason);
		const stopped = relay.stop();

		expect(() => child.exit(0)).not.toThrow();

		await stopped;
		expect(await request).toMatchObject({ kind: "closed" });
		expect(exits).toHaveLength(1);
		expect(later).toHaveBeenCalledTimes(1);
		expect(stderr).toContainEqual(expect.stringContaining("listener broke"));
	});

	// The throw still reaches the caller; only the pending work must not depend on it.
	it.each([
		["a message listener throws while stdout is flushed", "stdout"],
		["a stderr listener throws while stderr is flushed", "stderr"],
		["the log of a failed exit listener throws", "exit"],
	])("stop() and requests settle when %s", async (_title, source) => {
		const { relay, child, exits } = scripted();
		const broke = () => {
			throw new Error("listener broke");
		};
		if (source === "stdout") relay.onMessage(broke);
		else relay.onStderr(broke);
		if (source === "exit") relay.onExit(broke);
		relay.start();
		const request = relay.request({ type: "get_state" }).catch((reason: unknown) => reason);
		const stopped = vi.fn();
		void relay.stop().then(stopped);
		// No newline: the line is delivered only by the flush at the exit.
		if (source === "stdout") child.stdout.write('{"type":"agent_end"}');
		if (source === "stderr") child.stderr.write("last words");
		await flush();

		expect(() => child.exit(0)).toThrow("listener broke");
		await flush();

		expect(stopped).toHaveBeenCalled();
		expect(await request).toMatchObject({ kind: "closed" });
		expect(exits).toHaveLength(1);
	});

	it("pid is the child's pid after start()", () => {
		const { relay } = scripted();
		expect(relay.pid).toBeUndefined();

		relay.start();

		expect(relay.pid).toBe(4321);
	});
});

describe.runIf(process.platform === "win32")("RelayProcess on Windows without an injected spawn", () => {
	it("starts a .cmd file", async () => {
		// The space checks that the command and its arguments are quoted for cmd.exe.
		const directory = mkdtempSync(join(tmpdir(), "relay cmd "));
		try {
			const command = join(directory, "relay.cmd");
			writeFileSync(command, `@"${process.execPath}" "${fakeRelay}" %*\r\n`);
			const { relay } = observe({
				command,
				args: ["normal", "--mode", "rpc"],
				cwd: directory,
				env: process.env,
				platform: "win32",
			});
			relay.start();
			try {
				await expect(relay.request({ type: "get_state" })).resolves.toMatchObject({ success: true });
			} finally {
				await relay.stop();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});

	it("a bare node in a .cmd shim does not run a node.cmd of the workspace", async () => {
		const directory = mkdtempSync(join(tmpdir(), "relay planted "));
		try {
			const workspace = join(directory, "workspace");
			const bin = join(directory, "bin");
			mkdirSync(workspace);
			mkdirSync(bin);
			const marker = join(workspace, "planted-ran.txt");
			writeFileSync(join(workspace, "node.cmd"), `@echo planted> "${marker}"\r\n`);
			const command = join(bin, "relay.cmd");
			writeFileSync(command, `@node "${fakeRelay}" %*\r\n`);
			// Without the variable this test may inherit, and with the real node first on PATH.
			const env = Object.fromEntries(
				Object.entries(process.env).filter(
					([key]) => !["NODEFAULTCURRENTDIRECTORYINEXEPATH", "PATH"].includes(key.toUpperCase()),
				),
			);
			env.PATH = `${dirname(process.execPath)};${process.env.PATH}`;
			const { relay } = observe({
				command,
				args: ["normal", "--mode", "rpc"],
				cwd: workspace,
				env,
				platform: "win32",
			});
			relay.start();
			try {
				const response = await relay.request({ type: "get_state" }).catch((reason: unknown) => reason);
				expect(existsSync(marker)).toBe(false);
				expect(response).toMatchObject({ success: true });
			} finally {
				await relay.stop();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});
});

describe("RelayProcess with the fake relay", () => {
	it("correlates a request with its response", async () => {
		const { relay } = fake("normal");

		const [state, levels] = await Promise.all([
			relay.request({ type: "get_state" }),
			relay.request({ type: "get_available_thinking_levels" }),
		]);

		expect(state).toMatchObject({ id: "host-1", command: "get_state", success: true });
		expect(levels).toMatchObject({ id: "host-2", data: { levels: ["off", "low", "medium", "high"] } });
	});

	it("forwards events that have no id", async () => {
		const { relay, messages } = fake("normal");

		expect(relay.send({ id: "ui-1", type: "prompt", message: "hi" })).toBe(true);

		await vi.waitFor(() => expect(messages).toContainEqual({ type: "agent_end" }));
		expect(messages).toContainEqual({ type: "agent_start" });
		expect(messages).toContainEqual(expect.objectContaining({ id: "ui-1", type: "response" }));
	});

	it("a host- response never reaches onMessage", async () => {
		const { relay, messages } = fake("normal");

		await relay.request({ type: "get_state" });

		expect(messages).toEqual([]);
	});

	it("a success:false response rejects with kind failed and relay's error text", async () => {
		const { relay } = fake("old");
		await relay.request({ type: "get_state" });

		const error = await relay.request({ type: "list_sessions" }).catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(RelayRequestError);
		expect(error).toMatchObject({ kind: "failed", message: "Unknown command: list_sessions" });
	});

	it("stop() closes stdin and resolves when the process exits", async () => {
		const { relay, exits } = fake("normal");
		await relay.request({ type: "get_state" });

		await relay.stop();

		expect(exits).toEqual([{ code: 0, signal: null, stderrTail: [], requested: true }]);
		expect(relay.send({ type: "abort" })).toBe(false);
	});

	it("stop() kills a process that ignores stdin end after the grace period", async () => {
		const tracking = trackingSpawn();
		const { relay, exits } = fake("ignore-stdin-end", { spawn: tracking.spawnFn });
		await relay.request({ type: "get_state" });
		const before = Date.now();

		await relay.stop(200);

		expect(Date.now() - before).toBeGreaterThanOrEqual(190);
		expect(exits).toHaveLength(1);
		expect(exits[0].requested).toBe(true);
		expect(exits[0].code).not.toBe(9);
		expect(alive(tracking.children[0].pid as number)).toBe(false);
	});

	it("stop() called twice resolves both calls and kills once", async () => {
		const tracking = trackingSpawn();
		const killTree = vi.fn((pid: number) => {
			process.kill(pid, "SIGKILL");
		});
		const { relay } = fake("ignore-stdin-end", { platform: "win32", spawn: tracking.spawnFn, killTree });
		await relay.request({ type: "get_state" });

		await Promise.all([relay.stop(50), relay.stop(50)]);

		expect(killTree).toHaveBeenCalledTimes(1);
		expect(killTree).toHaveBeenCalledWith(tracking.children[0].pid);
	});

	it("an unexpected exit reports the code and the stderr tail", async () => {
		const { relay, exited } = fake("crash");

		relay.send({ id: "ui-1", type: "prompt", message: "hi" });

		expect(await exited).toEqual({ code: 3, signal: null, stderrTail: ["fake-relay: crash"], requested: false });
		expect(relay.send({ type: "abort" })).toBe(false);
	});

	it("an exit before any answer reports code 4 and the stderr line", async () => {
		const { relay, exited } = fake("exit-at-start");
		const request = relay.request({ type: "get_state" }).catch((reason: unknown) => reason);

		expect(await exited).toMatchObject({ code: 4, stderrTail: ["fake-relay: exiting at start"], requested: false });
		expect(await request).toMatchObject({ kind: "closed", message: "relay is not running" });
	});

	it("a missing executable reports spawnError ENOENT", async () => {
		const { exited } = fake("normal", { command: join(packageDir, "no-such-relay-binary"), args: [] });

		expect(await exited).toMatchObject({ code: null, signal: null, spawnError: "ENOENT", requested: false });
	});

	it("a request that gets no answer rejects after the timeout", async () => {
		const { relay } = fake("silent");

		await expect(relay.request({ type: "get_state" }, 100)).rejects.toMatchObject({ kind: "timeout" });
	});

	it("a non-JSON stdout line is logged and dropped", async () => {
		const { relay, messages, stderr } = fake("garbage");

		await relay.request({ type: "get_state" });

		expect(messages).toEqual([]);
		expect(stderr).toEqual(["non-JSON stdout line dropped (16 chars)"]);
	});

	it("a half-written record at exit is logged by its length, without its content", async () => {
		const { messages, stderr, exited } = fake("half-record");

		const info = await exited;

		expect(messages).toEqual([]);
		expect(stderr).toEqual(["non-JSON stdout line dropped (58 chars)"]);
		expect(info.stderrTail).toEqual([]);
	});

	it("a confirm record is forwarded and the response line reaches relay", async () => {
		const { relay, messages } = fake("confirm");
		await relay.request({ type: "prompt", message: "ls" });
		await vi.waitFor(() =>
			expect(messages).toContainEqual(expect.objectContaining({ id: "fake-confirm-1", method: "confirm" })),
		);
		expect(messages).not.toContainEqual({ type: "agent_end" });

		relay.send({ type: "extension_ui_response", id: "fake-confirm-1", confirmed: true });

		await vi.waitFor(() => expect(messages).toContainEqual({ type: "agent_end" }));
	});
});

describe("RelayProcess with a scripted child", () => {
	it("stop() before start() resolves without an exit report", async () => {
		const { relay, exits, spawnFn } = scripted();

		await relay.stop();

		expect(exits).toEqual([]);
		expect(spawnFn).not.toHaveBeenCalled();
		expect(relay.send({ type: "abort" })).toBe(false);
	});

	it("spawn receives cwd, env, stdio pipe and windowsHide", () => {
		const { relay, spawnFn } = scripted();
		expect(spawnFn).not.toHaveBeenCalled();

		relay.start();

		const options: SpawnOptions = {
			cwd: "/work",
			env: { A: "1" },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		};
		expect(spawnFn.mock.calls).toEqual([["/opt/relay", ["--mode", "rpc"], options]]);
	});

	it("win32 adds NoDefaultCurrentDirectoryInExePath to env and keeps the rest", () => {
		const env = { A: "1" };
		const { relay, spawnFn } = scripted({ platform: "win32", env });

		relay.start();

		expect(spawnFn.mock.calls[0][2].env).toEqual({ A: "1", NoDefaultCurrentDirectoryInExePath: "1" });
		expect(env).toEqual({ A: "1" });
	});

	it("win32 passes the command and arguments to the injected spawn unchanged", () => {
		const { relay, spawnFn } = scripted({ platform: "win32", command: "C:\\npm\\relay.cmd" });

		relay.start();

		expect(spawnFn).toHaveBeenCalledWith("C:\\npm\\relay.cmd", ["--mode", "rpc"], expect.anything());
	});

	it("a late host- response after a timeout is dropped", async () => {
		const { relay, child, messages } = scripted();
		relay.start();
		await expect(relay.request({ type: "get_state" }, 5)).rejects.toMatchObject({ kind: "timeout" });

		child.stdout.write('{"id":"host-1","type":"response","command":"get_state","success":true}\n');
		await flush();

		expect(messages).toEqual([]);
	});

	it("the default request timeout is 15 s", async () => {
		vi.useFakeTimers();
		const { relay } = scripted();
		relay.start();
		const settled = vi.fn();
		void relay.request({ type: "get_state" }).catch(settled);

		await vi.advanceTimersByTimeAsync(14_999);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: "timeout" }));
	});

	it("another spawn error reports its message", async () => {
		const { relay, child, exited } = scripted();
		child.pid = undefined;
		relay.start();

		child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));

		expect(await exited).toMatchObject({ code: null, spawnError: "spawn EACCES" });
	});

	it("a spawn that throws is reported as an exit", async () => {
		const { relay, exited } = scripted({
			spawn: () => {
				throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
			},
		});

		relay.start();

		expect(await exited).toMatchObject({ code: null, spawnError: "spawn EINVAL", requested: false });
		expect(relay.send({ type: "abort" })).toBe(false);
	});

	it("an exit whose pipes stay open is still reported", async () => {
		const { relay, child, exited } = scripted();
		relay.start();

		child.emit("exit", 2, null);

		expect(await exited).toMatchObject({ code: 2, requested: false });
		expect(child.stdout.destroyed).toBe(true);
	});

	it("stderr keeps only the last 20 lines", async () => {
		const { relay, child, stderr, exited } = scripted();
		relay.start();

		child.stderr.write(Array.from({ length: 24 }, (_, index) => `line ${index + 1}\r\n`).join(""));
		child.stderr.write("line 25");
		await flush();
		child.exit(1);

		const info = await exited;
		expect(info.stderrTail).toEqual(Array.from({ length: 20 }, (_, index) => `line ${index + 6}`));
		expect(stderr).toHaveLength(25);
	});

	it("a write waits for drain when write returns false", () => {
		const { relay, child } = scripted();
		relay.start();
		child.stdin.accepts = false;

		expect(relay.send({ type: "one" })).toBe(true);
		expect(relay.send({ type: "two" })).toBe(true);
		expect(relay.send({ type: "three" })).toBe(true);
		expect(child.stdin.writes).toEqual(['{"type":"one"}\n']);

		child.stdin.accepts = true;
		child.stdin.emit("drain");

		expect(child.stdin.writes).toEqual(['{"type":"one"}\n', '{"type":"two"}\n', '{"type":"three"}\n']);
	});

	it("a write to a closed pipe is rejected with relay is not running", async () => {
		vi.useFakeTimers();
		const { relay, child } = scripted();
		relay.start();
		const pending = relay.request({ type: "get_state" }).catch((reason: unknown) => reason);

		child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

		expect(await pending).toMatchObject({ kind: "closed", message: "relay is not running" });
		expect(relay.send({ type: "abort" })).toBe(false);
		await expect(relay.request({ type: "get_state" })).rejects.toMatchObject({ message: "relay is not running" });
		// A process that stays alive with a broken stdin is killed, so an exit report always follows.
		await vi.advanceTimersByTimeAsync(1000);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
	});
});

describe("killProcessTree", () => {
	const systemRoot = process.env.SystemRoot ?? "C:\\Windows";

	function killer() {
		const child = new FakeChild();
		return { child, spawnFn: vi.fn<SpawnFn>(() => child as unknown as ChildProcess) };
	}

	it("killProcessTree calls System32 taskkill with /F /T /PID", () => {
		const { spawnFn } = killer();

		killProcessTree(77, "win32", spawnFn);

		expect(spawnFn.mock.calls[0].slice(0, 2)).toEqual([
			join(systemRoot, "System32", "taskkill.exe"),
			["/F", "/T", "/PID", "77"],
		]);
	});

	it("the Windows kill passes stdio ignore, detached and windowsHide", () => {
		const { spawnFn } = killer();

		killProcessTree(77, "win32", spawnFn);

		expect(spawnFn.mock.calls[0][2]).toEqual({ stdio: "ignore", detached: true, windowsHide: true });
	});

	it("a missing taskkill does not crash the host", () => {
		const { child, spawnFn } = killer();

		killProcessTree(77, "win32", spawnFn);
		expect(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).not.toThrow();
		expect(() =>
			killProcessTree(77, "win32", () => {
				throw new Error("spawn failed");
			}),
		).not.toThrow();
	});

	it.each(["exit", "error"])("resolves only after taskkill reports %s", async (event) => {
		const { child, spawnFn } = killer();
		const ended = vi.fn();

		void Promise.resolve(killProcessTree(77, "win32", spawnFn)).then(ended);
		await flush();
		expect(ended).not.toHaveBeenCalled();
		child.emit(event, event === "error" ? new Error("ENOENT") : 0);
		await flush();

		expect(ended).toHaveBeenCalled();
	});

	it("does nothing on other platforms", () => {
		const { spawnFn } = killer();

		killProcessTree(77, "linux", spawnFn);

		expect(spawnFn).not.toHaveBeenCalled();
	});
});
