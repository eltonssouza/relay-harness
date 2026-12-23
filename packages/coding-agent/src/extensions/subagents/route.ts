/**
 * The `route_agent` tool: general-agents' deterministic router (`scripts/route.py`) running in
 * the Rust harness core, so an orchestrator routes without Python. It reads the routing catalog
 * and Portuguese alias table that the installed package ships (`scripts/catalog.json`,
 * `scripts/vocab_pt.json`) and answers what `route.py --json` prints.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callHarnessWasm } from "@relay-harness/agent-core/harness-wasm";
import { Type } from "typebox";
import { defineTool } from "../../core/extensions/types.ts";
import { type DefinitionSource, isJsonObject } from "./definitions.ts";

export interface RouterData {
	/** The package that ships the router data. */
	packageRoot: string;
	agents: unknown[];
	vocabulary: { words: Array<[string, unknown]>; phrases: Array<[string, unknown]> };
}

/** The agents of `catalog.json`; throws when the router could not use them. */
function readAgents(file: string): unknown[] {
	const catalog: unknown = JSON.parse(readFileSync(file, "utf8"));
	const agents = isJsonObject(catalog) ? catalog.agents : undefined;
	const usable = (agent: unknown) =>
		isJsonObject(agent) && ["name", "description", "domain"].every((field) => typeof agent[field] === "string");
	if (!Array.isArray(agents) || !agents.every(usable)) {
		throw new Error("`agents` must be a list of objects with `name`, `description` and `domain`");
	}
	return agents;
}

/** The alias tables of `vocab_pt.json`; throws when one is not an object. */
function readVocabulary(file: string): RouterData["vocabulary"] {
	const vocabulary: unknown = JSON.parse(readFileSync(file, "utf8"));
	const { words = {}, phrases = {} } = isJsonObject(vocabulary) ? vocabulary : { words: null };
	if (!isJsonObject(words) || !isJsonObject(phrases)) throw new Error("`words` and `phrases` must be objects");
	// Object.entries keeps the file's order, which decides between overlapping phrases. The router skips an
	// alias that is not text.
	return { words: Object.entries(words), phrases: Object.entries(phrases) };
}

/** The router data of the first package whose data is valid, and an unreadable source per invalid file. */
export function findRouterData(sources: readonly DefinitionSource[]): {
	data: RouterData | undefined;
	unreadable: DefinitionSource[];
} {
	let data: RouterData | undefined;
	const unreadable: DefinitionSource[] = [];
	const read = <T>(file: string, parse: (file: string) => T): T | undefined => {
		try {
			return parse(file);
		} catch (error) {
			unreadable.push({ directory: file, unreadable: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
	};
	for (const { packageRoot } of sources) {
		if (!packageRoot) continue;
		const catalog = join(packageRoot, "scripts", "catalog.json");
		const vocab = join(packageRoot, "scripts", "vocab_pt.json");
		if (!existsSync(catalog) || !existsSync(vocab)) continue;
		const agents = read(catalog, readAgents);
		const vocabulary = read(vocab, readVocabulary);
		if (agents && vocabulary) data ??= { packageRoot, agents, vocabulary };
	}
	return { data, unreadable };
}

const RouteParams = Type.Object({
	request: Type.String({ description: "The request or subtask to route" }),
	top: Type.Optional(Type.Integer({ minimum: 1, description: "Most candidates to return (default 5)" })),
	domain: Type.Optional(Type.String({ description: "Keep agents whose catalog domain starts with this, such as 05" })),
});

/** Rank the catalog's agents for a request, as `route.py --json` does. */
export function routeRequest(data: RouterData, request: string, top = 5, domain?: string): unknown {
	return callHarnessWasm({
		method: "routeAgents",
		agents: data.agents,
		vocabulary: data.vocabulary,
		query: request,
		top,
		...(domain ? { domain } : {}),
	});
}

/** The `route_agent` tool over the router data `data` returns when it runs. */
export function routeAgentTool(data: () => RouterData | undefined) {
	return defineTool<typeof RouteParams, undefined>({
		name: "route_agent",
		label: "Route agent",
		description:
			"Rank the installed specialist agents for a request, deterministically: the same answer as general-agents' `scripts/route.py --json`, without Python. `clear_specialist: false` means no agent covers the request; an `exclusion_alert` term appears in a clause where the agent says it does not cover it. Confirm a candidate before delegating to it with the agent tool.",
		parameters: RouteParams,
		defaultActive: false,
		async execute(_toolCallId, params) {
			const router = data();
			if (!router) {
				return {
					content: [
						{
							type: "text",
							text: "No installed catalog ships routing data. Install general-agents with `relay agents install`.",
						},
					],
					details: undefined,
					isError: true,
				};
			}
			const result = routeRequest(router, params.request, params.top, params.domain);
			return { content: [{ type: "text", text: JSON.stringify(result, null, 1) }], details: undefined };
		},
	});
}
