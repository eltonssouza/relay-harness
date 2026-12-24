# Subagents

The `agent` tool delegates a task to a subagent. The subagent runs in the same Relay process as its own session, with the tools, model, and system prompt its definition names, and returns its final report as the tool result. The tool takes Claude Code's arguments (`subagent_type`, `description`, `prompt`), so orchestrator prompts written for Claude Code work unchanged.

## Agent definitions

A definition is a Markdown file in the Claude Code format. The frontmatter names the agent, says when to use it, and lists its tools and model; the body is its system prompt.

```markdown
---
name: go-expert
description: Go specialist. Use for Go code.
tools: Read, Grep, Glob, Bash, Edit
model: sonnet
---
You are a Go specialist. Look up rules in <PKG>/references/.
```

Relay reads definitions from these directories, and an earlier one replaces a definition of the same name in a later one. The `agent` tool is declared to the model only in sessions where at least one definition exists.

- `.relay/agents/` in the project, only when the project is trusted
- `~/.relay/agent/agents/`
- installed catalogs in `~/.relay/agent/agent-catalogs/`, such as general-agents

`/agents` and `relay agents list` show the loaded definitions and the ones that were rejected, with the reason. An installed catalog with an invalid `marketplace.json`, or with invalid routing data, is listed there too, and the other catalogs still load.

The model sees the name and description of every agent it can start: your session in its system prompt, a subagent that can delegate in its own. Relay reads them again for each prompt of your session, so an agent you add or remove shows there without a reload; only a session that opened without any agent needs one. When the list would pass 11,000 characters, Relay cuts the long descriptions to a common length, so start a description with what the agent is for.

| Field | Meaning |
|---|---|
| `name` | Lowercase letters, digits, and dashes. The `subagent_type` the tool takes. |
| `description` | When to use the agent. |
| `tools` | `Read`, `Grep`, `Glob`, `Bash`, `Edit`, `Write`, `Skill`, and `Agent`, or Relay's own names (`read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, `skill`, `agent`). Without the field the agent gets `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, and `skill`. `WebFetch`, `WebSearch` and `AskUserQuestion` are accepted but not available yet: the agent runs without them and is told so. `Agent(a, b)` limits which agents it can start. A definition that names any other tool is rejected. |
| `disallowedTools` | Tools to remove from `tools` or from the default set. An unknown name rejects the definition. |
| `omitClaudeMd` | `true` leaves out the project's context files, such as `AGENTS.md`. Default: `false`. |
| `model` | `haiku`, `sonnet`, or `opus` (the `fast`, `balanced`, and `strong` capability tiers), a tier name, a model as `provider/model` or as an ID of the session's provider, or `inherit` (the default) for the session's model. |

A tool excluded with `--exclude-tools` or `excludeTools` is excluded in every subagent too, whatever its definition lists, and the subagent is told that it is not available.

For a read-only role, list its tools in `tools`, without `Bash` and `Agent`. Denying `Write` and `Edit` is not enough: `bash` can also write, and a denial does not pass on to the agents a subagent starts. Such a role cannot run tests or a linter either.

`tools`, `disallowedTools` and `omitClaudeMd` must be written exactly like that. One that differs only in case, dashes, underscores or spaces, such as `disallowed-tools`, rejects the definition. Other unknown fields are ignored.

A rejected definition with a valid `name` keeps that name: a definition of the same name in a later file or directory does not run in its place. A file that cannot be read, or whose YAML does not parse, has no name to keep. In the terminal and in RPC mode, a session that opens or reloads with a rejected definition warns. With `-p` and in JSON mode it does not.

Your session reads the definitions each time it calls `agent`. The subagent it starts, and every agent below that one, uses the definitions as they were at that call, so a subagent that changes a definition file does not change the agents it can start.

`/agent`, which gives the current session a role, uses only the body of a definition: `tools`, `disallowedTools` and `omitClaudeMd` do not apply to it.

In a definition installed from a package, `<PKG>` becomes the package's folder and `<ROOT>` the collection's, as general-agents uses them; other definitions keep them as written. The subagent's system prompt is the definition's text, the tools that are not available, the working directory, the agents it can start, the project's context files and the skills.

## Project instructions and skills

A subagent gets what your session loaded, at every level of delegation:

- **Context files**, such as `AGENTS.md` and `CLAUDE.md`, unless its definition sets `omitClaudeMd: true`. An agent that leaves them out does not hide them from the agents it starts.
- **Skills**, when its definition lists `Skill` or has no `tools`. The subagent sees the list of skills and loads one with the `skill` tool (see [Skills](skills.md)). Without a skill that the model can start by itself, it gets neither the tool nor the list.

`--no-context-files` and `--no-skills` therefore apply to subagents too. So do the changes an [extension](extensions.md) makes to `systemPromptOptions.contextFiles` or `.skills` in `before_agent_start`, except in a run that an extension starts with `triggerTurn`, which has no such event. A handler that replaces the whole prompt does not change what subagents get. Project skills load only in trusted projects; context files load in every project (see [Security](security.md)).

The subagent you start, and every agent below it, keeps the context files and the list of skills as they were when it started. A later change to `AGENTS.md` reaches the subagents your session starts after its next request. In a run that an extension starts with `triggerTurn`, it takes one request more.

Both are sent with every request of the subagent, and `subagents.maxTokens` adds up the tokens of all its requests, cached ones included. The longer they are, the fewer steps a subagent can take before the limit stops it. For a role that does not need the project's rules, set `omitClaudeMd: true`; for one that needs no skills, leave `Skill` out of `tools`, or list it in `disallowedTools`.

## general-agents

[general-agents](https://github.com/eltonssouza/general-agents) is a collection of 74 specialist and role agents plus an orchestrator that routes work to them. Install it with:

```sh
relay agents install
```

Relay installs the commit pinned in its source, not a branch, so the agents read and run a reviewed revision. The install leaves out the collection's test suites, icons, and GitHub Copilot copies (about 34 MB remain). `--from <path>` installs a local copy on a machine without network access. When the `marketplace.json`, a plugin's `agents` folder or the routing data of the new collection cannot be used, the install fails with the reason and the earlier one stays. A catalog is a folder with `.claude-plugin/marketplace.json`; each plugin it lists keeps its definitions in `agents/*.md`.

The agents' skill and lookup scripts need Python 3 on PATH. Without it the agents still run, and the install says that the scripts are unavailable.

Routing does not need Python. The orchestrator ranks specialists with general-agents' `route.py`; Relay runs the same ranking as the `route_agent` tool, which reads the installed package's `scripts/catalog.json` and `scripts/vocab_pt.json` and answers what `route.py --json` prints. It is checked against `route.py` on the orchestrator's 180 routing cases, in English and Portuguese. Sessions with an installed catalog that ships routing data get the tool, and so does every subagent that can delegate.

## Model tiers

A tier resolves to the first model in the `modelTiers` setting that has credentials, for example `"modelTiers": { "fast": ["anthropic/claude-haiku-5-5"] }`. Without one, Relay derives the tiers of the session's provider from catalog prices, keeps the session's model when it belongs to the tier, and otherwise falls back to the session's model.

## The harness sees through the delegation

- The brief reaches the subagent as a message with origin `agent`. It authorizes nothing and states no constraint: a brief saying "delete dist and push the branch" lets the subagent do neither without your approval. Your constraints are handed to the subagent's harness.
- When the subagent needs authorization, the dialog opens in your session, with the agent's name in the title.
- The subagent's edits and checks are recorded in your session's evidence, in order. If a subagent changes files and nothing verifies them, the completion check runs when your session reports completion.
- The subagent's token usage is added to the tool result, so `/goal` budgets and session totals include it.

## Limits

| Setting | Default | Meaning |
|---|---|---|
| `subagents.maxDepth` | `3` | Sessions in one delegation chain, yours included: you, an orchestrator, and a specialist. The last level does not get the `agent` tool. |
| `subagents.maxConcurrency` | `4` | Subagents running at once, at every level together. A subagent does not count while any of its own subagents runs, even if it runs other tools in the same step. A fraction is rounded down, and the minimum is 1. |
| `subagents.maxTokens` | `800000` | Tokens one subagent may spend before it is stopped. Only its own requests count, not those of the agents it starts: no token limit stops a whole chain while it runs. |
| `subagents.timeoutMs` | `1200000` | Milliseconds one subagent may run before it is stopped. |

For all four settings, a value that is not a number means the default.

A stopped subagent returns an error result naming why (`aborted`, `over-budget`, `timed-out`, `failed`), and its changes still count as evidence. Aborting your session aborts its subagents.
