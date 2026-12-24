/** Overlays that are left out while something below them must stay readable. */
import assert from "node:assert";
import { describe, it } from "node:test";
import { Container, type TuiBase } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/** Shows `text` on one line and records the keys it gets. */
class Panel extends Container {
	readonly keys: string[] = [];
	private readonly text: string;

	constructor(text: string) {
		super();
		this.text = text;
	}

	override render(): string[] {
		return [this.text];
	}

	handleInput(data: string): void {
		this.keys.push(data);
	}
}

const RENDERERS: Array<[string, (terminal: VirtualTerminal) => TuiBase]> = [
	["main", (terminal) => new TuiMainScreen(terminal)],
	["alternate", (terminal) => new TuiAltScreen(terminal)],
];

for (const [name, create] of RENDERERS) {
	describe(`overlays left out of the ${name} screen`, () => {
		const start = async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui = create(terminal);
			const question = new Panel("QUESTION");
			tui.addChild(question);
			tui.setFocus(question);
			tui.start();
			let isAsking = false;
			tui.openQuestion = () => (isAsking ? question : undefined);
			return {
				terminal,
				tui,
				question,
				ask: (asking: boolean) => {
					isAsking = asking;
					tui.requestRender();
				},
				/** The text on the first row, where everything is drawn. */
				top: async () => {
					await terminal.waitForRender();
					return terminal.getViewport()[0]?.trim();
				},
			};
		};
		const TOP = { row: 0, col: 0, width: 10 };

		it("are back afterwards with the state they have then", async () => {
			const { tui, ask, top } = await start();
			const below = tui.showOverlay(new Panel("BELOW"), { ...TOP, nonCapturing: true });
			const above = tui.showOverlay(new Panel("ABOVE"), { ...TOP, nonCapturing: true });
			assert.strictEqual(await top(), "ABOVE");
			ask(true);
			assert.strictEqual(await top(), "QUESTION");
			assert.strictEqual(tui.hasOverlay(), false);
			assert.strictEqual(above.isHidden(), false);
			assert.strictEqual(above.getBounds(), undefined);
			ask(false);
			assert.strictEqual(await top(), "ABOVE");
			assert.strictEqual(tui.hasOverlay(), true);
			ask(true);
			above.setHidden(true);
			ask(false);
			assert.strictEqual(await top(), "BELOW");
			below.hide();
			assert.strictEqual(await top(), "QUESTION");
			tui.stop();
		});

		it("are on screen while they have the focus, and get it only when asked to", async () => {
			const { terminal, tui, question, ask, top } = await start();
			const old = new Panel("OLD");
			tui.showOverlay(old, TOP);
			tui.setFocus(question);
			ask(true);
			assert.strictEqual(await top(), "QUESTION");

			const later = new Panel("LATER");
			const handle = tui.showOverlay(later, TOP);
			assert.strictEqual(await top(), "LATER");
			assert.strictEqual(tui.hasOverlay(), true);
			// A part of the overlay can have the focus too.
			const field = new Panel("FIELD");
			later.addChild(field);
			tui.setFocus(field);
			assert.strictEqual(await top(), "LATER");
			terminal.sendInput("a");
			tui.setFocus(later);
			assert.strictEqual(await top(), "LATER");

			// The frame follows the focus, and no key brings a left out overlay back.
			tui.setFocus(question);
			assert.strictEqual(await top(), "QUESTION");
			terminal.sendInput("b");
			assert.strictEqual(await top(), "QUESTION");
			assert.deepStrictEqual(question.keys, ["b"]);

			handle.focus();
			assert.strictEqual(await top(), "LATER");
			handle.hide();
			assert.strictEqual(await top(), "QUESTION");
			terminal.sendInput("c");
			assert.deepStrictEqual(question.keys, ["b", "c"]);
			assert.deepStrictEqual(old.keys, []);
			tui.stop();
		});

		it("do not take the keys of the question when they become visible again", async () => {
			const { terminal, tui, question, ask, top } = await start();
			let isWide = true;
			const old = new Panel("OLD");
			tui.showOverlay(old, { ...TOP, visible: () => isWide });
			// Takes the focus from the overlay, and leaves while the overlay does not fit.
			const other = new Panel("OTHER");
			tui.setFocus(other);
			isWide = false;
			tui.setFocus(question);
			ask(true);
			isWide = true;
			terminal.sendInput("a");
			assert.strictEqual(await top(), "QUESTION");
			assert.deepStrictEqual(question.keys, ["a"]);
			assert.deepStrictEqual(old.keys, []);
			tui.stop();
		});

		it("hand the focus over to what is on screen", async () => {
			const { tui, question, ask } = await start();
			const editor = new Panel("EDITOR");
			const passive = new Panel("PASSIVE");
			const old = new Panel("OLD");
			const open = (overlay: Panel, nonCapturing = false) => tui.showOverlay(overlay, { ...TOP, nonCapturing });
			tui.addChild(editor);
			tui.setFocus(editor);
			const passiveHandle = open(passive, true);
			passiveHandle.focus();
			open(new Panel("LATER")).hide();
			assert.strictEqual(tui.getFocusedComponent(), passive);

			// What still has the focus keeps it, also below another overlay.
			const oldHandle = open(old);
			passiveHandle.focus();
			tui.setBaseFocus(editor);
			assert.strictEqual(tui.getFocusedComponent(), passive);

			// The question goes before what had the focus first.
			ask(true);
			tui.setFocus(question);
			passiveHandle.focus();
			passiveHandle.hide();
			assert.strictEqual(tui.getFocusedComponent(), question);

			// An overlay that gave the focus up waits until it is focused again.
			oldHandle.unfocus();
			ask(false);
			tui.removeChild(question);
			tui.setBaseFocus(editor);
			assert.strictEqual(tui.getFocusedComponent(), editor);
			oldHandle.focus();
			tui.addChild(question);
			tui.setFocus(question);
			open(new Panel("LATER")).unfocus({ target: question });
			tui.removeChild(question);
			tui.hideOverlay();
			tui.setBaseFocus(editor);
			assert.strictEqual(tui.getFocusedComponent(), old);
			tui.stop();
		});

		it("get the focus back that what left had taken, unless they gave it up or left too", async () => {
			const { tui, question, ask } = await start();
			const editor = new Panel("EDITOR");
			const interrupted = new Panel("INTERRUPTED");
			const field = new Panel("FIELD");
			interrupted.addChild(field);
			const capturing = new Panel("CAPTURING");
			tui.addChild(editor);
			tui.removeChild(question);
			tui.setFocus(editor);
			const handle = tui.showOverlay(interrupted, { ...TOP, nonCapturing: true });
			tui.showOverlay(capturing, TOP);
			/** Focuses the first overlay, and returns what has the focus after a question. */
			const afterQuestion = (during = () => {}, focused = interrupted) => {
				handle.focus();
				tui.setFocus(focused);
				tui.addChild(question);
				tui.setFocus(question);
				ask(true);
				during();
				ask(false);
				tui.removeChild(question);
				tui.setBaseFocus(editor);
				return tui.getFocusedComponent();
			};
			assert.strictEqual(afterQuestion(), interrupted);
			assert.strictEqual(
				afterQuestion(() => {}, field),
				interrupted,
			);
			assert.strictEqual(
				afterQuestion(() => handle.unfocus()),
				capturing,
			);
			assert.notStrictEqual(
				afterQuestion(() => handle.unfocus({ target: editor })),
				interrupted,
			);
			assert.strictEqual(
				afterQuestion(() => handle.setHidden(true)),
				capturing,
			);
			tui.stop();
		});

		it("pass on the focus of a part of them when they leave the screen", async () => {
			const { terminal, tui, question: editor } = await start();
			let isWide = true;
			const open = () => {
				const overlay = new Panel("OVERLAY");
				const field = new Panel("FIELD");
				overlay.addChild(field);
				const handle = tui.showOverlay(overlay, { ...TOP, visible: () => isWide });
				tui.setFocus(field);
				terminal.sendInput("a");
				assert.deepStrictEqual(field.keys, ["a"]);
				return handle;
			};
			open().hide();
			assert.strictEqual(tui.getFocusedComponent(), editor);
			open();
			tui.hideOverlay();
			assert.strictEqual(tui.getFocusedComponent(), editor);
			open().setHidden(true);
			assert.strictEqual(tui.getFocusedComponent(), editor);
			open();
			isWide = false;
			terminal.sendInput("b");
			assert.deepStrictEqual(editor.keys, ["b"]);
			tui.stop();
		});
	});
}
