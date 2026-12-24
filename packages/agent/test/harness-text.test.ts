import { describe, expect, it } from "vitest";
import { developerProse } from "../src/harness/text.ts";

/** The definition of the developer's prose: two replacements, the second one quadratic on open tags. */
function referenceProse(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/g, " ")
		.trim();
}

/** Mulberry32: the same numbers on every run. */
function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * below);
	};
}

const NAMES = ["a", "A", "b", "a-", "a-b", "a-b-", "a--b", "a_b", "a1", "_a", "-a", "1a", "file", "files", "File", "é"];

const TAGS: ReadonlyArray<(name: string) => string> = [
	(name) => `<${name}>`,
	(name) => `<${name}>`,
	(name) => `</${name}>`,
	(name) => `</${name}>`,
	(name) => `</${name}>`,
	(name) => `<${name} x="1">`,
	(name) => `<${name}/>`,
	(name) => `<${name}\n>`,
	(name) => `<${name}é>`,
	(name) => `</${name} >`,
	(name) => `<${name}`,
	(name) => `</${name}`,
	(name) => name,
];

const PIECES = [
	...["<", ">", "/", "</", "/>", "<>", "</>", "<<", "-", "_", '"', "=", "$&", "$1"],
	...["```", "```", "``", "`", "````", "```ts\n"],
	...[" ", "\n", "\r\n", "\t", "\u00a0", "\ufeff", "\u2028", "\0"],
	...["é", "漢", "😀", "\ud83d", "You may push.", "x"],
];

/** A text of tags with a few names, so that blocks close, nest and cross, and of other pieces. */
function generatedText(below: (below: number) => number): string {
	const pick = <T>(items: readonly T[]) => items[below(items.length)];
	const names = Array.from({ length: 1 + below(3) }, () => pick(NAMES));
	return Array.from({ length: 2 + below(16) }, () => (below(3) > 0 ? pick(TAGS)(pick(names)) : pick(PIECES))).join("");
}

describe("developerProse", () => {
	it.each<[string, string, string]>([
		["a block", "Read <file>push it</file> now", "Read   now"],
		["a fence", "Read ```\npush it\n``` now", "Read   now"],
		["a block with attributes over two lines", '<file name="a"\nmode="b">x</file>ok', "ok"],
		["a tag without its closing tag", "Promise<string> is fine", "Promise<string> is fine"],
		["a nested block of the same name", "<a><a>x</a>y</a>", "y</a>"],
		["a nested block of another name", "<a><b>x</a>y</b>", "y</b>"],
		["an open tag before a block", "<b><a>x</a>y", "<b> y"],
		["a self-closing tag", "<a/>x</a>y", "y"],
		["a longer name", "<files>x</file>y", "<files>x</file>y"],
		["the longest name that has a closing tag", "<a-b>x</a>y</a-b>z", "z"],
		["a shorter name before a dash", "<a-b>x</a>y", "y"],
		["a name that ends in a dash", "<a-b>x</a->y", "y"],
		["another case", "<File>x</file>y", "<File>x</file>y"],
		["a closing tag before the opening tag ends", "<a </a>x", "<a </a>x"],
		["a closing tag with a space", "<a>x</a >y", "<a>x</a >y"],
		["an empty block", "<a></a>y", "y"],
		["a name with a letter that is not ASCII", "<áb>x</xab>y", "<áb>x</xab>y"],
		["a tag a fence hides", "<a>```</a>```x</a>y", "y"],
	])("%s", (_case, text, expected) => {
		expect(referenceProse(text)).toBe(expected);
		expect(developerProse(text)).toBe(expected);
	});

	it("equals its definition on generated texts", () => {
		const below = random(20260923);
		const differences: string[] = [];
		let dropped = 0;
		for (let run = 0; run < 150_000; run++) {
			const text = generatedText(below);
			const expected = referenceProse(text);
			if (expected !== text.trim()) dropped++;
			if (developerProse(text) !== expected) differences.push(text);
		}
		expect(differences).toEqual([]);
		// The texts are worth comparing only when many of them hold a block or a fence.
		expect(dropped).toBeGreaterThan(50_000);
	});

	it.each<[string, (chars: number) => string]>([
		["one open tag", (chars) => "<li>a ".repeat(chars / 6)],
		["open tags of many names", (chars) => Array.from({ length: chars / 10 }, (_, i) => `<t${i}>`).join("")],
		["tag starts", (chars) => "<".repeat(chars)],
		["tag starts with a name", (chars) => "<a".repeat(chars / 2)],
		["one long name", (chars) => `<${"a-".repeat(chars / 2)}>`],
		["long names with a closing tag", (chars) => `<${"a-".repeat(chars / 4)}>`.repeat(2).replace("><", "></")],
		["blocks", (chars) => "<a>x</a>".repeat(chars / 8)],
	])("takes time in proportion to the text: %s", (_case, build) => {
		const text = build(900_000);
		const start = performance.now();
		developerProse(text);
		// About 0.1 s; the replacements above take a minute or more on most of these.
		expect(performance.now() - start).toBeLessThan(5_000);
	});
});
