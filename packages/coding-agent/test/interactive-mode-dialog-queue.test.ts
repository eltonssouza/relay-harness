import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Component,
	Container,
	CURSOR_MARKER,
	type OverlayHandle,
	type OverlayOptions,
	setKeybindings,
	type TuiMode,
	type TuiMouseEvent,
} from "@relay-harness/tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext, ProjectTrustContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const CTRL_F = "\x06";
/** Time without a key after which a dialog takes input. */
const QUIET_MS = 1200;
/** Nominally the longest time Windows waits before it repeats a held key. */
const REPEAT_DELAY_MS = 1000;

/** The private parts of the interactive mode that the tests use. */
interface DialogMode {
	ui: { addChild(component: Component): void; setFocus(component: Component): void; start(): void; stop(): void };
	renderer: { getFocusedComponent(): Component | null };
	editor: Component;
	editorContainer: Container;
	footerContainer: Container;
	createExtensionUIContext(): ExtensionUIContext;
	createProjectTrustContext(cwd: string): ProjectTrustContext;
	showSelector(create: (done: () => void) => { component: Component; focus: Component }): void;
	resetExtensionUI(): void;
	handleReloadCommand(): Promise<void>;
}

/** A component that records the keys it gets. */
class KeyRecorder extends Container {
	readonly keys: string[] = [];

	handleInput(data: string): void {
		this.keys.push(data);
	}
}

const running: Array<{ stop(): void }> = [];

/** An interactive mode on a virtual terminal, with the real TUI and only the editor's slot on screen. */
function createDialogs(tuiMode: TuiMode = "regular") {
	vi.stubEnv("RELAY_CODING_AGENT_DIR", join(tmpdir(), "relay-dialog-queue-no-agent-dir"));
	const terminal = new VirtualTerminal(80, 24);
	const session = {
		settingsManager: SettingsManager.inMemory(),
		sessionManager: SessionManager.inMemory(tmpdir()),
		resourceLoader: { getThemes: () => ({ themes: [] }) },
		autoCompactionEnabled: false,
	};
	const runtimeHost = { session, setBeforeSessionInvalidate: vi.fn(), setRebindSession: vi.fn() };
	const mode = new InteractiveMode(runtimeHost as unknown as AgentSessionRuntime, {
		terminal,
		tuiMode,
	}) as unknown as DialogMode;
	// The parts of a reset that need a whole session.
	Object.assign(mode, { setupAutocompleteProvider: vi.fn(), updateTerminalTitle: vi.fn() });
	// The footer reads a whole session too.
	Object.assign(mode.footerContainer, { render: () => [] });
	const { editor, editorContainer } = mode;
	mode.ui.addChild(editorContainer);
	mode.ui.setFocus(editor);
	mode.ui.start();
	running.push(mode.ui);
	const focused = () => mode.renderer.getFocusedComponent();
	return {
		/** `/reload`, with `reload` in place of the session's. Resolves with the errors shown. */
		reload: async (reload: (options: { beforeSessionStart: () => void }) => Promise<void>) => {
			const showError = vi.fn();
			Object.assign(mode, {
				rebuildChatFromMessages: vi.fn(),
				applyRuntimeSettings: vi.fn(),
				themeController: { applyFromSettings: vi.fn() },
				setupExtensionShortcuts: vi.fn(),
				showLoadedResources: vi.fn(),
				maybeSaveImplicitProjectTrustAfterReload: () => false,
				showStatus: vi.fn(),
				showError,
			});
			Object.assign(session, { reload, modelRuntime: { getError: () => undefined } });
			await mode.handleReloadCommand();
			return showError.mock.calls.flat();
		},
		mode,
		ui: mode.createExtensionUIContext(),
		reset: () => mode.resetExtensionUI(),
		editor,
		editorContainer,
		/** The dialog on screen has the focus; `undefined` when the editor is back. */
		shown: () => {
			expect(editorContainer.children).toHaveLength(1);
			expect(editorContainer.children[0] === focused()).toBe(true);
			return focused() === editor ? undefined : editorContainer.render(80).join("\n");
		},
		focused,
		press: (key: string) => terminal.sendInput(key),
		/** Click the field of the input dialog, where it is drawn. */
		clickField: async () => {
			await vi.advanceTimersByTimeAsync(100);
			const row = terminal.getViewport().findIndex((line) => line.startsWith("> ")) + 1;
			expect(row).toBeGreaterThan(0);
			terminal.sendInput(`\x1b[<0;3;${row}M`);
			terminal.sendInput(`\x1b[<0;3;${row}m`);
		},
	};
}

/** Show an overlay as an extension does. It takes the focus unless `overlayOptions` say otherwise. */
async function showOverlay(ui: ExtensionUIContext, overlayOptions: OverlayOptions = {}) {
	const overlay = new KeyRecorder();
	let close = () => {};
	let handle: OverlayHandle | undefined;
	void ui.custom<void>(
		(_tui, _theme, _keybindings, done) => {
			close = () => done();
			return overlay;
		},
		{
			overlay: true,
			overlayOptions,
			onHandle: (opened) => {
				handle = opened;
			},
		},
	);
	await vi.advanceTimersByTimeAsync(0);
	if (!handle) throw new Error("The overlay did not open");
	return { overlay, close, focus: handle.focus, unfocus: handle.unfocus };
}

/** What `promise` settled with so far, or "pending". */
async function settled<T>(promise: Promise<T>): Promise<T | "pending"> {
	let result: T | "pending" = "pending";
	void promise.then((value) => {
		result = value;
	});
	await vi.advanceTimersByTimeAsync(0);
	return result;
}

describe("InteractiveMode extension dialogs", () => {
	beforeEach(() => {
		initTheme("dark");
		vi.useFakeTimers();
	});
	afterEach(() => {
		for (const tui of running.splice(0)) tui.stop();
		vi.useRealTimers();
	});

	it("shows a second dialog after the first is answered, and both answer", async () => {
		const { ui, shown, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two");

		expect(shown()).toContain("First?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await first).toBe(true);
		expect(shown()).toContain("Second?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ESCAPE);
		expect(await second).toBe(false);
		expect(shown()).toBeUndefined();
	});

	it("queues selectors, inputs and editors together", async () => {
		const { ui, shown, press } = createDialogs();
		const editor = ui.editor("Edit it", "draft");
		const input = ui.input("Name it");
		const select = ui.select("Pick one", ["a", "b"]);

		expect(shown()).toContain("Edit it");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await editor).toBe("draft");
		expect(shown()).toContain("Name it");
		vi.advanceTimersByTime(QUIET_MS);
		press("x");
		press(ENTER);
		expect(await input).toBe("x");
		expect(shown()).toContain("Pick one");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await select).toBe("a");
		expect(shown()).toBeUndefined();
	});

	it("drops a waiting dialog when its signal aborts, and shows the next when the open one aborts", async () => {
		const { ui, shown, press } = createDialogs();
		const open = new AbortController();
		const waiting = new AbortController();
		const first = ui.confirm("First?", "one", { signal: open.signal });
		const second = ui.confirm("Second?", "two", { signal: waiting.signal });
		const third = ui.confirm("Third?", "three");

		waiting.abort();
		expect(await second).toBe(false);
		expect(shown()).toContain("First?");
		open.abort();
		expect(await first).toBe(false);
		expect(shown()).toContain("Third?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await third).toBe(true);
	});

	it("counts a waiting dialog's timeout from the request", async () => {
		const { ui, shown } = createDialogs();
		void ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two", { timeout: 2000 });

		await vi.advanceTimersByTimeAsync(2000);

		expect(await second).toBe(false);
		expect(shown()).toContain("First?");
	});

	it("cancels the open and the waiting dialogs when the extension UI is reset", async () => {
		const { ui, reset, shown } = createDialogs();
		const first = ui.confirm("First?", "one");
		const second = ui.input("Second?");

		reset();

		expect(await first).toBe(false);
		expect(await second).toBeUndefined();
		expect(shown()).toBeUndefined();
	});

	it("puts the open dialog back when something else took its place and another dialog is requested", async () => {
		const { ui, editor, editorContainer, shown, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		editorContainer.clear();
		editorContainer.addChild(editor);
		const second = ui.confirm("Second?", "two");

		expect(shown()).toContain("First?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await first).toBe(true);
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await second).toBe(true);
	});

	it("leaves what took the open dialog's place on screen when the dialog aborts", async () => {
		const { ui, editorContainer } = createDialogs();
		const open = new AbortController();
		const first = ui.confirm("First?", "one", { signal: open.signal });
		const login = new Container();
		editorContainer.clear();
		editorContainer.addChild(login);

		open.abort();

		expect(await first).toBe(false);
		expect(editorContainer.children[0]).toBe(login);
	});

	it("shows the next dialog when the open one aborts after the editor took its place", async () => {
		const { ui, editor, editorContainer, shown, press } = createDialogs();
		const open = new AbortController();
		const first = ui.confirm("First?", "one", { signal: open.signal });
		const second = ui.confirm("Second?", "two");
		editorContainer.clear();
		editorContainer.addChild(editor);

		open.abort();

		expect(await first).toBe(false);
		expect(shown()).toContain("Second?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await second).toBe(true);
	});

	it("does not answer the next dialog with a second Enter meant for the first", async () => {
		const { ui, shown, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		press(ENTER);

		expect(await first).toBe(true);
		expect(await settled(second)).toBe("pending");
		expect(shown()).toContain("Second?");
	});

	it("does not answer the next dialog with a held key, and takes one after 1200 ms without a key", async () => {
		const { ui, press } = createDialogs();
		void ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		vi.advanceTimersByTime(REPEAT_DELAY_MS);
		press(ENTER);
		for (let repeat = 0; repeat < 60; repeat++) {
			vi.advanceTimersByTime(33);
			press(ENTER);
		}
		expect(await settled(second)).toBe("pending");
		// A key right before the end of the interval starts it again.
		vi.advanceTimersByTime(QUIET_MS - 1);
		press(ENTER);
		vi.advanceTimersByTime(QUIET_MS - 1);
		expect(await settled(second)).toBe("pending");

		vi.advanceTimersByTime(1);
		press(ENTER);
		expect(await settled(second)).toBe(true);
	});

	it.each([
		["queued", "abort"],
		["queued", "timeout"],
		["requested later", "abort"],
		["requested later", "timeout"],
	])("does not answer the next dialog, %s, with a key meant for one that ended by %s", async (next, end) => {
		const { ui, shown, press } = createDialogs();
		const open = new AbortController();
		const first = ui.confirm("First?", "one", end === "abort" ? { signal: open.signal } : { timeout: 1000 });
		const queued = next === "queued" ? ui.confirm("Second?", "two") : undefined;

		// No key at all before the first dialog ends.
		vi.advanceTimersByTime(1000);
		open.abort();
		expect(await first).toBe(false);
		const second = queued ?? ui.confirm("Second?", "two");
		vi.advanceTimersByTime(100);
		press(ENTER);
		expect(await settled(second)).toBe("pending");
		expect(shown()).toContain("Second?");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(second)).toBe(true);
	});

	it("answers the open dialog at once after one that was still waiting is cancelled", async () => {
		const { ui, press } = createDialogs();
		const waiting = new AbortController();
		const first = ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two", { signal: waiting.signal });

		vi.advanceTimersByTime(QUIET_MS);
		waiting.abort();
		expect(await second).toBe(false);
		press(ENTER);
		expect(await settled(first)).toBe(true);
	});

	it("does not answer a dialog requested after the first was answered with a key meant for the first", async () => {
		const { ui, shown, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await first).toBe(true);

		// The agent loop asks for the second authorization only after the answer to the first.
		const second = ui.confirm("Second?", "two");
		vi.advanceTimersByTime(33);
		press(ENTER);
		expect(await settled(second)).toBe("pending");
		expect(shown()).toContain("Second?");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(second)).toBe(true);
	});

	it("does not answer a dialog with keys typed right after it appears, however long no key came before", async () => {
		const { ui, shown, press } = createDialogs();
		vi.advanceTimersByTime(10 * QUIET_MS);
		const asked = ui.confirm("Push?", "git push");
		vi.advanceTimersByTime(50);
		for (const key of ["o", "k", ENTER]) press(key);
		expect(await settled(asked)).toBe("pending");
		expect(shown()).toContain("Push?");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
	});

	it("answers a dialog 1200 ms after it appears, also after another one ended", async () => {
		const { ui, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(first)).toBe(true);

		vi.advanceTimersByTime(QUIET_MS);
		const second = ui.confirm("Second?", "two");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(second)).toBe(true);
	});

	it("does not answer a dialog that appears while the developer types in the editor", async () => {
		const { ui, press } = createDialogs();
		press("y");
		const asked = ui.confirm("Push?", "git push");
		vi.advanceTimersByTime(QUIET_MS - 1);
		press(ENTER);
		expect(await settled(asked)).toBe("pending");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
	});

	it("does not answer the project trust question with the key that chose the session", async () => {
		const { mode, press } = createDialogs();
		let answer: Promise<string | undefined> = Promise.resolve(undefined);
		mode.showSelector((done) => {
			const sessions = new KeyRecorder();
			sessions.handleInput = () => {
				done();
				answer = mode.createProjectTrustContext("/project").ui.select("Trust?", ["Trust", "Do not trust"]);
			};
			return { component: sessions, focus: sessions };
		});

		press(ENTER);
		vi.advanceTimersByTime(33);
		press(ENTER);
		expect(await settled(answer)).toBe("pending");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(answer)).toBe("Trust");
	});

	it("does not answer a dialog that comes back with a key meant for what had replaced it", async () => {
		const { mode, ui, editorContainer, shown, press } = createDialogs();
		const first = ui.confirm("First?", "one");
		vi.advanceTimersByTime(QUIET_MS);
		// The dialog already took a key before it was replaced.
		press(DOWN);
		const login = new KeyRecorder();
		editorContainer.clear();
		editorContainer.addChild(login);
		mode.ui.setFocus(login);
		vi.advanceTimersByTime(QUIET_MS);
		press("x");
		void ui.confirm("Second?", "two");
		press(ENTER);

		expect(login.keys).toEqual(["x"]);
		expect(shown()).toContain("First?");
		expect(await settled(first)).toBe("pending");
	});

	it("counts a key that the fullscreen viewport consumes", async () => {
		const { ui, press } = createDialogs("fullscreen");
		const asked = ui.confirm("Push?", "git push");
		// The key comes after the dialog: before it, the interval of the dialog itself would hide the key's.
		vi.advanceTimersByTime(QUIET_MS - 1);
		press(PAGE_UP);
		vi.advanceTimersByTime(1);
		press(ENTER);
		expect(await settled(asked)).toBe("pending");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
	});

	it("counts a key that an extension consumes", async () => {
		const { ui, press } = createDialogs();
		const asked = ui.confirm("Push?", "git push");
		vi.advanceTimersByTime(QUIET_MS - 1);
		const unsubscribe = ui.onTerminalInput(() => ({ consume: true }));
		press("x");
		unsubscribe();
		vi.advanceTimersByTime(1);
		press(ENTER);
		expect(await settled(asked)).toBe("pending");
	});

	it.each([
		["a key release", "\x1b[13;1:3u"],
		["the mouse", "\x1b[<35;20;5M"],
		["the mouse in the old encoding", "\x1b[MC!!"],
		["the terminal getting the focus", "\x1b[I"],
		["the terminal losing the focus", "\x1b[O"],
		["a color scheme report", "\x1b[?997;1n"],
		["a device attributes reply", "\x1b[?62;22c"],
		["a cell size reply", "\x1b[6;20;10t"],
		["a color reply", "\x1b]11;rgb:0000/0000/0000\x1b\\"],
		["a version reply", "\x1bP>|term 1.0\x1b\\"],
	])("does not wait longer because of %s", async (_case, data) => {
		const { ui, press } = createDialogs();
		press("y");
		const asked = ui.confirm("Push?", "git push");
		vi.advanceTimersByTime(QUIET_MS - 1);
		press(data);
		vi.advanceTimersByTime(1);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
	});

	it.each([
		["a paste", "\x1b[200~:3u\x1b[201~"],
		["a repeated key", "\x1b[13;1:2u"],
		["a character outside ASCII", "é"],
		["Alt and a bracket", "\x1b]"],
	])("waits again because of %s", async (_case, data) => {
		const { ui, press } = createDialogs();
		press("y");
		const asked = ui.confirm("Push?", "git push");
		vi.advanceTimersByTime(QUIET_MS - 1);
		press(data);
		vi.advanceTimersByTime(1);
		press(ENTER);
		expect(await settled(asked)).toBe("pending");
	});

	it("keeps a dialog's timeout running while it ignores input", async () => {
		const { ui, shown, press } = createDialogs();
		void ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two", { timeout: 2000 });

		vi.advanceTimersByTime(1900);
		press(ENTER);
		expect(shown()).toContain("Second?");
		vi.advanceTimersByTime(100);

		expect(await settled(second)).toBe(false);
	});

	it("gives the keys to the next dialog while an overlay is open, and to the overlay after the last one", async () => {
		const { ui, shown, focused, press } = createDialogs();
		const { overlay } = await showOverlay(ui);
		expect(focused()).toBe(overlay);
		const first = ui.confirm("First?", "one");
		const second = ui.confirm("Second?", "two");

		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(first)).toBe(true);
		expect(shown()).toContain("Second?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(second)).toBe(true);

		press("x");
		expect(overlay.keys).toEqual(["x"]);
		expect(focused()).toBe(overlay);
	});

	it("leaves the keys to an overlay the developer went back to, and answers the dialog after it closes", async () => {
		const { ui, shown, press } = createDialogs();
		const { overlay, close, focus } = await showOverlay(ui);
		const first = ui.confirm("First?", "one");
		vi.advanceTimersByTime(QUIET_MS);
		// The dialog already takes keys when the developer goes back to the overlay.
		press(UP);
		focus();
		void ui.confirm("Second?", "two");
		press("x");
		expect(overlay.keys).toEqual(["x"]);

		// The dialog gets the focus, not the editor, which had it before the overlay and is off screen now.
		close();
		expect(shown()).toContain("First?");
		press(ENTER);
		expect(await settled(first)).toBe("pending");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(first)).toBe(true);
	});

	it("gives the keys to the dialog on screen when an extension gives them to nothing", async () => {
		const { ui, press } = createDialogs();
		const asked = ui.confirm("Push?", "git push");
		const { overlay, unfocus } = await showOverlay(ui);
		unfocus({ target: null });
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
		expect(overlay.keys).toEqual([]);
	});

	it("answers a dialog at once when it lost the focus to an overlay that closed a while ago", async () => {
		const { ui, press } = createDialogs();
		const { close, focus } = await showOverlay(ui);
		const asked = ui.confirm("Push?", "git push");
		focus();
		press("x");
		close();
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		expect(await settled(asked)).toBe(true);
	});

	it("ignores the mouse with the keys, and gives the focus to the dialog when it is clicked", () => {
		const { ui, editorContainer, press } = createDialogs();
		void ui.confirm("First?", "one");
		void ui.input("Second?");
		vi.advanceTimersByTime(QUIET_MS);
		press(ENTER);
		const dialog = editorContainer.children[0];
		const rows = editorContainer.render(80);
		const click: TuiMouseEvent = {
			type: "press",
			button: "left",
			x: 2,
			y: rows.findIndex((row) => row.includes("> ")),
			screenX: 2,
			screenY: 0,
			width: 80,
			height: rows.length,
			shift: false,
			alt: false,
			ctrl: false,
		};

		press("\x1b[<35;3;1M");
		expect(editorContainer.handleMouse(click)).toBeUndefined();
		vi.advanceTimersByTime(QUIET_MS);
		press("\x1b[<35;3;1M");
		expect(editorContainer.handleMouse(click)).toMatchObject({ focus: true, focusTarget: dialog });
	});

	it("gives the focus and the next key to a dialog clicked while an overlay has the focus", async () => {
		const { ui, focused, shown, press, clickField } = createDialogs("fullscreen");
		const { overlay, focus } = await showOverlay(ui);
		const asked = ui.input("Name it");
		focus();
		press("a");
		await clickField();
		expect(focused()).toBe(overlay);

		vi.advanceTimersByTime(QUIET_MS);
		await clickField();
		expect(shown()).toContain("Name it");
		press("x");
		press(ENTER);
		expect(await settled(asked)).toBe("x");
		expect(overlay.keys).toEqual(["a"]);
	});

	it("does not unlock a dialog with a key typed for the overlay that has the focus", async () => {
		const { ui, focused, shown, press } = createDialogs("fullscreen");
		const asked = ui.confirm("Push?", "git push");
		// Opened after the dialog, so the dialog gets the focus back when the overlay closes.
		const { overlay, close } = await showOverlay(ui);
		vi.advanceTimersByTime(QUIET_MS);
		// The mouse may reach the dialog while the overlay has the focus; the next key may not.
		press("\x1b[<35;3;1M");
		press("x");
		expect(overlay.keys).toEqual(["x"]);
		expect(focused()).toBe(overlay);

		close();
		expect(shown()).toContain("Push?");
		press(ENTER);
		expect(await settled(asked)).toBe("pending");
	});

	it("marks the cursor of the input that has the focus", () => {
		const { ui, editorContainer } = createDialogs();
		void ui.input("Name it");
		expect(editorContainer.render(80).join("\n")).toContain(CURSOR_MARKER);
		Object.assign(editorContainer.children[0], { focused: false });
		expect(editorContainer.render(80).join("\n")).not.toContain(CURSOR_MARKER);
	});

	it("cancels what the old extensions request during a reload, and keeps what the new ones request", async () => {
		const { ui, reload, shown, press } = createDialogs();
		let late: Promise<boolean> | undefined;
		// An extension that goes on after the reset cancels its first dialog.
		const requestedLate = ui.confirm("Old first?", "one").then(() => {
			late = ui.confirm("Old second?", "two");
		});

		const errors = await reload(async ({ beforeSessionStart }) => {
			await requestedLate;
			expect(shown()).toContain("Old second?");
			press(DOWN);
			beforeSessionStart();
			expect(shown()).toContain("Reloading");

			const started = ui.confirm("New?", "three");
			expect(shown()).toContain("New?");
			press(ENTER);
			expect(await settled(started)).toBe("pending");
			vi.advanceTimersByTime(QUIET_MS);
			press(ENTER);
			expect(await settled(started)).toBe(true);
		});

		expect(errors).toEqual([]);
		expect(await late).toBe(false);
		expect(shown()).toBeUndefined();
	});

	it("cancels what the old extensions requested when a reload fails before the new ones start", async () => {
		const { ui, reload, shown } = createDialogs();
		let late: Promise<boolean> = Promise.resolve(true);
		const requestedLate = ui.confirm("Old first?", "one").then(() => {
			late = ui.confirm("Old second?", "two");
		});

		const errors = await reload(async () => {
			await requestedLate;
			throw new Error("package not found");
		});

		expect(errors).toEqual(["Reload failed: package not found"]);
		expect(await settled(late)).toBe(false);
		expect(shown()).toBeUndefined();
		void ui.confirm("Next?", "three");
		expect(shown()).toContain("Next?");
	});

	describe.each<TuiMode>(["regular", "fullscreen"])("the keyboard after something left the %s screen", (tuiMode) => {
		const RISKY = { authorization: true };

		it.each(["overlay", ...(tuiMode === "fullscreen" ? ["transcript search"] : [])])(
			"goes to an old overlay after a question over which the %s came and went",
			async (between) => {
				const { ui, focused, press } = createDialogs(tuiMode);
				const old = await showOverlay(ui);
				const asked = ui.confirm("Push?", "git push", RISKY);
				const dialog = focused();
				if (between === "overlay") {
					(await showOverlay(ui)).close();
				} else {
					setKeybindings(new KeybindingsManager({ "tui.altScreen.search": "ctrl+f" }));
					press(CTRL_F);
					expect(focused()).not.toBe(dialog);
					press(ESCAPE);
				}
				vi.advanceTimersByTime(QUIET_MS);
				press(ESCAPE);
				expect(await settled(asked)).toBe(false);
				press("x");
				expect(old.overlay.keys).toEqual(["x"]);
			},
		);

		it("goes to the question after an overlay that was opened from another one", async () => {
			const { ui, shown, press } = createDialogs(tuiMode);
			const below = await showOverlay(ui);
			const above = await showOverlay(ui);
			const asked = ui.confirm("Push?", "git push", RISKY);
			above.focus();
			press("a");
			above.close();
			expect(shown()).toContain("Push?");
			// Typed for the overlay.
			press(ENTER);
			expect(await settled(asked)).toBe("pending");
			vi.advanceTimersByTime(QUIET_MS);
			press(ESCAPE);
			expect(await settled(asked)).toBe(false);
			press("b");
			expect(above.overlay.keys).toEqual(["a"]);
			expect(below.overlay.keys).toEqual(["b"]);
		});

		it("goes to the question after an overlay that no longer fits, but not with a key typed for it", async () => {
			const { ui, shown, press } = createDialogs(tuiMode);
			const asked = ui.confirm("Push?", "git push", RISKY);
			let fits = true;
			const { overlay } = await showOverlay(ui, { visible: () => fits });
			press("a");
			vi.advanceTimersByTime(QUIET_MS);
			fits = false;
			press(ENTER);
			expect(await settled(asked)).toBe("pending");
			expect(overlay.keys).toEqual(["a"]);
			expect(shown()).toContain("Push?");
			vi.advanceTimersByTime(QUIET_MS);
			press(ENTER);
			expect(await settled(asked)).toBe(false);
		});

		it.each(["a timeout", "an abort"])("stays in an overlay when the question ends by %s", async (end) => {
			const { ui, editor, focused, press } = createDialogs(tuiMode);
			const open = new AbortController();
			const options = end === "an abort" ? { signal: open.signal } : { timeout: 2000 };
			const asked = ui.confirm("Push?", "git push", { ...RISKY, ...options });
			const later = await showOverlay(ui);
			press("a");
			if (end === "an abort") open.abort();
			else await vi.advanceTimersByTimeAsync(2000);
			expect(await settled(asked)).toBe(false);
			press("b");
			expect(later.overlay.keys).toEqual(["a", "b"]);
			later.close();
			expect(focused() === editor).toBe(true);
		});

		it.each(["a screen of an extension", "a selector"])("stays in an overlay when %s ends", async (what) => {
			const { mode, ui, editor, editorContainer, focused, press } = createDialogs(tuiMode);
			let end = () => {};
			if (what === "a selector") {
				mode.showSelector((done) => {
					end = done;
					const selector = new KeyRecorder();
					return { component: selector, focus: selector };
				});
			} else {
				void ui.custom<void>((_tui, _theme, _keybindings, done) => {
					end = () => done();
					return new KeyRecorder();
				});
				await vi.advanceTimersByTimeAsync(0);
			}
			const later = await showOverlay(ui);
			end();
			expect(editorContainer.children[0] === editor).toBe(true);
			press("a");
			expect(later.overlay.keys).toEqual(["a"]);
			later.close();
			expect(focused() === editor).toBe(true);
		});

		it.each(["a question", "a selector"])("goes back to the overlay that %s interrupted", async (what) => {
			const { mode, ui, press } = createDialogs(tuiMode);
			/** Shows what interrupts, and ends it. */
			const interrupt = async () => {
				if (what === "a selector") {
					let end = () => {};
					mode.showSelector((done) => {
						end = done;
						const selector = new KeyRecorder();
						return { component: selector, focus: selector };
					});
					end();
					return;
				}
				const asked = [ui.confirm("Push?", "git push", RISKY), ui.confirm("Again?", "git push", RISKY)];
				for (const answer of asked) {
					vi.advanceTimersByTime(QUIET_MS);
					press(ESCAPE);
					expect(await settled(answer)).toBe(false);
				}
			};
			const lower = await showOverlay(ui);
			const upper = await showOverlay(ui);
			const passive = await showOverlay(ui, { nonCapturing: true });
			passive.focus();
			await interrupt();
			press("a");
			expect(passive.overlay.keys).toEqual(["a"]);

			// As a click does, without bringing it to the front.
			mode.ui.setFocus(lower.overlay);
			await interrupt();
			press("b");
			expect(lower.overlay.keys).toEqual(["b"]);
			expect(upper.overlay.keys).toEqual([]);
		});

		it("goes to the editor from an overlay that was opened during a question", async () => {
			const { ui, editor, focused, press } = createDialogs(tuiMode);
			const asked = ui.confirm("Push?", "git push", RISKY);
			const passive = await showOverlay(ui, { nonCapturing: true });
			vi.advanceTimersByTime(QUIET_MS);
			press(ESCAPE);
			expect(await settled(asked)).toBe(false);
			passive.focus();
			press("a");
			expect(passive.overlay.keys).toEqual(["a"]);
			passive.unfocus();
			expect(focused() === editor).toBe(true);
		});

		it.each(["before", "during"])("leaves out an overlay that was unfocused %s the question", async (when) => {
			const { ui, editor, focused, press } = createDialogs(tuiMode);
			const { overlay, unfocus } = await showOverlay(ui);
			if (when === "before") unfocus();
			const asked = ui.confirm("Push?", "git push", RISKY);
			if (when === "during") unfocus();
			vi.advanceTimersByTime(QUIET_MS);
			press(ESCAPE);
			expect(await settled(asked)).toBe(false);
			press("x");
			expect(focused() === editor).toBe(true);
			expect(overlay.keys).toEqual([]);
		});
	});
});
