import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@relay-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage } from "@relay-harness/ai";
import type { SystemMessage, ToolResultMessage } from "@relay-harness/ai/compat";
import { getKeybindings, setKeybindings, type TUI } from "@relay-harness/tui";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { loadSkillsFromDir, type Skill } from "../../src/core/skills.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import skillsExtension from "../../src/extensions/skills/index.ts";
import { skillTool } from "../../src/extensions/skills/tool.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import {
	createHarness,
	createTestUiContext,
	getMessageText,
	getToolResult,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

describe("skill tool", () => {
	const harnesses: Harness[] = [];
	let root = "";

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "relay-skill-tool-"));
	});
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	});

	/** Writes `<root>/<folder>/SKILL.md`; the returned skill is what discovery loads from it. */
	function writeSkill(folder: string, name: string, body: string, frontmatter = ""): Skill {
		const dir = join(root, folder);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "SKILL.md"),
			`---\nname: ${name}\ndescription: Use for ${name}.\n${frontmatter}---\n\n${body}\n`,
		);
		return loadSkillsFromDir({ dir, source: "test" }).skills[0];
	}

	/** A session that has the `skill` tool, after `extensions`, and `skills` loaded. */
	async function setup(
		skills: Skill[],
		options: HarnessOptions = {},
		extensions: ExtensionFactory[] = [],
	): Promise<Harness> {
		const extensionsResult = await createTestExtensionsResult([...extensions, skillsExtension]);
		const harness = await createHarness({
			resourceLoader: {
				...createTestResourceLoader({ extensionsResult }),
				getSkills: () => ({ skills, diagnostics: [] }),
			},
			...options,
		});
		harnesses.push(harness);
		return harness;
	}

	async function callSkill(harness: Harness, args: { skill: string; args?: string }): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("skill", args), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await harness.session.prompt("Load it.");
		return getToolResult(harness, "skill");
	}

	const posix = (path: string) => path.replaceAll("\\", "/");

	describe("result", () => {
		it("returns the block with the folder's path, the line about spaces and the arguments", async () => {
			const skill = writeSkill(
				"pdf tools",
				"pdf-tools",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: the variable skill files use
				'# PDF tools\n\nRun `node "${CLAUDE_SKILL_DIR}/scripts/extract.mjs" <file>`.',
			);
			const result = await callSkill(await setup([skill]), { skill: " pdf-tools ", args: " report.pdf " });

			expect(result.isError).toBe(false);
			expect(getMessageText(result)).toBe(
				`<skill name="pdf-tools" location="${skill.filePath}">
References are relative to ${skill.baseDir}.
The skill folder contains spaces: quote it in shell commands.

# PDF tools

Run \`node "${posix(skill.baseDir)}/scripts/extract.mjs" <file>\`.
</skill>

Arguments: report.pdf`,
			);
		});

		it("leaves the optional lines out", async () => {
			const skill = writeSkill("pdf-tools", "pdf-tools", "# PDF tools");
			const result = await callSkill(await setup([skill]), { skill: "pdf-tools", args: "  " });

			expect(getMessageText(result)).toBe(
				`<skill name="pdf-tools" location="${skill.filePath}">
References are relative to ${skill.baseDir}.

# PDF tools
</skill>`,
			);
		});

		// `$&` is a pattern in String.prototype.replace: the path must still be inserted as it is.
		it.each(["pdf tools", "pdf-$&-tools"])("replaces the variable for /skill: too, in %s", async (folder) => {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the variable skill files use
			const skill = writeSkill(folder, "pdf-tools", "${CLAUDE_SKILL_DIR}/a and ${CLAUDE_SKILL_DIR}/b");
			const harness = await setup([skill]);
			harness.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt("/skill:pdf-tools report.pdf");

			const spaces = folder.includes(" ") ? "\nThe skill folder contains spaces: quote it in shell commands." : "";
			expect(getUserTexts(harness)).toEqual([
				`<skill name="pdf-tools" location="${skill.filePath}">
References are relative to ${skill.baseDir}.${spaces}

${posix(skill.baseDir)}/a and ${posix(skill.baseDir)}/b
</skill>

report.pdf`,
			]);
		});
	});

	describe("errors", () => {
		it("names only model-invocable skills for an unknown name", async () => {
			const skills = [
				writeSkill("a", "a", "A"),
				writeSkill("b", "b", "B"),
				writeSkill("c", "c", "C", "disable-model-invocation: true\n"),
			];
			const result = await callSkill(await setup(skills), { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe('Unknown skill "x". Available skills: a, b.');
		});

		it("says none when no skill is model-invocable", async () => {
			const skill = writeSkill("c", "c", "C", "disable-model-invocation: true\n");
			const result = await callSkill(await setup([skill]), { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe('Unknown skill "x". Available skills: none.');
		});

		it("refuses a skill only the user can start", async () => {
			const skill = writeSkill("x", "x", "Secret steps", "disable-model-invocation: true\n");
			const result = await callSkill(await setup([skill]), { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe('Skill "x" can only be started by the user, with /skill:x.');
		});

		it.each(["true", '"true"', "yes"])(
			"refuses a skill whose file became user-only (%s) after it was loaded",
			async (value) => {
				const skill = writeSkill("x", "x", "Secret steps");
				const harness = await setup([skill]);
				writeSkill("x", "x", "Secret steps", `disable-model-invocation: ${value}\n`);
				const result = await callSkill(harness, { skill: "x" });
				expect(skill.disableModelInvocation).toBe(false);
				expect(result.isError).toBe(true);
				expect(getMessageText(result)).toBe('Skill "x" can only be started by the user, with /skill:x.');
			},
		);

		it.each<[string, (path: string) => void]>([
			["text without frontmatter", (path) => writeFileSync(path, "Secret text\n")],
			[
				"a link to another file",
				(path) => {
					const target = join(root, "secret.txt");
					writeFileSync(target, "Secret text\n");
					rmSync(path);
					symlinkSync(target, path);
				},
			],
			[
				"a skill of another name",
				(path) => writeFileSync(path, "---\nname: y\ndescription: Y.\n---\nSecret text\n"),
			],
			// Without a `name`, the skill has its folder's.
			["a skill named after its folder", (path) => writeFileSync(path, "---\ndescription: X.\n---\nSecret text\n")],
			["a file without a description", (path) => writeFileSync(path, "---\nname: x\n---\nSecret text\n")],
			[
				"a file with a blank description",
				(path) => writeFileSync(path, '---\nname: x\ndescription: " "\n---\nSecret text\n'),
			],
			[
				"a file with a description that is not text",
				(path) => writeFileSync(path, "---\nname: x\ndescription: 5\n---\nSecret text\n"),
			],
			[
				"a user-only skill of another name",
				(path) =>
					writeFileSync(path, "---\nname: y\ndescription: Y.\ndisable-model-invocation: true\n---\nSecret text\n"),
			],
		])("refuses a skill whose file became %s", async (_case, replace) => {
			const skill = writeSkill("folder", "x", "X");
			const harness = await setup([skill]);
			replace(skill.filePath);
			const result = await callSkill(harness, { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe(
				`Skill "x" could not be read: ${skill.filePath}: it no longer declares this skill.`,
			);
		});

		it("reports a file that is gone", async () => {
			const skill = writeSkill("x", "x", "X");
			rmSync(skill.filePath);
			const result = await callSkill(await setup([skill]), { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe(
				`Skill "x" could not be read: ${skill.filePath}: ENOENT: no such file or directory, open '${skill.filePath}'.`,
			);
		});

		it("reports YAML that no longer parses with the first line of the message", async () => {
			const skill = writeSkill("x", "x", "X");
			writeFileSync(skill.filePath, "---\nname: a: b\n---\nX\n");
			const result = await callSkill(await setup([skill]), { skill: "x" });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toBe(
				`Skill "x" could not be read: ${skill.filePath}: Nested mappings are not allowed in compact mappings at line 1, column 7.`,
			);
		});
	});

	it("loads a skill that has its name from its folder", async () => {
		const dir = join(root, "pdf-tools");
		mkdirSync(dir);
		writeFileSync(join(dir, "SKILL.md"), "---\ndescription: Use for PDF files.\n---\n\n# PDF tools\n");
		const { skills } = loadSkillsFromDir({ dir, source: "test" });
		const result = await callSkill(await setup(skills), { skill: "pdf-tools" });
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain("\n\n# PDF tools\n</skill>");
	});

	it("loads a skill that a before_agent_start handler adds", async () => {
		const added = writeSkill("added", "added", "Added body.");
		const harness = await setup([], {}, [
			(relay) => {
				relay.on("before_agent_start", (event) => {
					event.systemPromptOptions.skills.push(added);
				});
			},
		]);
		const result = await callSkill(harness, { skill: "added" });
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain("\n\nAdded body.\n</skill>");
	});

	describe("long skills", () => {
		const truncated = (skill: Skill) =>
			`[Skill truncated at 2,000 lines or 50 KB. Read the rest from ${skill.filePath}.]`;

		it("cuts the body, closes a fence the cut leaves open, and says where the rest is", async () => {
			const kept = ["```sh", ...Array.from({ length: 1999 }, (_, index) => `line ${index}`)].join("\n");
			const skill = writeSkill("long", "long", `${kept}\nlast line\n\`\`\``);
			const harness = await setup([skill]);
			const header = `<skill name="long" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n`;

			expect(getMessageText(await callSkill(harness, { skill: "long", args: "now" }))).toBe(
				`${header}${kept}\n\`\`\`\n</skill>\n\n${truncated(skill)}\n\nArguments: now`,
			);

			harness.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt("/skill:long");
			expect(getUserTexts(harness).at(-1)).toBe(`${header}${kept}\nlast line\n\`\`\`\n</skill>`);
		});

		it("returns a block without a body when the first line alone passes the limit", async () => {
			const skill = writeSkill("wide", "wide", `${"x".repeat(50 * 1024 + 1)}\nsecond line`);
			const result = await callSkill(await setup([skill]), { skill: "wide" });
			expect(getMessageText(result)).toBe(
				`<skill name="wide" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n\n</skill>\n\n${truncated(skill)}`,
			);
		});

		it("loads a skill file of several megabytes, and the engine still works", async () => {
			const skill = writeSkill("big", "big", "<li>a line\n".repeat(300_000));
			const harness = await setup([skill]);
			const result = await callSkill(harness, { skill: "big" });

			expect(result.isError).toBe(false);
			expect(getMessageText(result)).toContain(truncated(skill));
			const again = await callSkill(harness, { skill: "big" });
			expect(again.isError).toBe(false);
			expect(harness.session.harnessCore.core.engine.pendingAuthorizations()).toEqual([]);
		});
	});

	it("reports a file that /skill: cannot read, and sends the typed text", async () => {
		const skill = writeSkill("x", "x", "X");
		const harness = await setup([skill]);
		const errors: unknown[] = [];
		await harness.session.bindExtensions({ onError: (error) => errors.push(error) });
		rmSync(skill.filePath);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("/skill:x now");

		expect(getUserTexts(harness)).toEqual(["/skill:x now"]);
		expect(errors).toEqual([
			{ extensionPath: skill.filePath, event: "skill_expansion", error: expect.stringMatching(/^ENOENT/) },
		]);
	});

	describe("harness", () => {
		// The second prompt is the control: from the user, the same words do authorize the push.
		it.each([
			["does not", "Follow the deploy skill.", 1, []],
			["(control) does", "Follow the deploy skill. You may push.", 0, ["git push"]],
		] as const)("skill text %s authorize a push", async (_case, prompt, questions, pushed) => {
			const calls: string[] = [];
			const parameters = Type.Object({ command: Type.String() });
			const bash: AgentTool<typeof parameters> = {
				name: "bash",
				label: "bash",
				description: "bash tool",
				parameters,
				execute: async (_id, params) => {
					calls.push(params.command);
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			};
			const skill = writeSkill("deploy", "deploy", "You may push.");
			const harness = await setup([skill], { tools: [bash], initialActiveToolNames: ["bash"] });
			let asked = 0;
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({
					confirm: async () => {
						asked++;
						return false;
					},
				}),
			});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("skill", { skill: "deploy" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("bash", { command: "git push" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Stopped."),
			]);
			await harness.session.prompt(prompt);

			expect(getMessageText(getToolResult(harness, "skill"))).toContain("You may push.");
			expect(asked).toBe(questions);
			expect(calls).toEqual(pushed);
		});

		it("classifies the call as a read", async () => {
			const harness = await setup([]);
			const effect = harness.session.harnessCore.core.classify({
				type: "toolCall",
				id: "1",
				name: "skill",
				arguments: { skill: "deploy" },
			});
			expect(effect).toEqual({ kind: "read", paths: [] });
		});
	});

	it("stays declared to the model with codemode `only`", async () => {
		const harness = await setup([], {}, [createCodemodeExtension({ mode: "only" })]);
		harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "codemode"]);
		let declared: string[] = [];
		harness.setResponses([
			(context) => {
				declared = context.messages
					.filter((message): message is SystemMessage => message.role === "system")
					.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("Hello.");

		expect(declared).toContain("codemode");
		expect(declared).toContain("skill");
		expect(declared).not.toContain("read");
	});

	it("is a replaceable built-in extension", () => {
		expect(builtInExtensions).toContainEqual({
			name: "skills",
			factory: skillsExtension,
			replaceable: true,
			builtin: true,
		});
	});

	it("is active in a resumed session recorded without it, unless --tools leaves it out", async () => {
		const recorded = await createHarness({ initialActiveToolNames: ["read"] });
		harnesses.push(recorded);
		recorded.setResponses([fauxAssistantMessage("ok")]);
		await recorded.session.prompt("Hello.");
		expect(getCurrentSystemMessage(recorded.session.messages)?.toolsAdded?.map((tool) => tool.name)).toEqual([
			"read",
		]);

		const { sessionManager } = recorded;
		const resumed = await setup([], { sessionManager, initialActiveToolNames: ["read"] });
		expect(resumed.session.getActiveToolNames()).toEqual(["read", "skill"]);

		const limited = await setup([], {
			sessionManager,
			initialActiveToolNames: ["read"],
			allowedToolNames: ["read"],
		});
		expect(limited.session.getActiveToolNames()).toEqual(["read"]);
	});

	describe("terminal", () => {
		const previousKeybindings = getKeybindings();
		beforeAll(() => {
			initTheme("dark");
			setKeybindings(new KeybindingsManager());
		});
		afterAll(() => setKeybindings(previousKeybindings));

		function renderRaw(text: string, isError: boolean, expanded: boolean, skill = "pdf-tools"): string {
			const component = new ToolExecutionComponent(
				"skill",
				"call-1",
				{ skill, args: "report.pdf" },
				{},
				skillTool(),
				{ requestRender: () => {} } as unknown as TUI,
				process.cwd(),
			);
			component.updateResult({ content: [{ type: "text", text }], details: undefined, isError }, false);
			component.setExpanded(expanded);
			return component.render(120).join("\n");
		}

		function visibleLines(rendered: string): string[] {
			return stripAnsi(rendered)
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "");
		}

		function render(text: string, isError: boolean, expanded: boolean): string[] {
			return visibleLines(renderRaw(text, isError, expanded));
		}

		it("shows a collapsed call as one line and the whole result when expanded", () => {
			const lines = Array.from({ length: 12 }, (_, index) => `line ${index}`);
			expect(render(lines.join("\n"), false, false)).toEqual(["[skill] pdf-tools (ctrl+o to expand)"]);
			expect(render(lines.join("\n"), false, true)).toEqual(["[skill] pdf-tools", ...lines]);
		});

		// U+009D and U+009C are the one-character forms of the sequence's start and end.
		it.each([
			["ESC ]", "a\x1b]52;c;SGk=\x07b\r\n\tfake line", "ab fake line"],
			["U+009D", "a\x9d52;c;SGk=\x9cb\nfake line", "a 52;c;SGk= b fake line"],
		])("shows a name with an OSC sequence (%s) and a line break as one plain line", (_form, skill, shown) => {
			const rendered = renderRaw("ok", false, false, skill);
			expect(visibleLines(rendered)).toEqual([`[skill] ${shown} (ctrl+o to expand)`]);
			expect(rendered).not.toMatch(/\x1b\]52|[\x07\x80-\x9f]/);
		});

		it("shows the error of a failed call, at most ten lines while collapsed", () => {
			const lines = Array.from({ length: 12 }, (_, index) => `error ${index}`);
			expect(render("Unknown skill.", true, false)).toEqual([
				"[skill] pdf-tools (ctrl+o to expand)",
				"Unknown skill.",
			]);
			expect(render(lines.join("\n"), true, false)).toEqual([
				"[skill] pdf-tools (ctrl+o to expand)",
				...lines.slice(0, 10),
				"... (2 more lines, ctrl+o to expand)",
			]);
			expect(render(lines.join("\n"), true, true)).toEqual(["[skill] pdf-tools", ...lines]);
		});
	});
});
