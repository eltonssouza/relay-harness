/**
 * The `skill` tool: load a skill's instructions by name. The parameters are Claude Code's (`skill`,
 * `args`), and the result is the block `/skill:name` produces, read from disk at call time.
 *
 * The skills come from the options the session's prompt was built from, so the tool loads what the
 * prompt lists. The result is a tool result: the harness takes no constraint or approval from it.
 */

import { readFile } from "node:fs/promises";
import { Text } from "@relay-harness/tui";
import { Type } from "typebox";
import { defineTool } from "../../core/extensions/types.ts";
import { declaredSkillName, renderSkillBlock, type SkillFrontmatter } from "../../core/skills.ts";
import { formatSkillLabel, readRenderers } from "../../core/tools/renderers/read.ts";
import { truncateHead } from "../../core/tools/truncate.ts";
import { keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

const SkillParams = Type.Object({
	skill: Type.String({ description: "Name of the skill, as listed in the prompt." }),
	args: Type.Optional(Type.String({ description: "Text to add after the instructions, such as a file name." })),
});

function textResult(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError };
}

export function skillTool() {
	return defineTool<typeof SkillParams, undefined>({
		name: "skill",
		label: "Skill",
		description:
			"Load a skill's instructions by name. Use it when a task matches a skill's description, before starting the work.",
		parameters: SkillParams,
		exposure: "model-only",
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const name = params.skill.trim();
			const skills = ctx.getSystemPromptOptions().skills ?? [];
			const skill = skills.find((candidate) => candidate.name === name);
			if (!skill) {
				const available = skills.filter((candidate) => !candidate.disableModelInvocation);
				const names = available.map((candidate) => candidate.name).join(", ") || "none";
				return textResult(`Unknown skill "${name}". Available skills: ${names}.`, true);
			}
			const userOnly = textResult(`Skill "${name}" can only be started by the user, with /skill:${name}.`, true);
			if (skill.disableModelInvocation) return userOnly;

			const unreadable = (reason: string) =>
				textResult(`Skill "${name}" could not be read: ${skill.filePath}: ${reason}.`, true);

			let body: string;
			try {
				const { frontmatter, body: instructions } = parseFrontmatter<SkillFrontmatter>(
					await readFile(skill.filePath, "utf-8"),
				);
				// After the skill was loaded, the file may have been replaced, or have become user-only.
				const { description } = frontmatter;
				const described = typeof description === "string" && description.trim() !== "";
				if (!described || declaredSkillName(skill.filePath, frontmatter) !== name) {
					return unreadable("it no longer declares this skill");
				}
				if (frontmatter["disable-model-invocation"] === true) return userOnly;
				body = instructions.trim();
			} catch (error) {
				// A YAML message goes on with the source after its first line, which ends with a colon.
				const message = error instanceof Error ? error.message : String(error);
				return unreadable(message.split("\n", 1)[0].replace(/:$/, ""));
			}

			const { content, truncated } = truncateHead(body);
			const parts = [renderSkillBlock(skill, content)];
			if (truncated) {
				parts.push(`[Skill truncated at 2,000 lines or 50 KB. Read the rest from ${skill.filePath}.]`);
			}
			const args = params.args?.trim();
			if (args) parts.push(`Arguments: ${args}`);
			return textResult(parts.join("\n\n"));
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			// The arguments are not validated yet, and partial while they stream.
			const label = formatSkillLabel(String(args?.skill ?? "").trim(), theme);
			const hint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
			text.setText(context.expanded ? label : label + hint);
			return text;
		},
		// Like `read`: nothing while collapsed, except the first ten lines of an error.
		renderResult: readRenderers.renderResult,
	});
}
