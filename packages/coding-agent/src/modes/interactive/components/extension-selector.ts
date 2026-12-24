/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation. When it does not fit on the screen, the text
 * scrolls and the options stay in view.
 */

import { Container, getKeybindings, Spacer, Text, type TUI, type TuiMouseEvent } from "@relay-harness/tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText, rawKeyHint } from "./keybinding-hints.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	description?: string;
	/** Rows the whole component can take on screen at `width`. Without it, everything is rendered. */
	maxRows?: (width: number) => number;
	/**
	 * The option that lets something risky run. Another one is selected first, and this one can be chosen
	 * only once the end of the text was on screen, which takes `tui` to know.
	 */
	approval?: string;
}

export class ExtensionSelectorComponent extends Container {
	private options: string[];
	private selectedIndex: number;
	private textContainer = new Container();
	private listContainer: Container;
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;
	private tui: TUI | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;
	private maxRows: ((width: number) => number) | undefined;
	private approval: string | undefined;
	/** The first line of the text on screen, the last value it can have, and how many lines are shown. */
	private scrollTop = 0;
	private maxScrollTop = 0;
	private textRows = 0;
	/** How many lines the text had when its end was last on screen. */
	private readLines = -1;
	/** Whether `approval` can be chosen, after what the frames so far showed. */
	private canApprove = false;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.tui = opts?.tui;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.maxRows = opts?.maxRows;
		this.approval = opts?.approval;
		const firstSafe = options.findIndex((option) => option !== this.approval);
		this.selectedIndex = Math.max(0, firstSafe);
		this.baseTitle = title;

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
		this.textContainer.addChild(this.titleText);
		if (opts?.description) {
			this.textContainer.addChild(new Spacer(1));
			this.textContainer.addChild(new Text(theme.fg("text", opts.description), 1, 0));
		}
		this.addChild(this.textContainer);
		this.addChild(new Spacer(1));

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => this.titleText.setText(theme.fg("accent", theme.bold(`${this.baseTitle} (${s}s)`))),
				() => this.onCancelCallback(),
			);
		}

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));
		this.addChild(this.navigationHint());
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());

		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();
		for (let i = 0; i < this.options.length; i++) {
			const isSelected = i === this.selectedIndex;
			const text = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", this.options[i])
				: `  ${theme.fg("text", this.options[i])}`;
			this.listContainer.addChild(new Text(text, 1, 0));
		}
	}

	/** Whether an option of this selector lets something risky run. */
	get asksApproval(): boolean {
		return this.approval !== undefined;
	}

	private navigationHint(position = ""): Text {
		const keys = [
			rawKeyHint("↑↓", "navigate"),
			keyHint("tui.select.confirm", "select"),
			keyHint("tui.select.cancel", "cancel"),
		];
		return new Text(keys.join("  ") + theme.fg("muted", position), 1, 0);
	}

	private scrollHint(firstLine: number, lastLine: number, lines: number, canApprove: boolean): Text {
		const parts = [
			rawKeyHint(`${keyText("tui.select.pageUp")}/${keyText("tui.select.pageDown")}`, "scroll"),
			theme.fg("muted", `lines ${firstLine}-${lastLine} of ${lines}`),
		];
		if (this.approval !== undefined && !canApprove) {
			parts.unshift(theme.fg("warning", `Read to the end to choose "${this.approval}"`));
		}
		return new Text(parts.join("  "), 1, 0);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		const text = this.textContainer.render(width);
		const rows = this.maxRows?.(width) ?? lines.length;
		if (lines.length > rows) return this.renderFitted(text, width, rows);
		this.showText(text.length, text.length, true);
		return lines;
	}

	/** At most `rows` lines: a part of the text, the options, or those around the selected one, and the keys. */
	private renderFitted(text: string[], width: number, rows: number): string[] {
		const options = this.listContainer.children.map((option) => option.render(width));
		const list = options.flat();
		const position = `  (${this.selectedIndex + 1}/${options.length})`;
		// With the notice and the largest numbers: the hint that is shown never takes more rows.
		const scrollHintRows = this.scrollHint(text.length, text.length, text.length, false).render(width).length;
		const split = (room: number) => {
			const listRows = Math.min(list.length, Math.max(Math.ceil(room / 2), room - text.length));
			return { listRows, textRows: Math.min(text.length, room - listRows) };
		};
		const arrange = (used: number) => {
			const parts = split(rows - used);
			return parts.textRows < text.length ? split(rows - used - scrollHintRows) : parts;
		};
		// The frame is two borders, two blank lines and the navigation keys. A small terminal goes without it.
		let parts = arrange(this.navigationHint(position).render(width).length + 4);
		const isFramed = parts.textRows >= Math.min(3, text.length) && parts.listRows >= Math.min(3, list.length);
		if (!isFramed) parts = arrange(0);
		const { listRows, textRows } = parts;

		const isReadable =
			textRows >= Math.min(1, text.length) && (this.approval === undefined || listRows === list.length);
		this.showText(text.length, textRows, isReadable);
		const selected = options[this.selectedIndex] ?? [];
		if (!isReadable) {
			if (this.approval === undefined) return selected;
			const notice = `Enlarge the terminal to choose "${this.approval}"`;
			return [...selected, ...new Text(theme.fg("warning", notice), 1, 0).render(width)];
		}

		const linesAbove = options.slice(0, this.selectedIndex).flat().length;
		const margin = Math.max(0, Math.floor((listRows - selected.length) / 2));
		const listTop = Math.max(0, Math.min(linesAbove - margin, list.length - listRows));
		const lastLine = this.scrollTop + textRows;
		const shownText = text.slice(this.scrollTop, lastLine);
		const shownList = list.slice(listTop, listTop + listRows);
		const scrollHint =
			textRows < text.length
				? this.scrollHint(this.scrollTop + 1, lastLine, text.length, this.canApprove).render(width)
				: [];
		if (!isFramed) return [...shownText, ...shownList, ...scrollHint];
		const border = new DynamicBorder().render(width);
		const navigation = this.navigationHint(listRows < list.length ? position : "").render(width);
		return [...border, ...shownText, "", ...shownList, "", ...scrollHint, ...navigation, ...border];
	}

	/** Record that `rows` of the `lines` of the text are shown, from `scrollTop` or as far down as they go. */
	private showText(lines: number, rows: number, isReadable: boolean): void {
		this.textRows = rows;
		this.maxScrollTop = lines - rows;
		this.scrollTop = Math.min(this.scrollTop, this.maxScrollTop);
		// The debug log and the mouse render too, but nobody sees that.
		if (!this.tui?.isDrawing) return;
		// An overlay may cover the end of the text.
		const isEndShown = isReadable && this.scrollTop === this.maxScrollTop && !this.tui.hasOverlay();
		if (isEndShown) this.readLines = lines;
		// More lines than that, as in a narrower terminal, are lines nobody saw.
		this.canApprove = isReadable && lines <= this.readLines;
	}

	/** Scroll the text when `keyData` is a key for it. False for other keys, and when all of it is on screen. */
	scroll(keyData: string): boolean {
		const kb = getKeybindings();
		// One line of the page before stays in view.
		const page = Math.max(1, this.textRows - 1);
		if (kb.matches(keyData, "tui.select.pageUp")) return this.scrollBy(-page);
		return kb.matches(keyData, "tui.select.pageDown") && this.scrollBy(page);
	}

	private scrollBy(lines: number): boolean {
		if (this.maxScrollTop === 0) return false;
		this.scrollTop = Math.max(0, Math.min(this.scrollTop + lines, this.maxScrollTop));
		return true;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (event.type !== "wheel" || !this.scrollBy(event.wheelDelta ?? 0)) return undefined;
		const { screenX, screenY, x, y, width, height } = event;
		return {
			handled: true,
			target: { component: this, originX: screenX - x, originY: screenY - y, width, height },
		};
	}

	handleInput(keyData: string): void {
		if (this.scroll(keyData)) return;
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selected = this.options[this.selectedIndex];
			if (selected && (selected !== this.approval || this.canApprove)) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
