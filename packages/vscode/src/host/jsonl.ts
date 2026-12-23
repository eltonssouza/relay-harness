// adapted from packages/coding-agent/src/modes/rpc/jsonl.ts
import { StringDecoder } from "node:string_decoder";

/** One strict JSONL record. Framing is LF only; U+2028 and U+2029 stay unescaped inside strings. */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

const stripCr = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** Splits chunks into records on `\n` only. Node's readline also splits on separators that are valid in JSON. */
export class JsonlSplitter {
	private readonly decoder = new StringDecoder("utf8");
	private buffer = "";

	push(chunk: Buffer): string[] {
		this.buffer += this.decoder.write(chunk);
		const lines = this.buffer.split("\n");
		this.buffer = lines.pop() ?? "";
		return lines.map(stripCr);
	}

	/** The final record that had no newline, if any. */
	end(): string[] {
		const rest = this.buffer + this.decoder.end();
		this.buffer = "";
		return rest.length > 0 ? [stripCr(rest)] : [];
	}
}
