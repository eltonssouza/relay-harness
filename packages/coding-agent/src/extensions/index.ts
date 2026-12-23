import type { InlineExtension } from "../core/extensions/types.ts";
import browserExtension from "./browser/index.ts";
import codemodeExtension from "./codemode/index.ts";
import engineeringExtension from "./engineering/index.ts";
import goalExtension from "./goal/index.ts";
import mcpExtension from "./mcp/index.ts";
import nativeMcpExtension from "./native-mcp/index.ts";
import nativeMemoryExtension from "./native-memory/index.ts";
import ollamaExtension from "./ollama/index.ts";
import projectMemoryExtension from "./project-memory/index.ts";
import skillsExtension from "./skills/index.ts";
import subagentsExtension from "./subagents/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "engineering", factory: engineeringExtension, builtin: true },
	{ name: "browser", factory: browserExtension, builtin: true },
	{ name: "native-mcp", factory: nativeMcpExtension, builtin: true },
	{ name: "ollama", factory: ollamaExtension, builtin: true },
	{ name: "project-memory", factory: projectMemoryExtension, builtin: true },
	{ name: "goal", factory: goalExtension, builtin: true },
	{ name: "subagents", factory: subagentsExtension, builtin: true },
	// Opt-in (--native-memory or RELAY_NATIVE_MEMORY=1): persistent memories, knowledge graph and user model.
	{ name: "native-memory", factory: nativeMemoryExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, `skill`, or `/mcp` (such as a
	// third-party MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	{ name: "skills", factory: skillsExtension, replaceable: true, builtin: true },
];
