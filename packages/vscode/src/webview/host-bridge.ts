/**
 * The connection between the screen and the extension host: RPC commands and approval answers are
 * wrapped in the webview protocol, and the host's messages are split by kind.
 */

import type { HostToWebview, RelayStatus, WebviewToHost } from "../shared/protocol.ts";

declare function acquireVsCodeApi(): {
	postMessage(message: unknown): void;
	getState(): unknown;
	setState(state: unknown): void;
};

export interface Bridge {
	/** Write one RPC command. */
	send(command: object): void;
	/** Each record relay writes to stdout, as the host forwards it. */
	onMessage(listener: (message: unknown) => void): void;
	/** The process ended; `code` is null when it was killed. */
	onExit(listener: (code: number | null) => void): void;
}

export interface HostBridge extends Bridge {
	onStatus(listener: (status: RelayStatus) => void): void;
	onNotice(listener: (text: string) => void): void;
	post(message: WebviewToHost): void;
	getDraft(): string;
	setDraft(text: string): void;
}

type Command = { type?: unknown; id?: unknown; confirmed?: unknown; cancelled?: unknown };

function wrap(message: object): WebviewToHost {
	const { type, id, confirmed, cancelled } = message as Command;
	if (type !== "extension_ui_response") {
		return { kind: "rpc", command: message as { type: string; [key: string]: unknown } };
	}
	return cancelled === true
		? { kind: "ui_response", id: String(id), cancelled: true }
		: { kind: "ui_response", id: String(id), confirmed: confirmed === true };
}

/** Call once per document: VS Code allows a single `acquireVsCodeApi`. */
export function createHostBridge(): HostBridge {
	const vscode = acquireVsCodeApi();
	const messageListeners: Array<(message: unknown) => void> = [];
	const exitListeners: Array<(code: number | null) => void> = [];
	const statusListeners: Array<(status: RelayStatus) => void> = [];
	const noticeListeners: Array<(text: string) => void> = [];
	window.addEventListener("message", (event: MessageEvent<HostToWebview | undefined>) => {
		const data = event.data;
		if (!data || typeof data !== "object") return;
		if (data.kind === "rpc") {
			for (const listener of messageListeners) listener(data.message);
		} else if (data.kind === "status") {
			for (const listener of statusListeners) listener(data.status);
			if (data.status.state === "exited") {
				for (const listener of exitListeners) listener(data.status.code);
			}
		} else if (data.kind === "notice") {
			for (const listener of noticeListeners) listener(data.text);
		}
	});
	return {
		send: (command) => vscode.postMessage(wrap(command)),
		onMessage: (listener) => void messageListeners.push(listener),
		onExit: (listener) => void exitListeners.push(listener),
		onStatus: (listener) => void statusListeners.push(listener),
		onNotice: (listener) => void noticeListeners.push(listener),
		post: (message) => vscode.postMessage(message),
		getDraft() {
			const state = vscode.getState() as { draft?: unknown } | undefined;
			return typeof state?.draft === "string" ? state.draft : "";
		},
		setDraft: (draft) => vscode.setState({ draft }),
	};
}
