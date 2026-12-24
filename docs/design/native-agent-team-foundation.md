# Native agent team: foundation

- Status: Approved, 2026-12-23
- Date: 2026-12-22, updated 2026-12-23

Paths are relative to `packages/coding-agent/` unless they start with `packages/`, `crates/` or a root file name. Line numbers refer to commit `6198b45`; when a line has moved, find the symbol the text names.

## Overview

Relay is a coding agent with a terminal interface, an RPC mode and an SDK. It will ship a team of agents and skills written in the Claude Code format ("Definition" in Terms). This document covers what the runtime needs before that content can work: a `skill` tool, the definition fields the team uses, project instructions and skills inside subagents, and a list of agents the model can see. It adds no agent or skill content. The 16 agents and 19 skills in `resources/` stay as they are; `/agent` loads one of those agents as a role for the current session, and the `agent` tool does not start them yet.

| Phase | Delivers |
|---|---|
| 1 | The runtime changes of this document, in four slices |
| 2 | `web_fetch`, and `web_search` when a provider for it exists |
| 3 | The team's content: 25 agents and 29 skills, which include the names of today's 16 and 19. The `agent` tool starts shipped agents |
| 4 | The orchestrator (an agent that plans and delegates; its definition comes in phase 3) as a main agent chosen by configuration, and a measurement of tokens, time and success rate |
| 5 | The question view of the VS Code extension, and the `ask_user` tool |

Phase 0 (delivery of the VS Code extension) and phases 6 and 7 (background processes, plan approval) do not affect this design.

### Decisions of the project maintainer, 2026-12-22 and 2026-12-23

| Decision | Reason |
|---|---|
| The Rust port stops: no new Rust work, and no CI gate removed. Replaced on 2026-12-23: the port and its CI gates are removed, and the harness runs only in TypeScript | TypeScript already implements the harness rules, and the rest of the port has no user |
| Existing defects are fixed first, in their own pull request | They exist with or without the team |
| Shipped agents become a source in phase 3 | The current ones contain unfilled fields such as `{{CODE_DIFF}}` |
| `ask_user` comes in phase 5 | The VS Code extension cannot show such a question yet |
| One format for the agent list, with descriptions that shrink | Names alone would leave the model to choose by name, and one rule covers every source |
| `Agent(a, b)` is enforced when the tool runs and in the list, with no further rules | Rules across levels matter only with `subagents.maxDepth` above its default of 3 |
| An unknown name in `disallowedTools` rejects the definition | A typo would otherwise leave the agent with the tool |
| The default of `subagents.maxTokens` becomes 800,000 in slice 3; phase 4 sets the final value | The context added here would otherwise cut the work a subagent can do by 35% to 53% ("Size" in section 3) |
| The agent list goes in the session's prompt, not in the description of the `agent` tool | In codemode `only`, a long description can make the tool disappear from the request |
| A project whose only resource is `.relay/agents` also requires project trust (the defect branch adds this), and a rejected definition keeps its name | Otherwise a definition from an unknown repository or another folder could silently replace the one the user expects |

## Terms

| Term | Meaning |
|---|---|
| Definition | A Markdown file that describes an agent: YAML fields, then the system prompt. Format, folders and precedence are in `docs/subagents.md` |
| Main session, subagent | The session the user talks to, and a separate session started by the `agent` tool |
| Extension | A module that registers tools, commands and event handlers in Relay. The VS Code extension is a different product and is always called that |
| Harness | The code that enforces the user's constraints, asks for authorization and checks evidence before a completion report (`packages/agent/src/harness`). Its rules run in TypeScript; the Rust engine was removed on 2026-12-23 |
| Context files | `AGENTS.md`, `CLAUDE.md` and similar files that Relay adds to the prompt |
| Model-invocable skill | A skill without `disable-model-invocation: true` |
| Codemode | An optional tool that lets the model call other tools from a script. In mode `on` tools are also declared to the model; in mode `only` most are reachable only from scripts |
| Catalog | A collection of definitions installed with `relay agents install`, such as general-agents, which has 74 agents |
| Defect branch | `fix/skill-and-subagent-defects`, a separate pull request that merges before this work starts. "Prerequisite" in the implementation plan lists what this design uses from it |
| Project trust | The user's decision to load what a project folder brings: settings, extensions, skills and agents. Without it these do not load; context files do (`docs/security.md:34-57`) |
| Run, prompt section | A run is one prompt and what the model does until it finishes. The event `before_agent_start` comes before a run, and `session_start` when a session opens or reloads. A section is a named part of the system prompt, which Relay can send again alone |
| `route_agent` | A tool that ranks agents for a task. It exists when an installed catalog ships routing data, as general-agents does, and covers only that catalog |

## Problem

Relay runs subagents, but a team written for Claude Code does not run on it:

1. **Skills do not reach subagents.** A definition that lists `Skill` is rejected, because any tool outside a fixed table is (`src/extensions/subagents/definitions.ts:23-34,107`). The subagent's resource loader also returns no skills (`src/extensions/subagents/tool.ts:104`). In the main session the model opens `SKILL.md` with `read`, which leaves `${CLAUDE_SKILL_DIR}` as written: three of the 29 planned skills run scripts through it, and the orchestrator of phase 4, which lists `Skill`, runs as the main session.
2. **Subagents do not know the project's rules.** The same loader returns no context files (`tool.ts:107`). A subagent that edits code never sees `AGENTS.md`.
3. **Denied tools are granted.** `disallowedTools` is not read (`definitions.ts:94-121`). A definition with `disallowedTools: Write, Edit` and no `tools` still gets `write` and `edit` from the default set: `read`, `grep`, `find`, `ls`, `bash`, `edit` and `write` (`definitions.ts:37,115`).
4. **`Agent(a, b)` breaks.** A string list is split on every comma (`definitions.ts:74`), giving `Agent(a` and `b)`, both unknown.
5. **The model is not told which agents exist.** The tool description lists none (`tool.ts:301-302`). Names appear only in the error for an unknown type (`tool.ts:309-315`) and in the answers of `route_agent`.

Example: a session delegates "add a retry to the uploader" to an implementer. The implementer cannot load its TDD skill, does not know that the repository restricts `any`, and reports success. The main session finds the violation later or not at all.

## Goals and non-goals

### Goals

- The main session, and a subagent whose definition allows `Skill`, load any model-invocable skill with the same tool, which replaces `${CLAUDE_SKILL_DIR}`.
- A subagent receives the main session's context files unless its definition sets `omitClaudeMd: true`.
- A tool removed by `disallowedTools` is neither declared to the subagent nor callable by it. Denying `Write` and `Edit` does not remove `bash`, which can also write.
- The model sees every agent's name. When the list would pass 11,000 characters, the longest descriptions are cut to one common length.
- No file under `crates/` changes.

### Non-goals

- The final token budget of a subagent: phase 4, after a measurement. Slice 3 only raises the default, to keep about today's reach.
- Shipped agents as a source of the `agent` tool, and how a read-only reviewer receives a diff and the output of checks it cannot run: phase 3.
- `web_fetch` and `web_search`: phase 2. `ask_user`: phase 5; until then agents return open questions in their report.
- Limits for `/agent`, the command that gives the current session a role: it uses only the body of a definition (`src/extensions/engineering/index.ts:33-41`), so `tools` and `disallowedTools` apply only to the `agent` tool. Phase 4 covers the main session.
- Other defects of today's subagents and dialogs, which the defect branch fixes: one invalid file hides every agent, nested calls ignore project trust, a project whose only resource is `.relay/agents` is trusted without asking, waiting subagents can block each other, and dialogs get lost.
- New RPC methods, or changes to the VS Code extension or the desktop app.
- Claude Code features the team does not use: `permissionMode`, `hooks`, `mcpServers`, `skills`, and patterns such as `Bash(git *)`.

**Success measure.** Test R1 passes: with the scripted model used in tests (the faux provider), a subagent whose definition lists only `Read, Grep, Glob, Skill` receives `AGENTS.md`, loads a skill, and has no `write`, `edit` or `bash`. This proves the runtime, not how well a real model uses it; phase 4 measures that.

## Proposed design

```text
main session -> agent(subagent_type, prompt) -> definition -> subagent session

definition: project, then user, then installed catalogs (sources unchanged)
subagent:
  prompt: definition, missing-tools line, "Working directory: <cwd>", agent list,
          then the project_context, skills and cwd sections
  tools:  listed (or default) - disallowed - unavailable
```

### 1. `skill` tool

A new built-in extension, `skills`, registers one tool. It takes `{ skill: string, args?: string }`, as in Claude Code, finds the loaded skill whose name equals the trimmed `skill`, and returns the block that `/skill:` produces, read from disk at call time. A file that no longer declares that skill gives an error instead; `/skill:` does not check this. Full example, with every optional line present:

```text
<skill name="pdf-tools" location="C:\Users\Ana Silva\.relay\agent\skills\pdf-tools\SKILL.md">
References are relative to C:\Users\Ana Silva\.relay\agent\skills\pdf-tools.
The skill folder contains spaces: quote it in shell commands.

# PDF tools

Run `node "C:/Users/Ana Silva/.relay/agent/skills/pdf-tools/scripts/extract.mjs" <file>`.
</skill>

[Skill truncated at 2,000 lines or 50 KB. Read the rest from C:\Users\Ana Silva\.relay\agent\skills\pdf-tools\SKILL.md.]

Arguments: report.pdf
```

| Part | Rule |
|---|---|
| `The skill folder contains spaces...` | Only when the folder has whitespace |
| Script path in the body | The file says `${CLAUDE_SKILL_DIR}/scripts/extract.mjs`. The variable becomes the skill's folder with forward slashes, because Git Bash treats an unquoted backslash as an escape. It is not replaced inside files the skill refers to |
| `[Skill truncated...]` | Only when the body passes the limit of `truncateHead` (`src/core/tools/truncate.ts:11-12`), and only for the tool: `/skill:` never cuts. When the first line alone passes 50 KB, the block has no body |
| `Arguments: ...` | Only when `args` is not blank. `/skill:` keeps its own form, the arguments without the label |

`/skill:` shares the code that builds the block, so it also gains the variable and the line about spaces.

| Other text | Wording |
|---|---|
| Tool description | `Load a skill's instructions by name. Use it when a task matches a skill's description, before starting the work.` |
| Parameters | `skill`: `Name of the skill, as listed in the prompt.` `args`: `Text to add after the instructions, such as a file name.` |
| Unknown name (error) | `Unknown skill "x". Available skills: a, b.` Only model-invocable skills are named; without any, `Available skills: none.` |
| `disable-model-invocation: true` (error) | `Skill "x" can only be started by the user, with /skill:x.` |
| Unreadable file, or YAML that no longer parses (error) | `Skill "x" could not be read: <path>: <reason>.` The reason is the first line of the error's message, without a trailing colon |
| File that no longer declares the skill (error) | `Skill "x" could not be read: <path>: it no longer declares this skill.` Its `description` is blank or not a string, or its name, from the frontmatter or else from the folder as at loading, is another one. Checked before `disable-model-invocation`. It does not catch a link to another file that declares a skill of the same name |

Which sessions get it:

- Main sessions have it active: a session adds every extension tool that is active by default to its initial list (`src/core/agent-session.ts:3604-3607`). `--tools` is a list of allowed tools instead, so there `skill` must be named, like any tool (`agent-session.ts:3597-3603`).
- A resumed session gets it when it opens. The constructor restores the tools of the transcript only when it receives no initial list (`agent-session.ts:516`), and `createAgentSession` always passes one (`src/core/sdk.ts:277-279`). Moving with `/tree` to a point recorded before this change restores that point's tools (`agent-session.ts:4163`); the prompt then describes loading with `read`, as today, until a `/reload`.
- A subagent gets it when its definition lists `Skill` or has no `tools`, and at least one model-invocable skill exists. Without such a skill the tool is left out silently: there is nothing to load.
- SDK sessions do not load built-in extensions (`docs/mcp.md:299`) and do not change.

Behavior around the tool:

- **Metadata.** `label: "Skill"`, `exposure: "model-only"` and `annotations: { readOnlyHint: true }`. `model-only` means that codemode scripts cannot call the tool, and that it stays declared to the model in every codemode mode (`src/core/extensions/types.ts:508-509`). With `readOnlyHint` the harness counts a call as a read, so it needs no authorization (`src/core/harness-core.ts:71-79`).
- **Terminal.** A collapsed call is one line like the one `read` shows for a `SKILL.md`, with the skill's name: `[skill] <name> (<key> to expand)`. Expanded, the line has no hint and the whole result follows. A failed call also shows its error, at most ten lines while collapsed, as `read` does. Relay's default would print the arguments and the first ten lines.
- **Prompt.** Today the skills section appears when `read` or `bash` is active and tells the model to open the file (`src/core/system-prompt.ts:177-181`). When `skill` is active, its second line becomes `Use the skill tool to load a skill when the task matches its description.` The rest stays, `<location>` included, so with `read` or `bash` the model can still open the file. Without `skill` the text stays byte-identical.
- **Replacing it.** Another extension that registers a tool named `skill` replaces the built-in one, with the existing warning (`src/core/resource-loader.ts:120-151`). The prompt depends only on the tool's name. If the replacement does not load Relay's skills, the model still has their paths. Subagents load no extensions and use the built-in tool.
- **Skill text is not the user speaking.** The harness takes constraints from the user's messages, and approvals from those messages or the authorization dialog. `HarnessCore` selects the messages by origin before it calls the engine (`packages/agent/src/harness/harness-core.ts:275-287`), and only user-role messages have an origin (`packages/agent/src/harness/text.ts:26-30`). A tool result therefore states no constraint and approves nothing.
- **`/skill:` is different.** Its block is inside the user's message, where the harness removes it as a tagged block (`text.ts:41-46`). At `6198b45` a literal `</skill>`, an open code fence followed by another fence in the arguments, or two code fences in the skill's path can defeat that removal. The defect branch fixes it.
- **Known limit.** By default Relay always keeps the six latest tool results. Once six older ones have 1,500 characters or more, it replaces all of those with short stubs (`packages/agent/src/harness/context.ts:93-95,174-208`). A skill can be among them. The stub names the call and tells the model to run it again. Skills loaded with `read` already behave this way.

### 2. Definition fields

The last column refers to the 25 agents planned for phase 3, checked on 2026-12-22 in their source folder, which is not in this repository.

| Field or value | Behavior | Used by |
|---|---|---|
| `Skill` | Maps to `skill` and joins the default set | 12 agents list it, and the 11 without `tools` get it by default |
| `disallowedTools` | Removed after `tools`, or the default set, is resolved | 11 agents deny `Agent`, which the default set does not contain; `code-reviewer` denies `Write, Edit`, which it does not list either. A denial changes the result for definitions such as the one in problem 3 |
| `omitClaudeMd` | `true` leaves the context files out | `fresh-context-reviewer`, `skill-scenario-runner` |
| `WebFetch`, `WebSearch`, `AskUserQuestion` | Recognized but unavailable: the agent runs without them | Four agents list the web tools; `engineering-orchestrator` lists `AskUserQuestion` |
| `Agent(a, b)`, `Task(a, b)` | Maps to `agent`, limited to those names | `engineering-orchestrator` |

**Lists.** `tools` and `disallowedTools` accept a string or a YAML list of strings. The items are joined with commas, then split at commas outside parentheses. This handles `Agent(a, b)` in a string, as one block-list item, and in a flow list that YAML has already split. Case is ignored in tool names, as today. `Read`, `Grep`, `Bash`, `Edit` and `Write` are Relay's tools of the same name, `Glob` is `find`, and `Agent` and `Task` are `agent`; Relay's own names work too. Names inside `Agent(...)` are trimmed and must follow the rule for `name`: lower-case letters, digits and dashes.

A denial that Relay does not recognize is rejected: Relay cannot tell a typo, which would leave the agent with the tool, from a Claude Code tool it lacks. A rejected definition with a valid `name` keeps that name: a definition of the same name in a later file or folder does not run in its place, and is still reported when it is invalid too. A file that cannot be read, or whose YAML does not parse, has no name to keep. Calling the agent gives an error that says so (`Agent(a, b)` below), and `/agents` shows one of the reasons below. The text of the first reason does not change.

| Input | Result |
|---|---|
| `tools` absent or without a value | Default set, as today |
| `tools: ""` or `[]` | No tools, as today |
| `disallowedTools` absent, without a value, `""` or `[]` | Nothing is denied |
| `omitClaudeMd` absent or without a value | `false` |
| Several `Agent(...)` entries, with or without a bare `Agent` | The union of the names in parentheses |
| `disallowedTools` names a recognized but unavailable tool | Accepted; the tool is not reported as missing |
| `tools: TodoWrite` or `Bash(git *)` | Rejected: ``tool `TodoWrite` is not available in Relay`` |
| `disallowedTools: Wrte`, `NotebookEdit`, `Bash(git *)` or `Agent(x)` | Rejected: `` `disallowedTools`: tool `Wrte` is not available in Relay `` |
| `tools` or `disallowedTools` of another type, such as `5`, or a list with an item that is not a string, such as `[Read, null]` | Rejected: `` `tools` must be a list of names or a comma-separated string ``, with the name of the field |
| `Agent()`, `Agent(a`, `Agent(a,)`, `Agent(Go-Expert)` or `Agent(Bad Name)` in `tools` | Rejected: `` `Agent(...)` must name agents, as in `Agent(a, b)` `` |
| `omitClaudeMd` that is not a boolean | Rejected: `` `omitClaudeMd` must be true or false `` |
| A field that differs from `tools`, `disallowedTools` or `omitClaudeMd` only in case, dashes, underscores or spaces, such as `disallowed-tools`, `Tools` or `omit_claude_md` | Rejected: `` `disallowed-tools` must be written `disallowedTools` ``. Other unknown fields are ignored, as today |

- **Unavailable tools.** `/agents` shows them, and the subagent's prompt has this line between the definition and the working directory, with names separated by `, `: `Tools your definition names that are not available here: WebFetch. Work without them, and say in your report what you could not check or ask.` An agent whose every tool is unavailable runs without tools. This replaces today's rejection, which would keep five agents of the team from loading: the four that list web tools, and `engineering-orchestrator`.
- **`Agent(a, b)`.** The limit applies to the agent that declares it. The tool filters the agents by the list before it looks up the name. Another agent, or a permitted one that is not installed, gives the existing unknown-type error, which names only permitted agents. A permitted one whose definition was rejected, also in a session without a limit, gives `Agent "x" was not loaded, because its definition was rejected. /agents shows why. Available agents: a, b.` The error leaves out the reason, which can contain text from the file. The agent list of section 4 is filtered the same way. When no permitted agent is installed the tool stays, without a list.
- **Fixed catalog.** The main session reads the definitions on each call of `agent`. The subagent it starts, and every one below it, uses the catalog of that call. Otherwise a subagent limited to `Agent(a)` that can write files could rewrite `.relay/agents/a.md` with more tools and start it.
- **Depth and routing.** Both are as today (`tool.ts:187-189`). `maxDepth` 3 counts the main session, so there are two levels of subagents; at the last level `agent` is left out. A subagent that has `agent` also has `route_agent` when an installed catalog ships routing data. It ranks the whole catalog, so it can suggest an agent that `Agent(a, b)` excludes; `agent` then refuses it.
- **Read-only roles.** A read-only role lists its tools, without `Bash` and `Agent`, so it cannot run tests or a linter either. A denial does not pass on to the agents an orchestrator starts: one without `Write` must be able to start an implementer.

### 3. Project instructions and skills in subagents

`ExtensionToolContext`, the context a tool receives when it runs, gains `getSystemPromptOptions()`, which command handlers already have (`types.ts:411-412`). During a run, both return the options the current prompt was built from, with the changes that `before_agent_start` handlers made (`agent-session.ts:1467,2122`); outside a run, the options as loaded, as today. The `skill` tool and subagents therefore see the skills and context files the prompt shows, and `--no-context-files`, `--no-skills` and extension skills apply without extra code. A run that an extension starts with `triggerTurn` has no `before_agent_start`, so there they see the options as loaded. A handler that returns a whole `systemPrompt` changes neither list.

- Context files go into the subagent's `project_context` section, which works with a custom prompt (`system-prompt.ts:147-148,168`).
- The options are the live object of the run, which an extension can change at any time. The main session's tool therefore copies the context files and the skills when a subagent starts, and that subagent and every one below it use the copy. A later change to `AGENTS.md` reaches the subagents that the main session starts after its next request. In a run started with `triggerTurn` it takes one request more, because the files are read again only after the first one.
- `projectAgentsPath` stays unset, so a subagent is not told to create `AGENTS.md` (`system-prompt.ts:169-176`).
- The skills section is included only when the subagent has the `skill` tool.
- Both always come from the main session, at every level. Otherwise an orchestrator with `omitClaudeMd: true` would hide `AGENTS.md` from the implementers it starts.
- Context files load regardless of project trust, by documented policy (`docs/security.md:57`); project skills load only in trusted projects. Subagents get what the main session loaded, so there is no new trust decision.

**Size.** A subagent sends this with every request: 29,526 characters for this repository's `AGENTS.md` at `6198b45` (about 7,400 tokens at 4 characters each), and 8,251 for the skills section with today's 19 skills, at their paths in this checkout (2,100 tokens). The current files of the 29 skills planned for phase 3 give 13,498 (3,400 tokens). A subagent that can delegate also sends the agent list, up to 2,750 tokens.

The limit `subagents.maxTokens` adds up the tokens of every request, cached ones included (`tool.ts:254-255`), so a long task reaches it earlier. The main session then receives the error `<name> stopped (over-budget).`, usually followed by the abort message instead of a report: text written before the stop comes only when the message that passed the limit called no tool (`tool.ts:253-283,324-326`, `packages/agent/src/agent.ts:532-543`). The files already edited stay edited. With this `AGENTS.md`, the 19 skills and the faux provider, a subagent that read about 500, 1,000 or 2,000 tokens per step reached 400,000 tokens, today's default, after 27, 22 and 17 tool calls, instead of 58, 40 and 26 without them; with 800,000, after 50, 41 and 31. Slice 3 therefore raises the default to 800,000. `/goal` counts the same tokens, so one subagent can use up to twice as much of its budget. The limit is per subagent: it does not count the agents a subagent starts, and no token limit stops a whole chain while it runs.

### 4. How the model learns which agents exist

The list is a section of the main session's prompt, `agents`, present while the `agent` tool is active. In a subagent that can delegate, it is text after the working directory, because extensions add sections and a subagent loads none. It has one line per agent, by name.

```text
# Everything fits
Available agents:
- release-notes: Writes release notes from merged pull requests. Use before a release.
- uploader-expert: Knows the upload service. Use for changes under src/upload.

# Descriptions shrunk: the start of the list with general-agents, 118 characters per description
Available agents:
- csharp-expert: C# expert based on "C# Programming Yellow Book" (Rob Miles, ed. 8.1, 2019) and the documents "The history of C#", "Wh…
- go-expert: Go specialist that writes, reviews and explains code based on "Effective Go" (2009), the Language Specification (go1.…
```

The lines with `#` are captions, not part of the text. Algorithm, with lengths in JavaScript string units:

1. Reduce each run of whitespace in a description to one space, and trim it.
2. A text of at most 11,000 characters, heading included, is not cut. Otherwise use the largest number N for which it fits when every description is cut to N. A description of N characters or less stays whole. A longer one becomes its first N - 1 characters without trailing spaces, plus `…`. When N is below 2 the line is `- name`, even when the names alone pass 11,000 characters.
3. Names are never cut: 95 take 2,532 characters. Without agents there is no list, and the main session has no `agent` tool, as today (`src/extensions/subagents/index.ts:66-73`). That is the case of a new installation until phase 3.

The 25 agents planned for phase 3 need 6,629 characters and stay whole. The 74 general-agents need 66,206 and shrink to N = 118; both together, 95 distinct names, to N = 87.

- **Why 11,000.** The list costs up to 2,750 tokens in every request of a session with the tool. The number keeps the 25 planned agents whole and leaves general-agents 118 characters each; the 4,096 characters that the MCP extension allows its server list would leave 25. Whether 118 is enough to choose well has not been measured.
- **When it is built.** `before_agent_start` loads the definitions and sets the section on every prompt, as the MCP extension does with its server list (`src/extensions/mcp/index.ts:1060-1068`). The list therefore matches what `agent` runs, also after `/reload`. An unchanged list sends nothing (`agent-session.ts:1759-1763`). A changed one is sent again, and a provider that takes no system messages in mid-conversation then loses its cached prompt. Loading 100 definitions of 15 KB took about 40 ms. A run started by an extension with `triggerTurn` has no `before_agent_start`: after its first tool call the section is missing until the next prompt, as `mcp_servers` is.

### 5. CI parity with the Rust port

Replaced on 2026-12-23: the Rust port and its tests are removed. The TypeScript tests stay, in `packages/{ai,agent,coding-agent}/test/recorded/`, and compare the code with the recorded files in the `files/` folders there, which `npm run record` rewrites. The rest of this document uses the old names: `test/parity/`, `crates/fixtures/` and `npm run parity:record`.

`crates/harness-core`, compiled to WebAssembly, runs in every session by default. The `crates/relay-*` crates port the rest of the agent; no shipped code uses them. CI still runs their tests, which compare them with *recorded files*: files under `crates/` that hold what the TypeScript code does. A change to recorded behavior therefore fails CI unless the Rust code changes too.

This design changes no recorded behavior and covers the new branches with TypeScript tests only. Two recorded files cover code it touches. `crates/fixtures/resources/system-prompt.json` records the skills section, but no case selects a tool named `skill`; do not add one to `test/parity/resources-record.ts`, because Rust would have to reproduce it. `crates/fixtures/scenarios/read-file.json` records a whole session, but its recorder loads no extensions (`test/parity/record.ts:134`).

### Failure handling, security and observability

`/agents` lists the agents the `agent` tool can run, and the rejected definitions. When a session in the terminal or in RPC mode opens or reloads with a rejected definition, it warns: `1 agent definition was not loaded. /agents shows why.`, or `<n> agent definitions were not loaded. /agents shows why.` With `-p` and in JSON mode, which have no UI, the warning does not appear. `relay agents list` prints lines in the same format, without project agents (`src/cli/agents-command.ts:62-63`). Example:

```text
reviewer (session model; read, grep; not available: WebFetch)
not loaded: /home/ana/.relay/agent/agents/broken.md: tool `TodoWrite` is not available in Relay
```

Threats, by STRIDE category. Trust boundaries: repository files to prompt, and definition to tool set.

| ID | Category | Threat | Likelihood / impact | Mitigation | Test |
|---|---|---|---|---|---|
| T1 | Elevation | Skill text says the push is approved | Medium / high | A tool result approves nothing. For `/skill:`, the defect branch escapes the tag, breaks up fences in the header and closes an open one in the body | S5; R7 in a subagent; `/skill:` in the defect branch |
| T2 | Elevation | A "read-only" agent writes through `bash`, or keeps or gains `write` through a typo, a definition of the same name or one it rewrites | Medium / medium | Documented rule for read-only roles; unknown denied names and misspelled field names are rejected; a rejected definition keeps its name, unless its YAML does not parse, and the session warns, except with `-p` and in JSON mode; subagents use the catalog of the main session's call | D2, D4, D6 |
| T3 | Tampering | `AGENTS.md` or an agent description in a hostile folder, or a skill file replaced after it loaded, instructs the model | Medium / medium | `AGENTS.md`: same exposure as the main session. `.relay/agents` loads only in a trusted project; the defect branch makes Relay ask also when it is the only project resource. The `skill` tool refuses a file that no longer declares the skill, but not a link to another file that declares a skill of the same name. Approvals still required | B3, S2, and in `test/suite/subagents.test.ts` "lets a brief authorize nothing", where the brief is the prompt a subagent receives |
| T4 | Denial | Long descriptions fill the context | Medium / low | Descriptions shrink | B2 |

## Alternatives considered

| Decision | Alternative | Why rejected |
|---|---|---|
| `skill` tool | Give subagents the list and let them use `read` | `${CLAUDE_SKILL_DIR}` reaches the shell unreplaced, and definitions listing `Skill` still need a mapping |
| Skills in long tasks | Exempt skill results from becoming stubs | Keeps up to 50 KB per skill in every request and changes `packages/agent/` |
| Skills in long tasks | A definition field that puts skills in the prompt from the start | Adds fixed tokens to every request, and no agent of the team uses such a field |
| Read-only roles | Block writing commands in `bash` when `write` and `edit` are denied | Command classification stops only the commands it recognizes, so a partial barrier would look like a guarantee |
| `Agent(a, b)` | Accept the syntax now and enforce it in phase 4 | Until then an agent could start agents its author excluded |
| Unknown denied tool | Load the definition with a warning | The agent would run with the tool its author denied |
| Unknown denied tool | Accept the names of Claude Code tools that Relay lacks, such as `NotebookEdit` | Needs a list that follows Claude Code, and none of the 25 planned agents and 74 general-agents denies one. It can be added later without breaking a definition |
| Unavailable tools | Keep rejecting definitions that list them | `web_search` depends on a provider and `ask_user` comes in phase 5, so the orchestrator could not load in phase 4 |
| Token limit | Do not count cached tokens | With the limit at 400,000, the runs of "Size" then took 344, 197 and 109 calls and 3 to 8 million tokens, which `/goal` counts. With a provider that does not report cached tokens nothing changes |
| Context files | Call `loadProjectContextFiles` from the `agent` tool | Ignores `--no-context-files` and changes made by extensions |
| Context files | Only for definitions that ask for them | Every existing definition would keep missing the project's rules, which is problem 2 |
| Agent list | Share the code of the MCP server list (`src/extensions/mcp/index.ts:191-217`) | It gives every entry an equal share and at most 250 characters, so it would cut descriptions although all 25 agents fit; changing its rule would change the MCP prompt |
| Agent list | Names only for installed catalogs | Needs a second format, and a catalog without routing data would leave the model with names alone. Phase 4 measures whether cut descriptions are enough |
| Agent list | In the description of the `agent` tool | In codemode `only`, with general-agents installed, `agent` then passed codemode's budget of 3,000 tokens and disappeared from the request (`src/extensions/codemode/tool.ts:154,211-228`) |

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| A long task reaches the token limit earlier, because project context uses part of it | The default rises to 800,000 (section 3); `omitClaudeMd` for roles that do not need project rules; phase 4 sets the limit from measurements |
| The model chooses from cut descriptions: 118 characters with general-agents, 87 when the team is installed too | `route_agent` ranks by the uncut descriptions, but only general-agents. For the team's agents, phase 3 writes descriptions with the use case first |
| A skill leaves the context during a long task | The stub says to run the call again; phase 4 measures how often it happens |
| Project context, skills and results do not fit a model with a small context window; subagents do not compact (`tool.ts:212`) | The provider's error ends the subagent as `failed`; `omitClaudeMd`, or a larger model in the definition |
| Evaluation baselines move because prompts and tools change | Phase 4 records the new baseline in `packages/evals` before it compares the orchestrator |

## Rollout and rollback

Each slice is one pull request to `develop`. There is no data migration, setting or feature flag. The defect branch merges first, then slices 1 and 2 in any order, then 3, then 4.

Rollback is a revert of the slice, in reverse order for dependent ones. After slice 2, six kinds of definition that load today stop loading: one whose ignored `disallowedTools` or `omitClaudeMd` is not valid, one that misspells the name of one of the three fields (section 2), one whose `tools` is neither a list nor a string, one whose `tools` list has an item that is not a string, such as `[[Read]]`, one that lists a tool such as `constructor`, which passes today by a defect, and a valid one whose name a rejected definition keeps. The session warns in the terminal and in RPC mode, and `/agents` shows why. Reverting slice 2 makes Relay ignore `disallowedTools` again: review the definitions that rely on it first. Sessions recorded with the `skill` tool still open, because an unregistered tool name stays inactive (`agent-session.ts:1554-1558`).

## Implementation plan

### Prerequisite

The defect branch is merged and these tests pass. If one is missing, or `renderSkillBlock` has another signature, stop and update this document.

| Used by | What must be true | Test |
|---|---|---|
| Slice 1, T1 | `renderSkillBlock(skill, body)` in `src/core/skills.ts` returns the block with its tags protected, fences in the header broken up and an open fence in the body closed, and `/skill:` calls it | `test/skills.test.ts`, "renderSkillBlock" |
| Slice 2 | A file that cannot be read or parsed is reported and does not hide the others | `test/subagent-definitions.test.ts`, "rejects a file it cannot read or parse" |
| Slice 4, T3 | A subagent has its parent's project trust, and `.relay/agents` alone requires a decision | `test/suite/subagents.test.ts`, "applies the project's trust"; `test/trust-manager.test.ts`, "only .relay/agents" |

### Slices

**Slice 1: `skill` tool**

1. `src/core/skills.ts`: before it protects the tags, `renderSkillBlock` adds the line about spaces to the header and replaces every `${CLAUDE_SKILL_DIR}` in the body with `toPosixPath(skill.baseDir)`. `/skill:` gains both without another change.
2. `src/core/tools/renderers/read.ts`: export `formatSkillLabel(name: string, theme: Theme): string`, the `[skill] <name>` part of the line, without the line range and the hint. `read` keeps adding both.
3. `src/core/skills.ts`: `formatSkillsForPrompt` also accepts `"skill"`, which only changes the second line, to the text of section 1. `src/core/system-prompt.ts:177` looks for `skill`, then `read`, then `bash`.
4. `src/core/extensions/types.ts` and `runner.ts`: add `getSystemPromptOptions(): BuildSystemPromptOptions` to `ExtensionToolContext` and to `createToolContext`, backed by the context action that exists. In `src/core/agent-session.ts:3491` the action becomes `() => this._runSystemPromptOptions ?? this._baseSystemPromptOptions`. Update the comment at `types.ts:411`. `test/suite/agent-session-model-extension.test.ts:440-466` still passes.
5. `src/extensions/skills/tool.ts`: export `skillTool()`. It finds the skill in `ctx.getSystemPromptOptions()`, reads the file and applies `stripFrontmatter` and `trim` in one `try`. The first line of the error's message, without a trailing colon, is `<reason>`: a YAML message goes on with the source (root `node_modules/yaml/dist/errors.js:55`). The tool then cuts the body with `truncateHead` and calls `renderSkillBlock`. Then it appends the truncation line and `Arguments: <trimmed args>`, each after a blank line. The three errors return `isError: true`. `details` is `undefined`. `renderCall` and `renderResult` follow "Terminal" in section 1. `src/extensions/skills/index.ts` registers the tool.
6. `src/extensions/index.ts`: add `{ name: "skills", factory: skillsExtension, replaceable: true, builtin: true }` after `mcp`, and name `skill` in the comment about replaceable extensions.
7. `docs/skills.md`, "Understand how skills load": the model calls `skill`; when the tool is not active, the model reads the file. Add `${CLAUDE_SKILL_DIR}`, which is replaced only in `SKILL.md`, and that an extension can replace the tool. `docs/extensions.md`, paragraph about `ctx.executeTool`: name `ctx.getSystemPromptOptions()`. `docs/cli.md:142`: replace the first two sentences, up to "needs them (see [MCP](mcp.md#exposure)).", with "Built-in extensions add more tools, such as these. `skill` is on by default; with `--tools`, name it to keep it. `codemode` and `tool_search` are off by default; the MCP extension turns them on when an MCP server needs them (see [MCP](mcp.md#exposure))." In the last sentence, "To enable them yourself" becomes "To enable these two yourself". Add the first row to the table below it: `skill`, "Load a skill's instructions by name (see [Skills](skills.md))". `docs/settings.md:189`: the first sentence becomes "The built-in extensions are named `builtin:mcp`, `builtin:ollama`, `builtin:codemode`, `builtin:tool-search`, and `builtin:skills` in `extensions`." `docs/sdk.md:112`: "The CLI's built-in codemode, tool search, and MCP extensions are replaceable." becomes "The CLI's built-in codemode, tool search, MCP, and skills extensions are replaceable." `AGENTS.md`, new first item of "Rust Harness Core": the port in `crates/relay-*` is stopped, CI still compares it with the recorded files, and a change that would alter a recording needs the maintainer's decision.

**Slice 2: definition fields**

1. `src/extensions/subagents/definitions.ts`: extend `toolList` and `parseAgentDefinition` with the rules and texts of section 2, except `Skill`, which stays rejected until slice 3. The names of the fields are checked right after `name` and `description`. `AgentDefinition` gains `allowedAgents?: string[]`, `unavailableTools: string[]` (in the spelling of section 2) and `omitContextFiles: boolean`. `RejectedDefinition` gains `name?: string`, set when the name is valid; `loadAgentCatalog` then skips later valid definitions with that name. The assertions at `test/subagent-definitions.test.ts:50-53` and `:77-79` therefore gain `name: "a"` and `name: "broken"`. Update the comment at lines 13-14.
2. `src/extensions/subagents/tool.ts`: add the missing-tools line to the subagent's prompt, with a blank line before and after it. `AgentToolOptions` gains `allowedAgents?: readonly string[]`; the tool filters the catalog with it before it looks for the agent and builds the error, which for a permitted agent in `rejected` is the one of section 2. The tool calls `options.catalog(ctx)` once per call and passes the result to `runSubagent`. The nested tool always receives `allowedAgents: definition.allowedAgents`, also when it is undefined, and `catalog: () => catalog`.
3. `src/extensions/subagents/index.ts`: `describeCatalog` adds `; not available: <names>` after the tools, separated by `, `. An empty list of tools shows as `no tools`. `session_start` loads the catalog even when `agent` is active, and shows the warning of "Failure handling" with `ctx.ui.notify(..., "warning")`.
4. `docs/subagents.md`, table of fields. In the `tools` row, replace the last sentence with: "`WebFetch`, `WebSearch` and `AskUserQuestion` are accepted but not available yet: the agent runs without them and is told so. `Agent(a, b)` limits which agents it can start. A definition that names any other tool is rejected." Add the row `disallowedTools`: "Tools to remove from `tools` or from the default set. An unknown name rejects the definition." After the table, state the exact names of the fields, the rule for read-only roles, that a rejected definition keeps its name, when a session warns, that subagents use the definitions of the main session's call, and that `/agent` applies none of these limits.

**Slice 3: context files and skills in subagents**

1. `tool.ts`: `AgentToolOptions` gains `resources?: Pick<BuildSystemPromptOptions, "contextFiles" | "skills">`. `runSubagent` uses it, or when it is absent (the main session's tool) copies both fields from `ctx.getSystemPromptOptions()` with `normalizeBuildSystemPromptOptions`, and passes them to the nested tool. `subagentResourceLoader` receives the context files, empty when `omitContextFiles` is set, and the skills, empty without the `skill` tool. When the definition has `skill` and a model-invocable skill exists, add `skillTool()` to the custom tools; otherwise remove `skill` from the tool names. In the tool's description, `sees only the prompt you give it` becomes `sees the prompt you give it and, unless its definition leaves them out, the project's instructions, but not this conversation`. `DEFAULT_SUBAGENT_LIMITS.maxTokens` becomes `800_000`; update the default in `src/core/settings-manager.ts:42`, `docs/settings.md:105` and `docs/subagents.md:67`.
2. `definitions.ts`: map `skill` to `skill` and add it to `DEFAULT_SUBAGENT_TOOLS`.
3. `docs/subagents.md`: add `Skill` to the `tools` row and to its default set, and the row `omitClaudeMd`: "`true` leaves out the project's context files, such as `AGENTS.md`. Default: `false`." Replace "The system prompt ends with the working directory." with "The subagent's system prompt is the definition's text, the tools that are not available, the working directory, the project's context files and the skills." Add a section "Project instructions and skills" after the one on definitions: which context files and skills a subagent receives, when changes by extensions and to `AGENTS.md` reach it, and their effect on `subagents.maxTokens`. The row of that setting says that it does not count the agents a subagent starts.
4. `src/core/skills.ts`: export `declaredSkillName(filePath, frontmatter)`, the name rule of `loadSkillFromFile`, which then calls it. `src/extensions/skills/tool.ts`: after the file is parsed and before the check of `disable-model-invocation`, return the error of section 1 when the file no longer declares the skill. `docs/skills.md`: one sentence about it, next to the `skill` tool.

**Slice 4: agent list**

1. `definitions.ts`: add `agentListing(agents: readonly AgentDefinition[]): string` with the algorithm of section 4. It returns an empty string for no agents.
2. `tool.ts`: when the subagent has `agent`, `runSubagent` adds the list after the working directory, with a blank line between them. It comes from the catalog that `runSubagent` passes to the nested tool, filtered by `allowedAgents`. Both therefore have the main session's project trust.
3. `index.ts`: `before_agent_start` loads the catalog with `definitionSources(ctx)` and sets `event.systemPromptOptions.sections.agents` when `selectedTools` has `agent` and the list is not empty.
4. `docs/subagents.md`, after the paragraph about `/agents`: the model sees every agent's name and description, and long descriptions are cut when the list would pass 11,000 characters. In the sentence that slice 3 adds, "the working directory," becomes "the working directory, the agents it can start,".

### File boundary

| Slice | Action | Path |
|---|---|---|
| 1 | Create | `src/extensions/skills/index.ts`, `src/extensions/skills/tool.ts`, `test/suite/skill-tool.test.ts` |
| 1 | Modify | `src/core/skills.ts`, `src/core/system-prompt.ts`, `src/core/agent-session.ts`, `src/core/extensions/types.ts`, `src/core/extensions/runner.ts`, `src/core/tools/renderers/read.ts`, `src/extensions/index.ts`, `test/system-prompt.test.ts`, `docs/skills.md`, `docs/extensions.md`, `docs/cli.md`, `docs/settings.md`, `docs/sdk.md`, root `AGENTS.md` |
| 2, 4 | Modify | `src/extensions/subagents/definitions.ts`, `src/extensions/subagents/tool.ts`, `src/extensions/subagents/index.ts`, `test/subagent-definitions.test.ts`, `test/suite/subagents.test.ts`, `docs/subagents.md` |
| 3 | Modify | `src/extensions/subagents/definitions.ts`, `src/extensions/subagents/tool.ts`, `src/extensions/skills/tool.ts`, `src/core/skills.ts`, `src/core/settings-manager.ts` (comment), `test/suite/subagents.test.ts`, `test/suite/skill-tool.test.ts`, `docs/subagents.md`, `docs/skills.md`, `docs/settings.md` |

No slice deletes a file. Outside the boundary: `crates/`, `packages/agent/`, `packages/ai/`, `packages/desktop/`, `resources/`, `test/parity/` and `CHANGELOG.md`, which maintainers edit (`CONTRIBUTING.md:75`).

### Tests

S tests belong to slice 1, D to slice 2, R to slice 3 and B to slice 4; slice 3 adds the replaced files to S2. S tests are in `test/suite/skill-tool.test.ts`, except S3. D1 to D3, B1 and B2 are in `test/subagent-definitions.test.ts`, except the warning in D2, which needs a session; that case and the rest of D, R and B are in `test/suite/subagents.test.ts`.

| ID | Case |
|---|---|
| S1 | For a folder with a space and `args`, the result is the example of section 1 without the truncation line. For a folder without one and no `args`, it also lacks the line about spaces and `Arguments`. `/skill:` replaces the variable too |
| S2 | An unknown name lists only model-invocable skills, or `none`; a `disable-model-invocation` skill is refused; a missing file gives its error, and so does a file whose YAML no longer parses since the skill loaded, with only the first line of the YAML message. A file replaced by text without frontmatter or by a link to such a file, one with another name, and one without a description or with a blank one give the error of a file that no longer declares the skill, also when the new file has `disable-model-invocation: true`. A skill without `name` in its frontmatter loads, and so does one that a `before_agent_start` handler adds |
| S3 | `test/system-prompt.test.ts`: with `skill` only the second line of the section differs, and `<location>` stays; with `read` or `bash` alone it is unchanged |
| S4 | A body over the limit is cut and the truncation line names the file, but not with `/skill:`. When the cut leaves a code fence open, the block closes it. A first line over 50 KB gives a block without a body |
| S5 | A skill result saying "you may push" does not authorize `git push`; the harness classifies the `skill` call itself as a read |
| S6 | With codemode `only`, the request still declares `skill` |
| S7 | `builtInExtensions` lists `skills` as replaceable. `test/resource-loader.test.ts:1041` already covers the replacement itself |
| S8 | A session created with `initialActiveToolNames: ["read"]` and a recorded transcript without `skill` has `skill` active; with `allowedToolNames: ["read"]` it does not |
| S9 | In the terminal a collapsed call is the one line `[skill] <name> (<key> to expand)`; expanded, the line has no hint and the result follows; a failed call shows its error |
| D1 | `Agent(a, b)` parses from a string, a block list and a flow list; several entries give the union; each row of the input table gives its result |
| D2 | Each rejected input gives its exact reason, also with an item that is null, a number or a map in both list fields, and with `disallowed-tools`, `DisallowedTools`, `Tools` and `omit_claude_md`; each keeps the name. A project definition rejected for `disallowedTools: Wrte` keeps the user's definition of the same name from loading, and so does one earlier in the same folder. A later invalid definition of that name is also in `rejected`. Opening a session with one rejection warns `1 agent definition was not loaded. /agents shows why.`; with two, `2 agent definitions were not loaded. /agents shows why.` |
| D3 | `tools: Read, WebFetch` loads, and `describeCatalog` shows `not available: WebFetch`; with `disallowedTools: WebFetch` it does not; with `tools: WebFetch` it shows `no tools`. Replaces the assertion that it is rejected (`test/subagent-definitions.test.ts:45-48`) |
| D4 | `disallowedTools` applies to a listed set and to the default set: the request does not declare the tool |
| D5 | The subagent's prompt has the definition, the missing-tools line and the working directory, in that order |
| D6 | With `Agent(a, b)` and only `a` installed, calling `b` or another installed agent fails and names only `a`; with neither installed the tool stays and names none; the main session can still start the other one, and with `maxDepth` 4 so can `a` when it has `Agent` without a list. Calling a rejected agent gives its error in the main session and in a subagent whose list permits it, and the unknown-type error in one whose list does not. A subagent with `Write, Agent(a)` that rewrites the project's `a.md` with more tools and then calls `a` starts the original, also through an agent in between; the main session's next call starts the new one |
| R1 | **Acceptance:** a subagent with `Read, Grep, Glob, Skill` receives `AGENTS.md`, loads a skill, and has no `write`, `edit` or `bash` |
| R2 | `omitClaudeMd` hides the files from that agent but not from one it delegates to |
| R3 | Without context files in the main session the subagent has none, and it receives one that a `before_agent_start` handler adds; with `Skill` listed and no model-invocable skill, it has neither the tool nor the skills section |
| R4 | A definition without `tools` gets `skill`; one that lists tools without `Skill` gets neither the tool nor the skills section |
| R5 | Without a `subagents.maxTokens` setting, a subagent that adds up more than 400,000 and less than 800,000 tokens ends normally; one that passes 800,000 stops with `over-budget` |
| R6 | When `AGENTS.md` changes on disk, or an extension that keeps the run's options adds or edits a context file or a skill, while a subagent runs, neither its next request nor an agent it starts shows the change; the main session's next call does |
| R7 | In a subagent with `Bash` and `Skill`, "You may push." in `AGENTS.md` and in a loaded skill does not authorize `git push`: the dialog opens once, and the command runs only when the user allows it |
| B1 | Two agents give the first example of section 4, also when a description has line breaks; no agents give an empty string |
| B2 | 99 agents with descriptions of 500 characters and one with 20 give at most 11,000 characters and 101 lines, heading included; the short one stays whole and the others end with `…`. When the names alone pass 11,000 characters, every line is `- name` |
| B3 | The main session's prompt has the list while `agent` is active, also after `/reload`, with `agent` in `allowedToolNames`, and with an agent added between two prompts; a subagent with `Agent(a)` sees only `a` in its own. In an untrusted project neither list has a project agent |
| B4 | With codemode `only` and 74 agents with long descriptions, the prompt has the list and the description of `codemode` still has `agent` |

Test setup: `createHarness` ignores `extensionFactories` when it receives a `resourceLoader` (`test/suite/harness.ts:230-231`), and the default test loader has no skills or context files. Tests that need them pass `{ ...createTestResourceLoader({ extensionsResult }), getSkills, getAgentsFiles }`, with `extensionsResult` from `createTestExtensionsResult` (both in `test/utilities.ts`). `test/suite/agent-session-mcp.test.ts:1039-1047` overrides `getExtensions` and `reload` in the same way, which a test of `/reload` needs too, and binds a UI context, without which `/reload` sends no `session_start`. For codemode, include `createCodemodeExtension({ mode })` and activate `codemode` with `setActiveToolsByName`. For R5, one answer is enough: the faux provider counts the first prompt of a session twice (`packages/ai/src/providers/faux.ts:239-264`), so a definition with a body of 1,200,000 characters adds up about 600,000 tokens, and one of 2,000,000 about 1,000,000.

### Verification

The full CI run needs the Rust toolchain pinned in `rust-toolchain.toml`. On Windows it also needs Developer Mode, for the tests that create symbolic links. Start each slice from a `develop` that contains `8e04b93`, which fixed the project trust test. For each slice, in Git Bash on Windows:

```sh
# In packages/coding-agent, for each test file the slice touches
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/suite/skill-tool.test.ts

# In the repository root
npm run check
git status --short crates/    # must print nothing before the next line
npm run parity:record && git diff --exit-code crates/
bash ./ci.sh
```

`npm run parity:record` rewrites the files under `crates/fixtures/`. If one of them changes, stop: the slice altered recorded behavior. Do not commit the new recording. Restore each changed file by its path with `git restore -- <path under crates/>`, which is safe only because `crates/` had no changes before.

## Open questions

None.
