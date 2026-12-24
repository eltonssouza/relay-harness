/**
 * Agent definitions in the Claude Code format: a Markdown file whose frontmatter names the agent,
 * describes when to use it, and lists its `tools` and `model`; the body is its system prompt.
 *
 *   ---
 *   name: go-expert
 *   description: Go specialist. Use for Go code.
 *   tools: Read, Grep, Glob, Bash, Edit
 *   model: sonnet
 *   ---
 *   You are a Go specialist...
 *
 * Tool names map to Relay's tools. A definition naming an unknown tool is rejected when it loads,
 * with the reason. A Claude Code tool that Relay does not have yet is accepted: the agent runs
 * without it and is told so.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITY_TIERS, type CapabilityTier } from "../../core/model-tiers.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { singleLineText } from "../../utils/untrusted-text.ts";

/** Claude Code tools that Relay does not have yet. */
const UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set(["WebFetch", "WebSearch", "AskUserQuestion"]);

/**
 * Claude Code tool names and Relay's own, in lower case, mapped to Relay tools, or to the name of an
 * unavailable tool. `agent` delegates further.
 */
const TOOL_NAMES: ReadonlyMap<string, string> = new Map([
	["read", "read"],
	["grep", "grep"],
	["glob", "find"],
	["find", "find"],
	["ls", "ls"],
	["bash", "bash"],
	["edit", "edit"],
	["write", "write"],
	["skill", "skill"],
	["agent", "agent"],
	["task", "agent"],
	...[...UNAVAILABLE_TOOLS].map((name): [string, string] => [name.toLowerCase(), name]),
]);

/** Tools of a definition that lists none: Claude Code gives such an agent every tool. */
export const DEFAULT_SUBAGENT_TOOLS: readonly string[] = [
	"read",
	"grep",
	"find",
	"ls",
	"bash",
	"edit",
	"write",
	"skill",
];

/** Claude Code's model aliases, as capability tiers. */
const MODEL_TIERS: ReadonlyMap<string, CapabilityTier> = new Map([
	["haiku", "fast"],
	["sonnet", "balanced"],
	["opus", "strong"],
]);

/** Fields that reject a definition when written another way, such as `disallowed-tools`: ignoring one would lift a limit. */
const EXACT_FIELDS: readonly string[] = ["tools", "disallowedTools", "omitClaudeMd"];

const AGENT_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** A list of agents with more characters, heading included, gets shorter descriptions. */
const MAX_LISTING_CHARS = 11_000;

/** Which model a definition asks for. */
export type ModelChoice = { kind: "inherit" } | { kind: "tier"; tier: CapabilityTier } | { kind: "model"; ref: string };

export interface AgentDefinition {
	name: string;
	description: string;
	/** Relay tool names, without the denied and the unavailable ones. */
	tools: string[];
	/** Tools the definition names that Relay does not have yet, in Claude Code's spelling. */
	unavailableTools: string[];
	/** The only agents this one may start, from `Agent(a, b)`. Without it, every agent. */
	allowedAgents?: string[];
	/** Leave out the project's context files, from `omitClaudeMd`. */
	omitContextFiles: boolean;
	model: ModelChoice;
	/** The system prompt, with `<PKG>` and `<ROOT>` still in place. */
	prompt: string;
	filePath: string;
	/** Root of the package the definition came from, which `<PKG>` names. */
	packageRoot?: string;
	/** Root of the collection the package belongs to, which `<ROOT>` names. */
	collectionRoot?: string;
}

export interface RejectedDefinition {
	filePath: string;
	/** Set when the name is valid. A later definition with this name does not load in its place. */
	name?: string;
	reason: string;
}

export interface AgentCatalog {
	agents: AgentDefinition[];
	rejected: RejectedDefinition[];
}

/**
 * The entries of `tools` or `disallowedTools`, split at commas outside parentheses. A YAML list is joined
 * first, because a flow list splits `Agent(a, b)`. Undefined without a value. The reason for another type, also
 * of an item: joining would lose a null and can throw for a map.
 */
function toolList(field: string, value: unknown): string[] | string | undefined {
	if (value === undefined || value === null) return undefined;
	const list = Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(",") : value;
	if (typeof list !== "string") return `\`${field}\` must be a list of names or a comma-separated string`;
	return (list.match(/(?:[^,(]|\([^)]*\)?)+/g) ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "");
}

function modelChoice(value: unknown): ModelChoice | string {
	if (value === undefined || value === null || value === "" || value === "inherit") return { kind: "inherit" };
	if (typeof value !== "string") return "`model` must be a string";
	const alias = MODEL_TIERS.get(value.toLowerCase());
	if (alias) return { kind: "tier", tier: alias };
	if ((CAPABILITY_TIERS as readonly string[]).includes(value)) return { kind: "tier", tier: value as CapabilityTier };
	return { kind: "model", ref: value };
}

/** Parse one definition file. Returns the reason when it cannot run in Relay. */
export function parseAgentDefinition(
	content: string,
	filePath: string,
	roots: Pick<DefinitionSource, "packageRoot" | "collectionRoot"> = {},
): AgentDefinition | RejectedDefinition {
	const { frontmatter, body } = parseFrontmatter(content);
	const { name, description } = frontmatter;
	if (typeof name !== "string" || !AGENT_NAME.test(name)) {
		return { filePath, reason: "`name` must be lowercase letters, digits and dashes" };
	}
	const reject = (reason: string): RejectedDefinition => ({ filePath, name, reason });
	if (typeof description !== "string" || description.trim() === "") return reject("`description` is missing");
	for (const key of Object.keys(frontmatter)) {
		const plain = key.toLowerCase().replace(/[-_\s]/g, "");
		const field = EXACT_FIELDS.find((exact) => exact.toLowerCase() === plain);
		if (field && field !== key) return reject(`\`${key}\` must be written \`${field}\``);
	}
	const listed = toolList("tools", frontmatter.tools);
	if (typeof listed === "string") return reject(listed);
	const denied = toolList("disallowedTools", frontmatter.disallowedTools);
	if (typeof denied === "string") return reject(denied);
	const tools = new Set<string>();
	const allowedAgents = new Set<string>();
	for (const entry of listed ?? DEFAULT_SUBAGENT_TOOLS) {
		if (/^(?:agent|task)\(/i.test(entry)) {
			const names = entry
				.slice(entry.indexOf("(") + 1, -1)
				.split(",")
				.map((agent) => agent.trim());
			if (!entry.endsWith(")") || !names.every((agent) => AGENT_NAME.test(agent))) {
				return reject("`Agent(...)` must name agents, as in `Agent(a, b)`");
			}
			for (const agent of names) allowedAgents.add(agent);
			tools.add("agent");
			continue;
		}
		const tool = TOOL_NAMES.get(entry.toLowerCase());
		if (!tool) return reject(`tool \`${entry}\` is not available in Relay`);
		tools.add(tool);
	}
	for (const entry of denied ?? []) {
		const tool = TOOL_NAMES.get(entry.toLowerCase());
		// Ignoring an unknown name, such as a typo, would leave the agent with the tool its author denied.
		if (!tool) return reject(`\`disallowedTools\`: tool \`${entry}\` is not available in Relay`);
		tools.delete(tool);
	}
	const omitContextFiles = frontmatter.omitClaudeMd ?? false;
	if (typeof omitContextFiles !== "boolean") return reject("`omitClaudeMd` must be true or false");
	const model = modelChoice(frontmatter.model);
	if (typeof model === "string") return reject(model);
	return {
		name,
		description: description.trim(),
		tools: [...tools].filter((tool) => !UNAVAILABLE_TOOLS.has(tool)),
		unavailableTools: [...tools].filter((tool) => UNAVAILABLE_TOOLS.has(tool)),
		...(allowedAgents.size > 0 ? { allowedAgents: [...allowedAgents] } : {}),
		omitContextFiles,
		model,
		prompt: body.trim(),
		filePath,
		...(roots.packageRoot ? { packageRoot: roots.packageRoot } : {}),
		...(roots.collectionRoot ? { collectionRoot: roots.collectionRoot } : {}),
	};
}

/** A directory of `*.md` definitions, and the roots `<PKG>` and `<ROOT>` name for them. */
export interface DefinitionSource {
	directory: string;
	packageRoot?: string;
	collectionRoot?: string;
	/** Why nothing loads from here, for a catalog's file that cannot be used: `directory` is then its path. */
	unreadable?: string;
}

/** Whether a value read from JSON is an object, not a list or null. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first line of the error: after it, YAML messages show the source. */
function readFailure(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return `cannot be read: ${message.split(/:?\n/, 1)[0]}`;
}

/**
 * Load the definitions of every source. A name in an earlier source replaces the same name in a later one,
 * also when the earlier definition is rejected: another one must not run in its place unnoticed.
 */
export function loadAgentCatalog(sources: readonly DefinitionSource[]): AgentCatalog {
	const agents: AgentDefinition[] = [];
	const names = new Set<string>();
	const rejected: RejectedDefinition[] = [];
	for (const source of sources) {
		if (source.unreadable !== undefined) {
			rejected.push({ filePath: source.directory, reason: source.unreadable });
			continue;
		}
		if (!existsSync(source.directory)) continue;
		let files: string[];
		try {
			files = readdirSync(source.directory).sort();
		} catch (error) {
			// A source that is not a folder, or cannot be listed, must not hide the other agents.
			rejected.push({ filePath: source.directory, reason: readFailure(error) });
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".md")) continue;
			const filePath = join(source.directory, file);
			let parsed: AgentDefinition | RejectedDefinition;
			try {
				parsed = parseAgentDefinition(readFileSync(filePath, "utf8"), filePath, source);
			} catch (error) {
				// A file that cannot be read or parsed must not hide the other agents.
				parsed = { filePath, reason: readFailure(error) };
			}
			if ("reason" in parsed) rejected.push(parsed);
			else if (!names.has(parsed.name)) agents.push(parsed);
			if (parsed.name) names.add(parsed.name);
		}
	}
	return { agents: agents.sort((a, b) => a.name.localeCompare(b.name)), rejected };
}

/**
 * The system prompt with the placeholders of an installed package replaced: `<PKG>` is the
 * package's folder and `<ROOT>` the collection's, as general-agents uses them. A definition that
 * did not come from a package keeps them as written.
 */
export function agentPrompt(definition: AgentDefinition): string {
	let prompt = definition.prompt;
	if (definition.packageRoot) prompt = prompt.replaceAll("<PKG>", definition.packageRoot);
	if (definition.collectionRoot) prompt = prompt.replaceAll("<ROOT>", definition.collectionRoot);
	return prompt;
}

/** `text` with at most `max` characters, the ellipsis included. Never ends in half a surrogate pair. */
function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const start = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "");
	return `${start.trimEnd()}…`;
}

/**
 * The agents a session can start, for its prompt: one line for each, with its description. When the list is
 * too long, every description is cut to the largest length that fits, or left out. Names are never cut.
 */
export function agentListing(agents: readonly AgentDefinition[]): string {
	if (agents.length === 0) return "";
	const entries = agents.map(({ name, description }) => ({
		name,
		// Text from a file: it must stay on its line and must not close a section of the prompt.
		text: singleLineText(description).replace(/\s+/g, " ").trim().replaceAll("</", "<\\/"),
	}));
	const render = (max: number): string =>
		[
			"Available agents:",
			...entries.map(({ name, text }) => (max < 2 || !text ? `- ${name}` : `- ${name}: ${truncate(text, max)}`)),
		].join("\n");
	const whole = render(Number.POSITIVE_INFINITY);
	if (whole.length <= MAX_LISTING_CHARS) return whole;
	// A higher limit never gives a shorter list, so a binary search finds the largest one that fits.
	let fits = 1;
	let tooLong = MAX_LISTING_CHARS;
	while (tooLong - fits > 1) {
		const middle = Math.floor((fits + tooLong) / 2);
		if (render(middle).length <= MAX_LISTING_CHARS) fits = middle;
		else tooLong = middle;
	}
	return render(fits);
}
