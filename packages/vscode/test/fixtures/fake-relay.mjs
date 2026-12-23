// Scripted stand-in for `relay --mode rpc`: node fake-relay.mjs <mode> --mode rpc
// Response data copied from FIXTURES in packages/desktop/test/app.test.ts.
import { StringDecoder } from "node:string_decoder";

const mode = process.argv[2];
const now = new Date().toISOString();

const DATA = {
	get_state: {
		model: { provider: "anthropic", id: "claude-sonnet-5-5" },
		thinkingLevel: "medium",
		isStreaming: false,
		sessionFile: "/sessions/one.jsonl",
		sessionName: "Fix the parser",
	},
	list_sessions: {
		sessions: [
			{
				path: "/sessions/one.jsonl",
				id: "1",
				name: "Fix the parser",
				firstMessage: "The parser crashes",
				messageCount: 3,
				modified: now,
			},
			{
				path: "/sessions/two.jsonl",
				id: "2",
				firstMessage: "Port alignment to Rust",
				messageCount: 10,
				modified: now,
			},
		],
	},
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
	set_thinking_level: undefined,
	abort: undefined,
};

const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
let answeredGetState = false;
let waitingForConfirm = false;

function respond(command) {
	const { id, type } = command;
	if (mode === "old" && (type !== "get_state" || answeredGetState)) {
		send({ id, type: "response", command: type, success: false, error: `Unknown command: ${type}` });
		return false;
	}
	if (!Object.hasOwn(DATA, type)) {
		send({ id, type: "response", command: type, success: false, error: `Unknown command: ${type}` });
		return false;
	}
	answeredGetState ||= type === "get_state";
	send({ id, type: "response", command: type, success: true, data: DATA[type] });
	return true;
}

function handle(command) {
	if (mode === "silent") return;
	if (command.type === "extension_ui_response") {
		if (waitingForConfirm && command.id === "fake-confirm-1") {
			waitingForConfirm = false;
			send({ type: "agent_end" });
		}
		return;
	}
	if (!respond(command) || command.type !== "prompt") return;
	if (mode === "crash") {
		process.stderr.write("fake-relay: crash\n");
		process.exitCode = 3;
		process.stdin.destroy();
		return;
	}
	send({ type: "agent_start" });
	if (mode === "confirm") {
		waitingForConfirm = true;
		send({
			type: "extension_ui_request",
			id: "fake-confirm-1",
			method: "confirm",
			title: "Allow bash operation?",
			message: "run a command\n\nls",
		});
		return;
	}
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Done." } });
	send({ type: "agent_end" });
}

if (mode === "exit-at-start") {
	process.stderr.write("fake-relay: exiting at start\n");
	process.exitCode = 4;
} else if (mode === "half-record") {
	// The first half of a record that holds conversation text, then an exit without a newline.
	process.stdout.write('{"type":"message_update","delta":"SECRET-CONVERSATION-TEXT');
} else {
	if (mode === "garbage") process.stdout.write("this is not JSON\n");
	// The test kills this mode; the timer only bounds an orphan if a test run is interrupted.
	if (mode === "ignore-stdin-end") setTimeout(() => process.exit(9), 60_000);

	const decoder = new StringDecoder("utf8");
	let buffer = "";
	process.stdin.on("data", (chunk) => {
		buffer += decoder.write(chunk);
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			handle(JSON.parse(buffer.slice(0, newline)));
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
		}
	});
}
