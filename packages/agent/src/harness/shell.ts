/**
 * A small shell lexer for classification, not a shell. It splits a command line into simple
 * commands and words, respecting the quotes, escapes and nested code of the shell that runs it, so
 * rules can look at the program a command runs instead of at words that merely appear in it
 * (`ls build`, `echo test`).
 */

/** The shell that reads a command: `\` is an escape in `posix` and an ordinary character in the others. */
export type ShellDialect = "posix" | "powershell" | "cmd";

/** The dialect of the shell a tool runs its command in. */
export function shellDialect(toolName: string): ShellDialect {
	return /^(?:powershell|pwsh)$/i.test(toolName) ? "powershell" : "posix";
}

export interface ShellCommand {
	/** Words with quotes removed and redirections dropped. Nested code stays as written. */
	argv: string[];
	/** Files the command writes through `>`, `>>`, `>|` and `&>`, without `/dev/null`, the terminal and file descriptors. */
	outputs: string[];
	/** The text that `start` and `end` are offsets of. */
	source: string;
	/** Offset of the command's first character in the source. */
	start: number;
	/** Offset just after the command's last word. */
	end: number;
	/** Operator that follows the command: `&&`, `||`, `;`, `|`, `&`, a newline, or empty at the end. */
	next: string;
	/** The code in its words and here-documents, in order. */
	nested: NestedCode[];
	/** Positions in `argv` of the words that continue a PowerShell list (`a, b`). */
	listed?: Set<number>;
	/** How many `(` are open around the command. */
	groups: number;
	/** The fewest that were open since the command before it: the subshells above it have ended. */
	fewestGroups: number;
}

/** Code in a word that the shell runs to make the word: `$(...)`, backticks, `(...)` and `{...}` in PowerShell. */
export interface NestedCode {
	commands: ShellCommand[];
	/** Position in `argv` of the word, or -1 for a redirection or a here-document. */
	word: number;
	/** Where the code is in the word, with what opens and closes it. */
	offset: number;
	length: number;
}

export interface ShellReading {
	commands: ShellCommand[];
	/** Whether some code was nested too deep to be read, or may not be code. */
	unread: boolean;
}

/** How deep code inside code is read, whether it is in a word (`$(...)`) or an argument (`bash -c`). */
export const MAX_NESTING = 6;

/** Leading words that start or continue a compound command and run nothing themselves. */
const COMPOUND_WORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
const POWERSHELL_COMPOUND_WORDS = new Set(["elseif", "try", "finally"].concat(Array.from(COMPOUND_WORDS)));

/** The operators that send a stream to or from a file or another stream. */
const POSIX_REDIRECTION = /<<<|<<-|<<|<&|<|>>|>\||>&|>/y;
const WINDOWS_REDIRECTION = /<|>>|>&|>/y;

const ESCAPES: Record<ShellDialect, string> = { posix: "\\", powershell: "`", cmd: "^" };

/** The devices that writes do not leave anything in. */
export const STREAM_DEVICE = /^\/dev\/(?:null|std(?:in|out|err)|tty|fd\/[^/]+)$/;

/** Every other character is part of a word in all dialects. */
const SPECIAL_CHARACTERS = new Set("\\'\"`$#;()|&<>{}[],@^ \t\r\n");

/** An escape in `$'...'`: the code of a character, or a character. */
const C_ESCAPE = /\\(?:(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3})|([\s\S]))/g;
const C_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

/** The start of a PowerShell here-string, and its end. */
const HERE_STRING_START = /@(['"])[ \t]*\r?\n/y;

/** One piece of code while it is read: the command line, or the code inside a word of another frame. */
class Frame {
	/** What ends the code; the command line ends with the source. */
	readonly closer: string;
	/** Offset of the code in the source, with what opens it. */
	readonly openedAt: number;
	readonly commands: ShellCommand[] = [];
	argv: string[] = [];
	outputs: string[] = [];
	nested: NestedCode[] | undefined;
	listed: Set<number> | undefined;
	/** A comma came before the next word. */
	inList = false;
	word = "";
	inWord = false;
	/** Whether the word has a quote or an escape. */
	quoted = false;
	/** Where the arithmetic that is read ends: `((x<<3))`, `$((1<<3))`. */
	arithmeticEnd = 0;
	/** Whether the word has an open `[` or `{`, where `<<` is a shift: `a[1<<3]=x`. */
	inBrackets = false;
	inQuotes = false;
	wordStart = 0;
	commandStart = -1;
	commandEnd = 0;
	redirection: string | undefined;
	heredocs: Array<{ delimiter: string; indented: boolean; expands: boolean }> = [];
	groups = 0;
	fewestGroups = 0;

	constructor(closer: string, openedAt: number) {
		this.closer = closer;
		this.openedAt = openedAt;
	}
}

class ShellReader {
	private readonly source: string;
	private readonly dialect: ShellDialect;
	private readonly depth: number;
	/** Whether the source is the text of a document, where only nested code is special. */
	private readonly isDocument: boolean;
	private frame = new Frame("", 0);
	/** The frames around the current one. */
	private readonly outer: Frame[] = [];
	private unread = false;
	/** The `)` of each `(` up to an offset of the source: every part is read once. */
	private readonly closers = new Map<number, number>();
	private pairedUntil = 0;
	/** Where the lines with a text start, the last one first; the second without the tabs before them. */
	private readonly lineStarts: Array<Map<string, number[]> | undefined> = [];
	/** Whether the text after a here-document without an end was searched for code. */
	private isRestRead = false;

	constructor(source: string, dialect: ShellDialect, depth: number, isDocument = false) {
		this.source = source;
		this.dialect = dialect;
		this.depth = depth;
		this.isDocument = isDocument;
		this.frame.inQuotes = isDocument;
	}

	read(): ShellReading {
		const end = this.source.length;
		for (let index = 0; index < end; ) {
			index = this.frame.inQuotes ? this.readQuoted(index) : this.readBare(index);
		}
		while (this.outer.length > 0) this.closeFrame(end, end);
		this.finishWord(end);
		this.finishCommand("");
		return { commands: this.frame.commands, unread: this.unread };
	}

	private open(offset: number): void {
		if (this.frame.inWord) return;
		this.frame.inWord = true;
		this.frame.wordStart = offset;
	}

	/** Adds quoted or escaped text to the word. */
	private quote(offset: number, text: string): void {
		this.open(offset);
		this.frame.quoted = true;
		this.frame.word += text;
	}

	private openFrame(closer: string, offset: number): void {
		this.open(offset);
		this.outer.push(this.frame);
		this.frame = new Frame(closer, offset);
	}

	/** Ends the code inside a word: its commands belong to the command around it. `end` is after what closes it. */
	private closeFrame(codeEnd: number, end: number): void {
		this.finishWord(codeEnd);
		this.finishCommand("");
		const { commands, openedAt } = this.frame;
		const depth = this.depth + this.outer.length;
		this.frame = this.outer.pop() ?? this.frame;
		if (depth > MAX_NESTING) {
			// The text is left out too: a copy at each depth would take too much time.
			this.unread = true;
			this.frame.word += "$(...)";
			return;
		}
		this.addCode(commands, this.source.slice(openedAt, end));
	}

	/** Adds code and the commands in it to the word. */
	private addCode(commands: ShellCommand[], code: string): void {
		const { frame } = this;
		if (commands.length > 0) {
			frame.nested ??= [];
			const word = frame.redirection === undefined ? frame.argv.length : -1;
			frame.nested.push({ commands, word, offset: frame.word.length, length: code.length });
		}
		frame.word += code;
	}

	/** Reads code that is a text of its own: between backticks, or a document, whose commands only carry the code in it. */
	private readText(code: string, isDocument: boolean): ShellCommand[] {
		// The code in a document is as deep as the code in a word.
		const depth = this.depth + this.outer.length + (isDocument ? 0 : 1);
		if (depth > MAX_NESTING) {
			this.unread = true;
			return [];
		}
		const reading = new ShellReader(code, this.dialect, depth, isDocument).read();
		this.unread ||= reading.unread;
		return reading.commands;
	}

	private redirect(operator: string, target: string, quoted: boolean): void {
		if (operator === "<<" || operator === "<<-") {
			this.frame.heredocs.push({ delimiter: target, indented: operator === "<<-", expands: !quoted });
		}
		const writes = operator.startsWith(">");
		const descriptor = /^\d*-?$/.test(target);
		const isNull = this.dialect === "posix" ? STREAM_DEVICE.test(target) : /^(?:\$null|nul)$/i.test(target);
		if (writes && !descriptor && !isNull) this.frame.outputs.push(target);
	}

	private finishWord(end: number): void {
		const { frame } = this;
		if (!frame.inWord) return;
		const { word, quoted, redirection } = frame;
		frame.inWord = false;
		frame.word = "";
		frame.quoted = false;
		frame.inBrackets = false;
		if (redirection !== undefined) {
			frame.redirection = undefined;
			this.redirect(redirection, word, quoted);
			return;
		}
		if (frame.argv.length === 0) {
			const compoundWords = this.dialect === "powershell" ? POWERSHELL_COMPOUND_WORDS : COMPOUND_WORDS;
			if (compoundWords.has(this.dialect === "posix" ? word : word.toLowerCase())) return;
			frame.commandStart = frame.wordStart;
		} else if (frame.inList) {
			frame.listed ??= new Set();
			frame.listed.add(frame.argv.length);
		}
		frame.inList = false;
		frame.argv.push(word);
		frame.commandEnd = end;
	}

	private finishCommand(next: string): void {
		const { frame } = this;
		const { argv, outputs, nested, listed, commands, groups, fewestGroups } = frame;
		const last = commands.at(-1);
		// `> file` alone runs no program, and empties the file.
		if (argv.length > 0 || outputs.length > 0 || nested) {
			commands.push({
				argv,
				outputs,
				source: this.source,
				start: argv.length > 0 ? frame.commandStart : frame.commandEnd,
				end: frame.commandEnd,
				next,
				nested: nested ?? [],
				...(listed ? { listed } : {}),
				groups,
				fewestGroups,
			});
			frame.fewestGroups = groups;
			frame.argv = [];
			frame.outputs = [];
			frame.nested = undefined;
			frame.listed = undefined;
		} else if (last && next !== "") last.next ||= next;
		frame.inList = false;
		frame.redirection = undefined;
	}

	/** Ends a command at an operator of one character, or of two when it is doubled. */
	private endCommand(index: number, operator: string): number {
		this.finishWord(index);
		const isDoubled = operator !== ";" && this.source[index + 1] === operator;
		this.finishCommand(isDoubled ? operator + operator : operator);
		return index + (isDoubled ? 2 : 1);
	}

	/** Where the first line from `from` on starts that is `text`. The offsets only grow, so each line is passed once. */
	private findLine(text: string, from: number, indented: boolean): number | undefined {
		const key = indented ? 1 : 0;
		let lines = this.lineStarts[key];
		if (!lines) {
			lines = this.lineStarts[key] = new Map();
			let start = this.source.length + 1;
			for (const line of this.source.split("\n").reverse()) {
				start -= line.length + 1;
				const content = line.replace(indented ? /^\t+|\r$/g : /\r$/, "");
				const starts = lines.get(content);
				if (starts) starts.push(start);
				else lines.set(content, [start]);
			}
		}
		const starts = lines.get(text) ?? [];
		while (starts.length > 0 && starts[starts.length - 1] < from) starts.pop();
		return starts.at(-1);
	}

	/**
	 * Skips the bodies of the heredocs opened on the line that ended at `lineEnd`, but for the code in them. One
	 * without its end line may be a shift (`a[1 << 3]=x`), so what follows is read as commands too.
	 */
	private skipHeredocs(lineEnd: number): number {
		const { source, frame } = this;
		let position = lineEnd;
		for (const { delimiter, indented, expands } of frame.heredocs.splice(0)) {
			const bodyStart = position + 1;
			const bodyEnd = this.findLine(delimiter, bodyStart, indented);
			if (bodyEnd !== undefined) {
				const newline = source.indexOf("\n", bodyEnd);
				position = newline === -1 ? source.length : newline;
			}
			const command = frame.commands.at(-1);
			if (!command || !expands || (bodyEnd === undefined && this.isRestRead)) continue;
			this.isRestRead ||= bodyEnd === undefined;
			const body = source.slice(bodyStart, bodyEnd);
			if (!/\$\(|`/.test(body)) continue;
			// Its code is read twice, so what it does cannot be counted.
			this.unread ||= bodyEnd === undefined;
			for (const document of this.readText(body, true)) {
				for (const code of document.nested) command.nested.push({ ...code, word: -1 });
			}
		}
		return position + 1;
	}

	/**
	 * Notes the arithmetic that starts at the `(` at `index`. As in Bash, `((` whose inner `)` has no other after
	 * it opens subshells. So does one with a parenthesis that may be quoted: that writes files where arithmetic compares.
	 */
	private noteArithmetic(index: number): void {
		const { source } = this;
		if (this.dialect !== "posix" || source[index + 1] !== "(") return;
		if (index >= this.pairedUntil) {
			const open: Array<{ at: number; doubts: number }> = [];
			let end = index;
			let quote = "";
			/** How many characters so far may change what is quoted. */
			let doubts = 0;
			do {
				const char = source[end];
				if (char === "\\" || char === "`") {
					doubts++;
					if (char === "\\") end++;
				} else if (char === quote) quote = "";
				else if (quote) {
					if ("(){".includes(char)) doubts++;
				} else if (char === "'" || char === '"') quote = char;
				else if (char === "(") open.push({ at: end, doubts });
				else if (char === ")") {
					const start = open.pop();
					if (start?.doubts === doubts) this.closers.set(start.at, end);
				}
				end++;
			} while (open.length > 0 && end < source.length);
			this.pairedUntil = end;
		}
		const end = this.closers.get(index + 1);
		if (end !== undefined && source[end + 1] === ")")
			this.frame.arithmeticEnd = Math.max(this.frame.arithmeticEnd, end);
	}

	/** Enters the code that `$(` or a backtick starts at `index`, or returns undefined when none does. */
	private readCode(index: number): number | undefined {
		const { source, dialect } = this;
		if (dialect === "cmd") return undefined;
		if (source[index] === "$" && source[index + 1] === "(") {
			this.openFrame(")", index);
			this.noteArithmetic(index + 1);
			return index + 2;
		}
		if (dialect !== "posix" || source[index] !== "`") return undefined;
		let end = index + 1;
		while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
		const { inQuotes } = this.frame;
		this.open(index);
		const code = source.slice(index + 1, end).replace(inQuotes ? /\\([\\$`"])/g : /\\([\\$`])/g, "$1");
		this.addCode(this.readText(code, false), source.slice(index, end + 1));
		return end + 1;
	}

	/** Reads one character between double quotes, or of a document. */
	private readQuoted(index: number): number {
		const { source, dialect, frame } = this;
		const char = source[index];
		const next = source[index + 1];
		if (char === '"' && !(this.isDocument && this.outer.length === 0)) {
			if (dialect === "powershell" && next === '"') {
				frame.word += '"';
				return index + 2;
			}
			frame.inQuotes = false;
			return index + 1;
		}
		if (dialect === "posix" && char === "\\") {
			if (next === "\n") return index + 2;
			if (next !== undefined && '$`"\\'.includes(next)) {
				frame.word += next;
				return index + 2;
			}
		}
		if (dialect === "powershell" && char === "`" && next !== undefined) {
			frame.word += next;
			return index + 2;
		}
		const code = this.readCode(index);
		if (code !== undefined) return code;
		this.open(index);
		frame.word += char;
		return index + 1;
	}

	private readBare(index: number): number {
		const { source, dialect, frame } = this;
		const char = source[index];
		if (SPECIAL_CHARACTERS.has(char)) {
			const next = this.readEscape(index) ?? this.readOperator(index) ?? this.readNestedPowerShell(index);
			if (next !== undefined) return next;
			if (char === '"') {
				this.quote(index, "");
				frame.inQuotes = true;
				return index + 1;
			}
			if (char === "'" && dialect !== "cmd") return this.readSingleQuotes(index);
			if (char === "$" && source[index + 1] === "'" && dialect === "posix") return this.readEscapedQuotes(index);
			if (char === "#" && !frame.inWord && dialect !== "cmd") {
				const newline = source.indexOf("\n", index);
				return newline === -1 ? source.length : newline;
			}
			const code = this.readCode(index);
			if (code !== undefined) return code;
		}
		this.open(index);
		frame.word += char;
		return index + 1;
	}

	private readEscape(index: number): number | undefined {
		const { source } = this;
		if (source[index] !== ESCAPES[this.dialect]) return undefined;
		if (source[index + 1] === "\n") return index + 2;
		if (this.dialect !== "posix" && source.startsWith("\r\n", index + 1)) return index + 3;
		this.quote(index, source[index + 1] ?? "");
		return index + 2;
	}

	/** Reads text between single quotes, where PowerShell writes a quote as two. */
	private readSingleQuotes(index: number): number {
		const { source } = this;
		for (let start = index + 1; ; ) {
			const close = source.indexOf("'", start);
			const end = close === -1 ? source.length : close;
			this.quote(index, source.slice(start, end));
			if (this.dialect !== "powershell" || source[end + 1] !== "'") return end + 1;
			this.quote(index, "'");
			start = end + 2;
		}
	}

	/** Reads `$'...'`, where a backslash escapes as in C: `$'don\'t'`. */
	private readEscapedQuotes(index: number): number {
		const { source } = this;
		let end = index + 2;
		while (end < source.length && source[end] !== "'") end += source[end] === "\\" ? 2 : 1;
		const text = source.slice(index + 2, end).replace(C_ESCAPE, (_escape, code?: string, char?: string) => {
			if (char !== undefined) return C_ESCAPES[char] ?? char;
			const value =
				code && /^[xuU]/.test(code) ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code ?? "", 8);
			return value <= 0x10ffff ? String.fromCodePoint(value) : "";
		});
		this.quote(index, text);
		return end + 1;
	}

	/** Reads white space, a separator, a grouping or a redirection. */
	private readOperator(index: number): number | undefined {
		const { source, dialect, frame } = this;
		const char = source[index];
		switch (char) {
			case " ":
			case "\t":
			case "\r":
				this.finishWord(index);
				return index + 1;
			case "\n":
				this.finishWord(index);
				this.finishCommand("\n");
				return frame.heredocs.length > 0 ? this.skipHeredocs(index) : index + 1;
			case ",":
				if (dialect === "posix") return undefined;
				this.finishWord(index);
				frame.inList = true;
				return index + 1;
			case ";":
				if (dialect !== "cmd") return this.endCommand(index, char);
				this.finishWord(index);
				return index + 1;
			case "|":
				return this.endCommand(index, char);
			case "&":
				if (dialect === "posix" && source[index + 1] === ">") {
					this.finishWord(index);
					frame.redirection = ">";
					return index + (source[index + 2] === ">" ? 3 : 2);
				}
				// `& program` calls the program.
				if (dialect === "powershell" && !frame.inWord && frame.argv.length === 0 && source[index + 1] !== "&") {
					return index + 1;
				}
				return this.endCommand(index, char);
			case "<":
			case ">":
				return dialect === "powershell" && source.startsWith("<#", index) ? undefined : this.readRedirection(index);
			case "[":
			case "]":
			case "{":
			case "}":
				frame.inBrackets = char === "[" || char === "{";
				if (dialect !== "powershell" || char === "[" || char === "]") return undefined;
				return char === "{" ? this.openGroup(index) : this.closeGroup(index);
			case "(":
				this.noteArithmetic(index);
				return this.openGroup(index);
			case ")":
				return this.closeGroup(index);
			default:
				return undefined;
		}
	}

	private readRedirection(index: number): number | undefined {
		const { source, frame } = this;
		// A comparison or a shift.
		if (index < frame.arithmeticEnd) return undefined;
		if (frame.inBrackets && this.dialect === "posix" && source.startsWith("<<", index)) {
			this.open(index);
			frame.word += "<<";
			return index + 2;
		}
		const operator = this.dialect === "posix" ? POSIX_REDIRECTION : WINDOWS_REDIRECTION;
		// `2>`: the stream, not a word.
		if (frame.inWord && !frame.quoted && /^(?:\d+|\*)$/.test(frame.word)) {
			frame.inWord = false;
			frame.word = "";
		} else this.finishWord(index);
		operator.lastIndex = index;
		frame.redirection = operator.exec(source)?.[0] ?? source[index];
		return index + frame.redirection.length;
	}

	private openGroup(index: number): number {
		const { frame } = this;
		if (this.dialect === "powershell" && (frame.inWord || frame.argv.length > 0)) {
			// An expression or a script block among the words of a command.
			this.openFrame(this.source[index] === "(" ? ")" : "}", index);
			return index + 1;
		}
		this.finishWord(index);
		this.finishCommand("");
		frame.groups++;
		return index + 1;
	}

	private closeGroup(index: number): number {
		const { frame } = this;
		if (frame.groups === 0 && frame.closer === this.source[index]) {
			this.closeFrame(index, index + 1);
			return index + 1;
		}
		this.finishWord(index);
		this.finishCommand("");
		frame.groups = Math.max(0, frame.groups - 1);
		frame.fewestGroups = Math.min(frame.fewestGroups, frame.groups);
		return index + 1;
	}

	/** Reads what only PowerShell has: `@(...)`, `@{...}`, `${name}`, here-strings and `<# comments #>`. */
	private readNestedPowerShell(index: number): number | undefined {
		if (this.dialect !== "powershell") return undefined;
		const { source, frame } = this;
		const char = source[index];
		const next = source[index + 1];
		if (char === "<" && next === "#") {
			const end = source.indexOf("#>", index + 2);
			return end === -1 ? source.length : end + 2;
		}
		if (char === "@" && (next === "(" || next === "{")) {
			this.openFrame(next === "(" ? ")" : "}", index);
			return index + 2;
		}
		if (char === "$" && next === "{") {
			const end = source.indexOf("}", index);
			const stop = end === -1 ? source.length : end + 1;
			this.open(index);
			frame.word += source.slice(index, stop);
			return stop;
		}
		HERE_STRING_START.lastIndex = index;
		const start = char === "@" && !frame.inWord ? HERE_STRING_START.exec(source) : null;
		if (!start) return undefined;
		const close = source.indexOf(`\n${start[1]}@`, HERE_STRING_START.lastIndex - 1);
		const body = source.slice(HERE_STRING_START.lastIndex, close === -1 ? source.length : close);
		const [document] = start[1] === '"' && body.includes("$(") ? this.readText(body, true) : [];
		this.quote(index, document?.argv[0] ?? body);
		for (const code of document?.nested ?? []) {
			frame.nested ??= [];
			frame.nested.push({ ...code, word: frame.argv.length });
		}
		return close === -1 ? source.length : close + 3;
	}
}

/** The commands of `source` as the shell of `dialect` reads them. `depth` is how deep in other code it is. */
export function parseShell(source: string, dialect: ShellDialect = "posix", depth = 0): ShellReading {
	return new ShellReader(source, dialect, depth).read();
}

/** Program name of a word: the last path segment without a script or executable extension. */
export function programName(word: string): string {
	const base = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
	return base.includes(".") ? base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "") : base;
}

/** Wrappers that run the next program unchanged. */
const WRAPPERS = new Set("env time command nohup sudo exec npx pnpx bunx cross-env corepack".split(" "));

/** The options of a wrapper that are known. Any other may take the next word, or change the directory. */
interface WrapperOptions {
	/** Those that leave the program and its directory alone, and those that also take the next word. */
	plain: RegExp;
	valued: RegExp;
	/** Those that name the directory of the program, attached or in the next word: `sudo -D dir`, `env -C dir`. */
	directory?: RegExp;
}

const WRAPPER_OPTIONS: Record<string, WrapperOptions> = {
	sudo: {
		plain: /^(?:-[AbEHknPS]+|-[AbEHknPS]*[CgpTu].+|--(?:user|group|prompt|preserve-env)=.*|--(?:non-interactive|preserve-env|set-home|stdin)?)$/s,
		valued: /^(?:-[AbEHknPS]*[CgpTu]|--(?:user|group|prompt))$/,
		directory: /^(?:-[AbEHknPS]*D|--chdir(?:=|$))(.*)$/s,
	},
	env: {
		plain: /^(?:-i?|-u.+|--(?:unset=.*|ignore-environment)?)$/s,
		valued: /^(?:-u|--unset)$/,
		directory: /^(?:-i?C|--chdir(?:=|$))(.*)$/s,
	},
};
const OTHER_OPTIONS: WrapperOptions = { plain: /^--?$/, valued: /^$/ };

/** The most unknown options with a word after them that are read, so that the time does not grow with their square. */
const MAX_UNKNOWN_OPTIONS = 8;

export interface ProgramPlaces {
	/** Positions of the word that may be the program. The first is its place when no unknown option takes a value. */
	starts: number[];
	/** The directories that wrappers change to before the program runs, each from the one before it. */
	directories: string[];
	/** Whether a wrapper has an unknown option, which may change the directory. */
	hasUnknownOption: boolean;
	/** Whether there are too many unknown options, so the program may be at none of `starts`. */
	isUnread: boolean;
}

/** Where the program that runs is in `argv`: after wrappers, their options, and environment or variable assignments. */
export function programPlaces(argv: readonly string[]): ProgramPlaces {
	const starts = new Set<number>();
	/** Positions after the value that an unknown option may take. */
	const waiting: number[] = [];
	const directories: string[] = [];
	let hasUnknownOption = false;
	let isUnread = false;
	const skipOptions = (start: number, { plain, valued, directory } = OTHER_OPTIONS): number => {
		let index = start;
		/** The last one that the options name. */
		let named: string | undefined;
		while (argv[index]?.startsWith("-")) {
			const option = argv[index++];
			const change = directory?.exec(option);
			if (change) named = change[1] || (option.endsWith("=") ? "" : (argv[index++] ?? ""));
			else if (valued.test(option)) index++;
			else if (!plain.test(option)) {
				hasUnknownOption = true;
				const mayTakeValue = index < argv.length && !argv[index].startsWith("-");
				if (!mayTakeValue) continue;
				if (waiting.length < MAX_UNKNOWN_OPTIONS) waiting.push(index + 1);
				else isUnread = true;
			}
		}
		if (named !== undefined) directories.push(named);
		return index;
	};
	const skipWrappers = (start: number): number => {
		for (let index = start; ; ) {
			const [first = "", second] = [argv[index], argv[index + 1]];
			const name = programName(first);
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) index++;
			// PowerShell: `$null = New-Item x`.
			else if (second === "=" && first.startsWith("$")) index += 2;
			else if (WRAPPERS.has(name)) index = skipOptions(index + 1, WRAPPER_OPTIONS[name]);
			else if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && (second === "exec" || (second === "dlx" && name !== "npm")))
				index = skipOptions(index + 2);
			else return Math.min(index, argv.length);
		}
	};
	starts.add(skipWrappers(0));
	for (const position of waiting) starts.add(skipWrappers(skipOptions(position)));
	return { starts: Array.from(starts), directories, hasUnknownOption, isUnread };
}

/** The words from the program that runs, where {@link programPlaces} first finds it. */
export function stripWrappers(argv: readonly string[]): readonly string[] {
	return argv.slice(programPlaces(argv).starts[0]);
}

/** Code that a command gets as an argument and runs, and the dialect that reads it. */
export interface ShellCode {
	source: string;
	dialect: ShellDialect;
	/** Whether it runs in the shell of the command, so a `cd` in it stays in force. */
	inPlace: boolean;
}

/** Options of a shell that take the next word. */
const SHELL_VALUE_OPTIONS = /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/;
/** Options of `powershell` that take the next word. */
const POWERSHELL_VALUE_OPTIONS =
	/^[-/](?:ex[a-z]*|ep|v[a-z]*|w[a-z]*|in[a-z]*|if|o[a-z]*|psc[a-z]*|config[a-z]*|cus[a-z]*|settings[a-z]*)$/i;

/** The code of `sh -c`: the first word that is not an option, when an option has a `c`. */
function shellScript(args: readonly string[]): string | undefined {
	let isCode = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) isCode = true;
		if (SHELL_VALUE_OPTIONS.test(arg)) index++;
		else if (!/^[-+]./.test(arg)) return isCode ? arg : undefined;
	}
	return undefined;
}

/** The code of `powershell -Command`, `unread` for an encoded command or the input, or undefined for a script file. */
function powershellScript(name: string, args: readonly string[]): string | "unread" | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index].toLowerCase();
		if (/^[-/](?:e|ec|en[a-z]*)$/.test(arg)) return "unread";
		const isCommand = /^[-/]c(?:o|om|omm|omma|omman|ommand)?$/.test(arg);
		if (isCommand || !/^[-/]/.test(arg)) {
			// Without an option, `powershell` runs its words and `pwsh` a file.
			if (!isCommand && name === "pwsh") return undefined;
			const code = args.slice(isCommand ? index + 1 : index).join(" ");
			return code === "-" ? "unread" : code;
		}
		if (/^[-/]f(?:i|il|ile)?$/.test(arg)) return undefined;
		if (POWERSHELL_VALUE_OPTIONS.test(arg)) index++;
	}
	return undefined;
}

/** The code that `words`, a command without wrappers, runs, or `unread` when it cannot be read. */
export function shellCode(words: readonly string[], dialect: ShellDialect): ShellCode | "unread" | undefined {
	const name = words.length > 0 ? programName(words[0]).toLowerCase() : "";
	const args = words.slice(1);
	switch (name) {
		case "sh":
		case "bash":
		case "zsh":
		case "dash":
		case "ksh":
		case "ash":
		case "fish": {
			const source = shellScript(args);
			return source === undefined ? undefined : { source, dialect: "posix", inPlace: false };
		}
		case "powershell":
		case "pwsh": {
			const source = powershellScript(name, args);
			if (source === undefined || source === "unread") return source;
			return { source, dialect: "powershell", inPlace: false };
		}
		case "cmd": {
			// Git Bash needs `//c`, or it reads `/c` as a drive.
			const start = args.findIndex((arg) => /^\/\/?[ck]$/i.test(arg));
			if (start === -1) return undefined;
			return { source: args.slice(start + 1).join(" "), dialect: "cmd", inPlace: false };
		}
		case "eval":
			return { source: args.slice(args[0] === "--" ? 1 : 0).join(" "), dialect, inPlace: true };
		case "iex":
		case "invoke-expression": {
			const start = /^-c[a-z]*$/i.test(args[0] ?? "") ? 1 : 0;
			// Without an argument, it runs what the pipeline sends.
			if (args.length === start) return "unread";
			return { source: args.slice(start).join(" "), dialect: "powershell", inPlace: true };
		}
		default:
			return undefined;
	}
}
