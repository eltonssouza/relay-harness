/**
 * RPC over a bridge: commands get an id and a promise for their response; everything else the
 * process writes (agent events, UI requests) goes to the event listener.
 * Copied from packages/desktop/src/rpc.ts, plus a request deadline, late answers and per-document ids.
 */

import type { Bridge } from "./host-bridge.ts";

const REQUEST_TIMEOUT_MS = 30_000;

export interface RpcResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

export class RpcConnection {
	private readonly bridge: Bridge;
	private readonly pending = new Map<string, (response: RpcResponse) => void>();
	/** A reloaded document must not reuse the id of a command the host has not answered yet. */
	private readonly idPrefix = `ui-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
	private nextId = 1;
	private eventListener: (event: RpcEvent) => void = () => {};

	constructor(bridge: Bridge) {
		this.bridge = bridge;
		bridge.onMessage((message) => this.receive(message));
	}

	onEvent(listener: (event: RpcEvent) => void): void {
		this.eventListener = listener;
	}

	/**
	 * Send a command and wait for its response; a failed command rejects with its error. `onLate`
	 * receives the data of a success that arrives after the deadline.
	 */
	request<T = unknown>(command: { type: string; [key: string]: unknown }, onLate?: (data: T) => void): Promise<T> {
		const id = `${this.idPrefix}-${this.nextId++}`;
		return new Promise<T>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			// A prompt is answered when relay takes it, which has no useful bound.
			if (command.type !== "prompt") {
				timer = setTimeout(() => {
					if (onLate) {
						this.pending.set(id, (response) => {
							if (response.success) onLate(response.data as T);
						});
					} else {
						this.pending.delete(id);
					}
					reject(new Error("request timed out"));
				}, REQUEST_TIMEOUT_MS);
			}
			this.pending.set(id, (response) => {
				if (timer) clearTimeout(timer);
				if (response.success) resolve(response.data as T);
				else reject(new Error(response.error ?? `${command.type} failed`));
			});
			this.bridge.send({ ...command, id });
		});
	}

	/** Send without waiting, for answers to UI requests. */
	notify(message: object): void {
		this.bridge.send(message);
	}

	private receive(message: unknown): void {
		if (!message || typeof message !== "object") return;
		const value = message as RpcEvent;
		if (value.type === "response" && typeof value.id === "string" && this.pending.has(value.id)) {
			const settle = this.pending.get(value.id);
			this.pending.delete(value.id);
			settle?.(value as unknown as RpcResponse);
			return;
		}
		this.eventListener(value);
	}
}
