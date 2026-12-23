/**
 * The screen: a header with the session, model and thinking pickers, the conversation, the composer
 * and the authorization dialog for the harness's `confirm` requests. Everything comes from
 * `relay --mode rpc` through the extension host; the screen keeps no agent logic of its own.
 * Copied from packages/desktop/src/app.ts.
 */

import type { RelayStatus } from "../shared/protocol.ts";
import type { HostBridge } from "./host-bridge.ts";
import { type ChatMessage, chip, element, messageText, relativeTime, renderMessage, settleTool } from "./render.ts";
import { RpcConnection, type RpcEvent } from "./rpc.ts";

// Restart, not a re-request: relay in RPC mode answers with a snapshot and does not re-read credentials.
const NO_MODEL =
	"No model is available. In a terminal, run relay and use /login, then press Restart. A provider API key set as an environment variable needs a VS Code restart.";
const REMOTE_LOOKUP =
	"In an SSH, WSL or container window, the lookup uses the remote host's PATH and environment, which can differ from your local shell.";
/** A new approval ignores its buttons this long: a click or key meant for something else. */
const APPROVAL_GUARD_MS = 500;
/** This many blank lines in a row, or this many columns of spaces and tabs, are marked. */
const BLANK_LINE_RUN = 10;
const SPACE_RUN = 80;

interface SessionInfo {
	path: string;
	id: string;
	name?: string;
	firstMessage: string;
	messageCount: number;
	modified: string;
}

interface SessionState {
	model?: { provider: string; id: string };
	thinkingLevel?: string;
	isStreaming: boolean;
	sessionFile?: string;
	sessionName?: string;
}

interface ConfirmRequest {
	id: string;
	title: string;
	message: string;
}

/** `[go-expert] Allow destructive operation?` names the subagent that asks. */
export function splitAgentTitle(title: string): { agent?: string; title: string } {
	const match = /^\[([^\]]+)\] (.*)$/s.exec(title);
	return match ? { agent: match[1], title: match[2] } : { title };
}

/**
 * Characters that hide or alter the text around them (controls, format, private-use, unassigned,
 * unpaired surrogate and default-ignorable code points, non-ASCII spaces, line separators, the blank
 * braille pattern) are spelled out. Newline, tab and the ASCII space stay.
 */
function showControls(text: string): string {
	return text.replace(
		/(?![\n\t ])[\p{C}\p{Default_Ignorable_Code_Point}\p{Z}\u2800]/gu,
		(character) => `[U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`,
	);
}

/** Long runs of blank lines or of spaces, which push text out of sight, become a count. */
function markRuns(text: string): string {
	const lines: string[] = [];
	let blank: string[] = [];
	const flush = () => {
		if (blank.length >= BLANK_LINE_RUN) lines.push(`[${blank.length} blank lines]`);
		else lines.push(...blank);
		blank = [];
	};
	for (const line of text.split("\n")) {
		if (/^[ \t]*$/.test(line)) blank.push(line);
		else {
			flush();
			lines.push(line);
		}
	}
	flush();
	return lines.join("\n").replace(/[ \t]+/g, (run) => {
		const tabs = run.split("\t").length - 1;
		const spaces = run.length - tabs;
		if (spaces + tabs * 8 < SPACE_RUN) return run;
		const counts = [spaces > 0 ? `${spaces} spaces` : "", tabs > 0 ? `${tabs} tabs` : ""];
		return `[${counts.filter(Boolean).join(" and ")}]`;
	});
}

/** Approval text as it is shown: nothing hidden, nothing pushed away. */
function shownText(text: string): string {
	return showControls(markRuns(text));
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class App {
	private readonly bridge: HostBridge;
	private readonly rpc: RpcConnection;
	private readonly root: HTMLElement;
	private readonly chat: HTMLElement;
	private readonly notices: HTMLElement;
	private readonly messages: HTMLElement;
	private readonly input: HTMLTextAreaElement;
	private readonly sendButton: HTMLButtonElement;
	private readonly abortButton: HTMLButtonElement;
	private readonly newSessionButton: HTMLButtonElement;
	private readonly crumb: HTMLElement;
	private readonly sessionSelect: HTMLSelectElement;
	private readonly modelSelect: HTMLSelectElement;
	private readonly thinkingSelect: HTMLSelectElement;
	private readonly toasts: HTMLElement;
	private relay: RelayStatus | undefined;
	private state: SessionState = { isStreaming: false };
	private streaming?: { node: HTMLElement; text: HTMLElement };
	private readonly confirms: ConfirmRequest[] = [];
	private approval?: { id: string; overlay: HTMLElement; queue: HTMLElement; dispose: () => void };

	constructor(root: HTMLElement, bridge: HostBridge) {
		this.root = root;
		this.bridge = bridge;
		this.rpc = new RpcConnection(bridge);
		this.rpc.onEvent((event) => this.handleEvent(event));
		bridge.onStatus((status) => this.onStatus(status));
		bridge.onNotice((text) => this.toast(text, "plain"));

		this.chat = element("main", "chat");
		const header = element("header", "titlebar");
		this.crumb = element("span", "crumb");
		this.sessionSelect = element("select", "picker");
		this.sessionSelect.setAttribute("aria-label", "Session");
		this.sessionSelect.addEventListener("change", () => void this.switchSession(this.sessionSelect.value));
		this.modelSelect = element("select", "picker");
		this.modelSelect.setAttribute("aria-label", "Model");
		this.modelSelect.addEventListener("change", () => void this.selectModel(this.modelSelect.value));
		this.thinkingSelect = element("select", "picker");
		this.thinkingSelect.setAttribute("aria-label", "Thinking level");
		this.thinkingSelect.addEventListener(
			"change",
			() => void this.changeSetting({ type: "set_thinking_level", level: this.thinkingSelect.value }),
		);
		this.newSessionButton = element("button", "btn", "New session");
		this.newSessionButton.type = "button";
		this.newSessionButton.addEventListener("click", () => void this.newSession());
		header.append(
			element("span", "title", "Relay"),
			this.crumb,
			element("span", "spacer"),
			this.sessionSelect,
			this.modelSelect,
			this.thinkingSelect,
			this.newSessionButton,
		);
		this.notices = element("div", "notices");
		this.notices.setAttribute("aria-live", "polite");
		this.messages = element("div", "messages");
		this.messages.setAttribute("aria-live", "polite");
		// Takes the focus when a status leaves no control to use.
		this.messages.tabIndex = -1;
		const composer = element("form", "composer");
		this.input = element("textarea", "box");
		this.input.placeholder = "Message Relay (Enter to send, Shift+Enter for a new line)";
		this.input.setAttribute("aria-label", "Message");
		this.input.value = bridge.getDraft();
		this.input.addEventListener("input", () => bridge.setDraft(this.input.value));
		this.sendButton = element("button", "btn primary", "Send");
		this.sendButton.type = "submit";
		this.abortButton = element("button", "btn danger", "Stop");
		this.abortButton.type = "button";
		this.abortButton.hidden = true;
		this.abortButton.addEventListener("click", () => void this.abort());
		const row = element("div", "row");
		row.append(element("span", "spacer"), this.abortButton, this.sendButton);
		composer.append(this.input, row);
		composer.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.send();
		});
		this.input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.send();
			}
		});
		this.chat.append(header, this.notices, this.messages, composer);

		this.toasts = element("div", "toasts");
		this.toasts.setAttribute("role", "status");
		root.replaceChildren(this.chat, this.toasts);
		root.classList.add("app");
		this.setEnabled(false);
	}

	/** Hydrate from relay's state, replacing the conversation. */
	async start(): Promise<void> {
		try {
			// First: the session list marks the current session from the state.
			await this.refreshState();
			await Promise.all([this.loadMessages(), this.loadSessions(), this.loadPickers()]);
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
	}

	private onStatus(status: RelayStatus): void {
		const wasReady = this.relay?.state === "ready";
		this.relay = status;
		if (status.state === "ready") {
			// The host repeats the status when the view becomes visible again.
			if (wasReady) return;
			this.notices.replaceChildren();
			this.setEnabled(true);
			this.renderStatus();
			if (document.activeElement === this.messages) this.input.focus();
			void this.start();
			this.showNextConfirm();
			return;
		}
		this.state.isStreaming = false;
		this.setEnabled(false);
		const wasAsking = this.removeApprovals();
		this.renderStatus();
		this.showStatusNotice(status);
		// The textarea is disabled now: go to the notice's button, else stay in the conversation.
		if (wasAsking) (this.notices.querySelector("button") ?? this.messages).focus();
	}

	private showStatusNotice(status: Exclude<RelayStatus, { state: "ready" }>): void {
		const restart = () => this.restartButton();
		const line = (text: string) => element("div", undefined, text);
		if (status.state === "starting") {
			this.notices.replaceChildren();
		} else if (status.state === "idle") {
			this.showNotice("notice", line("Relay is not running."), restart());
		} else if (status.state === "exited") {
			const { code, signal, stderrTail } = status;
			const cause = code !== null ? ` (exit code ${code})` : signal !== null ? ` (signal ${signal})` : "";
			const nodes: HTMLElement[] = [line(`Relay stopped${cause}.`)];
			if (stderrTail.length > 0) nodes.push(element("pre", "stderr", stderrTail.join("\n")));
			this.showNotice("notice bad", ...nodes, restart());
		} else if (status.reason === "no_folder") {
			this.showNotice("notice", line("Open a folder to use Relay."), restart());
		} else if (status.reason === "not_found") {
			// A missing Node has its own first line, from the host.
			const nodes = status.detail.startsWith("Node was not found") ? [] : [line("Relay was not found.")];
			const settings = this.button("Open settings", () => this.bridge.post({ kind: "open_settings" }));
			this.showNotice("notice bad", ...nodes, line(status.detail), line(REMOTE_LOOKUP), settings);
		} else {
			const lead =
				status.reason === "incompatible" ? "Relay did not accept a start-up command" : "Relay did not start";
			this.showNotice("notice bad", line(`${lead}: ${status.detail}`), restart());
		}
	}

	/** One notice at a time: a new one replaces the previous. */
	private showNotice(className: string, ...children: HTMLElement[]): void {
		const node = element("div", className);
		node.append(...children);
		this.notices.replaceChildren(node);
	}

	private button(text: string, onClick: () => void): HTMLButtonElement {
		const node = element("button", "btn", text);
		node.type = "button";
		node.addEventListener("click", onClick);
		return node;
	}

	private restartButton(): HTMLButtonElement {
		return this.button("Restart", () => this.bridge.post({ kind: "restart" }));
	}

	private setEnabled(enabled: boolean): void {
		for (const control of [
			this.input,
			this.sendButton,
			this.abortButton,
			this.sessionSelect,
			this.modelSelect,
			this.thinkingSelect,
			this.newSessionButton,
		]) {
			control.disabled = !enabled;
		}
	}

	private async refreshState(): Promise<void> {
		this.state = await this.rpc.request<SessionState>({ type: "get_state" });
		this.renderStatus();
	}

	private renderStatus(): void {
		const relay = this.relay;
		if (relay?.state === "ready") {
			const folder =
				relay.cwd
					.split(/[\\/]/)
					.filter((part) => part !== "")
					.at(-1) ?? relay.cwd;
			this.crumb.textContent = [this.state.sessionName, folder].filter(Boolean).join(" · ");
			this.crumb.title = relay.cwd;
		} else {
			this.crumb.textContent = relay?.state === "starting" ? "Starting relay..." : "";
			this.crumb.removeAttribute("title");
		}
		const current = this.state.model ? `${this.state.model.provider}/${this.state.model.id}` : "";
		if ([...this.modelSelect.options].some((option) => option.value === current)) this.modelSelect.value = current;
		if (this.state.thinkingLevel) this.thinkingSelect.value = this.state.thinkingLevel;
		this.sendButton.textContent = this.state.isStreaming ? "Steer" : "Send";
		this.abortButton.hidden = !this.state.isStreaming;
	}

	/** Fill the model and thinking-level pickers with what relay offers. */
	private async loadPickers(): Promise<void> {
		const [models, levels] = await Promise.allSettled([
			this.rpc.request<{ models: Array<{ provider: string; id: string; name?: string }> }>({
				type: "get_available_models",
			}),
			this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" }),
		]);
		// A late answer must not replace the notice of a relay that is gone.
		if (this.relay?.state !== "ready") return;
		if (levels.status === "fulfilled") {
			this.showThinkingLevels(levels.value.levels);
		} else {
			this.toast(errorText(levels.reason), "bad");
		}
		if (models.status === "rejected") {
			const text = element("div", undefined, `Could not load models: ${errorText(models.reason)}`);
			const refresh = this.button("Refresh", () => void this.refreshPickers());
			this.showNotice("notice bad", text, refresh);
		} else {
			this.modelSelect.replaceChildren(
				...models.value.models.map((model) => {
					const option = element("option", undefined, `${model.name ?? model.id} (${model.provider})`);
					option.value = `${model.provider}/${model.id}`;
					return option;
				}),
			);
			if (models.value.models.length === 0) {
				this.showNotice("notice", element("div", undefined, NO_MODEL), this.restartButton());
			} else {
				this.notices.replaceChildren();
			}
		}
		this.renderStatus();
	}

	private showThinkingLevels(levels: string[]): void {
		this.thinkingSelect.replaceChildren(
			...levels.map((level) => {
				const option = element("option", undefined, `thinking ${level}`);
				option.value = level;
				return option;
			}),
		);
	}

	private async refreshPickers(): Promise<void> {
		await this.loadPickers();
		// The pressed button is gone with its notice; keep the keyboard somewhere useful.
		if (!this.notices.firstChild) this.input.focus();
	}

	private async selectModel(value: string): Promise<void> {
		const slash = value.indexOf("/");
		if (slash <= 0) return;
		const command = { type: "set_model", provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
		if (!(await this.changeSetting(command))) return;
		// The levels on offer depend on the model.
		try {
			const { levels } = await this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" });
			if (this.relay?.state !== "ready") return;
			this.showThinkingLevels(levels);
			this.renderStatus();
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
	}

	/** Apply a model or thinking change; on failure the pickers show the session's state again. */
	private async changeSetting(command: { type: string; [key: string]: unknown }): Promise<boolean> {
		let applied = false;
		try {
			await this.rpc.request(command);
			applied = true;
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
		try {
			await this.refreshState();
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
		return applied;
	}

	private async loadMessages(): Promise<void> {
		const { messages } = await this.rpc.request<{ messages: ChatMessage[] }>({ type: "get_messages" });
		this.messages.replaceChildren();
		this.streaming = undefined;
		for (const message of messages) this.appendMessage(message);
	}

	private async loadSessions(): Promise<void> {
		const { sessions } = await this.rpc.request<{ sessions: SessionInfo[] }>({ type: "list_sessions" });
		const options = sessions.map((session) => {
			const title = session.name || session.firstMessage || "Empty session";
			const short = title.length > 60 ? `${title.slice(0, 57)}...` : title;
			const option = element("option", undefined, `${short} · ${relativeTime(session.modified)}`);
			option.value = session.path;
			return option;
		});
		const listed = sessions.some((session) => session.path === this.state.sessionFile);
		if (!listed) {
			const current = element("option", undefined, "Current session");
			current.value = "";
			options.unshift(current);
		}
		this.sessionSelect.replaceChildren(...options);
		this.sessionSelect.value = listed ? (this.state.sessionFile ?? "") : "";
	}

	/** A session command relay finished after the deadline: show the session it is in now. */
	private readonly rehydrateLate = (result: { cancelled: boolean }): void => {
		if (!result.cancelled) void this.start();
	};

	private async switchSession(path: string): Promise<void> {
		if (path === "" || path === this.state.sessionFile) return;
		try {
			const result = await this.rpc.request<{ cancelled: boolean }>(
				{ type: "switch_session", sessionPath: path },
				this.rehydrateLate,
			);
			if (!result.cancelled) {
				await this.start();
				return;
			}
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
		// The session did not change: show the current one as selected again.
		try {
			await this.refreshState();
			await this.loadSessions();
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
	}

	private async newSession(): Promise<void> {
		try {
			const result = await this.rpc.request<{ cancelled: boolean }>({ type: "new_session" }, this.rehydrateLate);
			if (!result.cancelled) await this.start();
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
	}

	private async abort(): Promise<void> {
		try {
			await this.rpc.request({ type: "abort" });
		} catch (error) {
			this.toast(errorText(error), "bad");
		}
	}

	private async send(): Promise<void> {
		const typed = this.input.value;
		const message = typed.trim();
		if (!message) return;
		this.input.value = "";
		// Setting the value fires no `input` event: a reload must not restore sent text.
		this.bridge.setDraft("");
		try {
			await this.rpc.request({ type: this.state.isStreaming ? "steer" : "prompt", message });
		} catch (error) {
			this.toast(errorText(error), "bad");
			// Give the text back, unless something else was typed meanwhile.
			if (this.input.value === "") {
				this.input.value = typed;
				this.bridge.setDraft(typed);
			}
		}
	}

	private appendMessage(message: ChatMessage): void {
		if (message.role === "toolResult") {
			const block = [...this.messages.querySelectorAll<HTMLElement>("details.tool")].find(
				(node) => node.dataset.toolCallId === message.toolCallId,
			);
			if (block) settleTool(block, message.isError === true, messageText(message));
			return;
		}
		const node = renderMessage(message);
		if (node) this.messages.append(node);
		this.messages.scrollTop = this.messages.scrollHeight;
	}

	private handleEvent(event: RpcEvent): void {
		switch (event.type) {
			case "agent_start":
				this.state.isStreaming = true;
				this.renderStatus();
				break;
			case "agent_end":
				this.state.isStreaming = false;
				// Relay has resolved any pending confirm of the run by itself.
				this.removeApprovals();
				this.renderStatus();
				void this.loadSessions().catch((error: unknown) => this.toast(errorText(error), "bad"));
				break;
			case "message_start": {
				const message = event.message as ChatMessage;
				if (message.role === "assistant") {
					const node = element("div", "msg agent streaming");
					const text = element("p", "text");
					node.append(text);
					this.messages.append(node);
					this.streaming = { node, text };
				}
				break;
			}
			case "message_update": {
				const update = event.assistantMessageEvent as { type: string; delta?: string } | undefined;
				if (update?.type === "text_delta" && this.streaming && update.delta) {
					this.streaming.text.textContent += update.delta;
					this.messages.scrollTop = this.messages.scrollHeight;
				}
				break;
			}
			case "message_end": {
				const message = event.message as ChatMessage;
				if (message.role === "assistant" && this.streaming) {
					const final = renderMessage(message);
					if (final) this.streaming.node.replaceWith(final);
					else this.streaming.node.remove();
					this.streaming = undefined;
				} else {
					this.appendMessage(message);
				}
				break;
			}
			case "extension_ui_request":
				this.handleUiRequest(event);
				break;
		}
	}

	private handleUiRequest(request: RpcEvent): void {
		const id = String(request.id);
		switch (request.method) {
			case "confirm":
				// The host re-sends pending approvals when the view becomes visible.
				if (this.approval?.id === id || this.confirms.some((queued) => queued.id === id)) return;
				this.confirms.push({ id, title: String(request.title ?? ""), message: String(request.message ?? "") });
				this.showNextConfirm();
				this.showQueueLength();
				break;
			case "notify":
				this.toast(
					String(request.message ?? ""),
					request.notifyType === "error" ? "bad" : request.notifyType === "warning" ? "warn" : "plain",
				);
				break;
		}
	}

	private showNextConfirm(): void {
		if (this.approval || this.relay?.state !== "ready") return;
		const request = this.confirms.shift();
		if (!request) return;
		const { agent, title } = splitAgentTitle(request.title);
		const [reason, ...rest] = request.message.split("\n\n");
		const overlay = element("div", "overlay");
		const dialog = element("div", "modal");
		dialog.setAttribute("role", "alertdialog");
		dialog.setAttribute("aria-modal", "true");
		dialog.setAttribute("aria-label", shownText(title));
		// A click on the dialog's text keeps the focus inside, so Escape still denies.
		dialog.tabIndex = -1;
		const described: HTMLElement[] = [];
		if (agent) {
			const who = element("div", "who", `${shownText(agent)} (subagent)`);
			who.id = "approval-who";
			described.push(who);
			dialog.append(who);
		}
		const why = element("div", "reason", shownText(reason));
		why.id = "approval-reason";
		described.push(why);
		dialog.append(element("h2", undefined, shownText(title)), why);
		const command = rest.join("\n\n");
		let pre: HTMLElement | undefined;
		if (command) {
			pre = element("pre", "mono", shownText(command));
			pre.id = "approval-command";
			described.push(pre);
			dialog.append(pre);
		}
		dialog.setAttribute("aria-describedby", described.map((node) => node.id).join(" "));
		const deny = element("button", "btn danger", "Deny");
		deny.type = "button";
		const allow = element("button", "btn primary", "Allow once");
		allow.type = "button";
		const more = element("span", "more");
		more.id = "approval-more";
		more.hidden = true;
		const queue = element("span", "queue");
		allow.setAttribute("aria-describedby", more.id);
		allow.setAttribute("aria-disabled", "true");
		const actions = element("div", "actions");
		actions.append(more, queue, deny, allow);
		dialog.append(actions);
		overlay.append(dialog);
		const answer = (confirmed: boolean) => {
			this.rpc.notify({ type: "extension_ui_response", id: request.id, confirmed });
			this.closeApproval();
			this.input.focus();
			this.showNextConfirm();
		};
		// "Allow once" waits until the last line of the command, or of the reason without one, was on screen.
		const end = pre ?? why;
		const lines = (command || reason).split("\n").length;
		const count = `${lines} ${lines === 1 ? "line" : "lines"}.`;
		// The line itself, not only the box around it, between the dialog's top and the buttons over it.
		const lastLineInView = () => {
			const { paddingBottom, borderBottomWidth, lineHeight } = getComputedStyle(end);
			const { bottom } = end.getBoundingClientRect();
			const lineTop =
				bottom -
				Number.parseFloat(paddingBottom) -
				Number.parseFloat(borderBottomWidth) -
				Number.parseFloat(lineHeight);
			const dialogTop = dialog.getBoundingClientRect().top + dialog.clientTop;
			return lineTop >= dialogTop - 1 && bottom <= actions.getBoundingClientRect().top + 1;
		};
		const checkEnd = () => {
			// Enabled stays enabled. A hidden view has no layout and nobody reading it.
			const waiting = allow.hasAttribute("aria-disabled");
			if (!waiting || dialog.clientHeight === 0 || document.visibilityState !== "visible") return;
			if (lastLineInView()) {
				allow.removeAttribute("aria-disabled");
				if (!more.hidden) more.textContent = count;
			} else if (more.hidden) {
				// Only a measured layout says there is more: a command that fits gets no hint.
				more.textContent = `${count} More below: scroll to the end to enable Allow once.`;
				more.hidden = false;
			}
		};
		dialog.addEventListener("scroll", checkEnd);
		document.addEventListener("visibilitychange", checkEnd);
		const resized = new ResizeObserver(checkEnd);
		const dispose = () => {
			resized.disconnect();
			document.removeEventListener("visibilitychange", checkEnd);
		};
		let openedAt = 0;
		const press = (event: MouseEvent, confirmed: boolean) => {
			// detail > 1: the second click of a double click, aimed at the previous dialog.
			if (event.detail > 1 || performance.now() - openedAt < APPROVAL_GUARD_MS) return;
			if (confirmed && allow.getAttribute("aria-disabled") === "true") return;
			answer(confirmed);
		};
		deny.addEventListener("click", (event) => press(event, false));
		allow.addEventListener("click", (event) => press(event, true));
		overlay.addEventListener("mousedown", (event) => {
			if (event.target === overlay) event.preventDefault();
		});
		overlay.addEventListener("keydown", (event) => {
			// A key held since before the dialog must not answer it.
			if (event.repeat && ["Enter", " ", "Escape"].includes(event.key)) event.preventDefault();
			else if (event.key === "Escape") answer(false);
			else if (event.key === "Tab") {
				event.preventDefault();
				(document.activeElement === deny ? allow : deny).focus();
			}
		});
		this.approval = { id: request.id, overlay, queue, dispose };
		this.chat.inert = true;
		this.root.append(overlay);
		openedAt = performance.now();
		this.showQueueLength();
		checkEnd();
		resized.observe(dialog);
		resized.observe(end);
		// The safe choice has the focus: Enter alone never allows an operation.
		deny.focus();
	}

	private showQueueLength(): void {
		if (!this.approval) return;
		const waiting = this.confirms.length;
		this.approval.queue.textContent = waiting > 0 ? `1 of ${waiting + 1}` : "";
	}

	private closeApproval(): void {
		this.approval?.dispose();
		this.approval?.overlay.remove();
		this.approval = undefined;
		this.chat.inert = false;
	}

	/**
	 * Drop the open and queued approvals without answering: relay no longer waits for them. True
	 * when a dialog was open.
	 */
	private removeApprovals(): boolean {
		this.confirms.length = 0;
		if (!this.approval) return false;
		this.closeApproval();
		this.input.focus();
		return true;
	}

	private toast(text: string, tone: "ok" | "warn" | "bad" | "plain"): void {
		const node = element("div", "toast");
		node.append(
			chip(tone === "bad" ? "error" : tone === "warn" ? "warning" : "info", tone),
			element("span", undefined, text),
		);
		this.toasts.append(node);
		setTimeout(() => node.remove(), 8000);
	}
}
