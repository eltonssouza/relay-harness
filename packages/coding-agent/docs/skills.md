# Skills

Skills give Relay specialized instructions and supporting files for a particular kind of work. Relay advertises each available skill by name and description, then loads its full instructions only when the task calls for them.

Use a skill when a workflow needs more context than a prompt template but does not need a new executable integration point. Skills can bundle scripts, references, and assets alongside their instructions.

Relay implements the [Agent Skills specification](https://agentskills.io/specification). Most invalid fields produce warnings rather than stopping startup.

## Create a skill

A skill is a directory containing `SKILL.md`:

```text
pdf-tools/
├── SKILL.md
├── scripts/
│   └── extract.sh
├── references/
│   └── formats.md
└── assets/
    └── template.json
```

Start `SKILL.md` with frontmatter followed by direct instructions:

```markdown
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
---

# PDF tools

Read `references/formats.md` before converting a document. Run scripts relative to this skill directory.
```

The description determines when the model considers loading the skill. State both what the skill does and when it applies. Avoid descriptions such as “Helps with PDFs,” which do not provide enough routing information.

Use relative paths from the skill directory when referring to bundled files. Relay tells the model where the skill lives so it can resolve those paths.

## Understand how skills load

At startup, Relay scans configured skill locations and adds each skill’s name, description, and path to the system prompt. It does not add the full instructions.

When a task matches, the model calls the `skill` tool with the skill's name and follows the instructions it returns. When that tool is not active, for example because `--tools` does not name it, the model reads `SKILL.md` instead. This keeps detailed guidance out of context until it is needed. A model might fail to load a relevant skill, so use `/skill:name` when you need to force it.

Arguments after `/skill:name` are appended to the loaded instructions as a user request:

```text
/skill:pdf-tools extract report.pdf
```

The `skill` tool returns the first 2,000 lines or 50 KB and says where the rest is.

In `SKILL.md`, `${CLAUDE_SKILL_DIR}` stands for the skill's directory, for example in `node "${CLAUDE_SKILL_DIR}/scripts/extract.mjs"`. The `skill` tool and `/skill:name` replace it with the path, written with forward slashes. It is not replaced in the other files of the skill, or when the model reads `SKILL.md` itself.

The `skill` tool reads `SKILL.md` at each call. When the file no longer has a description, or declares another name, the tool returns an error instead of its text. A skill that an extension adds must therefore point to a file that declares the same name and has a description.

The `skill` tool comes from a built-in extension. Another [extension](extensions.md) that registers a tool named `skill` replaces it.

Set `disable-model-invocation: true` in frontmatter when a skill should be available only through its explicit command. Without the field, or with `false` or no value, the model may start the skill; any other value, such as the text `"true"`, counts as `true` and gives a warning. The `enableSkillCommands` [setting](settings.md) controls whether skill commands appear in interactive command discovery; manually entered `/skill:name` commands still work.

<a id="choose-where-it-loads"></a>

## Add it to Relay

Place the skill in your user or project skills directory. Directories containing `SKILL.md` are discovered recursively.

Relay also supports the Agent Skills locations `~/.agents/skills/` and `.agents/skills/`. Project `.agents/skills/` directories are discovered from the working directory through its ancestors, stopping at the repository root when one exists.

Relay accepts some standalone Markdown skills, but a directory containing `SKILL.md` is the portable form and should be preferred. See [Settings](settings.md#resources) and [Relay Packages](packages.md) for additional locations.

Project skills can instruct the model to run scripts or modify files. Review unfamiliar skills and their supporting files before granting project trust.

## Write portable frontmatter

The Agent Skills specification defines these fields:

| Field | Purpose |
|---|---|
| `name` | Command and display name |
| `description` | Routing description shown to the model |
| `license` | License name or bundled license file |
| `compatibility` | Environment requirements |
| `metadata` | Additional key-value metadata |
| `allowed-tools` | Experimental pre-approved tool list |
| `disable-model-invocation` | Hide the skill from automatic model selection |

Names use lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens. They can contain at most 64 characters; descriptions can contain at most 1024.

Relay neither requires nor warns when the declared name differs from the parent directory. Other Agent Skills implementations may enforce that requirement, so matching names remain the portable choice.

Malformed `SKILL.md` files and declared skills without descriptions are not loaded. Name collisions keep the first discovered skill and produce a warning.

## Validate and share a skill

Run Relay from a location where the skill is discoverable, then inspect the startup diagnostics and `/skill:name` command. Run `/reload` after editing a skill during an active session.

Use a [Relay package](packages.md) to distribute one or more skills through npm or git. Keep environment setup inside the skill and declare any required runtime dependencies in the package.

For examples, see the [Anthropic skills collection](https://github.com/anthropics/skills) and [Relay skills collection](https://github.com/badlogic/pi-skills).
