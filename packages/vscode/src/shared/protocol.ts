export type WebviewToHost =
	| { kind: "ready" } // document loaded
	| { kind: "rpc"; command: { id?: string; type: string; [key: string]: unknown } }
	| { kind: "ui_response"; id: string; confirmed?: boolean; cancelled?: boolean }
	| { kind: "restart" }
	| { kind: "open_settings" };

export type RelayStatus =
	| { state: "idle" }
	| { state: "starting" }
	| { state: "ready"; cwd: string }
	| { state: "failed"; reason: "no_folder" | "not_found" | "incompatible" | "spawn_error"; detail: string }
	| { state: "exited"; code: number | null; signal: string | null; stderrTail: string[] };

export type HostToWebview =
	| { kind: "status"; status: RelayStatus }
	| { kind: "rpc"; message: unknown } // one parsed stdout record
	| { kind: "notice"; text: string }; // one-line host notice

export const VIEW_ID = "relay.chat";

/** Allowlisted RPC command types and the fields kept for each: "string" may be empty, "nonempty" may not. */
export const COMMAND_SHAPES = {
	prompt: { message: "string" },
	steer: { message: "string" },
	abort: {},
	new_session: {},
	get_state: {},
	get_messages: {},
	get_available_models: {},
	set_model: { provider: "nonempty", modelId: "nonempty" },
	get_available_thinking_levels: {},
	set_thinking_level: { level: "nonempty" },
	list_sessions: {},
	switch_session: { sessionPath: "nonempty" },
} as const;

export type AllowedCommandType = keyof typeof COMMAND_SHAPES;

export const REJECTED_FIELDS = ["images", "parentSession"] as const;
