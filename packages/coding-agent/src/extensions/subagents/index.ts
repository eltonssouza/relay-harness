/**
 * Subagents: the `agent` tool, which runs agent definitions in the Claude Code format in this
 * process. Definitions load from the project (`.relay/agents`, trusted projects only), from
 * `<agent-dir>/agents`, and from installed catalogs such as general-agents; an earlier source
 * replaces a definition of the same name in a later one. The tool is declared to the model only in
 * sessions that have at least one definition, and the prompt then lists the agents. `/agents` lists
 * them for the developer.
 */

import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionToolContext } from "../../core/extensions/types.ts";
import { singleLineText } from "../../utils/untrusted-text.ts";
import { installedCatalogSources } from "./catalogs.ts";
import { type AgentCatalog, agentListing, type DefinitionSource, loadAgentCatalog } from "./definitions.ts";
import { findRouterData, routeAgentTool } from "./route.ts";
import { agentTool, Limiter, type SubagentLimits, subagentLimits } from "./tool.ts";

/** Directories that hold agent definitions, in precedence order, and the catalog files that cannot be read. */
export function definitionSources(ctx: Pick<ExtensionToolContext, "cwd" | "isProjectTrusted">): DefinitionSource[] {
	const agentDir = getAgentDir();
	const installed = installedCatalogSources(agentDir);
	return [
		...(ctx.isProjectTrusted() ? [{ directory: join(ctx.cwd, CONFIG_DIR_NAME, "agents") }] : []),
		{ directory: join(agentDir, "agents") },
		...installed,
		...findRouterData(installed).unreadable,
	];
}

/** The catalog for `/agents` and `relay agents list`: one line per entry, whatever its file contains. */
export function describeCatalog(catalog: AgentCatalog): string[] {
	if (catalog.agents.length === 0 && catalog.rejected.length === 0) {
		return ["No agent definitions. Install general-agents with `relay agents install`."];
	}
	const model = (agent: AgentCatalog["agents"][number]) =>
		agent.model.kind === "inherit"
			? "session model"
			: agent.model.kind === "tier"
				? agent.model.tier
				: agent.model.ref;
	const tools = (agent: AgentCatalog["agents"][number]) =>
		[
			agent.tools.join(", ") || "no tools",
			...(agent.unavailableTools.length > 0 ? [`not available: ${agent.unavailableTools.join(", ")}`] : []),
		].join("; ");
	return [
		...catalog.agents.map((agent) => `${agent.name} (${model(agent)}; ${tools(agent)})`),
		...catalog.rejected.map((rejected) => `not loaded: ${rejected.filePath}: ${rejected.reason}`),
	].map(singleLineText);
}

export default function subagentsExtension(relay: ExtensionAPI): void {
	const limits = (): SubagentLimits => subagentLimits(relay.getSettings().subagents);
	const router = () => findRouterData(installedCatalogSources(getAgentDir())).data;
	relay.registerTool(
		agentTool({
			depth: 1,
			get limits() {
				return limits();
			},
			catalog: (ctx): AgentCatalog => loadAgentCatalog(definitionSources(ctx)),
			settings: () => relay.getSettings(),
			limiter: new Limiter(() => limits().maxConcurrency),
			router,
		}),
	);
	relay.registerTool(routeAgentTool(router));
	relay.registerCommand("agents", {
		description: "List the agents the agent tool can delegate to",
		handler: async (_args, ctx) => {
			ctx.ui.notify(describeCatalog(loadAgentCatalog(definitionSources(ctx))).join("\n"), "info");
		},
	});
	relay.on("session_start", (_event, ctx) => {
		const { agents, rejected } = loadAgentCatalog(definitionSources(ctx));
		if (rejected.length > 0) {
			// A catalog's file, such as marketplace.json, is not a definition.
			const kind = rejected.every(({ filePath }) => filePath.endsWith(".md")) ? "agent definition" : "agent file";
			const count = rejected.length === 1 ? `1 ${kind} was` : `${rejected.length} ${kind}s were`;
			ctx.ui.notify(`${count} not loaded. /agents shows why.`, "warning");
		}
		const active = relay.getActiveTools();
		const added = [
			...(!active.includes("agent") && agents.length > 0 ? ["agent"] : []),
			...(!active.includes("route_agent") && router() ? ["route_agent"] : []),
		];
		if (added.length > 0) relay.setActiveTools([...active, ...added]);
	});
	// Read again for every prompt, as the tool does for every call. Relay sends the section only when it changed.
	relay.on("before_agent_start", (event, ctx) => {
		const { sections, selectedTools } = event.systemPromptOptions;
		const listing = selectedTools.includes("agent")
			? agentListing(loadAgentCatalog(definitionSources(ctx)).agents)
			: "";
		if (listing) sections.agents = listing;
		else delete sections.agents;
	});
}
