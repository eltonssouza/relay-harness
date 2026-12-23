import {
	type AllowedCommandType,
	COMMAND_SHAPES,
	type HostToWebview,
	REJECTED_FIELDS,
	type RelayStatus,
} from "../shared/protocol.ts";
import { type ExitInfo, type RelayChannel, RelayRequestError } from "./relay-process.ts";
import type { ResolveResult } from "./resolve-command.ts";

const PROBE_TIMEOUT_MS = 15_000;
const INPUT_CANCELLED = "An extension asked for input; cancelled";
const NOT_RUNNING = "relay is not running";
const DROPPED_UI_METHODS = ["setStatus", "setWidget", "setTitle", "set_editor_text"];

type Fields = Record<string, unknown>;

const isRecord = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export type SanitizeResult = { ok: true; command: Fields } | { ok: false; id?: string; command: string };

/** Builds a new command from the fields the allowlist declares for its type; everything else is dropped. */
export function sanitizeCommand(value: unknown): SanitizeResult {
	if (!isRecord(value)) return { ok: false, command: "" };
	const { type, id } = value;
	const command = typeof type === "string" ? type : "";
	const validId = typeof id === "string" && !id.startsWith("host-") ? id : undefined;
	const idField = validId === undefined ? {} : { id: validId };
	const rejected: SanitizeResult = { ok: false, ...idField, command };

	if (typeof type !== "string" || !Object.hasOwn(COMMAND_SHAPES, type)) return rejected;
	if (id !== undefined && validId === undefined) return rejected;
	if (REJECTED_FIELDS.some((field) => Object.hasOwn(value, field))) return rejected;

	const clean: Fields = { ...idField, type };
	for (const [field, kind] of Object.entries(COMMAND_SHAPES[type as AllowedCommandType])) {
		const content = value[field];
		if (typeof content !== "string" || (kind === "nonempty" && content === "")) return rejected;
		clean[field] = content;
	}
	return { ok: true, command: clean };
}

/** Only the first folder counts, and only when it is on disk. */
export function pickWorkspaceFolder(first: { scheme: string; fsPath: string } | undefined): string | undefined {
	return first?.scheme === "file" ? first.fsPath : undefined;
}

export interface WebviewPort {
	post(message: HostToWebview): Promise<boolean>;
	readonly visible: boolean;
}

export interface ChatBridgeDeps {
	resolveFolder(): string | undefined;
	resolveCommand(): ResolveResult;
	createProcess(command: string, args: string[], cwd: string): RelayChannel;
	log(line: string): void;
	notifyApproval(): void;
}

/** The state between the webview and the relay process. Imports nothing from VS Code. */
export class ChatBridge {
	private readonly deps: ChatBridgeDeps;
	private currentStatus: RelayStatus = { state: "idle" };
	/** Increases at every start and stop, so callbacks of an earlier process do nothing. */
	private generation = 0;
	private channel: RelayChannel | undefined;
	private port: WebviewPort | undefined;
	/** A post was not delivered: stay quiet until the webview asks again. */
	private stale = false;
	/** Increases at every attach and resend, so a late delivery report cannot mark a newer webview stale. */
	private epoch = 0;
	private stopping: Promise<void> | undefined;
	/** Unanswered `confirm` records by id, re-sent when the webview asks again. */
	private readonly approvals = new Map<string, Fields>();
	/** Command types of the forwarded webview commands that relay has not answered, by id. */
	private readonly unanswered = new Map<string, string>();

	constructor(deps: ChatBridgeDeps) {
		this.deps = deps;
	}

	get status(): RelayStatus {
		return this.currentStatus;
	}

	attach(port: WebviewPort | undefined): void {
		this.port = port;
		this.stale = false;
		this.epoch += 1;
		if (port && this.currentStatus.state === "idle" && !this.stopping) this.startRelay();
	}

	handle(message: unknown): void {
		const kind = isRecord(message) ? message.kind : undefined;
		if (isRecord(message) && kind === "ready") this.resend();
		else if (isRecord(message) && kind === "rpc") this.forwardCommand(message.command);
		else if (isRecord(message) && kind === "ui_response") this.answerApproval(message);
		else if (kind === "restart") this.restartAndLog();
		else if (kind === "open_settings") this.deps.log("dropped open_settings: the view provider handles it");
		else this.deps.log("dropped a webview message of unknown kind");
	}

	/** Posts the current status and, when ready, every pending approval. */
	resend(): void {
		if (!this.port) return;
		this.stale = false;
		this.epoch += 1;
		this.post({ kind: "status", status: this.currentStatus });
		if (this.currentStatus.state !== "ready") return;
		for (const record of this.approvals.values()) this.post({ kind: "rpc", message: record });
	}

	async restart(): Promise<void> {
		const stopped = this.stop();
		const generation = this.generation;
		await stopped;
		// A later stop or restart wins.
		if (generation === this.generation) this.startRelay();
	}

	async stop(): Promise<void> {
		this.generation += 1;
		this.approvals.clear();
		this.rejectUnanswered();
		const channel = this.channel;
		this.channel = undefined;
		if (channel) {
			const stopping = channel.stop().finally(() => {
				if (this.stopping === stopping) this.stopping = undefined;
			});
			this.stopping = stopping;
		}
		if (this.stopping) await this.stopping;
		this.setStatus({ state: "idle" });
	}

	configurationChanged(): void {
		const { state } = this.currentStatus;
		if (state === "failed" || state === "exited") this.restartAndLog();
	}

	private restartAndLog(): void {
		this.restart().catch((error: unknown) => this.deps.log(`restart failed: ${describe(error)}`));
	}

	private startRelay(): void {
		const generation = ++this.generation;
		this.channel = undefined;
		const folder = this.deps.resolveFolder();
		if (folder === undefined) {
			this.fail("no_folder", "");
			return;
		}
		const resolved = this.deps.resolveCommand();
		if (!resolved.ok) {
			const lines = [...resolved.tried];
			if (resolved.missing === "node") {
				lines.unshift(`Node was not found on PATH (needed to run ${resolved.setting}).`);
			}
			this.fail("not_found", lines.join("\n"));
			return;
		}
		this.setStatus({ state: "starting" });
		const { command, args } = resolved;
		this.deps.log(`starting: ${[command, ...args].join(" ")}`);
		try {
			const channel = this.deps.createProcess(command, args, folder);
			this.channel = channel;
			channel.onStderr((line) => this.deps.log(line));
			channel.onMessage((message) => {
				if (generation === this.generation) this.handleRecord(channel, message);
			});
			channel.onExit((info) => {
				this.deps.log(`relay exited: code ${info.code}, signal ${info.signal}`);
				if (generation === this.generation) this.handleExit(info, command);
			});
			channel.start();
			if (channel.pid !== undefined) this.deps.log(`relay pid ${channel.pid}`);
			this.probe(channel, generation, folder);
		} catch (error) {
			this.channel = undefined;
			this.fail("spawn_error", describe(error));
		}
	}

	private probe(channel: RelayChannel, generation: number, cwd: string): void {
		Promise.all([
			channel.request({ type: "get_state" }, PROBE_TIMEOUT_MS),
			channel.request({ type: "list_sessions" }, PROBE_TIMEOUT_MS),
		]).then(
			() => {
				if (generation !== this.generation) return;
				this.deps.log("probe succeeded");
				this.setStatus({ state: "ready", cwd });
			},
			(error: unknown) => {
				if (generation === this.generation) this.probeFailed(channel, error);
			},
		);
	}

	private probeFailed(channel: RelayChannel, error: unknown): void {
		const kind = error instanceof RelayRequestError ? error.kind : undefined;
		// The process ended: its exit report decides the status.
		if (kind === "closed") return;
		this.deps.log(`probe failed: ${describe(error)}`);
		if (kind === "failed") {
			this.fail("incompatible", describe(error));
			return;
		}
		this.generation += 1;
		this.fail("spawn_error", kind === "timeout" ? "did not answer" : describe(error));
		channel.stop(0).catch((reason: unknown) => this.deps.log(`stop failed: ${describe(reason)}`));
	}

	private handleExit(info: ExitInfo, command: string): void {
		const { state } = this.currentStatus;
		// Probe answers that are already queued belong to a process that is gone.
		this.generation += 1;
		this.channel = undefined;
		this.approvals.clear();
		this.rejectUnanswered();
		if (state === "starting") {
			if (info.spawnError === "ENOENT") this.fail("not_found", command);
			else {
				const detail = info.stderrTail.join("\n") || info.spawnError || `process exited with code ${info.code}`;
				this.fail("spawn_error", detail);
			}
		} else if (state === "ready") {
			const { code, signal, stderrTail } = info;
			this.setStatus({ state: "exited", code, signal, stderrTail });
		}
	}

	private handleRecord(channel: RelayChannel, message: unknown): void {
		if (isRecord(message)) {
			if (message.type === "extension_ui_request") {
				this.handleUiRequest(channel, message);
				return;
			}
			if (message.type === "response") {
				if (typeof message.id === "string") {
					if (message.id.startsWith("host-")) return;
					this.unanswered.delete(message.id);
				}
				if (message.command === "abort" && message.success === true) this.approvals.clear();
			}
			if (message.type === "agent_end") this.approvals.clear();
		}
		this.post({ kind: "rpc", message });
	}

	private handleUiRequest(channel: RelayChannel, request: Fields): void {
		const { id, method } = request;
		if (method === "notify") {
			this.post({ kind: "rpc", message: request });
		} else if (typeof method === "string" && DROPPED_UI_METHODS.includes(method)) {
			return;
		} else if (typeof id !== "string") {
			this.deps.log("dropped a UI request without an id");
		} else if (method === "confirm") {
			// An incompatible relay keeps running, but no approval is pending in failed.
			if (this.currentStatus.state === "failed") {
				this.deps.log("dropped a confirm: relay is not usable");
				return;
			}
			this.approvals.set(id, request);
			this.post({ kind: "rpc", message: request });
			if (!this.port?.visible) this.deps.notifyApproval();
		} else if (method === "select" || method === "input" || method === "editor") {
			channel.send({ type: "extension_ui_response", id, cancelled: true });
			this.post({ kind: "notice", text: INPUT_CANCELLED });
		} else {
			this.deps.log(`dropped a UI request with method ${String(method)}`);
		}
	}

	private forwardCommand(value: unknown): void {
		const result = sanitizeCommand(value);
		if (!result.ok) {
			this.deps.log("rejected a webview command");
			this.refuse(result.id, result.command, "Command not allowed");
			return;
		}
		const { command } = result;
		const id = command.id as string | undefined;
		const type = command.type as string;
		if (this.currentStatus.state === "ready" && this.channel?.send(command)) {
			if (id !== undefined) this.unanswered.set(id, type);
			return;
		}
		this.refuse(id, type, NOT_RUNNING);
	}

	/** Answers what the process that is going away can no longer answer. */
	private rejectUnanswered(): void {
		for (const [id, type] of this.unanswered) this.refuse(id, type, NOT_RUNNING);
		this.unanswered.clear();
	}

	private refuse(id: string | undefined, command: string, error: string): void {
		const idField = id === undefined ? {} : { id };
		this.post({ kind: "rpc", message: { type: "response", ...idField, command, success: false, error } });
	}

	private answerApproval(message: Fields): void {
		const { id, confirmed, cancelled } = message;
		if (typeof id !== "string" || !this.approvals.delete(id)) return;
		const answer = cancelled === true ? { cancelled: true } : { confirmed: confirmed === true };
		if (!this.channel?.send({ type: "extension_ui_response", id, ...answer })) {
			this.deps.log("an approval answer was not sent: relay is not running");
		}
	}

	private fail(reason: Extract<RelayStatus, { state: "failed" }>["reason"], detail: string): void {
		this.approvals.clear();
		this.setStatus({ state: "failed", reason, detail });
	}

	private setStatus(status: RelayStatus): void {
		this.currentStatus = status;
		this.post({ kind: "status", status });
	}

	private post(message: HostToWebview): void {
		const port = this.port;
		if (!port || this.stale) return;
		const epoch = this.epoch;
		const markStale = () => {
			if (this.epoch === epoch) this.stale = true;
		};
		let delivery: Promise<boolean>;
		try {
			delivery = port.post(message);
		} catch (error) {
			// A disposed webview may throw instead of rejecting; both are handled below.
			delivery = Promise.reject(error);
		}
		delivery.then(
			(delivered) => {
				if (!delivered) markStale();
			},
			(error: unknown) => {
				this.deps.log(`post to the webview failed: ${describe(error)}`);
				markStale();
			},
		);
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
