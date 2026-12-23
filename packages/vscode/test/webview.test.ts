/**
 * The built webview in the system Chrome (through Playwright) against a scripted `acquireVsCodeApi`:
 * the test plays the extension host and checks what the screen shows and posts.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { newNonce, renderWebviewHtml } from "../src/host/html.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

/**
 * The system Chrome. `./test.sh` runs with a minimal environment, without the variables
 * Playwright's `channel: "chrome"` reads on Windows (`PROGRAMFILES`, `LOCALAPPDATA`), so the
 * standard install paths are checked here.
 */
function findChrome(): string {
	const drive = process.env.SystemDrive ?? process.env.SYSTEMDRIVE ?? "C:";
	const candidates =
		process.platform === "win32"
			? [
					process.env.PROGRAMFILES,
					`${drive}\\Program Files`,
					`${drive}\\Program Files (x86)`,
					process.env.LOCALAPPDATA,
				]
					.filter((root): root is string => root !== undefined)
					.map((root) => join(root, "Google", "Chrome", "Application", "chrome.exe"))
			: process.platform === "darwin"
				? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
				: ["/opt/google/chrome/chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
	const found = candidates.find((candidate) => existsSync(candidate));
	if (!found) throw new Error(`Chrome is required for the webview tests; looked in ${candidates.join(", ")}`);
	return found;
}

interface FakeHost {
	/** `data` of each successful response, by command type. */
	responses: Record<string, unknown>;
	/** Command types answered with `success: false` and this error. */
	fail: Record<string, string>;
	/** Command types the test answers itself. */
	manual: string[];
}

declare global {
	interface Window {
		__sent: Array<Record<string, unknown>>;
		__fake: FakeHost & { emit(message: unknown): void };
		__pwned?: number;
		__reportViolation?: (violation: string) => void;
		acquireVsCodeApi?: () => {
			postMessage(message: unknown): void;
			getState(): unknown;
			setState(state: unknown): void;
		};
	}
}

/** Runs in the page before the app: the host's side of the message channel. */
function installFakeHost(host: FakeHost): void {
	const emit = (data: unknown) => {
		window.dispatchEvent(new MessageEvent("message", { data }));
	};
	window.__sent = [];
	window.__fake = { ...host, emit };
	window.acquireVsCodeApi = () => ({
		postMessage(message) {
			const value = message as { kind: string; command?: { id?: string; type: string } };
			window.__sent.push(value as unknown as Record<string, unknown>);
			// Answered synchronously: a listener registered after `ready` would miss it.
			if (value.kind === "ready") emit({ kind: "status", status: { state: "ready", cwd: "/work/project" } });
			const command = value.command;
			if (value.kind !== "rpc" || !command || window.__fake.manual.includes(command.type)) return;
			queueMicrotask(() => {
				const error = window.__fake.fail[command.type];
				const data = window.__fake.responses[command.type];
				emit({
					kind: "rpc",
					message: {
						id: command.id,
						type: "response",
						command: command.type,
						success: error === undefined,
						...(error === undefined ? (data === undefined ? {} : { data }) : { error }),
					},
				});
			});
		},
		getState: () => JSON.parse(sessionStorage.getItem("state") ?? "null") ?? undefined,
		setState: (state) => sessionStorage.setItem("state", JSON.stringify(state)),
	});
}

const now = new Date().toISOString();
const STATE = {
	model: { provider: "anthropic", id: "claude-sonnet-5-5" },
	thinkingLevel: "medium",
	isStreaming: false,
	sessionFile: "/sessions/one.jsonl",
	sessionName: "Fix the parser",
};
const SESSIONS = [
	{
		path: "/sessions/one.jsonl",
		id: "1",
		name: "Fix the parser",
		firstMessage: "The parser crashes",
		messageCount: 3,
		modified: now,
	},
	{ path: "/sessions/two.jsonl", id: "2", firstMessage: "Port alignment to Rust", messageCount: 10, modified: now },
];
const RESPONSES: Record<string, unknown> = {
	get_state: STATE,
	list_sessions: { sessions: SESSIONS },
	get_messages: {
		messages: [
			{ role: "user", content: "The parser crashes on empty input." },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I'll guard the empty case." },
					{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/parser.ts" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "e1",
				toolName: "edit",
				isError: false,
				content: [{ type: "text", text: "Edited src/parser.ts" }],
			},
			{ role: "user", origin: "harness", content: "[harness:evidence] Completion check: run the tests." },
		],
	},
	prompt: { disposition: "started" },
	steer: { disposition: "queued" },
	new_session: { cancelled: false },
	switch_session: { cancelled: false },
	get_available_models: {
		models: [
			{ provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
			{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
		],
	},
	get_available_thinking_levels: { levels: ["off", "low", "medium", "high"] },
	set_model: { provider: "anthropic", id: "claude-opus-5-5" },
};

const DARK_THEME = `:root {
	--vscode-sideBar-background: #252526;
	--vscode-editor-background: #1e1e1e;
	--vscode-input-background: #3c3c3c;
	--vscode-panel-border: #454545;
	--vscode-foreground: #cccccc;
	--vscode-descriptionForeground: #9d9d9d;
	--vscode-button-background: #0e639c;
	--vscode-button-foreground: #ffffff;
	--vscode-errorForeground: #f48771;
	--vscode-textCodeBlock-background: #2a2a2a;
}`;

function serve(directory: string): Promise<Server> {
	const server = createServer((request, response) => {
		const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname));
		const file = join(directory, path === "/" || path === "\\" ? "index.html" : path);
		if (!file.startsWith(directory) || !existsSync(file)) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
		response.end(readFileSync(file));
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

interface OpenOptions {
	responses?: Record<string, unknown>;
	fail?: Record<string, string>;
	manual?: string[];
	fakeTimers?: boolean;
	/** False when the test expects the hydration to stay incomplete. */
	hydrated?: boolean;
}

describe("the webview", () => {
	let outDir: string;
	let browser: Browser;
	let server: Server;
	let context: BrowserContext | undefined;
	let page: Page;
	let url: string;
	let pageErrors: string[] = [];
	let violations: string[] = [];

	beforeAll(async () => {
		outDir = mkdtempSync(join(tmpdir(), "relay-vscode-webview-"));
		execFileSync(process.execPath, ["scripts/build.mjs", "--out", outDir], { cwd: PACKAGE });
		// VS Code injects the theme variables itself; here they are a file the CSP allows.
		writeFileSync(join(outDir, "dark-theme.css"), DARK_THEME);
		server = await serve(outDir);
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
		// The page the extension serves, CSP included.
		writeFileSync(
			join(outDir, "index.html"),
			renderWebviewHtml({
				cspSource: url,
				nonce: newNonce(),
				scriptUri: `${url}webview/main.js`,
				styleUri: `${url}webview/styles.css`,
			}),
		);
		browser = await chromium.launch({ executablePath: findChrome(), headless: true });
	});

	afterAll(async () => {
		await browser?.close();
		server?.close();
		if (outDir) rmSync(outDir, { recursive: true, force: true });
	});

	afterEach(async () => {
		// The violation event is queued: let it run before the page closes. Not a timer, which a
		// paused clock would never fire.
		if (context) {
			await page.evaluate(
				() =>
					new Promise((resolve) => {
						const channel = new MessageChannel();
						channel.port1.onmessage = resolve;
						channel.port2.postMessage(0);
					}),
			);
		}
		await context?.close();
		context = undefined;
		const errors = pageErrors;
		pageErrors = [];
		const blocked = violations;
		violations = [];
		expect(errors).toEqual([]);
		expect(blocked).toEqual([]);
	});

	const sent = () => page.evaluate(() => window.__sent);
	const commands = async (type: string) =>
		(await sent())
			.map((message) => message.command as Record<string, unknown> | undefined)
			.filter((command): command is Record<string, unknown> => command?.type === type);
	const answers = async () => (await sent()).filter((message) => message.kind === "ui_response");
	const emit = (message: unknown) => page.evaluate((value) => window.__fake.emit(value), message);
	const status = (value: Record<string, unknown>) => emit({ kind: "status", status: value });
	const rpc = (message: unknown) => emit({ kind: "rpc", message });
	const ready = () => status({ state: "ready", cwd: "/work/project" });
	const respond = async (type: string, result: Record<string, unknown>) => {
		const command = (await commands(type)).at(-1);
		await rpc({ id: command?.id, type: "response", command: type, ...result });
	};
	const confirm = (id: string, message = "Deletes files\n\nrm -rf build", title = "Allow destructive operation?") =>
		rpc({ type: "extension_ui_request", id, method: "confirm", title, message });

	const notice = () => page.locator(".notices .notice");
	const toasts = () => page.locator(".toast");
	const textarea = () => page.locator("textarea");
	const dialog = () => page.getByRole("alertdialog");
	const combo = (name: string) => page.getByRole("combobox", { name });
	const submit = () => page.locator("button[type=submit]");
	const focused = () => page.evaluate(() => document.activeElement?.textContent);
	const toastTexts = () => toasts().allTextContents();
	const button = (name: string) => dialog().getByRole("button", { name });
	/** Past the time in which a new approval ignores its buttons. */
	const armed = () => page.waitForTimeout(600);
	const code = (character: string) =>
		`[U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`;
	const longCommand = Array.from({ length: 300 }, (_, line) => `echo ${line}`).join("\n");

	async function open(options: OpenOptions = {}): Promise<void> {
		context = await browser.newContext();
		page = await context.newPage();
		page.setDefaultTimeout(5000);
		page.on("pageerror", (error) => pageErrors.push(error.message));
		await page.exposeFunction("__reportViolation", (violation: string) => violations.push(violation));
		await page.addInitScript(() => {
			document.addEventListener("securitypolicyviolation", (event) => {
				window.__reportViolation?.(`${event.violatedDirective} ${event.blockedURI}`);
			});
		});
		if (options.fakeTimers) await page.clock.install();
		await page.addInitScript(installFakeHost, {
			responses: { ...RESPONSES, ...options.responses },
			fail: options.fail ?? {},
			manual: options.manual ?? [],
		});
		await page.goto(url);
		await page.locator("main.chat").waitFor();
		if (options.hydrated === false) return;
		await expect.poll(() => page.locator(".msg.user").count()).toBe(1);
		await expect.poll(() => combo("Model").locator("option").count()).toBe(2);
		await expect.poll(() => combo("Session").locator("option").count()).toBeGreaterThan(0);
	}

	it("hydrates from get_state, get_messages, list_sessions and the pickers on ready", async () => {
		await open();
		const types = (await sent())
			.map((message) => (message.command as { type: string } | undefined)?.type)
			.filter((type) => type !== undefined);
		expect(types[0]).toBe("get_state");
		expect(types.slice(1).sort()).toEqual([
			"get_available_models",
			"get_available_thinking_levels",
			"get_messages",
			"list_sessions",
		]);
		for (const command of await commands("get_state")) expect(command.id).toMatch(/^ui-[0-9a-z]+-1$/);
		expect(await page.locator(".crumb").textContent()).toBe("Fix the parser · project");
		expect(await page.locator(".crumb").getAttribute("title")).toBe("/work/project");
		await expect.poll(() => combo("Model").inputValue()).toBe("anthropic/claude-sonnet-5-5");
		expect(await combo("Thinking level").inputValue()).toBe("medium");
		expect(await page.locator(".msg.user").textContent()).toBe("The parser crashes on empty input.");
		expect(await page.locator(".messages .notice").textContent()).toContain("Completion check");
		expect(await notice().count()).toBe(0);
		expect(await textarea().isEnabled()).toBe(true);
	});

	it("ready is posted after the listeners are registered", async () => {
		// The fake host answers `ready` synchronously; hydration proves the answer was heard.
		await open();
		expect((await sent())[0]).toEqual({ kind: "ready" });
		expect(await commands("get_state")).toHaveLength(1);
	});

	it("streams text deltas and replaces them with the final message", async () => {
		await open();
		await textarea().fill("Run the tests");
		await textarea().press("Enter");
		await expect.poll(() => commands("prompt")).toEqual([expect.objectContaining({ message: "Run the tests" })]);
		await rpc({ type: "agent_start" });
		await rpc({ type: "message_start", message: { role: "assistant", content: [] } });
		for (const delta of ["Run", "ning."]) {
			await rpc({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
		}
		expect(await page.locator(".msg.agent.streaming .text").textContent()).toBe("Running.");
		expect(await submit().textContent()).toBe("Steer");
		expect(await page.getByRole("button", { name: "Stop" }).isVisible()).toBe(true);
		await rpc({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
		await rpc({ type: "agent_end" });
		expect(await page.locator(".msg.agent.streaming").count()).toBe(0);
		expect(await page.locator(".msg.agent").last().textContent()).toBe("Done.");
		expect(await submit().textContent()).toBe("Send");
		expect(await page.getByRole("button", { name: "Stop" }).count()).toBe(0);
		await expect.poll(async () => (await commands("list_sessions")).length).toBe(2);
	});

	it("a tool call settles with its result", async () => {
		await open();
		const first = page.locator("details.tool").first();
		expect(await first.locator(".arg").textContent()).toBe("src/parser.ts");
		expect(await first.locator('[data-role="status"]').textContent()).toBe("done");
		await rpc({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }],
			},
		});
		const tool = page.locator("details.tool", { hasText: "npm test" });
		expect(await tool.locator('[data-role="status"]').textContent()).toBe("running");
		await rpc({
			type: "message_end",
			message: { role: "toolResult", toolCallId: "t1", isError: true, content: "1 failing" },
		});
		expect(await tool.locator('[data-role="status"]').textContent()).toBe("error");
		expect(await tool.locator("pre").textContent()).toBe("1 failing");
	});

	it("text that looks like markup is shown as text and runs nothing", async () => {
		const markup = '<img src="x" onerror="window.__pwned = 1">';
		await open({ responses: { list_sessions: { sessions: [{ ...SESSIONS[0], name: markup }] } } });
		await rpc({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: markup }] } });
		await rpc({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "m", name: markup, arguments: { command: markup } }],
			},
		});
		await rpc({ type: "extension_ui_request", id: "n", method: "notify", message: markup });
		await emit({ kind: "notice", text: markup });
		await confirm("m1", `${markup}\n\n${markup}`, markup);
		expect(await dialog().locator("pre").textContent()).toBe(markup);
		expect(await toasts().count()).toBe(2);
		await status({ state: "exited", code: 1, signal: null, stderrTail: [markup] });
		expect(await page.locator("pre.stderr").textContent()).toBe(markup);
		expect(await page.locator("#app img").count()).toBe(0);
		expect(await page.locator("#app [style], #app [onclick], #app [onerror]").count()).toBe(0);
		expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
	});

	it("Send during a run posts steer", async () => {
		await open();
		await rpc({ type: "agent_start" });
		await textarea().fill("Also run the linter");
		await submit().click();
		await expect.poll(() => commands("steer")).toEqual([expect.objectContaining({ message: "Also run the linter" })]);
		expect(await commands("prompt")).toHaveLength(0);
		expect(await textarea().inputValue()).toBe("");
	});

	it("Stop posts abort", async () => {
		await open();
		await rpc({ type: "agent_start" });
		await page.getByRole("button", { name: "Stop" }).click();
		await expect.poll(async () => (await commands("abort")).length).toBe(1);
		expect(await toasts().count()).toBe(0);
	});

	it("a failed abort shows a toast", async () => {
		await open({ fail: { abort: "cannot abort" } });
		await rpc({ type: "agent_start" });
		await page.getByRole("button", { name: "Stop" }).click();
		await expect.poll(toastTexts).toEqual([expect.stringContaining("cannot abort")]);
	});

	it("New session posts new_session and rehydrates", async () => {
		await open();
		await page.getByRole("button", { name: "New session" }).click();
		await expect.poll(async () => (await commands("get_messages")).length).toBe(2);
		expect(await commands("new_session")).toHaveLength(1);
		await expect.poll(() => page.locator(".msg.user").count()).toBe(1);
	});

	it("a failed new_session shows a toast", async () => {
		await open({ fail: { new_session: "no new session" } });
		await page.getByRole("button", { name: "New session" }).click();
		await expect.poll(toastTexts).toEqual([expect.stringContaining("no new session")]);
		expect(await commands("get_messages")).toHaveLength(1);
	});

	it("a failed start shows a toast and keeps the composer enabled", async () => {
		await open({ fail: { get_messages: "cannot read messages" }, hydrated: false });
		await expect.poll(toastTexts).toEqual([expect.stringContaining("cannot read messages")]);
		expect(await textarea().isEnabled()).toBe(true);
		expect(await submit().isEnabled()).toBe(true);
	});

	it("the session selector lists sessions, selects the current one and posts switch_session", async () => {
		await open();
		const select = combo("Session");
		expect(await select.locator("option").allTextContents()).toEqual([
			"Fix the parser · just now",
			"Port alignment to Rust · just now",
		]);
		expect(await select.inputValue()).toBe("/sessions/one.jsonl");
		await select.selectOption("/sessions/two.jsonl");
		await expect
			.poll(() => commands("switch_session"))
			.toEqual([expect.objectContaining({ sessionPath: "/sessions/two.jsonl" })]);
		await expect.poll(async () => (await commands("get_messages")).length).toBe(2);
	});

	it("a failed switch_session resets the selector and shows a toast", async () => {
		await open({ fail: { switch_session: "session is broken" } });
		await combo("Session").selectOption("/sessions/two.jsonl");
		await expect.poll(toastTexts).toEqual([expect.stringContaining("session is broken")]);
		await expect.poll(() => combo("Session").inputValue()).toBe("/sessions/one.jsonl");
		expect(await commands("get_messages")).toHaveLength(1);
	});

	it("the model picker posts set_model and re-reads state on failure", async () => {
		await open();
		await combo("Model").selectOption("anthropic/claude-opus-5-5");
		await expect
			.poll(() => commands("set_model"))
			.toEqual([expect.objectContaining({ provider: "anthropic", modelId: "claude-opus-5-5" })]);
		await expect.poll(async () => (await commands("get_state")).length).toBe(2);
		await page.evaluate(() => {
			window.__fake.fail.set_model = "no key for this model";
		});
		await combo("Model").selectOption("anthropic/claude-opus-5-5");
		await expect.poll(toastTexts).toEqual([expect.stringContaining("no key for this model")]);
		await expect.poll(() => combo("Model").inputValue()).toBe("anthropic/claude-sonnet-5-5");
	});

	it("the thinking picker posts set_thinking_level", async () => {
		await open();
		await combo("Thinking level").selectOption("high");
		await expect.poll(() => commands("set_thinking_level")).toEqual([expect.objectContaining({ level: "high" })]);
	});

	it("an approval overlay focuses Deny, Escape denies, Allow sends confirmed true", async () => {
		await open();
		await confirm("c1", "Deletes files recursively\n\nrm -rf build", "[go-expert] Allow destructive operation?");
		expect(await dialog().getAttribute("aria-label")).toBe("Allow destructive operation?");
		expect(await dialog().getAttribute("aria-modal")).toBe("true");
		expect(await dialog().locator(".who").textContent()).toBe("go-expert (subagent)");
		expect(await dialog().locator(".reason").textContent()).toBe("Deletes files recursively");
		expect(await dialog().locator("pre").textContent()).toBe("rm -rf build");
		expect(await focused()).toBe("Deny");
		expect(await answers()).toEqual([]);
		await armed();
		await dialog().getByRole("button", { name: "Allow once" }).click();
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: true }]);

		await confirm("c2", "git push");
		await page.keyboard.press("Escape");
		expect((await answers()).at(-1)).toEqual({ kind: "ui_response", id: "c2", confirmed: false });
		expect(await dialog().count()).toBe(0);
	});

	it("a second approval waits in the queue until the first is answered", async () => {
		await open();
		await confirm("c1", "first");
		await confirm("c2", "second");
		expect(await dialog().count()).toBe(1);
		expect(await dialog().locator(".reason").textContent()).toBe("first");
		await armed();
		await dialog().getByRole("button", { name: "Deny" }).click();
		expect(await dialog().locator(".reason").textContent()).toBe("second");
		expect(await focused()).toBe("Deny");
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: false }]);
	});

	it("a confirm whose id is already open or queued is shown once", async () => {
		await open();
		await confirm("c1", "first");
		await confirm("c2", "second");
		await confirm("c1", "first");
		await confirm("c2", "second");
		await armed();
		await dialog().getByRole("button", { name: "Deny" }).click();
		await armed();
		await dialog().getByRole("button", { name: "Deny" }).click();
		expect(await dialog().count()).toBe(0);
		expect(await answers()).toHaveLength(2);
	});

	it("focus returns to the textarea after an approval is answered", async () => {
		await open();
		await confirm("c1");
		await page.keyboard.press("Escape");
		expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
	});

	it("an open approval overlay and the queue are removed when the status leaves ready", async () => {
		await open();
		await confirm("c1", "first");
		await confirm("c2", "second");
		await status({ state: "exited", code: 1, signal: null, stderrTail: [] });
		expect(await dialog().count()).toBe(0);
		expect(await answers()).toEqual([]);
		await ready();
		expect(await dialog().count()).toBe(0);
		// The same id can be asked again: nothing of the old queue is left.
		await confirm("c2", "again");
		expect(await dialog().locator(".reason").textContent()).toBe("again");
	});

	it("an exited status shows the notice with the stderr tail and a Restart button that posts restart", async () => {
		await open();
		await status({ state: "exited", code: 3, signal: null, stderrTail: ["one", "two"] });
		expect(await notice().getAttribute("class")).toBe("notice bad");
		expect(await notice().textContent()).toContain("Relay stopped (exit code 3).");
		expect(await page.locator("pre.stderr").textContent()).toBe("one\ntwo");
		expect(await textarea().isDisabled()).toBe(true);
		expect(await submit().isDisabled()).toBe(true);
		expect(await page.locator(".crumb").textContent()).toBe("");
		await notice().getByRole("button", { name: "Restart" }).click();
		expect((await sent()).at(-1)).toEqual({ kind: "restart" });
	});

	it("an idle status shows Relay is not running and a Restart button that posts restart", async () => {
		await open();
		await status({ state: "idle" });
		expect(await notice().textContent()).toContain("Relay is not running.");
		expect(await textarea().isDisabled()).toBe(true);
		await notice().getByRole("button", { name: "Restart" }).click();
		expect((await sent()).at(-1)).toEqual({ kind: "restart" });
	});

	it("a failed/no_folder status shows its text and a Restart button", async () => {
		await open();
		await status({ state: "failed", reason: "no_folder", detail: "" });
		expect(await notice().textContent()).toContain("Open a folder to use Relay.");
		expect(await notice().getByRole("button", { name: "Restart" }).count()).toBe(1);
		expect(await textarea().isDisabled()).toBe(true);
	});

	it("a not_found status shows an Open settings button that posts open_settings", async () => {
		await open();
		await status({ state: "failed", reason: "not_found", detail: "/usr/bin\n/opt/bin" });
		const text = await notice().textContent();
		expect(text).toContain("Relay was not found.");
		expect(text).toContain("/usr/bin\n/opt/bin");
		expect(text).toContain("SSH, WSL or container");
		await notice().getByRole("button", { name: "Open settings" }).click();
		expect((await sent()).at(-1)).toEqual({ kind: "open_settings" });

		const node = "Node was not found on PATH (needed to run /opt/relay.js).";
		await status({ state: "failed", reason: "not_found", detail: `${node}\n/usr/bin` });
		expect(await notice().textContent()).toContain(node);
		expect(await notice().textContent()).not.toContain("Relay was not found.");
		expect(await notice().count()).toBe(1);
	});

	it("incompatible and spawn_error notices render", async () => {
		await open();
		await status({ state: "failed", reason: "incompatible", detail: "Unknown command: list_sessions" });
		expect(await notice().textContent()).toContain(
			"Relay did not accept a start-up command: Unknown command: list_sessions",
		);
		expect(await notice().getByRole("button", { name: "Restart" }).count()).toBe(1);
		await status({ state: "failed", reason: "spawn_error", detail: "did not answer" });
		expect(await notice().textContent()).toContain("Relay did not start: did not answer");
		expect(await notice().getByRole("button", { name: "Restart" }).count()).toBe(1);
		expect(await notice().count()).toBe(1);
	});

	it("a starting status shows Starting relay... and disables the composer", async () => {
		await open();
		await status({ state: "starting" });
		expect(await page.locator(".crumb").textContent()).toBe("Starting relay...");
		expect(await notice().count()).toBe(0);
		expect(await textarea().isDisabled()).toBe(true);
		expect(await submit().isDisabled()).toBe(true);
		expect(await combo("Model").isDisabled()).toBe(true);
	});

	it("a host notice becomes a toast", async () => {
		await open();
		await emit({ kind: "notice", text: "An extension asked for input; cancelled" });
		expect(await toasts().textContent()).toContain("An extension asked for input; cancelled");
		expect(await page.locator(".toasts").getAttribute("role")).toBe("status");
	});

	it("an empty model list shows the sign-in message and a Restart button that posts restart", async () => {
		await open({ responses: { get_available_models: { models: [] } }, hydrated: false });
		await expect.poll(() => notice().count()).toBe(1);
		expect(await notice().locator("div").textContent()).toBe(
			"No model is available. In a terminal, run relay and use /login, then press Restart. A provider API key set as an environment variable needs a VS Code restart.",
		);
		expect(await notice().getByRole("button", { name: "Refresh" }).count()).toBe(0);
		await notice().getByRole("button", { name: "Restart" }).click();
		expect((await sent()).at(-1)).toEqual({ kind: "restart" });
		// The restarted relay has the login: the notice goes and the picker fills.
		await page.evaluate((models) => {
			window.__fake.responses.get_available_models = models;
		}, RESPONSES.get_available_models);
		await status({ state: "starting" });
		await ready();
		await expect.poll(() => combo("Model").inputValue()).toBe("anthropic/claude-sonnet-5-5");
		expect(await notice().count()).toBe(0);
	});

	it("a get_available_models failure shows the notice with Refresh", async () => {
		await open({ fail: { get_available_models: "registry is broken" }, hydrated: false });
		await expect.poll(() => notice().count()).toBe(1);
		expect(await notice().getAttribute("class")).toBe("notice bad");
		expect(await notice().textContent()).toContain("Could not load models: registry is broken");
		await notice().getByRole("button", { name: "Refresh" }).click();
		await expect.poll(async () => (await commands("get_available_models")).length).toBe(2);
		await expect.poll(() => notice().count()).toBe(1);
	});

	it("a status ready after a page reload hydrates without duplicating messages", async () => {
		await open();
		const count = await page.locator(".messages > *").count();
		const firstId = (await commands("get_state"))[0]?.id;
		await page.reload();
		await expect.poll(() => page.locator(".messages > *").count()).toBe(count);
		expect((await commands("get_state"))[0]?.id).not.toBe(firstId);
		await status({ state: "idle" });
		await ready();
		await expect.poll(async () => (await commands("get_messages")).length).toBe(2);
		await expect.poll(() => page.locator(".messages > *").count()).toBe(count);
		expect(await notice().count()).toBe(0);
	});

	it("a status ready repeated in the same document does not hydrate again", async () => {
		await open();
		await ready();
		await ready();
		expect(await commands("get_state")).toHaveLength(1);
		expect(await commands("get_messages")).toHaveLength(1);
	});

	it("the first start selects the current session in the selector", async () => {
		await open({ manual: ["get_state"], hydrated: false });
		// The sessions are only requested once the current one is known.
		expect(await commands("list_sessions")).toHaveLength(0);
		await respond("get_state", { success: true, data: { ...STATE, sessionFile: "/sessions/two.jsonl" } });
		await expect.poll(() => combo("Session").inputValue()).toBe("/sessions/two.jsonl");
	});

	it("an open approval overlay and the queue are removed on agent_end", async () => {
		await open();
		await confirm("c1", "first");
		await confirm("c2", "second");
		await rpc({ type: "agent_end" });
		expect(await dialog().count()).toBe(0);
		expect(await answers()).toEqual([]);
		expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
		await confirm("c3", "third");
		expect(await dialog().locator(".reason").textContent()).toBe("third");
	});

	it("an exited status with a signal shows Relay stopped (signal S)", async () => {
		await open();
		await status({ state: "exited", code: null, signal: "SIGKILL", stderrTail: [] });
		expect(await notice().textContent()).toContain("Relay stopped (signal SIGKILL).");
		expect(await page.locator("pre.stderr").count()).toBe(0);
		await status({ state: "exited", code: null, signal: null, stderrTail: [] });
		expect(await notice().textContent()).toContain("Relay stopped.");
	});

	it("a session name longer than 60 characters is cut with ...", async () => {
		await open({ responses: { list_sessions: { sessions: [{ ...SESSIONS[0], name: "x".repeat(80) }] } } });
		expect(await combo("Session").locator("option").textContent()).toBe(`${"x".repeat(57)}... · just now`);
	});

	it("the Current session placeholder is selected when the live session is not listed", async () => {
		await open({ responses: { get_state: { ...STATE, sessionFile: "/sessions/new.jsonl" } } });
		const select = combo("Session");
		await expect.poll(() => select.locator("option").count()).toBe(3);
		expect(await select.inputValue()).toBe("");
		expect(await select.locator("option").first().textContent()).toBe("Current session");
		await select.selectOption("/sessions/one.jsonl");
		await expect.poll(async () => (await commands("switch_session")).length).toBe(1);
	});

	it("the draft survives through getState/setState", async () => {
		await open();
		await textarea().fill("half a message");
		await page.reload();
		await expect.poll(() => textarea().inputValue()).toBe("half a message");
	});

	it("a sent message is not restored as a draft after a reload", async () => {
		await open();
		await textarea().fill("send me");
		await textarea().press("Enter");
		await page.reload();
		await page.locator("main.chat").waitFor();
		expect(await textarea().inputValue()).toBe("");
	});

	it("a non-prompt request without an answer rejects after 30 s", async () => {
		await open({ fakeTimers: true, manual: ["new_session"] });
		await page.getByRole("button", { name: "New session" }).click();
		await page.clock.runFor(29_000);
		expect(await toasts().count()).toBe(0);
		await page.clock.runFor(1_100);
		await expect.poll(toastTexts).toEqual([expect.stringContaining("request timed out")]);
	});

	it("a prompt request has no deadline", async () => {
		await open({ fakeTimers: true, manual: ["prompt"] });
		await textarea().fill("take your time");
		await textarea().press("Enter");
		await page.clock.runFor(120_000);
		expect(await toasts().count()).toBe(0);
		await respond("prompt", { success: false, error: "answered late but still pending" });
		await expect.poll(toastTexts).toEqual([expect.stringContaining("answered late but still pending")]);
	});

	it("a response that arrives after the deadline is ignored", async () => {
		await open({ fakeTimers: true, manual: ["abort"] });
		await rpc({ type: "agent_start" });
		await page.getByRole("button", { name: "Stop" }).click();
		await page.clock.runFor(30_100);
		await expect.poll(() => toasts().count()).toBe(1);
		await respond("abort", { success: true });
		expect(await toasts().count()).toBe(1);
		expect(await commands("get_messages")).toHaveLength(1);
	});

	it("a response without an id is ignored", async () => {
		await open({ manual: ["new_session"] });
		await page.getByRole("button", { name: "New session" }).click();
		await rpc({ type: "response", command: "new_session", success: false, error: "no id" });
		expect(await toasts().count()).toBe(0);
		await respond("new_session", { success: true, data: { cancelled: false } });
		await expect.poll(async () => (await commands("get_messages")).length).toBe(2);
	});

	it("an approval shows the whole message with bidirectional control characters made visible", async () => {
		await open();
		const controls = "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
		await confirm(
			"c1",
			`why\u202e\n\necho ${controls}\n\n  second paragraph  `,
			"[a\u202egent] Allow\u2067 operation?",
		);
		expect(await dialog().locator(".who").textContent()).toBe("a[U+202E]gent (subagent)");
		expect(await dialog().locator("h2").textContent()).toBe("Allow[U+2067] operation?");
		expect(await dialog().getAttribute("aria-label")).toBe("Allow[U+2067] operation?");
		expect(await dialog().locator(".reason").textContent()).toBe("why[U+202E]");
		const visible = [...controls]
			.map((character) => `[U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`)
			.join("");
		expect(await dialog().locator("pre").textContent()).toBe(`echo ${visible}\n\n  second paragraph  `);
	});

	it("a long command is shown whole, with both buttons in view in a narrow panel", async () => {
		await open();
		await page.setViewportSize({ width: 280, height: 420 });
		const command = `${Array.from({ length: 300 }, (_, line) => `echo ${line} ${"y".repeat(90)}`).join("\n")}\nEND`;
		await confirm("c1", `why\n\n${command}`);
		expect(await dialog().locator("pre").textContent()).toBe(command);
		for (const name of ["Deny", "Allow once"]) {
			const box = await dialog().getByRole("button", { name }).boundingBox();
			expect(box && box.y >= 0 && box.y + box.height <= 420 && box.x >= 0 && box.x + box.width <= 280).toBe(true);
		}
		expect(await dialog().evaluate((node) => node.scrollTop)).toBe(0);
		await page.keyboard.press("PageDown");
		await expect.poll(() => dialog().evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	});

	it("keyboard focus stays in the approval overlay, and a click outside it keeps Escape working", async () => {
		await open();
		await confirm("c1");
		for (const expected of ["Allow once", "Deny", "Allow once"]) {
			await page.keyboard.press("Tab");
			expect(await focused()).toBe(expected);
		}
		await page.keyboard.press("Shift+Tab");
		expect(await focused()).toBe("Deny");
		// Without the VS Code variables the ring still has a colour.
		expect(
			await dialog()
				.locator("button")
				.first()
				.evaluate((node) => getComputedStyle(node).outlineStyle),
		).toBe("solid");
		expect(await page.locator("main.chat").evaluate((node) => (node as HTMLElement).inert)).toBe(true);
		await page.mouse.click(2, 2);
		expect(await answers()).toEqual([]);
		await page.keyboard.press("Escape");
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: false }]);
		expect(await page.locator("main.chat").evaluate((node) => (node as HTMLElement).inert)).toBe(false);
	});

	it("a double click on Allow once does not allow the next approval", async () => {
		await open();
		await confirm("c1");
		await confirm("c2");
		await armed();
		await dialog().getByRole("button", { name: "Allow once" }).dblclick();
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: true }]);
		expect(await dialog().count()).toBe(1);
	});

	it("text on the fixed light backgrounds stays readable in a dark theme", async () => {
		await open();
		await page.addStyleTag({ url: `${url}dark-theme.css` });
		await rpc({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "run", name: "bash", arguments: {} },
					{ type: "toolCall", id: "bad", name: "bash", arguments: {} },
				],
			},
		});
		await rpc({ type: "message_end", message: { role: "toolResult", toolCallId: "bad", isError: true } });
		await rpc({ type: "message_end", message: { role: "user", origin: "agent", content: "from an agent" } });
		await status({ state: "exited", code: 1, signal: null, stderrTail: ["trace"] });
		const ratios = await page.evaluate(() => {
			const luminance = (color: string) => {
				const [r, g, b] = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((value) => {
					const channel = Number(value) / 255;
					return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			};
			const background = (node: Element | null): string => {
				if (!node) return "rgb(30, 30, 30)";
				const color = getComputedStyle(node).backgroundColor;
				return color === "rgba(0, 0, 0, 0)" ? background(node.parentElement) : color;
			};
			const ratio = (node: Element, pseudo?: string) => {
				const pair = [luminance(getComputedStyle(node, pseudo).color), luminance(background(node))];
				return (Math.max(...pair) + 0.05) / (Math.min(...pair) + 0.05);
			};
			const selectors = [
				".msg.user",
				".messages .notice",
				".notices .notice",
				"pre.stderr",
				".chip.ok",
				".chip.bad",
				".chip.accent",
			];
			const result: Record<string, number> = {};
			for (const selector of selectors) {
				const node = document.querySelector(selector);
				result[selector] = node ? ratio(node) : 0;
			}
			const origin = document.querySelector(".msg.user[data-origin]");
			result.origin = origin ? ratio(origin, "::before") : 0;
			return result;
		});
		for (const [selector, value] of Object.entries(ratios)) {
			expect(value, selector).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("the served page enforces the CSP of renderWebviewHtml", async () => {
		await open();
		await page.evaluate(() => document.body.setAttribute("style", "color: red"));
		await expect.poll(() => violations.length).toBeGreaterThan(0);
		violations = [];
	});

	it("an approval spells out every hidden or altering character in all four texts", async () => {
		await open();
		const hidden =
			"\r\u000b\u000c\u001b\u007f\u0085\u00a0\u00ad\u034f\u180e\u2000\u200b\u200c\u200d\u2028\u2029\u202e" +
			"\u202f\u205f\u2060\u2800\u3000\u3164\ufe0f\ufeff\u{e0001}\u{e0041}\u{e007f}\u{e0100}" +
			// Private use, unassigned and unpaired surrogates.
			"\ue000\u{10fffd}\u0378\uffff\ud800x\udc00";
		const spelled = [...hidden].map((character) => (character === "x" ? "x" : code(character))).join("");
		await confirm("c1", `why${hidden}\n\necho ${hidden}\n\té ok`, `[a${hidden}] Allow${hidden}?`);
		expect(await dialog().locator(".who").textContent()).toBe(`a${spelled} (subagent)`);
		expect(await dialog().locator("h2").textContent()).toBe(`Allow${spelled}?`);
		expect(await dialog().getAttribute("aria-label")).toBe(`Allow${spelled}?`);
		expect(await dialog().locator(".reason").textContent()).toBe(`why${spelled}`);
		expect(await dialog().locator("pre").textContent()).toBe(`echo ${spelled}\n\té ok`);
	});

	/** The left edge of each character of the element's text, in the order of the string. */
	const characterLefts = (selector: string) =>
		dialog()
			.locator(selector)
			.evaluate((node) => {
				const text = node.firstChild as Text;
				return Array.from({ length: text.length }, (_, index) => {
					const range = document.createRange();
					range.setStart(text, index);
					range.setEnd(text, index + 1);
					return range.getBoundingClientRect().left;
				});
			});

	it("right-to-left letters do not reorder the command", async () => {
		await open();
		await confirm("c1", "why\n\nrm \u05d0\u05d1 1 \u05d2\u05d3 > x");
		const lefts = await characterLefts("pre");
		expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
	});

	it("right-to-left letters do not reorder the title, the reason or the subagent", async () => {
		await open();
		const mixed = "rm \u05d0\u05d1 1 \u05d2\u05d3 > x";
		// Without a blank line, the whole command of a confirm is in the reason.
		await confirm("c1", mixed, `[\u05d0\u05d1 1 \u05d2\u05d3] ${mixed}`);
		for (const selector of [".who", "h2", ".reason"]) {
			const lefts = await characterLefts(selector);
			expect(lefts, selector).toEqual([...lefts].sort((a, b) => a - b));
		}
	});

	it("long runs of blank lines and spaces are marked", async () => {
		await open();
		const command = `echo a\n${"\n".repeat(200)}echo    b${" ".repeat(300)}# c\n\n\necho d${"\t".repeat(30)}e`;
		await confirm("c1", `why\n\n${command}`);
		expect(await dialog().locator("pre").textContent()).toBe(
			"echo a\n[200 blank lines]\necho    b[300 spaces]# c\n\n\necho d[30 tabs]e",
		);
	});

	it("a command that fits has no hint and Allow once enabled", async () => {
		await open();
		await confirm("c1");
		expect(await button("Allow once").isEnabled()).toBe(true);
		expect(await dialog().locator(".more").isVisible()).toBe(false);
	});

	it("a long command enables Allow once only after its end has been visible", async () => {
		await open();
		await page.setViewportSize({ width: 280, height: 420 });
		await confirm("c1", `why\n\n${longCommand}`);
		expect(await dialog().locator(".more").textContent()).toBe(
			"300 lines. More below: scroll to the end to enable Allow once.",
		);
		expect(await button("Allow once").isDisabled()).toBe(true);
		expect(await button("Deny").isEnabled()).toBe(true);
		await armed();
		await button("Allow once").click({ force: true });
		expect(await answers()).toEqual([]);
		await page.keyboard.press("End");
		await expect.poll(() => button("Allow once").isEnabled()).toBe(true);
		expect(await dialog().locator(".more").textContent()).toBe("300 lines.");
		await dialog().evaluate((node) => node.scrollTo(0, 0));
		expect(await button("Allow once").isEnabled()).toBe(true);
		await button("Allow once").click();
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: true }]);
	});

	const scrollToEnd = () => dialog().evaluate((node) => node.scrollTo(0, node.scrollHeight));
	/** Two frames: the scroll and resize observers have run. */
	const settled = () =>
		page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	const hint = () => dialog().locator(".more");
	const setVisibility = (state: string) =>
		page.evaluate((value) => {
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
			document.dispatchEvent(new Event("visibilitychange"));
		}, state);
	const setAppDisplay = (value: string) =>
		page.evaluate((display) => {
			(document.getElementById("app") as HTMLElement).style.display = display;
		}, value);

	it("Allow once stays disabled while the buttons cover the whole dialog, and recovers when it grows", async () => {
		await open();
		await page.setViewportSize({ width: 280, height: 130 });
		await confirm("c1", `why\n\n${longCommand}`);
		// At 130 only the block's padding shows above the buttons; at 100 not even that.
		for (const height of [130, 100]) {
			await page.setViewportSize({ width: 280, height });
			await scrollToEnd();
			await settled();
			// The last line of the command is above what the dialog shows: nobody has read it.
			const [lastLine, top] = await dialog().evaluate((node) => {
				const pre = node.querySelector("pre") as HTMLElement;
				const { paddingBottom, borderBottomWidth } = getComputedStyle(pre);
				const below = Number.parseFloat(paddingBottom) + Number.parseFloat(borderBottomWidth);
				return [pre.getBoundingClientRect().bottom - below, node.getBoundingClientRect().top + node.clientTop];
			});
			expect(lastLine).toBeLessThanOrEqual(top);
			expect(await button("Allow once").isDisabled(), `height ${height}`).toBe(true);
		}
		await page.setViewportSize({ width: 280, height: 420 });
		await scrollToEnd();
		await expect.poll(() => button("Allow once").isEnabled()).toBe(true);
		expect(await hint().textContent()).toBe("300 lines.");
	});

	it("a long command opened in a hidden view enables Allow once only after it is visible and read", async () => {
		await open();
		await page.setViewportSize({ width: 280, height: 420 });
		await setVisibility("hidden");
		await confirm("c1", `why\n\n${longCommand}`);
		await scrollToEnd();
		await settled();
		expect(await button("Allow once").isDisabled()).toBe(true);
		await dialog().evaluate((node) => node.scrollTo(0, 0));
		await setVisibility("visible");
		await settled();
		expect(await button("Allow once").isDisabled()).toBe(true);
		expect(await hint().textContent()).toContain("More below");
		await scrollToEnd();
		await expect.poll(() => button("Allow once").isEnabled()).toBe(true);
	});

	for (const [name, hide, show] of [
		["a hidden view", () => setVisibility("hidden"), () => setVisibility("visible")],
		["a view with no size", () => setAppDisplay("none"), () => setAppDisplay("")],
	] as const) {
		it(`a command that fits, opened in ${name}, is enabled when shown and has no hint`, async () => {
			await open();
			await hide();
			await confirm("c1");
			await settled();
			// Playwright does not call a control without layout disabled: read the attribute.
			const allow = page.locator(".modal .actions button", { hasText: "Allow once" });
			expect(await allow.getAttribute("aria-disabled")).toBe("true");
			await show();
			await expect.poll(() => allow.getAttribute("aria-disabled")).toBeNull();
			expect(await hint().isVisible()).toBe(false);
		});
	}

	it("a long command queued behind a short one opens disabled", async () => {
		await open();
		await page.setViewportSize({ width: 280, height: 420 });
		await confirm("c1");
		await confirm("c2", `why\n\n${longCommand}`);
		expect(await button("Allow once").isEnabled()).toBe(true);
		await armed();
		await button("Allow once").click();
		expect(await button("Allow once").isDisabled()).toBe(true);
		expect(await hint().textContent()).toContain("More below");
	});

	it("a long command can be denied without scrolling", async () => {
		await open();
		await confirm("c1", `why\n\n${longCommand}`);
		await armed();
		await button("Deny").click();
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: false }]);
	});

	it("Allow once and Deny are ignored during the first 500 ms of each dialog", async () => {
		await open({ fakeTimers: true });
		await page.clock.pauseAt(Date.now() + 60_000);
		await confirm("c1");
		await confirm("c2");
		for (const id of ["c1", "c2"]) {
			const before = (await answers()).length;
			await button("Allow once").click();
			await button("Deny").click();
			await page.clock.runFor(450);
			await button("Allow once").click();
			expect(await answers()).toHaveLength(before);
			await page.clock.runFor(100);
			await button("Allow once").click();
			expect((await answers()).at(-1)).toEqual({ kind: "ui_response", id, confirmed: true });
		}
	});

	it("the second click of a double click answers neither button", async () => {
		await open();
		await confirm("c1");
		await armed();
		await button("Allow once").dispatchEvent("click", { detail: 2 });
		await button("Deny").dispatchEvent("click", { detail: 2 });
		expect(await answers()).toEqual([]);
	});

	it("a held Enter or Escape does not answer a new approval", async () => {
		await open();
		await textarea().focus();
		await page.keyboard.down("Enter");
		await page.keyboard.down("Escape");
		await confirm("c1");
		await armed();
		await page.keyboard.down("Enter");
		await page.keyboard.down("Escape");
		await page.keyboard.press("Tab");
		await page.keyboard.down("Enter");
		expect(await answers()).toEqual([]);
		await page.keyboard.up("Enter");
		await page.keyboard.up("Escape");
		await page.keyboard.press("Enter");
		expect(await answers()).toEqual([{ kind: "ui_response", id: "c1", confirmed: true }]);
	});

	it("the dialog shows 1 of N while other approvals wait", async () => {
		await open();
		await confirm("c1");
		expect(await dialog().locator(".queue").textContent()).toBe("");
		await confirm("c2");
		await confirm("c3");
		expect(await dialog().locator(".queue").textContent()).toBe("1 of 3");
		await page.keyboard.press("Escape");
		expect(await dialog().locator(".queue").textContent()).toBe("1 of 2");
		await page.keyboard.press("Escape");
		expect(await dialog().locator(".queue").textContent()).toBe("");
	});

	it("the dialog is described by the subagent, the reason and the command", async () => {
		await open();
		const described = () =>
			dialog().evaluate((node) =>
				(node.getAttribute("aria-describedby") ?? "")
					.split(" ")
					.map((id) => document.getElementById(id)?.textContent),
			);
		await confirm("c1", "Deletes files\n\nrm -rf build", "[go-expert] Allow?");
		expect(await described()).toEqual(["go-expert (subagent)", "Deletes files", "rm -rf build"]);
		await page.keyboard.press("Escape");
		await confirm("c2", "only a reason");
		expect(await described()).toEqual(["only a reason"]);
	});

	for (const type of ["new_session", "switch_session"]) {
		const act = async () => {
			if (type === "new_session") await page.getByRole("button", { name: "New session" }).click();
			else await combo("Session").selectOption("/sessions/two.jsonl");
		};

		const answer = async (index: number) => {
			const command = (await commands(type))[index];
			await rpc({ id: command?.id, type: "response", command: type, success: true, data: { cancelled: false } });
			// Lets a rehydration send everything it is going to send.
			await page.clock.runFor(100);
		};
		/** A rehydration asks get_state first, then get_messages. */
		const hydrations = async () => [(await commands("get_state")).length, (await commands("get_messages")).length];

		it(`a successful ${type} answer after the deadline rehydrates`, async () => {
			await open({ fakeTimers: true, manual: [type] });
			await act();
			await page.clock.runFor(30_100);
			await expect.poll(toastTexts).toEqual([expect.stringContaining("request timed out")]);
			// A timed-out switch_session has already re-read the state to reset the selector.
			const [states, messages] = await hydrations();
			expect(messages).toBe(1);
			await answer(0);
			expect(await hydrations()).toEqual([states + 1, 2]);
			// The same answer again finds nothing pending.
			await answer(0);
			expect(await hydrations()).toEqual([states + 1, 2]);
		});

		it(`a late ${type} answer and the answer of the next one each rehydrate once`, async () => {
			await open({ fakeTimers: true, manual: [type] });
			await act();
			await page.clock.runFor(30_100);
			await expect.poll(toastTexts).toEqual([expect.stringContaining("request timed out")]);
			// The timeout puts the selector back on the current session, so the same one can be chosen again.
			await expect.poll(() => combo("Session").inputValue()).toBe("/sessions/one.jsonl");
			await act();
			expect(await commands(type)).toHaveLength(2);
			const [states, messages] = await hydrations();
			expect(messages).toBe(1);
			await answer(0);
			expect(await hydrations()).toEqual([states + 1, 2]);
			await answer(1);
			expect(await hydrations()).toEqual([states + 2, 3]);
			expect(await page.locator(".msg.user").count()).toBe(1);
		});

		it(`a cancelled or failed ${type} answer after the deadline changes nothing`, async () => {
			await open({ fakeTimers: true, manual: [type] });
			for (const result of [
				{ success: true, data: { cancelled: true } },
				{ success: false, error: "late" },
			]) {
				await act();
				await page.clock.runFor(30_100);
				await respond(type, result);
			}
			expect(await commands("get_messages")).toHaveLength(1);
		});

		it(`${type} answered cancelled: true keeps the conversation`, async () => {
			await open({ responses: { [type]: { cancelled: true } } });
			await act();
			await expect.poll(async () => (await commands(type)).length).toBe(1);
			await expect.poll(() => combo("Session").inputValue()).toBe("/sessions/one.jsonl");
			expect(await commands("get_messages")).toHaveLength(1);
			expect(await toasts().count()).toBe(0);
		});
	}

	it("the thinking levels are reloaded after set_model succeeds", async () => {
		await open();
		await page.evaluate(() => {
			window.__fake.responses.get_available_thinking_levels = { levels: ["off", "medium", "xhigh"] };
		});
		await combo("Model").selectOption("anthropic/claude-opus-5-5");
		await expect
			.poll(() => combo("Thinking level").locator("option").allTextContents())
			.toEqual(["thinking off", "thinking medium", "thinking xhigh"]);
		await expect.poll(() => combo("Thinking level").inputValue()).toBe("medium");
	});

	it("a failed set_model does not reload the thinking levels", async () => {
		await open({ fail: { set_model: "no key" } });
		await combo("Model").selectOption("anthropic/claude-opus-5-5");
		await expect.poll(async () => (await commands("get_state")).length).toBe(2);
		expect(await commands("get_available_thinking_levels")).toHaveLength(1);
	});

	it("focus lands on the notice button when the status leaves ready with an approval open", async () => {
		await open();
		await confirm("c1");
		await status({ state: "exited", code: 1, signal: null, stderrTail: [] });
		expect(await focused()).toBe("Restart");
		await ready();
		await confirm("c2");
		await status({ state: "failed", reason: "not_found", detail: "/usr/bin" });
		expect(await focused()).toBe("Open settings");
	});

	it("focus stays in the conversation while starting and returns to the textarea at ready", async () => {
		await open();
		await confirm("c1");
		await status({ state: "starting" });
		expect(await page.evaluate(() => document.activeElement?.className)).toBe("messages");
		await ready();
		expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
	});

	for (const type of ["prompt", "steer"]) {
		it(`a rejected ${type} puts the text back in the textarea and the draft`, async () => {
			await open({ fail: { [type]: "not accepted" } });
			if (type === "steer") await rpc({ type: "agent_start" });
			await textarea().fill("  keep me\n");
			await submit().click();
			await expect.poll(toastTexts).toEqual([expect.stringContaining("not accepted")]);
			expect(await textarea().inputValue()).toBe("  keep me\n");
			await page.reload();
			await expect.poll(() => textarea().inputValue()).toBe("  keep me\n");
		});
	}

	it("a rejected prompt does not replace text typed since", async () => {
		await open({ manual: ["prompt"] });
		await textarea().fill("first");
		await textarea().press("Enter");
		await textarea().fill("second");
		await respond("prompt", { success: false, error: "not accepted" });
		await expect.poll(() => toasts().count()).toBe(1);
		expect(await textarea().inputValue()).toBe("second");
	});

	it("a confirm received while starting is shown at ready", async () => {
		await open();
		await status({ state: "starting" });
		await confirm("c1", "early");
		expect(await dialog().count()).toBe(0);
		await ready();
		expect(await dialog().locator(".reason").textContent()).toBe("early");
	});

	it("pickers that answer after the status left ready change nothing", async () => {
		await open({ manual: ["get_available_models"], hydrated: false });
		await expect.poll(async () => (await commands("get_available_models")).length).toBe(1);
		await status({ state: "idle" });
		await respond("get_available_models", { success: true, data: { models: [] } });
		expect(await notice().textContent()).toContain("Relay is not running.");
		expect(await combo("Thinking level").locator("option").count()).toBe(0);
	});
});
