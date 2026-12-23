import { describe, expect, it } from "vitest";
import { JsonlSplitter, serializeJsonLine } from "../src/host/jsonl.ts";

function split(...chunks: Buffer[]): string[] {
	const splitter = new JsonlSplitter();
	return [...chunks.flatMap((chunk) => splitter.push(chunk)), ...splitter.end()];
}

describe("JsonlSplitter", () => {
	it("splits on LF only and keeps U+2028 inside the record", () => {
		const lines = split(Buffer.from(serializeJsonLine({ text: "a\u2028b\u2029c" })));

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toEqual({ text: "a\u2028b\u2029c" });
	});

	it("strips a CR before LF", () => {
		expect(split(Buffer.from('{"a":1}\r\n{"b":2}\r\n'))).toEqual(['{"a":1}', '{"b":2}']);
	});

	it("joins a record split across chunks, including a multi-byte character cut in two", () => {
		const bytes = Buffer.from('{"a":"é€"}\n');
		const cut = bytes.indexOf(Buffer.from("€")) + 1;

		expect(split(bytes.subarray(0, 3), bytes.subarray(3, cut), bytes.subarray(cut))).toEqual(['{"a":"é€"}']);
	});

	it("end() returns a final record without a newline", () => {
		const splitter = new JsonlSplitter();

		expect(splitter.push(Buffer.from('{"a":1}'))).toEqual([]);
		expect(splitter.end()).toEqual(['{"a":1}']);
		expect(splitter.end()).toEqual([]);
	});

	it("serializeJsonLine writes one line and does not escape U+2028", () => {
		const line = serializeJsonLine({ text: "a\u2028b\u2029c" });

		expect(line).toContain("a\u2028b\u2029c");
		expect(line.indexOf("\n")).toBe(line.length - 1);
		expect(JSON.parse(line.trim())).toEqual({ text: "a\u2028b\u2029c" });
	});

	it("a 1 MB line is returned as one record", () => {
		const record = JSON.stringify({ text: "x".repeat(1024 * 1024) });
		const bytes = Buffer.from(`${record}\n`);
		const chunks: Buffer[] = [];
		for (let start = 0; start < bytes.length; start += 65536) chunks.push(bytes.subarray(start, start + 65536));

		const lines = split(...chunks);

		expect(lines).toHaveLength(1);
		expect(lines[0]).toBe(record);
	});
});
