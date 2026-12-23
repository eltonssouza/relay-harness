/**
 * The `skill` tool as an extension. The CLI loads it as a built-in extension; another extension that
 * registers a tool named `skill` replaces it.
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { skillTool } from "./tool.ts";

export default function skillsExtension(relay: ExtensionAPI): void {
	relay.registerTool(skillTool());
}
