import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { join } from "node:path";
import crossSpawn from "cross-spawn";
import { JsonlSplitter, serializeJsonLine } from "./jsonl.ts";

export interface ExitInfo {
	code: number | null;
	signal: string | null;
	stderrTail: string[];
	requested: boolean;
	/** `ENOENT` for a missing executable, else the spawn error's message. */
	spawnError?: string;
}

export interface RelayResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

export class RelayRequestError extends Error {
	readonly kind: "failed" | "timeout" | "closed";

	constructor(kind: "failed" | "timeout" | "closed", message: string) {
		super(message);
		this.name = "RelayRequestError";
		this.kind = kind;
	}
}

export interface RelayChannel {
	readonly pid: number | undefined;
	start(): void;
	send(command: object): boolean;
	request(command: { type: string; [key: string]: unknown }, timeoutMs?: number): Promise<RelayResponse>;
	onMessage(listener: (message: unknown) => void): void;
	onExit(listener: (info: ExitInfo) => void): void;
	onStderr(listener: (line: string) => void): void;
	stop(graceMs?: number): Promise<void>;
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface RelayProcessOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	spawn?: SpawnFn;
	/** A returned promise ends with the kill command; the exit is not given up before that. */
	killTree?: (pid: number) => void | Promise<void>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 5_000;
/** How long output may follow the exit; a grandchild that inherited the pipes can hold them open. */
const EXIT_STDIO_GRACE_MS = 100;
/** How long a process whose stdin broke may take to exit on its own. */
const BROKEN_PIPE_GRACE_MS = 1_000;
/** How long a kill command may run before the process is given up anyway. */
const KILL_COMMAND_MAX_MS = 5_000;
/** How long a killed process may take to report its exit before it is given up. */
const KILL_FALLBACK_MS = 1_000;
const STDERR_TAIL_LINES = 20;
const NOT_RUNNING = "relay is not running";

// The Windows call follows killProcessTree in packages/coding-agent/src/utils/shell.ts.
/**
 * Kills a process and its children on Windows, resolving when taskkill has ended.
 * Elsewhere RelayProcess signals the child itself.
 */
export function killProcessTree(pid: number, platform: NodeJS.Platform, spawnFn: SpawnFn = nodeSpawn): Promise<void> {
	if (platform !== "win32") return Promise.resolve();
	// The System32 executable, so cleanup does not depend on PATH.
	try {
		const child = spawnFn(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
			["/F", "/T", "/PID", String(pid)],
			{ stdio: "ignore", detached: true, windowsHide: true },
		);
		return new Promise((resolve) => {
			child.once("exit", () => resolve());
			// A failed spawn emits "error" asynchronously; consume it to avoid crashing Node.
			child.once("error", () => resolve());
		});
	} catch {
		// As in shell.ts: there is nothing left to try when taskkill cannot start.
		return Promise.resolve();
	}
}

interface PendingRequest {
	resolve(response: RelayResponse): void;
	reject(error: RelayRequestError): void;
	timer: ReturnType<typeof setTimeout>;
}

/** One `relay --mode rpc` child: JSONL both ways, `host-N` requests, and a stop that always ends. */
export class RelayProcess implements RelayChannel {
	private readonly options: RelayProcessOptions;
	private readonly stdout = new JsonlSplitter();
	private readonly stderr = new JsonlSplitter();
	private readonly stderrTail: string[] = [];
	private readonly pending = new Map<string, PendingRequest>();
	private readonly messageListeners: ((message: unknown) => void)[] = [];
	private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
	private readonly stderrListeners: ((line: string) => void)[] = [];
	private child: ChildProcess | undefined;
	private nextId = 1;
	private queue: string[] = [];
	private draining = false;
	private writable = false;
	private started = false;
	private exited = false;
	private finished = false;
	private requested = false;
	private killing = false;
	private spawnError: string | undefined;
	private stopping: Promise<void> | undefined;
	private resolveStop: (() => void) | undefined;
	private killTimer: ReturnType<typeof setTimeout> | undefined;
	private exitTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: RelayProcessOptions) {
		this.options = options;
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		const { command, args, cwd, platform } = this.options;
		const env = childEnv(this.options.env, platform);
		const spawnFn: SpawnFn = this.options.spawn ?? (platform === "win32" ? crossSpawn : nodeSpawn);
		let child: ChildProcess;
		try {
			child = spawnFn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		} catch (error) {
			this.spawnError = describeSpawnError(error);
			queueMicrotask(() => this.finish(null, null));
			return;
		}
		this.child = child;
		this.writable = true;

		child.on("error", (error: NodeJS.ErrnoException) => this.handleChildError(error));
		child.once("exit", (code, signal) => {
			this.exited = true;
			this.exitTimer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				this.finish(code, signal);
			}, EXIT_STDIO_GRACE_MS);
		});
		child.once("close", (code, signal) => this.finish(code, signal));
		child.stdin?.on("error", (error) => this.handleStdinError(error));
		child.stdout?.on("data", (chunk: Buffer) => {
			for (const line of this.stdout.push(chunk)) this.handleStdoutLine(line);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			for (const line of this.stderr.push(chunk)) this.handleStderrLine(line);
		});
		for (const stream of [child.stdout, child.stderr]) {
			stream?.on("error", (error) => this.report(`relay output stream error: ${error.message}`));
		}
	}

	send(command: object): boolean {
		if (!this.writable) return false;
		const line = serializeJsonLine(command);
		if (this.draining) this.queue.push(line);
		else this.write(line);
		return true;
	}

	request(
		command: { type: string; [key: string]: unknown },
		timeoutMs: number = REQUEST_TIMEOUT_MS,
	): Promise<RelayResponse> {
		const id = `host-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new RelayRequestError("timeout", `${command.type} timed out`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			if (!this.send({ ...command, id })) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(new RelayRequestError("closed", NOT_RUNNING));
			}
		});
	}

	onMessage(listener: (message: unknown) => void): void {
		this.messageListeners.push(listener);
	}

	onExit(listener: (info: ExitInfo) => void): void {
		this.exitListeners.push(listener);
	}

	onStderr(listener: (line: string) => void): void {
		this.stderrListeners.push(listener);
	}

	/** Closes stdin; kills the process tree if it has not exited after the grace period. */
	stop(graceMs: number = STOP_GRACE_MS): Promise<void> {
		if (!this.started || this.finished) return Promise.resolve();
		if (this.stopping) return this.stopping;
		this.requested = true;
		this.closeStdin();
		this.child?.stdin?.end();
		this.stopping = new Promise((resolve) => {
			this.resolveStop = resolve;
		});
		this.scheduleKill(graceMs);
		return this.stopping;
	}

	private write(line: string): void {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.write(line)) return;
		this.draining = true;
		stdin.once("drain", () => this.flushQueue());
	}

	private flushQueue(): void {
		this.draining = false;
		while (!this.draining && this.writable) {
			const line = this.queue.shift();
			if (line === undefined) return;
			this.write(line);
		}
	}

	private closeStdin(): void {
		this.writable = false;
		this.queue = [];
	}

	/** A kill already under way keeps its own timers, which end in abandon(). */
	private scheduleKill(delayMs: number): void {
		if (this.killing) return;
		clearTimeout(this.killTimer);
		this.killTimer = setTimeout(() => this.kill(), delayMs);
	}

	private kill(): void {
		const pid = this.child?.pid;
		// After the exit the pid may belong to another process.
		if (this.exited || this.finished || pid === undefined) return;
		this.killing = true;
		// Bounds a kill command that never ends.
		this.killTimer = setTimeout(() => this.abandon(), KILL_COMMAND_MAX_MS);
		void this.runKill(pid);
	}

	private async runKill(pid: number): Promise<void> {
		const { platform, killTree } = this.options;
		try {
			if (platform !== "win32") this.child?.kill("SIGKILL");
			else await (killTree ? killTree(pid) : killProcessTree(pid, platform));
		} catch (error) {
			this.report(`relay kill failed: ${describeError(error)}`);
		} finally {
			// A kill can fail without any report, for example a taskkill that cannot run.
			if (!this.finished) {
				clearTimeout(this.killTimer);
				this.killTimer = setTimeout(() => this.abandon(), KILL_FALLBACK_MS);
			}
		}
	}

	/** Ends the wait for a process that outlived its kill. */
	private abandon(): void {
		const child = this.child;
		// An exit that did arrive is reported by the "exit" handler.
		if (this.exited || !child) return;
		try {
			this.report("relay did not exit after the kill; closing its pipes");
		} finally {
			child.kill();
			child.stdin?.destroy();
			child.stdout?.destroy();
			child.stderr?.destroy();
			this.finish(null, null);
		}
	}

	private handleChildError(error: NodeJS.ErrnoException): void {
		// cross-spawn reports a missing Windows command with ENOENT although cmd.exe has a pid.
		if (this.child?.pid !== undefined && error.code !== "ENOENT") {
			this.report(`relay process error: ${error.message}`);
			return;
		}
		this.spawnError = describeSpawnError(error);
		this.closeStdin();
		// A process that never started may not emit "close".
		if (this.child?.pid === undefined) setImmediate(() => this.finish(null, null));
	}

	private handleStdinError(error: Error): void {
		this.closeStdin();
		this.report(`relay stdin error: ${error.message}`);
		this.rejectPending();
		if (!this.finished && !this.requested) this.scheduleKill(BROKEN_PIPE_GRACE_MS);
	}

	private handleStdoutLine(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			// Stdout holds the conversation, so only the length is logged.
			this.report(`non-JSON stdout line dropped (${line.length} chars)`);
			return;
		}
		if (isHostResponse(message)) this.settle(message);
		else for (const listener of this.messageListeners) listener(message);
	}

	private settle(response: RelayResponse & { id: string }): void {
		const request = this.pending.get(response.id);
		// Already timed out: drop it.
		if (!request) return;
		this.pending.delete(response.id);
		clearTimeout(request.timer);
		if (response.success === true) request.resolve(response);
		else request.reject(new RelayRequestError("failed", response.error ?? `${response.command} failed`));
	}

	private handleStderrLine(line: string): void {
		this.stderrTail.push(line);
		if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
		this.report(line);
	}

	private report(line: string): void {
		for (const listener of this.stderrListeners) listener(line);
	}

	private rejectPending(): void {
		for (const request of this.pending.values()) {
			clearTimeout(request.timer);
			request.reject(new RelayRequestError("closed", NOT_RUNNING));
		}
		this.pending.clear();
	}

	private finish(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.finished) return;
		this.finished = true;
		clearTimeout(this.killTimer);
		clearTimeout(this.exitTimer);
		this.closeStdin();
		// A listener that throws still reaches the caller, after everything pending has settled.
		try {
			try {
				for (const line of this.stdout.end()) this.handleStdoutLine(line);
				for (const line of this.stderr.end()) this.handleStderrLine(line);
			} finally {
				this.notifyExit(code, signal);
			}
		} finally {
			this.rejectPending();
			this.resolveStop?.();
		}
	}

	private notifyExit(code: number | null, signal: NodeJS.Signals | null): void {
		const info: ExitInfo = {
			code: this.spawnError === undefined ? code : null,
			signal: this.spawnError === undefined ? signal : null,
			stderrTail: [...this.stderrTail],
			requested: this.requested,
			...(this.spawnError === undefined ? {} : { spawnError: this.spawnError }),
		};
		for (const listener of this.exitListeners) {
			try {
				listener(info);
			} catch (error) {
				// One listener must not keep the others waiting.
				this.report(`relay exit listener failed: ${describeError(error)}`);
			}
		}
	}
}

/**
 * The npm `relay.cmd` shim runs a bare `node` through cmd.exe, which would otherwise look in the
 * workspace (the cwd) before PATH. relay's own tools inherit the variable.
 */
function childEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
	return platform === "win32" ? { ...env, NoDefaultCurrentDirectoryInExePath: "1" } : env;
}

function describeError(error: unknown): string {
	return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function describeSpawnError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return (error as NodeJS.ErrnoException).code === "ENOENT" ? "ENOENT" : error.message;
}

function isHostResponse(message: unknown): message is RelayResponse & { id: string } {
	if (typeof message !== "object" || message === null) return false;
	const { type, id } = message as { type?: unknown; id?: unknown };
	return type === "response" && typeof id === "string" && id.startsWith("host-");
}
