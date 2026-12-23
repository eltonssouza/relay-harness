# VS Code extension: a chat in an Activity Bar view, as a client of `relay --mode rpc`

- **Author(s):** to be set by the user
- **Status:** Draft (2026-12-21), split into a design and an implementation specification (D10).
- **Approval:** not approved. Each section whose heading says "(needs user approval)" is approved by the user separately; the marker is removed when the user approves it.
- **Blockers:** Q8 (the packager) and Q9 (name and icon) (see [Open questions](#open-questions)) block Phase 5 only. Q11 (delivery to a hidden webview) is closed by D24: the fallback is always built.
- **Date:** 2026-12-21
- **Base:** `develop` at `ff31679`, branch `feat/vscode-extension`. Line numbers cited below refer to commit `ff31679` unless a different source is named. Before changing the behavior described here, update this document; only then change the code.
- **Concept brief / issue:** none. Inputs are the user's answers recorded under [Decisions](#decisions-recorded-2026-12-21) and in [Open questions](#open-questions): strategy (a new package that is an RPC client, nothing existing removed), first delivery (chat in a webview), work on a new branch from `develop`.
- **Document set:** this document is the design: decisions, contracts at policy level, ADRs, risks, rollout, the file boundary and the order of work. The implementation plan and the file boundary stay in this document because the file boundary is the write allowlist for implementation (D21). The companion [implementation specification](vscode-extension-implementation.md) holds the per-phase contracts and is normative for field lists, the validation table, the DOM contract and user-visible texts.

Prerequisite: relay must already be installed on the machine that runs the extension host (Q6). The extension does not install, download or sign in to relay (Q7). Supported ways to run relay in this delivery: `relay` on `PATH`, `relay.executablePath` set to a standalone `relay` or `relay.cmd`, or set to a `cli.js` of a source checkout (development). How users obtain relay is outside this delivery (Q6).

## Decisions recorded (2026-12-21)

Choices the user made. They bind this document except D8 (open). D5 is not used (its content is D10).

| Id | Decision | Where it lands |
|---|---|---|
| D1 | Security: validate the format of each allowlisted command (drop extra fields; reject `images`, `parentSession` and webview ids that start with `host-`); the allowlist does not stop a compromised webview from sending `prompt` and answering its own `confirm`, recorded as a residual risk. No `sessionPath` check, no alignment-off warning, no native modal. | Message protocol, ADR-2, R1, R11 |
| D2 | Continuity: `retainContextWhenHidden: true`; when the view becomes visible the host re-posts the status and re-sends pending approvals (D24); Goal 3 lowered to "visible state kept while hidden, one-click restart with a fresh session (Q5)". Memory cost recorded, not measured. | Goal 3, Webview content, ADR-4, R13 |
| D3 | Keep Q7 and Q10. The first login happens outside VS Code. No `Relay: Open Terminal` command. | Problem, Non-goals, Settings and authentication |
| D4 | The Chat Participant API is out of scope because the user chose "chat in a webview". The technical comparison was not made. | ADR-1 |
| D6 | A `success: false` answer to a probe command is `failed/incompatible`, with relay's error text. The `Unknown command` text is not matched. `get_version` (G1) stays a proposal. | Spawning item 6, R2 |
| D7 | A1 to A3 checked against the official VS Code pages; a minimal F5 gate at the end of Phase 1; fallbacks written. | Assumptions, Phase 1 |
| D8 | Open, not decided: installing dependencies, regenerating the lockfile and building for the F5 gate. The plan lists them as steps that need the user's approval at implementation time. | Implementation plan, Verification |
| D9 | No `--approve`. Two trust layers are described. Risk "protected project resources skipped silently". | Spawning item 1, R12 |
| D10 | Structure: separate the design from the per-phase contracts. This document keeps decisions, ADRs, risks, the order of work and the file boundary (D21); `vscode-extension-implementation.md` holds the per-phase contracts. | Header, Implementation plan |
| D11 | Confirm re-send: the host keeps re-sending pending `confirm` records when a repeated `ready` arrives (webview reload or disposal). `retainContextWhenHidden: true` stays as decided in D2. | Message protocol, UI requests, ADR-4 |
| D12 | D1 stays as decided: format validation plus the documented residual risk; approval stays in the view. A non-modal host notification with Allow and Deny buttons is not adopted. | ADR-2 |
| D13 | The webview shows a Restart button in `idle` and in `failed/no_folder`. (2026-12-21) The folder-change part (the host stops relay, status `idle`, no automatic start) is superseded by D28. | Failure handling, implementation specification (DOM contract) |
| D14 | Restart, folder change (now VS Code's own restart of the extension host, D28) and `deactivate()` ask nothing when a run is active or an approval is pending. The effect (partial file edits stay on disk, a pending `confirm` is discarded) is recorded as R16 and checked in the F5 smoke. (2026-12-21) | Spawning item 7, R16, Verification |
| D15 | Session control is a `<select>` in the header; approvals are the desktop overlay with its queue, copied. R9 records the new divergence. (2026-12-21) | Webview content, R9, implementation specification (Phase 3) |
| D16 | Success measure: no aspiration without a number. No production signal exists (no telemetry, a stated constraint); the smoke records start-up time on Windows and in a remote window, without a gate. (2026-12-21) | Success measure, Verification |
| D17 | The webview keeps its 30 s request deadline, with `prompt` exempt. Its visible effect is stated; `rpc.ts` stays a divergence from the desktop copy. (2026-12-21) | Spawning item 9, R9 |
| D18 | The name `failed/incompatible` stays (D6) and is defined as "a probe command was refused". (2026-12-21) | Terms, Spawning item 6 |
| D19 | A6 (a hidden retained webview receives `postMessage`) is checked at the Phase 1 F5 gate with the stub view (hide it, show it, compare what the page received with what the host posted) when D8 is approved, and at smoke item 5. The result is recorded; it does not change what is built (D24). (2026-12-21) | Phase 1, ADR-4, R5, R17, Q11, implementation specification (Phase 1 stub) |
| D20 | ADR-1 wording only: not changing `coding-agent` is the user's constraint and the copies are its consequence; the cost of extracting them later is stated. No drift test and no shared-package comparison. (2026-12-21) | ADR-1, R9 |
| D21 | The implementation plan and the file boundary stay in this document, with tightened text; the file boundary is the write allowlist for implementation. (2026-12-21) | Header, Implementation plan |
| D22 | `steer` joins the allowlist (12 commands) and the copied `app.ts` keeps the desktop's call to it while streaming; the divergence "`prompt` with `streamingBehavior`" is removed. (2026-12-21) | Message protocol, R9, implementation specification (validation table, Phase 3) |
| D23 | If the F5 gate fails A1 (the `.cjs` main), the implementer applies the fallback and records it in the pull request; if it fails A2 (the `webview` view type), the implementer stops and asks the user. (2026-12-21) | Assumptions, Phase 1 |
| D24 | The A6 fallback is always built, with no condition: the host always constructs `resend()`. When the view becomes visible it re-posts the current status and re-sends only the pending `confirm` records, deduplicated by id; a status `ready` that repeats in a document that is already `ready` does not hydrate again. `retainContextWhenHidden` stays (D2). The smoke records whether the screen is stale after a hide (item 5); no rehydration is added. It replaces the conditional of D19. (2026-12-21) | Message protocol, UI requests, ADR-4, R5, R17, Q11, Phases 2 and 4, implementation specification (`chat-bridge.ts`, `view-provider.ts`, `app.ts`) |
| D25 | The design review stopped after round 4; only real defects were applied; the user accepts the remaining Major findings as risk (2026-12-22) | Whole design |
| D26 | The user approved three host hardening changes (2026-12-22). (1) H-1: on win32 relay is spawned with `NoDefaultCurrentDirectoryInExePath=1` added to the environment, because the npm `relay.cmd` shim runs a bare `node` through `cmd.exe` with the workspace as cwd, so a `node.cmd` or `node.exe` there would run. Accepted side effect: relay's tools inherit the variable, so in `cmd` shells a script in the current directory needs `.\`. (2) M-1: on win32 a `relay.executablePath` is accepted only with the extension `.js`, `.mjs`, `.cjs`, `.exe`, `.com`, `.cmd` or `.bat`, because for another file `cross-spawn` reads a shebang and resolves its interpreter by bare name in the workspace first. (3) L-2: the CSP adds `form-action 'none'; base-uri 'none'`, which `default-src` does not cover. | Spawning and supervising relay, How the relay binary is found, Webview content, R14, implementation specification (Phase 2) |
| D27 | On win32 the `PATH` lookup (for `relay` and for `node`) tries only the `PATHEXT` entries `.exe`, `.com`, `.cmd` and `.bat`, in any case and in `PATHEXT` order, and uses `.EXE;.CMD` when `PATHEXT` is unset, empty or holds none of the four: for another file (`relay.js`, `.vbs`, `.py`) with a shebang, `cross-spawn` would resolve the interpreter in the workspace. The other risks found with it are accepted and not fixed (R18 to R20). The user approved (2026-12-22) | How the relay binary is found, R18 to R20, implementation specification (Phase 2) |
| D28 | A change of the first workspace folder is left to VS Code, which restarts the extension host (`onDidChangeWorkspaceFolders` does not fire for it, `@types/vscode` `index.d.ts`): `deactivate()` stops relay, and relay starts in the new folder when the view resolves. The listener, `firstFolderKey` and `folderChanged()` could never run and are removed. It supersedes the folder-change part of D13. The user approved (2026-12-22) | Session and workspace cwd, Spawning items 7 and 8, Failure handling, R16, Verification, implementation specification (Phases 2 and 4) |
| D29 | A stdout line that is not JSON is logged by its length only, never its content: stdout holds the conversation, and a half-written record at exit would put it in the log. stderr handling is unchanged. The user approved (2026-12-22) | Split between extension host and webview, Spawning item 4, implementation specification (Phase 2) |

## Overview (needs user approval)

Add `packages/vscode`, a VS Code extension that starts `relay --mode rpc` as a child process and shows a chat in an Activity Bar view: conversation, model and thinking-level pickers, a session selector, streamed text, tool calls with their results, and the harness's approval request. It mirrors `packages/desktop`, which is the same kind of client for Tauri. No agent logic moves into the extension, and nothing existing is removed or downgraded.

## Terms and codes

Codes: **D-n** is a row of "Decisions recorded"; **Q-n** a row of "Open questions"; **G-n** a row of "RPC gaps"; **R-n** a row of the risks table; **A-n** an item of "Assumptions"; **F5** the Extension Development Host launch (F5 in VS Code). Q1 is the publisher, Q2 the `engines.vscode` floor, Q8 the packager (`@vscode/vsce`), Q9 the package name and icon, Q11 delivery to a hidden webview.

- Assumptions in one line each: A1 VS Code loads a `.cjs` main from a package whose `type` is `module`; A2 a `views` entry accepts `type: "webview"`; A3 `--vscode-*` CSS variables exist in webviews; A4 `view.show(true)` reveals a hidden view; A5 relay with no flags starts a fresh session; A6 a hidden retained webview receives `postMessage`; A7 relay exits when its stdin closes after the host dies. Gaps: G1 no version command, G2 no command to change cwd, G3 `get_messages` lacks the partial message. D8 is the open decision on installs, the lockfile and builds. R16 is the risk of stopping with a run in progress; R17 the risk of messages dropped to a hidden webview.
- **ADR** is an architecture decision record (section "Alternatives considered"). **CSP** is the Content-Security-Policy of the webview page. **JSONL** is one JSON object per line. **VSIX** is VS Code's extension package file and **vsce** its packager. **Drift** is two copies of the same code diverging. **Bridge** is the host class `ChatBridge` between the webview and the relay process. **Wiring** is code that only connects parts.
- **`ready`** names two things. The **`ready` message** is what the webview sends to the host when its document has loaded. **Status `ready`** is the host's status value after the probe succeeded. The text says which one.

- **Relay** is the agent CLI of this repository (`README.md`). The user installs it; the extension starts it (Q6).
- **Harness** is the verification and authorization layer inside relay. A **pillar** is one independent check of the harness. **Alignment** is the pillar that asks the developer before a risky tool call; it is on by default (ADR-2). **Approval** is the `confirm` request that the alignment pillar raises. Two other uses are marked in the text: the "(needs user approval)" marker on a section is the user's sign-off on the document, and "needs approval" on a plan step (D8) is the user's authorization to run it.
- **RPC** is `relay --mode rpc`: JSON lines on stdin and stdout. **Preflight** is what relay checks before it answers a `prompt` command (`rpc-mode.ts:400-419`). **Steer** is the command that sends a message to a run in progress; relay delivers it after the current turn's tool calls, before the next model call (`rpc-commands.md`, `steer`).
- **Run** is the span between the relay events `agent_start` and `agent_end` (the desktop treats them so, `packages/desktop/src/app.ts:288-297`).
- **Extension host** is the Node process in which VS Code runs extensions. **Webview** is the sandboxed page VS Code shows inside the Relay view; it runs separately from the extension host. **Webview view** is a webview shown in a sidebar container (as opposed to a webview panel in the editor area). **View** is the Relay view in the Activity Bar (the webview view); the text uses "view" for it, and "panel" only for the editor-area webview panel and the desktop's harness panel.
- **Protected project resources** are the project files relay loads only after a trust decision: `.relay/settings.json`, `.relay/mcp.json`, `.relay/extensions|skills|prompts|themes`, `.relay/SYSTEM.md` and `APPEND_SYSTEM.md`, and project `.agents/skills` (`packages/coding-agent/docs/security.md`, "Resources protected by project trust", lines 33-55). Skipping them means the project's skills, MCP servers, extensions and settings do not apply, while `AGENTS.md` and `CLAUDE.md` still load (`security.md` line 57).
- **Allowlist** is the fixed list of RPC command types, each with the fields it may carry, that the webview may cause the host to send. The list of files an implementation may write is the **file boundary**.
- **`ui-N` and `host-N`** are request ids. The webview's request layer generates `ui-<random>-<counter>` (written `ui-N` for short; `<random>` is drawn once per document, so a reloaded document cannot collide with a command still unanswered) for the commands it sends; the host's process wrapper generates `host-1`, `host-2`, ... for its own requests (the probe). The host rejects a webview command whose id starts with `host-`, so a response to a host request cannot be forged.
- **Probe** is the pair of commands the host sends right after spawn to check that relay answers (`get_state`, `list_sessions`). **Status machine** is the host's single state value (`idle`, `starting`, `ready`, `failed`, `exited`) shown to the webview. `failed/incompatible` means a probe command was refused (relay answered `success: false`).
- **Stub** is a minimal placeholder file that a later phase replaces. **Hydration** is the set of requests the webview makes when its status becomes `ready` (from no status, or from any other state) to rebuild the screen from relay's state. **Circular buffer** is a fixed-size buffer that drops its oldest entry when full (used for stderr).
- **F5 gate** is the check at the end of Phase 1: VS Code started with `--extensionDevelopmentPath` (the Extension Development Host) to verify A1 to A3 and record A6 before the rest is built.
- **Phase 5** is the deferred packaging phase.

## Problem (needs user approval)

- Relay runs as a terminal UI and as a desktop window (`packages/desktop/README.md`). A developer who works in VS Code has to leave it, or use the integrated terminal, to talk to the agent. The desktop app is a separate window, not a VS Code view, so it does not remove that step.
- A terminal gives the extension host no structured events or protocol access, so the extension cannot answer approvals outside the terminal or later add editor features such as diffs or selections.
- `docs/rpc.md` names IDEs as an intended RPC client (`packages/coding-agent/docs/rpc.md`, line 3), and `packages/desktop` shows the protocol can carry a chat with a conversation, pickers, a session list, tool calls and approvals. No VS Code client exists.
- Not solved by this delivery: the first sign-in. Relay's login runs in its terminal UI (`/login`), so a user who has no credentials leaves VS Code once to sign in (decision D3, Q7). The extension then uses what relay stored.

## Goals and non-goals (needs user approval)

**Goals**
1. A chat in an Activity Bar webview view: send a prompt, see streamed text, see each tool call and its result, stop a run, pick the model and thinking level, start a new session, switch to a listed session.
2. Answer the harness's approval (`confirm`): a blocked call stays pending until answered, until the run is aborted, or until relay exits (relay's `confirm` has no timeout, `harness-core.ts:112-119`). The approval is shown while the view is visible; while it is hidden, the re-send when the view becomes visible shows it even if a hidden webview drops messages (A6, D24, R17). A restart, a change of the first workspace folder or `deactivate()` discards it (D14, D28, R16). Deny is the focused choice and Escape denies (inherited from the desktop copy; the webview test must cover it); no answer is invented.
3. Show a visible state after a relay crash or a missing binary, and keep the screen while the view is hidden: a crash or a missing binary shows a state with a one-click restart that starts a fresh session (Q5). A crash does not resume the interrupted session.
4. Keep agent logic in relay. A feature the extension needs and RPC lacks becomes an RPC command first.
5. A fixed command surface for the webview (12 allowlisted commands; the limit of the allowlist is in ADR-2 and R11): a CSP with `default-src 'none'`, model text set with `textContent` only, and a fixed allowlist of commands it can cause.
6. Designed for Windows, macOS, Linux and remote workspaces (SSH, WSL, container), where relay runs next to the files. Checked: unit tests in CI on Linux (`pr-ci.yml`) and the manual smoke on the platform the implementer uses; macOS and remote windows are checked only when someone runs the smoke there (the pull request records the platform and the VS Code version).

**Non-goals (first delivery)**
- Editor integration: native diffs, inline edits, code actions, selection or file context, `@file` mentions.
- Sign-in UI (`login`, `logout`): the first login happens outside VS Code (D3). Also: harness panel, harness settings dialog, subagent panel, compaction, fork, clone, tree, export, the `bash` command and slash-command discovery.
- Bundling or downloading the relay binary. The user installs relay; the extension finds it.
- Publishing to a marketplace, a release workflow job, extension signing.
- Changes to `packages/desktop`, `packages/coding-agent` or any Rust crate.
- Multi-root workspaces beyond using the first folder (Q3).
- Images in prompts, and an editor for `editor` requests.
- An env-var setting (Q10) and a `Relay: Open Terminal` command (D3).

**Success measure** (D16)
- Automated: the host and webview test suites pass on the scripted fake relay, including crash, missing binary, reload and approval cases (Tests, by class).
- Manual, in a real VS Code with the Extension Development Host (F5): the numbered checklist under Verification. Not automated.
- No signal exists after release: the extension has no telemetry (a stated constraint), so use is observed only through issues. This is accepted, not mitigated.
- The smoke records the time from view open to `ready` on Windows and in a remote window. There is no pass limit: the 15 s probe limit and the other defaults are unmeasured (Spawning item 9).

## Proposed design (needs user approval)

### Architectural drivers

| Priority | Attribute | Scenario | How checked |
|---|---|---|---|
| 1 | Safety | A message from the webview that is not on the allowlist (for example `bash`, `export_html`, `login`) never reaches relay's stdin, and an allowlisted command never carries `images`, `parentSession` or a `host-` id (R11). | `chat-bridge.test.ts` (allowlist and validation cases) |
| 2 | Isolation | When relay exits unrequested, the notice is shown when the `exit` event arrives (no numeric target), and the extension host and other extensions keep running. | `relay-process.test.ts` (crash) and smoke item 4 |
| 3 | Maintainability | The extension contains no agent logic; every command it sends exists in `rpc-types.ts`, enforced by a test. | the allowlist contract test |
| 4 | Portability | Binary lookup works with `relay.exe`, `relay.cmd` and a `cli.js` entry on Windows, and with `relay` on Linux and macOS. | `resolve-command.test.ts` and smoke on Windows |
| 5 | Delivery | No runtime dependency ships in the extension: every package is a devDependency bundled by esbuild. | `manifest.test.ts` and the build |

The order is the order of damage to the user: an unintended command to a process that edits files, a hang of the host, drift, a platform that cannot start it, a delivery cost.

Latency and scale are not measured (D16): one local process per VS Code window, one user, and the cost of rehydrating a long transcript is unknown (R10). The host adds one `postMessage` hop per protocol line; no batching in the first delivery. The host's line splitter has no size ceiling in v1, as relay's own reader (`packages/coding-agent/src/modes/rpc/jsonl.ts` keeps an unbounded buffer); large tool output is a volume risk (R15).

### C4 views

Level 1, context:
```mermaid
flowchart LR
  Dev[Developer] --> VSC[VS Code window]
  VSC -- webview + extension host --> Ext[Relay extension]
  Ext -- JSONL over stdio --> Relay[relay --mode rpc]
  Relay -- HTTPS --> Prov[Model providers]
  Relay <--> Files[Workspace folder, agent dir: sessions, settings.json, auth.json]
```

Level 2, containers:
```mermaid
flowchart LR
  subgraph VSCode[VS Code window]
    subgraph Host[Extension host, Node]
      EXT[extension.ts] --> VP[view-provider.ts]
      VP --> CB[chat-bridge.ts]
      VP --> HT[html.ts]
      CB --> RP[relay-process.ts]
    end
    WV[Webview: main.ts, app.ts, render.ts, rpc.ts, host-bridge.ts]
    SH[shared/protocol.ts]
  end
  VP <-- postMessage --> WV
  RP <-- stdin/stdout JSONL --> R[relay process]
  SH -.types and constants.- CB
  SH -.types and constants.- WV
```

Level 3, components of the extension (all under `packages/vscode/src/`):

| Component | Runs in | Responsibility | Imports `vscode` |
|---|---|---|---|
| `shared/protocol.ts` | both (types and constants) | Host-webview message types, view id, allowlist with field shapes | no |
| `host/jsonl.ts` | host | LF-only line splitter and serializer (adapted from relay's) | no |
| `host/resolve-command.ts` | host | Find the relay command: setting, then `PATH` | no |
| `host/relay-process.ts` | host | Spawn, write with backpressure, split lines, own request ids (`host-N`), stop with grace then kill tree, stderr tail | no |
| `host/chat-bridge.ts` | host | Start-up probe, status machine, allowlist and command validation, pending approvals, auto-cancel of unsupported UI requests, forwarding; calls the injected `notifyApproval` | no |
| `host/html.ts` | host | The webview HTML and its CSP | no |
| `host/view-provider.ts` | host | `WebviewViewProvider`; connects a webview to the bridge; `reveal` | yes |
| `host/extension.ts` | host | `activate`/`deactivate`, settings, commands, output channel; implements `notifyApproval` | yes |
| `webview/main.ts`, `app.ts`, `render.ts`, `rpc.ts`, `host-bridge.ts`, `styles.css` | webview | The chat screen (a reduced copy of `packages/desktop/src`) | no |

Only the two `yes` files cannot be unit-tested without VS Code; they contain only wiring and two helpers, `notifyApproval` and `reveal`, and are covered by the manual smoke. Their contracts, and the start, attach, restart and stop sequences of the bridge, are in the implementation specification.

### Split between extension host and webview

- **Host** owns the process, the allowlist, the approval bookkeeping and everything that needs `vscode` or Node. It parses each stdout line as JSON and forwards the parsed value; a line that is not JSON is dropped and only its length is logged (D29): stdout carries only protocol records (`docs/rpc.md`, "Framing"), and they hold the conversation.
- **Webview** owns rendering and request correlation for its own commands (`ui-N` ids, as `packages/desktop/src/rpc.ts`). It receives the workspace folder path (the cwd in status `ready`) and the text relay sends, and it cannot reach the network or the workspace (CSP and `localResourceRoots` below).

### Spawning and supervising relay

1. **When and trust:** the first time the webview view resolves (after the user opens it), never at activation. Activation only registers the provider and commands. Two trust layers apply, in order:
   - VS Code workspace trust. The manifest sets `capabilities.untrustedWorkspaces.supported` to `false`. The VS Code workspace trust guide says such an extension "will remain disabled until Workspace Trust is granted" and is not activated until trust is given; the workspace trust page says the workbench shows a banner and a Restricted Mode badge in the status bar (pages in Evidence).
   - Relay's own project trust. Once the extension runs, relay applies its saved decision or `defaultProjectTrust`; in RPC mode it cannot show the trust prompt. `"always"` loads protected project resources (defined in Terms); `"ask"` or `"never"` skips them (`packages/coding-agent/docs/security.md`, "Project trust without an interactive prompt", lines 75-83). The extension does not pass `--approve` (D9), so a user whose relay setting is `ask` or `never` gets relay without those resources and sees no notice about it (R12). Passing `--approve` would override relay's own trust model, which VS Code workspace trust does not replace.
2. **Command:** `resolve-command.ts` result plus `--mode rpc`. No other arguments: no `--approve` or `--no-approve`, no `--session*` flag, so each VS Code window starts a fresh session as the CLI does (`docs/cli.md`: `--continue` is explicit; Q5).
3. **Spawn options:** `cwd` = the workspace folder; `env` = the extension host's `process.env`, unchanged except that on Windows `NoDefaultCurrentDirectoryInExePath=1` is added (D26, R14). On Windows the spawn goes through `cross-spawn`, which handles `.cmd` shims without `shell: true`, as `spawnProcess` does (`packages/coding-agent/src/utils/child-process.ts:25`: `crossSpawn` on win32, node spawn elsewhere, verified). Elsewhere `node:child_process.spawn`. The full option set and the `cross-spawn` version are in the implementation specification.
4. **Reading:** stdout is read continuously with the LF-only splitter (`docs/rpc.md`: do not use `readline`). stderr goes to a `LogOutputChannel` named "Relay" and into a 20-line circular buffer used in crash notices. Stdout content is never logged (it holds the conversation); a line that is not JSON is logged by its length only (D29).
5. **Writing:** one JSON object plus `\n` per command; if `write` returns false, further writes wait for `drain` (`docs/rpc.md`: "Honor stdin backpressure").
6. **Start-up probe:** after spawn, the host sends `get_state` and `list_sessions` with ids `host-1` and `host-2`. Success of both sets the status to `ready`. A `success: false` answer to either sets `failed/incompatible` (D6, D18): a probe command was refused, and the notice shows relay's own error text; the text `Unknown command` is not matched. There is no version command (gap G1). A process that exits before it answers the probe ends in `failed/spawn_error` with the stderr tail (or `failed/not_found` when the executable is missing), with one status change. No answer within 15 s kills the process and sets `failed/spawn_error` (detail: the process did not answer).
7. **Stop:** used on restart and on `deactivate()`, which VS Code also calls when it restarts the extension host after a change of the first workspace folder (D28). None of them asks the user: an active run (its partial file edits stay on disk) and a pending `confirm` are discarded (D14, R16).
   - Normal stop: close stdin. Relay shuts down on stdin end (relay's stdin-end handler calls `shutdown`; `docs/rpc.md`, "Shutdown"; line numbers in Facts); code read, not tested with a dead host (A7).
   - If the process has not exited after 5 s, kill the process tree (the Windows form follows `killProcessTree` in `packages/coding-agent/src/utils/shell.ts`, see "Reuse and divergence"; it is in the implementation specification, Phase 2); elsewhere `SIGKILL` to the child.
   - Dead host: if the extension host dies, the pipes close and relay sees stdin end and exits after its own shutdown (relay awaits its own shutdown before exit; A7 and Facts).
   - `deactivate()`: VS Code's time limit for it is not verified; if the kill does not run, the stdin-end path still stops relay.
8. **Status machine:** the machine has these transitions; any pair not listed is not possible. `exited` is an unrequested exit (code or signal, stderr tail). A requested stop produces no `exited` status. The webview offers Restart in `idle` (D13).

   | From | Event | To |
   |---|---|---|
   | idle | view resolves (attach) or Restart | starting, or `failed/no_folder`, or `failed/not_found` when the folder or command cannot be resolved |
   | starting | both probe commands succeed | ready |
   | starting | a probe command answers `success: false` | failed/incompatible |
   | starting | exit before the probe is answered, or no answer in 15 s | failed/spawn_error (`failed/not_found` for a missing executable) |
   | ready | unrequested exit | exited |
   | ready | a command answers `success: false` | no change: the caller's request rejects |
   | starting, ready, failed, exited | Restart (button or palette command; from `idle` see the first row) | idle, then starting |
   | any | `deactivate()` | idle (relay stopped) |
   | failed, exited | `relay.executablePath` changes | idle, then starting |
   | starting, ready, failed, exited | the view resolves again (a new webview is attached) | no change; the new webview's `ready` message gets the current status |

   Rule after `ready`: a refused command never changes the status; only an exit does. Opening a folder while the status is `failed/no_folder` changes the first folder, so VS Code restarts the extension host and relay starts when the view resolves (D28).
9. **Timeouts, two layers on different paths:**

   | Layer | Covers | Value | Does not cover | Visible effect |
   |---|---|---|---|---|
   | Host `request()` | host-owned requests (`host-N`, the probe) | 15 s | webview commands | no answer: kill, `failed/spawn_error` (detail: did not answer) |
   | Webview request layer (D17) | `ui-N` commands | 30 s | `prompt` (relay answers it only after preflight, see Terms) | the request rejects with `request timed out`; the caller shows a toast or reverts its picker (Phase 3 gives every caller a failure path) |
   | Stop | closing stdin | 5 s | | then the process tree is killed |

   Silence rule per command: probe commands (`host-N`) are limited by the host (15 s); `prompt` has no limit in either layer; every other webview command is limited by the webview only (30 s); the host never times out a webview command.

   Why it exists: the host answers a command only when the pipe is closed or the status is not `ready` (Message protocol), so a relay that is alive but silent would leave requests pending forever. The deadline is the one place where `rpc.ts` differs from the desktop copy in timing (R9). The 15 s, 5 s and 30 s values are chosen, not measured; the smoke records start-up time (D16). A cold start slower than 15 s is reported as `failed/spawn_error` with "did not answer"; if the smoke records a start-up above half of the limit, raise the constant (a one-line change).

### Reuse and divergence

The extension copies, rather than imports, these existing pieces because `packages/coding-agent` exports only `.` and `./rpc-entry` and importing `.` loads the whole agent; exporting them would change `coding-agent`, which the user excluded (Non-goals, Q4, D20).

| Existing code | Copied into | Control |
|---|---|---|
| `serializeJsonLine`, `attachJsonlLineReader` (`packages/coding-agent/src/modes/rpc/jsonl.ts`; it exports those two functions only, no class) | `host/jsonl.ts` (adapted: a splitter class with `push` and `end` built on the same rules) | Header comment "adapted from <path>"; `jsonl.test.ts` migrates the four cases of `packages/coding-agent/test/rpc-jsonl.test.ts` (listed in the specification) |
| `killProcessTree` (`packages/coding-agent/src/utils/shell.ts:187`), regression test `test/suite/regressions/6596-taskkill-enoent.test.ts` | the kill path of `host/relay-process.ts` | Header comment; a test that a missing taskkill does not crash the host |
| `spawnProcess` (`packages/coding-agent/src/utils/child-process.ts:25`) | spawn choice in `relay-process.ts` | Header comment; a test of the Windows spawn and kill choice with injected functions |
| `packages/desktop/src/{rpc,render,app}.ts` and the `Bridge` interface in `bridge.ts` | `webview/*` | Q4 (copy now, extract later); R9 lists the planned divergences and the extraction trigger |
| `findExecutableOnPath` (`packages/coding-agent/src/utils/shell.ts:24`) | not reused | Module-private (no `export`) and it runs `where` or `which` as a subprocess; `resolve-command.ts` walks `PATH` itself with injected file checks. Spawning the bare name `relay` through `cross-spawn` is not used either: `cross-spawn` resolves the name with `which` after switching to the spawn `cwd`, and on Windows `which` tries the current directory first (`node_modules/cross-spawn/lib/util/resolveCommand.js`, `node_modules/which/which.js`, read 2026-12-21), so a `relay.cmd` inside the workspace would run before `PATH` is searched. The extension passes the full path it resolved |
| `killProcessTree` in `packages/mcp/src/transports/stdio.ts:17` | not reused | Private to that file, takes a child and a signal, calls `taskkill` by name (line 23) and imports `cross-spawn` (line 3); a different job from the System32 call above |

### How the relay binary is found

Order, first hit wins; no fallback past an explicit setting:

1. Setting `relay.executablePath`, if non-empty. Must be an existing absolute file path, and on Windows must have the extension `.js`, `.mjs`, `.cjs`, `.exe`, `.com`, `.cmd` or `.bat` in any case (D26), else `failed/not_found` listing the path. A path ending in `.js`, `.mjs` or `.cjs` is a Node entry (for example `packages/coding-agent/dist/cli.js` of a source checkout, which is how the F5 smoke runs against a checkout before any release): the command is `node` from `PATH` with that path as first argument; `node` must satisfy the repository's `engines.node >=22.19.0` (root `package.json:63`), and a missing `node` is reported as `not_found` for `node`, not for relay. Any other accepted path is run directly (a standalone `relay`, on Windows `relay.exe` or `relay.cmd`). The `.js`/`.mjs`/`.cjs` branch is for development (running a source checkout, as the F5 smoke does); end users use the other two paths.
2. `relay` on `PATH`. On Windows each directory is tried with each `PATHEXT` extension that is `.exe`, `.com`, `.cmd` or `.bat` in any case, in `PATHEXT` order (D27; default `.EXE;.CMD` when `PATHEXT` is unset, empty or holds none of the four), reading the variable case-insensitively; on other platforms the plain name.
3. Nothing found: `failed/not_found`, with every directory tried, and a button to open the setting. The message also says that in an SSH, WSL or container window (`extensionKind: workspace`) the lookup uses the remote host's `PATH` and environment, which can differ from the user's local shell.

The setting has scope `machine`, so a repository's `.vscode/settings.json` cannot choose the executable (contribution-points reference: `machine` settings are set only in user or remote settings). The extension ships no binary in this delivery; the standalone binaries exist only as release-workflow artifacts (`.github/workflows/release.yml`, lines 3-5), which is why bundling is deferred (Q6).

### Message protocol between host and webview

Defined once in `src/shared/protocol.ts`; the TypeScript shapes are in the implementation specification ("Shared reference"). Kinds:

| Direction | Kind | Purpose |
|---|---|---|
| webview to host | `ready` message | the webview document finished loading |
| webview to host | `rpc` | one RPC command for relay, subject to the rules below |
| webview to host | `ui_response` | the developer's answer to an approval (`confirm`) |
| webview to host | `restart` | start relay again (fresh session, Q5) |
| webview to host | `open_settings` | open the `relay.executablePath` setting |
| host to webview | `status` | the host's status value (`idle`, `starting`, `ready` with the cwd, `failed` with a reason and detail, `exited` with code, signal and stderr tail) |
| host to webview | `rpc` | one parsed stdout record from relay |
| host to webview | `notice` | a one-line host notice, shown as a toast |

The failure reasons are `no_folder`, `not_found`, `incompatible` and `spawn_error`.

Rules the host enforces (all unit-tested, Tests below). The implementation specification is normative for the per-type fields, the validation table, and the exact texts; this section states the policy.
- A message that is not an object with a known `kind` is dropped and logged.
- `rpc.command.type` must be in the allowlist (12 commands): `prompt`, `steer`, `abort`, `new_session`, `get_state`, `get_messages`, `get_available_models`, `set_model`, `get_available_thinking_levels`, `set_thinking_level`, `list_sessions`, `switch_session`. Anything else is answered to the webview with a failed `response` (error `Command not allowed`) and not sent.
- Format validation (D1) of an allowlisted command: the host builds a new object from the fields the allowlist declares for that type and drops every other field. A command that carries `images` or `parentSession` is rejected, not trimmed. A command with a missing required field or a field of the wrong type is rejected. A webview-supplied `id` that is not a string, or that starts with `host-`, is rejected. Each rejection is answered `Command not allowed`. `sessionPath` is checked only to be a non-empty string: the host does not compare it with `list_sessions`, so a compromised webview can switch to any session file path relay accepts. The per-type fields and the validation table are in the implementation specification.
- While status is not `ready`, an allowed command is answered with a failed response (error `relay is not running`).
- `ui_response` is turned into the relay request by the host, only for an id in its pending map (mapping table in the implementation specification, "Shared reference"). The webview cannot add fields. The pending map exists for the re-send (D11), exit cleanup and dropping unknown ids; it is not a security boundary (R11). The translation stays so that the copied `app.ts` keeps the desktop's `extension_ui_response` call (Q4).
- Responses with ids starting `host-` are consumed by the host; everything else is forwarded. A response without an id (relay answers an unparsable line this way, `rpc-mode.ts:911-916`) is forwarded; the webview's request layer matches no pending request and hands it to its event listener, which has no case for `response` and ignores it (`packages/desktop/src/rpc.ts`, `receive`).
- The webview posts the `ready` message each time its document loads (first load, reload, or recreation after disposal). The host answers with the current status and, when the status is `ready`, re-sends every pending `confirm` (the document was reloaded or disposed, so its approval overlay is gone; D11). A webview that receives status `ready` hydrates (`get_state`, `get_messages`, `list_sessions`, `get_available_models`, `get_available_thinking_levels`) unless its document was already `ready`: a status `ready` repeated in the same document changes nothing, so the fallback below adds no hydration. The webview ignores a `confirm` whose id is already open or queued, so a re-send never shows a second overlay (a change from the desktop copy, R9). It removes an open approval overlay and empties its queue when the status leaves `ready` and on `agent_end` (R9).
- Fallback (D24), always built: whenever the view becomes visible, the host posts the current status and, when it is `ready`, re-sends every pending `confirm`, without waiting for a `ready` message. It runs whether or not a hidden webview receives messages (A6), so no condition decides it, and the dedupe by id makes the repeat harmless. It re-sends nothing else: events streamed while the view was hidden are not replayed (R17).
- The host clears its pending approvals when relay resolves them without the host's answer: on the `agent_end` event, on a successful response to `abort`, on exit and on stop. Relay resolves a pending `confirm` itself when a run ends or is aborted (`rpc-mode.ts:103-119`) and tells the client nothing, so without this a stale `confirm` would be re-sent on every `ready` message. A record's `timeout` field is not read: relay resolves such a request at that time and the host drops the entry at the next of these events (the harness's own `confirm` passes no timeout).
- While streaming, the webview sends the `steer` command, as the desktop does (`rpc-commands.md`, `steer`); `follow_up` is not needed.
- `new_session` and `switch_session` during a run or a pending approval: the host adds no guard (as the desktop). Relay's handling of its own pending request on a session change is not verified (Not verified); smoke item 18 records it.

### UI requests from relay (approvals)

`extension_ui_request` records are handled by the host, by `method`:

| Method | First delivery |
|---|---|
| `confirm` | Stored in the pending map and forwarded. If the view is not visible or no webview is attached, the host calls `notifyApproval()` (reveal the view with `view.show(true)` and a non-modal `showWarningMessage` whose button reveals the view). The webview shows one approval overlay at a time and queues the others (D15). A repeated `ready` message, and every time the view becomes visible, re-send pending records (Message protocol, D11, D24); whether a hidden retained webview also receives the record directly is assumption A6. The harness raises `confirm` only while its `alignment` pillar is on (ADR-2, R11). |
| `notify` | Forwarded; shown as a toast. |
| `select`, `input`, `editor` | Answered by the host with `cancelled: true` immediately; the webview gets a `notice` saying an extension asked for input and it was cancelled. Otherwise the agent would wait forever; no UI for them yet. |
| `setStatus`, `setWidget`, `setTitle`, `set_editor_text` | Dropped (fire and forget, `rpc-extension-ui.md`). |

The harness's `confirm` has no timeout (`harness-core.ts:112-119` passes none), so an unanswered approval blocks the call until the developer answers, as in the TUI. On process exit the pending map is cleared. No relay process remains to wait for the answer, and a new process has no pending request; by `rpc-mode.ts:922-937` relay ignores an `extension_ui_response` whose id is not pending, so a late answer after a restart does nothing (code reading, not tested).

### Webview content, CSP and capabilities

- `html.ts` returns a page with `Content-Security-Policy: default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'`. The last two are explicit because `default-src` does not cover them (D26). No `img-src`, `font-src`, `connect-src`: nothing else loads. No inline script or style. A new random nonce (16 bytes, base64) is generated per resolve. The copied UI uses no inline style or HTML insertion (checked 2026-12-21: no inline style or HTML insertion in the desktop sources; the search terms are in the implementation specification, Phase 3), and the stylesheet is a linked file, so `style-src ${cspSource}` suffices.
- Webview options: `enableScripts: true`, `localResourceRoots: [<extension>/dist/webview]` (the default would include the workspace, per the webview guide), `enableCommandUris` left at its default (off), no `portMapping`. `retainContextWhenHidden: true` (D2, ADR-4) is not a webview option for a view: it is set as `webviewOptions.retainContextWhenHidden` in the third argument of `registerWebviewViewProvider` (`@types/vscode` 1.150.0, `registerWebviewViewProvider`; lines in Facts). Without it the document is deallocated when the view is hidden and recreated when shown (`WebviewViewResolveContext` documentation; lines in Facts). Memory cost: R13.
- Screen: the desktop chat screen reduced to a header (title, session name with the folder, session selector, model and thinking pickers, New session), the conversation, the composer with Stop, the approval overlay with its queue, toasts and notices (D15). Removed from the desktop copy: the sidebar session list, the accounts dialog, the harness panel and harness settings dialog, and the input and select dialogs. The names are in the implementation specification.
- The script and stylesheet are loaded through `webview.asWebviewUri`.
- DOM rule from `AGENTS.md` ("Desktop App"): model, tool and session text only via `textContent`. A test fails when text such as `<img src=x onerror=...>` becomes markup.
- Persisted webview state (`setState`): the unsent draft text only.

### Session and workspace cwd

- cwd = `workspace.workspaceFolders[0].uri.fsPath`, only when its scheme is `file`. No folder, or a non-`file` first folder: `failed/no_folder` (the notice asks the user to open a folder), even when a later folder is `file`.
- The manifest sets `extensionKind: ["workspace"]` so on SSH, WSL and container windows the extension host, and therefore relay, runs where the files are (manifest reference: `workspace` = run on the remote machine).
- Relay has no command to change cwd; a different folder needs a new process (gap G2). When the first workspace folder changes, VS Code restarts the extension host (D28): `deactivate()` stops relay, and relay starts in the new folder when the view resolves. A run in progress is discarded without a prompt (D14, R16).
- Sessions are relay's: `list_sessions` lists those of the process's cwd, `switch_session` and `new_session` change the live one (`rpc-commands.md`). The extension stores none.
- Two VS Code windows on one folder run two relay processes with separate session files; shared files (`settings.json`) are written under relay's own lock (`AGENTS.md`, `relay-settings` description).

### Settings and authentication

- Contributed commands: `Relay: Restart` and `Relay: Show Log` (palette). Refresh and Open settings are buttons in the webview, not commands.
- One extension setting: `relay.executablePath` (string, default `""`, scope `machine`). Model, thinking level and harness settings stay relay's; the pickers call `set_model` and `set_thinking_level`.
- Setting-change behavior: the setting is read when relay is spawned. A change while the status is `failed` or `exited` restarts relay (a fresh session, Q5); a change while `ready` has no effect until the user presses Restart; a change while `idle` has no effect until the next start.
- Credentials stay in relay's `auth.json` or the environment (`docs/providers.md`). The extension does not read, store or log them, and does not use `SecretStorage`. The child inherits the host's environment; a VS Code started from a desktop launcher may lack the shell's API-key variables (R4), and there is no setting to add them (Q10).
- No sign-in UI (Q7), so the first login happens outside VS Code. When `get_available_models` returns no models, the webview shows an empty-model notice that tells the user to run relay in a terminal and use `/login`, then press Restart; a provider API key set as an environment variable needs a VS Code restart (exact text in the implementation specification, "User-visible texts"). Restart is needed because relay in RPC mode returns a model snapshot and does not re-read credentials. This leaves VS Code once; that is a stated limit of the first delivery, not a solved case.
- The extension adds no network calls and no telemetry of its own.

### Failure handling and observability

| Failure | Detection | Response |
|---|---|---|
| Binary not found, or setting points to a missing file | spawn error `ENOENT` or `resolve-command` miss | `failed/not_found`, notice with tried paths, an open-settings button |
| A probe command was refused | `success: false` to `get_state` or `list_sessions` | `failed/incompatible`, notice with relay's error text, a restart button |
| No answer to probe in 15 s | timer | kill, `failed/spawn_error` |
| Exit before the probe is answered | `exit` event while `starting` | `failed/spawn_error` with the stderr tail (`failed/not_found` for a missing executable); one status change; a restart button |
| Unrequested exit | `exit` event | `exited` with code, signal and stderr tail; pending approvals dropped; run state cleared; a restart button (fresh session, Q5); no automatic restart (avoids a crash loop) |
| First workspace folder changed | none in the extension: VS Code restarts the extension host (D28) | `deactivate()` stops relay; it starts in the new folder when the view resolves; a run in progress is discarded (D14) |
| Non-JSON stdout line | `JSON.parse` throws | dropped; only its length is logged (D29) |
| Webview document reloaded or disposed during a run | `postMessage` returns false (messages to a non-live webview are dropped, `index.d.ts` lines 10002-10004) | Host stops posting; on the next `ready` the webview rehydrates and pending approvals are re-sent (D11). A partial assistant message streamed meanwhile appears at its `message_end` (gap G3) |
| Command for a closed pipe | `stdin` error | rejected with a failed response (error text in the implementation specification) |

Observability: the "Relay" log channel records the command line (executable and arguments, no environment), pid, exit code and signal, probe result, stderr lines and dropped messages; the show-log command opens it. No stdout content.

## Alternatives considered (needs user approval)

### ADR-1: Process boundary, a client of `relay --mode rpc`

- **Context:** The extension needs the full agent. The user fixed the strategy to an RPC client and excluded changes to `packages/coding-agent` (Non-goals, Q4, D20); this record states why the rejected options fail within those two constraints.
- **Decision:** spawn `relay --mode rpc` and speak JSONL.
- **Options:**

| Option | Why rejected |
|---|---|
| Embed `packages/agent` / `coding-agent` (SDK) in the extension host | Isolation: the agent would run inside the process shared by every extension, so a hang, a CPU spin or a crash in a tool takes the host down.<br>Dependency weight: `packages/coding-agent/package.json` lists 28 runtime dependencies (`Object.keys(dependencies).length`, run at `ff31679`), including `@huggingface/transformers` (which depends on `onnxruntime-node`, which has an install script; both read in `package-lock.json`, checked 2026-12-21) and `@silvia-odwyer/photon-node` (a `.wasm` copied by `copy-binary-assets`), so the bundle needs the asset-copy steps the binary build uses (`package.json` `build:binary`).<br>SDK guidance: `docs/rpc.md` recommends the SDK only for a Node host that wants in-process access, and lists IDEs as an RPC use. |
| Reuse `RpcClient` (`packages/coding-agent/src/modes/rpc/rpc-client.ts`) | It spawns the hard-coded program `node` with a `cliPath` (line 103): no standalone binary, no Windows `.cmd` handling. It is not exported from the package (`exports` has only `.` and `./rpc-entry`), and importing `.` loads the whole agent. Exporting it would change `coding-agent`, which the user excluded from this delivery (Non-goals; Q4). A new additive package for the shared code was not compared. |
| Run the TUI in an integrated terminal | It is today's workflow and needs no new code, but the extension receives no events: it cannot answer approvals outside the terminal, show a model picker or later add editor features. It does not meet goal 1. |
| Use VS Code's Chat Participant API | Out of scope: the user chose "chat in a webview" for the first delivery (D4). The technical comparison was not done: no source about this API was read, so this record makes no claim about its UI, approval or model control. |

- **Consequences:** a second process per window (memory, start-up time), relay must be installed. Crash isolation and a stable boundary. The constraint not to change `coding-agent` is why the JSONL splitter, the kill-tree and spawn choice and the UI are copies (Reuse and divergence); they can drift from their originals (R9). Extracting them later means a new workspace package and edits to `packages/coding-agent` and `packages/desktop`, which this delivery excludes; no effort is estimated (R9). The extension host's Node version is a risk, not a decision input: it is not verified against `engines.node >=22.19.0` (root `package.json`); see R8 and "Not verified".
- **Reversal cost:** low. The package is additive; deleting `packages/vscode` and the root wiring reverts it.

### ADR-2: Host with an allowlist, not a transparent pipe

- **Context:** `packages/desktop` forwards any line the screen sends (`rpc_send` in `src-tauri/src/main.rs`). RPC includes `bash` (runs a shell command), `export_html` (writes a file), `login` and `set_harness_setting` (`rpc-types.ts` lines 57, 62, 83, 87). The webview renders model-controlled text.
- **Decision:** the host forwards only the allowlisted command types, validates the format of each (drops extra fields; rejects `images`, `parentSession` and `host-` ids), builds `extension_ui_response` itself and tracks pending approvals. Gain: a script in the webview cannot send `bash` (shell), `export_html` (file write), `login` or `set_harness_setting` directly; it can reach relay only through the allowlisted commands. Among them, `prompt` reaches tools behind the `confirm` gate, and a `prompt` whose text starts with `/` and names an extension command runs that command directly (`AgentSession.prompt`, `packages/coding-agent/src/core/agent-session.ts`), with no tool call and so no `confirm`. Limit: R11.
- **What it does not do:** it does not prevent shell access by a compromised webview. Such a webview can send `prompt` (allowlisted) and then answer the resulting `confirm` through `ui_response`, which the host builds for any pending id. It can also run any registered extension command with a `/` prompt, without a `confirm`. The allowlist removes only the direct `bash` command and the other non-allowlisted commands. `confirm` exists only while the harness `alignment` pillar is on, which is the default (`packages/coding-agent/src/core/settings-manager.ts:978`, `alignment: settings?.alignment ?? true`; `packages/coding-agent/src/core/harness-core.ts:103-122`, where `authorize` exists only inside the `alignment` branch); with it off, tools run without asking and the extension adds no warning (D1). The extension adds no boundary beyond relay's own (R11).
- **Options:**

| Option | Why rejected |
|---|---|
| Forward every command (desktop's model) | A rendering bug that runs script in the webview could send `bash` directly. The CSP and `textContent` rule reduce the chance but are one layer; the allowlist is a second one that removes the direct commands. |
| Host implements the chat logic and sends HTML | Duplicates `render.ts` logic in the host and puts agent-state decisions in the extension; harder to test without VS Code. |
| Also check `switch_session.sessionPath` against the last `list_sessions`, warn when `alignment` is off | Not chosen by the user (D1): more code and tests in a first delivery meant to stay small; the gap is recorded in "Message protocol". |
| Show approvals in a native modal dialog (`showWarningMessage(..., { modal: true })`) | Not chosen by the user (D1): it would remove self-approval but moves the approval UI out of the view into the host, so the overlay and its queue (D15) would not be reused. |
| Show approvals in a non-modal host notification with Allow and Deny buttons, outside the webview | Not adopted (D12). It would close self-approval by a compromised webview, at the cost of moving the approval out of the view and adding a host notification and UI path. |

- **Consequences:** each new feature adds an allowlist entry and a test; a contract test checks every entry exists in `rpc-types.ts`. Self-approval by a compromised webview remains. The pending-approval map exists for the re-send (D11), exit cleanup and dropping unknown ids, not for security; the `ui_response` translation stays so that the copied `app.ts` keeps the desktop's `extension_ui_response` call (Q4).
- **Reversal cost:** low (one constant and the bridge's check).

### ADR-3: Binary discovery by setting then `PATH`; no bundled or downloaded binary

- **Context:** release binaries are workflow artifacts without a GitHub release (`release.yml` lines 3-5); Windows installs may expose `relay.exe` or an npm `relay.cmd` (`packages/desktop/src-tauri/src/main.rs` line 78 comment).
- **Decision:** as in "How the relay binary is found".
- **Options:**

| Option | Why rejected |
|---|---|
| Bundle the standalone binary per platform in the VSIX | Needs one VSIX per target (`vsce package --target`, not verified), a release job that extracts the binary (as `desktop-installers` does), and a stable source for the artifacts; none exists yet. Out of v1 (Q6). |
| Download the binary at first run | Executes a downloaded, unsigned binary chosen at run time; the release's binaries are not code-signed (`release.yml` line 6); network access from the extension. |
| Workspace-level `relay.executablePath` | A cloned repository could set the executable the extension runs. Scope `machine` prevents it. |
| Spawn with `shell: true` | Quoting a configured path through a shell is an injection surface; `cross-spawn` is already the repository's choice for Windows. |

- **Consequences:** the first run fails with instructions when relay is not installed.
- **Reversal cost:** low; adding a bundled lookup later is a new first step in `resolve-command.ts`.

### ADR-4: Retain the webview while hidden; rehydrate only on reload

- **Context:** a hidden webview's document is deallocated by default and messages to it are dropped, so a partial assistant message streamed while hidden would be missing until it ends (G3), and a pending approval would need re-sending.
- **Decision (D2, D11):** `retainContextWhenHidden: true`. The visible state, including a partial message and an open approval overlay, stays while the view is hidden. The webview hydrates (Terms) only at first load and after a reload or disposal; the host keeps the pending approvals (re-sent on a repeated `ready` message, D11, and whenever the view becomes visible, D24) and the status.
- **Options:**

| Option | Why rejected |
|---|---|
| Rehydrate on every show (`retainContextWhenHidden: false`) | Loses the partial message of a run in progress (G3) and repeats five RPC calls on each show; the user chose to retain instead (D2). The host still re-sends pending approvals on each show (D24); that is not a rehydration. |
| Host buffers all events and replays them | Re-implements session state in the host and grows without bound during long runs. |
| Host keeps only the in-flight message (a byte limit) and re-sends it on `ready` | The user chose retain (D2); this adds partial-replay logic in the host and a test for where the message is cut. |

- **Consequences:** memory cost per window while the view exists (R13). Assumption A6: a hidden retained webview still receives `postMessage` and keeps its DOM. The declaration file contradicts itself on this point (A6, Q11), so the host always re-posts the status and re-sends pending approvals when the view becomes visible (D24); the F5 gate and smoke item 5 record whether the screen is stale. A crash while hidden is still shown as a notice on the next show; Restart starts a fresh session (Q5), not the interrupted one.
- **Reversal cost:** low (one provider option); reverting restores the rehydrate-on-show path, which the reload case keeps working.

### ADR-5: One relay process per window, in the first workspace folder

- **Decision:** as in "Session and workspace cwd". Options: a process per workspace folder (more memory, needs a folder picker and per-folder state in the webview) and a folder `QuickPick` on start (an extra decision for the user). Both are deferred to Q3 (decided: first folder).
- **Reversal cost:** medium if the webview state model must change later.

## Risks and mitigations (needs user approval)

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | A bug lets script run in the webview | It can send allowlisted commands, including `prompt`; see R11 | CSP with nonce, `textContent` only, allowlist with format validation, `localResourceRoots`, markup test |
| R2 | Relay protocol changes under the extension | Silent breakage | Allowlist contract test against `rpc-types.ts`; the probe treats any `success: false` as a refused probe (`failed/incompatible`) and shows relay's error text; the probe covers `get_state` and `list_sessions` only, so a change to other commands is not detected at start; no version command yet (G1) |
| R3 | Windows `.cmd` spawn fails or leaves grandchildren | Relay will not start, or a stray process remains | `cross-spawn`; `taskkill /F /T /PID` after the 5 s grace; manual smoke on Windows |
| R4 | VS Code launched from a desktop launcher lacks shell env vars; or a remote window (SSH, WSL, container, `extensionKind: workspace`) has a `PATH` and environment different from the user's shell | No API key, empty model list, or relay not found | Documented; the empty-state and `not_found` messages name the remote host case; the user signs in outside VS Code with `/login`, which writes `auth.json`; no env setting (secret surface, Q10) |
| R5 | Approval raised while the view is hidden or disposed | Agent blocked unseen | Hidden: the host re-sends pending approvals when the view becomes visible (D24), whether or not the retained webview received the record (A6); `notifyApproval()` reveals the view and shows a notification. Disposed (no view object, so `view.show` cannot run): the notification button runs the generated view command `relay.chat.focus` (not verified at run time: smoke item 19 checks it), which resolves the view; the next `ready` re-sends pending records (D11) |
| R6 | Two relay processes in one folder | Competing writes | Separate session files; shared settings written under relay's lock |
| R7 | `@vscode/vsce` (Phase 5) has a large dependency tree (`@azure/identity`, `@napi-rs/keyring`, `@vscode/vsce-sign` with a `postinstall`) | Supply-chain review burden | Not in the first delivery; `npm ci --ignore-scripts` never runs the script; separate approval (Q8) |
| R8 | Assumptions about VS Code (below) fail, or the extension host's Node version is lower than the target assumes | Extension does not load | The F5 gate at the end of Phase 1 checks A1 to A3 and records A6 early; the Phase 4 manual smoke is the gate before the PR; build target `es2022` and `lib` ES2022 |
| R9 | Webview copy of `render.ts`/`rpc.ts`/`app.ts` drifts from desktop | Two screens behave differently | Accepted for v1. Planned, permanent divergences: the host bridge instead of the Tauri bridge; hydration driven by the host's status (not repeated for a status `ready` that repeats in the same document); a `<select>` for sessions instead of the sidebar list (D15); an approval already open or queued is not shown again, and the open overlay is removed when the status leaves `ready` and on `agent_end` (Message protocol); the removed panels and dialogs; the 30 s deadline in `rpc.ts` (D17). Extraction trigger for the rest: extract when a third client appears, or when a fix has to be applied to both copies (Q4). For the host copies (the JSONL splitter and the kill-tree logic): extract when a fourth kill-tree copy is needed, or when a fix has to be applied to more than one copy. Extraction cost: move `rpc.ts`, `render.ts` and the kept parts of `app.ts` to a new workspace package and change the imports in `packages/desktop`; the desktop's `app.ts` interleaves accounts, harness and dialog code, so it is split first. No effort is estimated |
| R10 | `get_messages` grows with the transcript | Rehydration cost is unknown; with retain it happens at first load and after a reload only | None in v1; measure in the smoke with a long session |
| R11 | Self-approval by a compromised webview | It sends `prompt` and answers the resulting `confirm` through `ui_response`; the allowlist does not prevent it. A `prompt` starting with `/` also runs an extension command directly, with no tool call and so no `confirm`; what it can do depends on the extensions relay loads. The extension adds no boundary beyond relay's own. With harness `alignment` off there is no `confirm` at all | Accepted residual risk (D1, D12). Reduce the chance of script in the webview (R1). No native modal, no non-modal notification, no `sessionPath` check, no alignment warning |
| R12 | Protected project resources skipped silently | In RPC mode relay cannot ask for project trust; with `defaultProjectTrust` `"ask"` or `"never"` and no saved decision it skips them, and the extension shows nothing (`security.md` lines 75-83) | Document the two trust layers (README); no `--approve` (D9); a "resources skipped" state needs a new RPC command first (non-goal) |
| R13 | Memory per window from `retainContextWhenHidden` | Unmeasured; the webview guide and the declaration file (`index.d.ts` lines 11775-11776) say high memory overhead | Accepted for v1 (D2); measure in the smoke; reversal is one option (ADR-4) |
| R14 | Inherited Electron or VS Code variables (hypothesis) | The host's `process.env` is passed unchanged; if it carries `ELECTRON_*` or `VSCODE_*` variables, relay or its tools could behave differently from a shell launch. `grep ELECTRON` over `packages/coding-agent/src/utils/*.ts` finds nothing, and the host's environment was not inspected | No variable is removed; on Windows one is added (D26); the smoke runs a real relay from the Extension Development Host and records its environment |
| R15 | Volume: large tool output or many `message_update` records | The line splitter has no ceiling (as relay's reader); one very large line costs host memory and a large `postMessage`; the webview keeps every message in the DOM | None in v1; a test with a 1 MB line and a smoke item with a large tool output |
| R16 | Restart, a change of the first workspace folder (D28) or `deactivate()` with an active run or a pending approval | The process is stopped without a prompt (D14): partial file edits of the run stay on disk, and a pending `confirm` is discarded. The 5 s kill can leave the last line of the session file incomplete (not verified; sessions are JSONL files) | Accepted for v1. The Restart button exists only in `failed`, `exited`, `idle` and, in `ready`, in the empty-model notice; the palette command `Relay: Restart` works in any state. The smoke checks stop during a run and stop during a `confirm` (item 14), and records whether the last line of the session file is complete JSON |
| R17 | Messages to a hidden retained webview may be dropped (the declaration file contradicts itself, A6) | Events streamed while the view is hidden may be lost and the screen stale on show, including a partial assistant message streamed while hidden, which is missing until its `message_end` (G3). The fallback posts the status and re-sends pending approvals only: it replays no events and rehydrates nothing | Accepted for v1. The fallback (D24) is always built; the F5 gate and smoke item 5 record whether the screen is stale. Fixing stale content would be a new decision (rehydrate on show, or a buffered replay; ADR-4 options) |
| R18 | Relative `PATH` entries are still passed to relay's own processes | The extension ignores them in its lookup, but `env` keeps `PATH` as it is, so relay and its tools can resolve a program against the workspace | Accepted residual risk (D27), not fixed |
| R19 | On win32 a path without a drive letter, such as `\tools`, counts as absolute (`path.win32.isAbsolute`) | A setting or `PATH` entry of that form resolves against the current drive, which the setting or entry does not name | Accepted residual risk (D27), not fixed |
| R20 | A `.cmd` or `.exe` whose content starts with `#!` | `cross-spawn` reads the shebang and resolves its interpreter in the workspace first; the extension filters (D26, D27) check the name, not the content | Accepted residual risk (D27), not fixed |

## Rollout and rollback (needs user approval)

- Additive. No data migration: the extension writes nothing persistent except VS Code's own webview draft state and log channel.
- Phases below end with `npm run check` and the package tests passing, when the approvals they need are given (D8). The extension is not published; "rollout" is merging to `develop` and running it from source (F5).
- Rollback: revert the pull request. The only shared files touched are listed in the file boundary; the lockfile change reverts with it. Deleting `packages/vscode` and the edits to the four root files (`package.json`, `package-lock.json`, `tsconfig.json`, `AGENTS.md`) leaves relay and desktop as they were.

## Implementation plan (needs user approval)

Valid for base commit `ff31679`. Codes (D8, Q8, Q9, Q11, R16, ADR-4, A1, A2, A6) are defined in Terms. Steps marked **needs approval** are authorized by nothing in this document: the user must authorize them when the implementation starts. D8 is open: it covers installing dependencies, regenerating the lockfile and every run of `node packages/vscode/scripts/build.mjs` for the F5 gate and the smoke. At implementation start the user says whether the authorization is for one build or for all; if it is for one, the implementer asks again before each further build (the F5 gate, the smoke, a rebuild after the A1 fallback). The builds that `manifest.test.ts` and `webview.test.ts` run into a temporary directory, and the build inside `bash ./ci.sh`, are test and CI runs that `AGENTS.md` ("Commands") already requires; they are not D8 steps. If D8 is denied or unanswered, the implementer stops at the first step that needs it and records in the pull request what was not run. Without D8 the lockfile does not match the new workspace, so `npm ci --ignore-scripts` (`ci.sh:10`) is expected to fail (not run) and the local CI cannot pass; the branch is then reported as not validated. The per-phase contracts are in [vscode-extension-implementation.md](vscode-extension-implementation.md); this section keeps the order of work, the proof commands, the approvals and the file boundary, which is the write allowlist (D21).

### Phases

1. **Skeleton, wiring and F5 gate.** Package manifest, tsconfigs, build script, stub entries, `shared/protocol.ts`, manifest test, root wiring. The steps are in the specification (Phase 1, steps 0 to 4). In short: (1) create the files and run `manifest.test.ts` (no authorization needed); (2) D8: install and refresh the lockfile (committing it also needs `RELAY_ALLOW_LOCKFILE_CHANGE=1`, `AGENTS.md` "Dependency and Install Security"); (3) the root `package.json` script edits and the `vscode` type entry, then `npm run check`; (4) D8: build and the F5 gate. Proof: `test/manifest.test.ts` (before D8); `npm run check` (full output) exits 0 (after D8; if `check:install-lock:coding-agent` reports a change, stop and ask); the F5 gate: a Relay icon in the Activity Bar, the view opens and shows its stub text in the theme text colour, no activation error in the Extension Development Host log. The gate also records A6 (hide the view for 10 s, show it, compare the page's count with the last number the host logged) without branching (D24). It checks A1, A2 and A3 before the rest is built. If A1 fails, the implementer applies its fallback (Assumptions) and records it in the pull request. If A2 fails, the implementer stops and asks the user, because the fallback changes what the user sees (D23). Without D8, Phase 1 ends after the manifest test, nothing else in it is claimed passing, and `npm run check` does not type-check the package.
2. **Host core.** `jsonl`, `resolve-command`, `relay-process`, `chat-bridge`, `html` with their tests and the fake relay. Proof: `npm run check`; the five host test files; `resend()` with its tests.
3. **Webview.** `rpc`, `render`, `host-bridge`, `app`, `styles.css`, the full `main.ts`, with the Chrome-driven test. `main.ts` replaces its Phase 1 stub in this phase (File boundary "1, 3"); its contract is in the specification. Proof: `npm run check`; `test/webview.test.ts`.
4. **VS Code glue and docs.** `view-provider`, the full `extension.ts`, README, `AGENTS.md` section; the visibility listener that calls `resend()` (D24). Proof, in this order: (1) `npm run check`; (2) manual F5 smoke on Windows, the numbered checklist under Verification, result recorded in the pull request; (3) the full local CI (`bash ./ci.sh`), required by `AGENTS.md` ("Commands") before any commit or PR. Done when the three proofs pass and the smoke result is recorded; item 5 passes (a `confirm` raised while the view is hidden is shown within 2 s of show).
5. **Deferred, needs approval (Q8, Q9), outside the file boundary below.** It would create or change: `.vscodeignore` (create), `packages/vscode/package.json` (a package script and `@vscode/vsce` 4.1.1), `.gitignore` (`*.vsix`), `.github/workflows/release.yml` (a job), `packages/vscode/LICENSE` (a copy of the root file), and the icon PNG referenced from the manifest after Q9. A bundled binary is out of v1 (Q6).

### File boundary

This table is the file boundary for phases 1-4, plus the two documents (Phase 0: written before Phase 1). All paths are repository-relative. "Phase" is the phase that first writes the file; "1, 3" means a stub in Phase 1 replaced in Phase 3. The contract of each file is in the implementation specification under the same phase.

| Path | Action | Phase | Purpose |
|---|---|---|---|
| `docs/design/vscode-extension.md` | Create | 0 | This design document |
| `docs/design/vscode-extension-implementation.md` | Create | 0 | The implementation specification |
| `packages/vscode/package.json` | Create | 1 | Manifest and scripts |
| `packages/vscode/tsconfig.json` | Create | 1 | Type-check config for host, shared and tests |
| `packages/vscode/tsconfig.webview.json` | Create | 1 | Type-check config for the webview with DOM types |
| `packages/vscode/vitest.config.ts` | Create | 1 | Test runner config, as desktop's |
| `packages/vscode/scripts/build.mjs` | Create | 1 | esbuild bundling of host and webview |
| `packages/vscode/media/relay-activity.svg` | Create | 1 | Activity Bar icon |
| `packages/vscode/src/shared/protocol.ts` | Create | 1 | Host-webview message types, view id, allowlist shapes |
| `packages/vscode/src/host/extension.ts` | Create | 1, 4 | Phase 1 stub for the F5 gate; Phase 4 activation, commands, settings |
| `packages/vscode/src/webview/main.ts` | Create | 1, 3 | Webview entry; stub in Phase 1 |
| `packages/vscode/src/webview/styles.css` | Create | 1, 3 | Webview styles; empty in Phase 1 |
| `packages/vscode/test/manifest.test.ts` | Create | 1 | Manifest and build consistency |
| `packages/vscode/src/host/jsonl.ts` | Create | 2 | LF-only JSONL splitter and serializer |
| `packages/vscode/src/host/resolve-command.ts` | Create | 2 | Find the relay command |
| `packages/vscode/src/host/relay-process.ts` | Create | 2 | Spawn, supervise and stop the relay process |
| `packages/vscode/src/host/chat-bridge.ts` | Create | 2 | Status machine, probe, allowlist, approvals |
| `packages/vscode/src/host/html.ts` | Create | 2 | Webview HTML and CSP |
| `packages/vscode/test/fixtures/fake-relay.mjs` | Create | 2 | Scripted stand-in for relay, plain JavaScript run by Node |
| `packages/vscode/test/jsonl.test.ts` | Create | 2 | Unit tests |
| `packages/vscode/test/resolve-command.test.ts` | Create | 2 | Unit tests |
| `packages/vscode/test/relay-process.test.ts` | Create | 2 | Process tests against the fake relay |
| `packages/vscode/test/chat-bridge.test.ts` | Create | 2 | Bridge tests with a fake channel; allowlist contract test |
| `packages/vscode/test/html.test.ts` | Create | 2 | CSP tests |
| `packages/vscode/src/webview/host-bridge.ts` | Create | 3 | Webview side of the host protocol |
| `packages/vscode/src/webview/rpc.ts` | Create | 3 | Request correlation, copied from desktop with a deadline |
| `packages/vscode/src/webview/render.ts` | Create | 3 | Message and tool rendering, copied from desktop |
| `packages/vscode/src/webview/app.ts` | Create | 3 | The chat screen |
| `packages/vscode/test/webview.test.ts` | Create | 3 | Chrome-driven webview tests |
| `packages/vscode/src/host/view-provider.ts` | Create | 4 | `WebviewViewProvider` connecting webview and bridge |
| `packages/vscode/README.md` | Create | 4 | Package readme |
| `package.json` (root) | Modify | 1 | Build and check scripts include the package; edited after the lockfile refresh (D8) |
| `package-lock.json` | Modify | 1 | Refreshed for the new workspace and `@types/vscode` (**needs approval**, D8) |
| `tsconfig.json` (root) | Modify | 1 | Exclude `packages/vscode/**` from the root compile |
| `AGENTS.md` | Modify | 4 | New section "VS Code Extension" |

**Impact on existing checks, read on 2026-12-21 and found not to need edits (what the check scripts do is not rechecked, see Not verified)**

| Path | Action | Why no edit |
|---|---|---|
| `biome.json` | none | `files.includes` already matches `packages/*/src/**/*.ts` and `packages/*/test/**/*.ts`; `scripts/build.mjs` is outside its patterns, as desktop's scripts are |
| `ci.sh` (what runs) | none | Runs `npm run build:offline`, `npm run check`, `./test.sh` (lines 11, 12, 21); the root scripts above carry the new package into the first two |
| `ci.sh` (what the workspace glob reaches) | none | `./test.sh` runs `env -i ... npm test` (`test.sh:94`), and the root `test` script is `npm run test:scripts && npm run test --workspaces --if-present` (`package.json:38`) over `workspaces: ["packages/*", ...]` (`package.json:5-6`), so the package's own `test` script runs through the workspace glob without a root edit |
| `ci.sh` (what needs the lockfile) | none | Line 10 is `npm ci`, which fails while the lockfile lacks the new workspace (expected, not run): with D8 denied the local CI cannot pass |
| `.github/workflows/pr-ci.yml` | none | Runs `bash ./ci.sh` and a clean-tree check; the webview test uses the system Chrome as desktop's does, and no new apt package is needed |
| `scripts/check-pinned-deps.mjs` | none | Walks every `package.json`; the new devDependencies are exact. `engines.vscode` is not a dependency section |
| `scripts/check-runtime-deps.mjs` | none | Only public packages (`private !== true`) are checked; this one is private |
| `scripts/check-ts-relative-imports.mjs` | none | Applies automatically: imports use `.ts` extensions, not `.js` |
| `scripts/check-entry-graphs.mjs` | none | Static workspace map without this package |
| `scripts/generate-coding-agent-install-lock.mjs` and `check:install-lock:coding-agent` | none | The lock is derived from the coding-agent dependency closure; expected unchanged. Phase 1 runs the check after the lockfile is regenerated and stops if it changes |
| `scripts/sync-versions.js` | none | Reads versions only; the package keeps the lockstep version |
| `.gitignore` | none now | `packages/*/dist/` already ignores build output; `.vscode/` is ignored; `*.vsix` is added in Phase 5 |
| `.github/workflows/release.yml` | none now | Release job is Phase 5 |

### Tests

All in `packages/vscode/test/`. Titles per file are in the implementation specification, under the phase that writes them. Anything not testable without VS Code is in the manual checklist under Verification.

| Test class | What it proves | Files (phase) | How it runs |
|---|---|---|---|
| Manifest consistency | `engines`, `main`, view id, setting scope, trust capability and version agree with the code and the build | `manifest.test.ts` (1) | vitest; builds into a temp directory |
| Pure host units | LF-only framing (including a 1 MB line), binary lookup, CSP policy | `jsonl`, `resolve-command`, `html` tests (2) | vitest |
| Process | Spawn, correlation, stop and kill, crash, exit at start, missing binary, timeout, garbage line, closed pipe, Windows spawn and kill choice | `relay-process.test.ts` (2) | vitest against the scripted fake relay |
| Bridge | Probe and status machine, folder rules, allowlist and format validation, approvals, auto-cancel, restart, configuration change, stale results after a restart, the visibility re-send (`resend()`), clearing of pending approvals on `agent_end` and on an `abort` response | `chat-bridge.test.ts` (2) | vitest with a fake channel, no VS Code |
| Allowlist contract | Every allowlisted command exists in `rpc-types.ts` | `chat-bridge.test.ts` (2) | reads `packages/coding-agent/src/modes/rpc/rpc-types.ts` |
| Webview | Hydration, streaming, tool calls, markup as text, steer, session and model pickers, approval overlay and queue (removed on a status change and on `agent_end`), notices, Restart in `idle`, draft (not restored after a send), deadline | `webview.test.ts` (3) | system Chrome through Playwright, as desktop's test |
| Manual | `view-provider.ts`, `extension.ts`, hidden view, remote windows, dead host, trust | Verification checklist (4) | Extension Development Host, not automated |

### Verification

Commands from the repository root; the `AGENTS.md` rules apply (no `npm run build` or full test run outside the required local CI unless the user asks). Run from Git Bash on Windows, as `AGENTS.md` says for `ci.sh`.
- After each phase: `npm run check` (full output) exits 0.
- Focused tests, from `packages/vscode`: the focused test command is in the specification (Phase 2 header); the full suite is never run directly. The package's `test` script (`vitest --run`) is what `./test.sh` reaches through the workspace glob under `env -i`. `webview.test.ts` and `manifest.test.ts` run the package's build script (`node scripts/build.mjs --out <temp>`) through `execFileSync` with the package as working directory; that is the test running, not `npm run build`, so they need no earlier build. `webview.test.ts` serves the built page over a local HTTP server, as desktop's test does.
- The F5 launch needs the `code` command on `PATH` (a prerequisite to check first): `code --extensionDevelopmentPath=<absolute path to packages/vscode>` or a local, git-ignored `.vscode/launch.json` with that argument (a launch config is not checked in because `.vscode/` is ignored). The build before it, `node packages/vscode/scripts/build.mjs`, **needs the user's approval** (D8): D8 is open, no approval is recorded.
- Version evidence in this document can be reproduced with `npm view @types/vscode version`, `npm view @vscode/vsce version` and `npm view esbuild version`; they were not re-run on 2026-12-21, except that `npm pack @types/vscode@1.150.0` was run to read `index.d.ts`.
- Phase 4 manual checklist, in a real VS Code on a folder, with `relay.executablePath` set if relay is not on `PATH`. Relay comes from the user's installation (`relay` on `PATH`) or from a checkout, with the setting pointing to `packages/coding-agent/dist/cli.js` (see "How the relay binary is found"); that file exists only after `npm run build`, which `AGENTS.md` allows only when the user asks, so the implementer asks which one to use. Record platform, VS Code version and results in the pull request. Each item gives its expected result; items 15 to 18 and 20 are `record only`:
  1. A prompt streams text. Expect: the text appears and `agent_end` clears Stop.
  2. A tool call settles with its result. Expect: the tool block shows its result and `isError` is false.
  3. A `bash` approval can be denied and allowed (harness `alignment` on; setup: ask the agent to run `ls` with the bash tool). Expect: Deny returns an error to the agent, Allow runs the command.
  4. Killing relay shows the exit notice; Restart opens a fresh session. Expect: the exit notice shows the code and stderr, and Restart gives an empty conversation.
  5. Hiding then showing the view keeps the conversation, including a partial message streamed while hidden. Also raise a `confirm` while the view is hidden (ask for a bash command, then switch the Activity Bar to another container before the overlay appears). Expect: the partial message is present after show (if it is missing, the hidden webview dropped events: record it, R17), and the `confirm` is shown within 2 s of show (by delivery or by the re-send of D24). Record whether the webview received the records while hidden or only on show, and whether the screen was stale after show (A6, R17).
  6. With no credentials, the empty-model message appears. Expect: the empty-model notice shows and, after `/login` in a terminal, Restart loads the models; record what `get_available_models` returns (empty list or error; not verified).
  7. Closing the VS Code window while relay runs leaves no relay process (dead-host case, A7). Expect: no relay process remains 10 s after the window closes (Task Manager or `ps`).
  8. In an untrusted workspace the extension is not activated; with a relay `defaultProjectTrust` of `ask`, protected project resources are skipped without any notice (R12). Expect: the extension is absent in Restricted Mode, and with `ask` no project skill is listed.
  9. `Relay: Show Log` opens the "Relay" output channel. Expect: the channel opens and holds the command line without stdout content.
  10. `Relay: Restart` from the command palette restarts relay in each of `ready`, `failed` and `idle`. Expect: each state ends in `ready` or the expected failed state.
  11. The Open settings button opens the settings page filtered on `relay.executablePath`. Expect: the settings page filters on `relay.executablePath`.
  12. In a multi-root window, moving another folder to position 0 restarts the extension host (D28), and relay starts in the new folder when the view resolves. Expect: after the view shows again the header shows the new folder, the status reaches `ready`, and no relay process of the old folder remains.
  13. Changing `relay.executablePath` while `failed` restarts relay; while `ready` it has no effect until Restart. Expect: `failed` restarts, `ready` does not.
  14. Stop during a run (Restart while a run streams) and stop during a pending `confirm`: record what remains on disk, whether the last line of the session file is complete JSON, and what the screen shows (D14, R16). Expect: the screen shows the exit notice and no overlay remains; the remaining files are recorded.
  15. Start-up time from view open to `ready`, on Windows and in a remote window; record it, no limit (D16). Record only.
  16. Run a real relay from the Extension Development Host and record the environment it sees, looking for `ELECTRON_*` and `VSCODE_*` variables (R14). Record only.
  17. A tool call with a large output (for example a file of several megabytes read through the agent): record whether the view stays responsive (R15). Record only.
  18. `new_session` and `switch_session` during a run and during a pending `confirm`: record what the screen and the log show (Message protocol). Record only.
  19. With the view closed (disposed), raise a `confirm`: the notification button focuses the view and the overlay appears (R5, A4). Expect: the overlay appears after the button is pressed. If the command id `relay.chat.focus` does not focus the view, record the id that does.
  20. Dark+, Light+ and High Contrast themes: record any unreadable element of the composer, notices, overlay and toasts (implementation specification, styles table). Record only.
- Before any commit or PR: `bash ./ci.sh` on the dev machine (Git Bash on Windows) and every gate passes; the Linux gate runs in `pr-ci.yml`.

## Open questions

Decisions only the user can make. Q1 to Q7 and Q10 were decided on 2026-12-21. Q8 and Q9 must be answered before Phase 5. Q11 is closed by D24 (the fallback is always built). The other decisions are recorded. A decided row shows its decision; an open row shows the architect's recommendation.

| # | Question | Options | Decision or recommendation | Status |
|---|---|---|---|---|
| Q1 | Marketplace `publisher` id, and where the VSIX is distributed | VS Marketplace; Open VSX; VSIX as a release artifact only | Decision: VSIX only, placeholder publisher `relay-harness` | Decided 2026-12-21 |
| Q2 | `engines.vscode` floor | `^1.150.0` (the verified `@types/vscode` version); an older floor with an older `@types/vscode` | Decision: `^1.150.0` | Decided 2026-12-21 |
| Q3 | Multi-root workspaces | First folder only; a folder picker on start; one process per folder | Decision: first folder only, shown in the header | Decided 2026-12-21 |
| Q4 | Share UI code with desktop | Copy now; extract a shared package that desktop also uses | Decision: copy the desktop UI, extract later (extraction edits `packages/desktop`) | Decided 2026-12-21 |
| Q5 | Session at start | Fresh session (CLI default); `--continue` | Decision: fresh session at start; Restart also starts a fresh one; the session list resumes any | Decided 2026-12-21 |
| Q6 | How users get relay | Install it themselves; bundle per-platform binaries in per-target VSIX files | Decision: the user installs relay | Decided 2026-12-21 |
| Q7 | Sign-in inside the extension | None in v1; add `login` with `input`/`select` dialogs | Decision: no login in the extension (the first login happens outside VS Code, D3) | Decided 2026-12-21 |
| Q8 | `@vscode/vsce` 4.1.1 and a lockfile commit (`RELAY_ALLOW_LOCKFILE_CHANGE=1`) | Approve for Phase 5; use another packager | Recommendation: decide at Phase 5; review `@vscode/vsce-sign` (`postinstall`) and `@napi-rs/keyring` first | Open; blocks Phase 5 only |
| Q9 | Extension and package name, icon artwork | `relay-vscode` / "Relay"; other | Recommendation: `relay-vscode`; the 128x128 PNG icon is yours to supply | Open; blocks Phase 5 only |
| Q10 | An env-var setting for GUI-launched VS Code | None; a `relay.env` setting | Decision: no setting | Decided 2026-12-21 |
| Q11 | Delivery to a hidden retained webview (A6, R17) | Keep `retainContextWhenHidden` and have the host re-post the status and re-send pending approvals when the view becomes visible; revert D2 to rehydrate on every show; accept a stale screen | Decision (D24): the re-post and re-send are always built; no rehydration is added. It needs no new RPC command | Decided 2026-12-21 |

### RPC gaps (a feature RPC lacks becomes an RPC command first)

| # | Gap | Impact now | Proposal |
|---|---|---|---|
| G1 | No version or capability command | The probe can only treat a refused command as incompatible (D6) | Add a `get_version` command (relay version and a protocol revision); a proposal, not a prerequisite |
| G2 | No command to change cwd | One process per folder; restart on folder change | None needed for v1 |
| G3 | `get_messages` returns `session.messages` (`rpc-mode.ts:678-680`) while the agent keeps `streamingMessage` separately (`packages/agent/src/agent.ts` lines 72, 568) | A partial assistant message streamed while the webview document was reloaded or disposed is missing until it ends. Not an issue while the view is only hidden and a hidden retained webview receives events (A6, R17) | Return the partial message with `get_state` or `get_messages`; not needed for v1 |
| G4 | `confirm` has no client-side cancel on disconnect and no default timeout in the harness | The host holds approvals until answered or the process exits | None; behavior matches the TUI |

## Evidence and assumptions (needs user approval)

### Facts (source)
- RPC framing, backpressure, shutdown by closing stdin, errors: `packages/coding-agent/docs/rpc.md` ("Framing", "Shutdown", "Errors").
- Commands and their shapes: `packages/coding-agent/docs/rpc-commands.md`; types: `packages/coding-agent/src/modes/rpc/rpc-types.ts` (lines 22-91 list the commands, including `bash` at 57, `export_html` at 62, `login` at 83, `set_harness_setting` at 87; `images?` on `prompt` at line 24, `steer` (`message`, `images?`) at line 25, `parentSession?` on `new_session` at line 29, `sessionPath` on `switch_session` at line 63; `extension_ui_response` shapes at lines 364-366; `set_model` fields `provider`, `modelId` at line 35; `set_thinking_level` field `level: ThinkingLevel` at line 40, with `ThinkingLevel` imported from `@relay-harness/agent-core` at line 8 and defined as a union of seven names at `packages/agent/src/types.ts:349`).
- Unknown command error text: `rpc-mode.ts:872` (not matched by the extension, D6). `prompt` responds after preflight: `rpc-mode.ts:400-419`. An unparsable line is answered without an id: `rpc-mode.ts:911-916`. An `extension_ui_response` for an id that is not pending is ignored: `rpc-mode.ts:922-937`. stdin end triggers shutdown: `rpc-mode.ts:959-962`; `shutdown` starts at line 883 and awaits `runtimeHost.dispose()` at line 893. `get_messages` returns `session.messages`: `rpc-mode.ts:678-680`. `steer` calls `session.steer` and answers `{ disposition }`: `rpc-mode.ts:422-424`.
- The harness `confirm` passes no timeout and exists only with `alignment` on: `packages/coding-agent/src/core/harness-core.ts:103-122`; default `alignment: true`: `packages/coding-agent/src/core/settings-manager.ts:978`.
- Extension UI methods and what to ignore: `packages/coding-agent/docs/rpc-extension-ui.md`.
- Project trust in RPC mode (no prompt; saved decision or `defaultProjectTrust`): `packages/coding-agent/docs/security.md`, "Project trust without an interactive prompt" (lines 75-83).
- `RpcClient` spawns `node` (`rpc-client.ts:103`); the package exports `.` and `./rpc-entry` only (`packages/coding-agent/package.json`).
- Copied or adapted code: `jsonl.ts` exports `serializeJsonLine` (line 10) and `attachJsonlLineReader` (line 21) only (LF-only, `StringDecoder`); `killProcessTree` (`packages/coding-agent/src/utils/shell.ts:187`, `SystemRoot\System32\taskkill.exe`, args `/F /T /PID`, `windowsHide`, swallowed `error`); `spawnProcess` (`packages/coding-agent/src/utils/child-process.ts:25`); tests `packages/coding-agent/test/rpc-jsonl.test.ts` (four cases) and `test/suite/regressions/6596-taskkill-enoent.test.ts` exist.
- Not reused: `findExecutableOnPath` is module-private (`shell.ts:24`); `packages/mcp/src/transports/stdio.ts` has its own `killProcessTree` (line 17) and imports `cross-spawn` (line 3).
- Desktop reuse: `packages/desktop/src/bridge.ts:6-13` (`Bridge`: `send`, `onMessage`, `onExit`), `packages/desktop/src/rpc.ts` (`RpcConnection`, `request`, `notify`; no timer); app structure in `packages/desktop/src/app.ts` (approval overlay `showNextConfirm` and its call in `handleUiRequest`; the sidebar session list and `loadSessions`; the `steer` call in `send`); test pattern in `packages/desktop/test/app.test.ts`: `findChrome` (`:24-42`), the non-exported `FIXTURES` (`:100-210`), `serve()` (`:212-224`) and the build in `beforeAll` (`:232-245`), verified at `ff31679`; `./test.sh` runs under `env -i`: `test.sh:94`. Desktop's `.cmd` retry and `CREATE_NO_WINDOW`: `packages/desktop/src-tauri/src/main.rs:58-60,78`. `packages/coding-agent/LICENSE` is tracked.
- Repository wiring: root `package.json` scripts (lines 14, 15, 19, 38), `workspaces` (lines 5-6) and `engines.node` (line 63); `tsconfig.base.json` (ES2024 `lib`, `erasableSyntaxOnly: true`); root `tsconfig.json` (`exclude`); `ci.sh` lines 10-12, 21; `scripts/check-*.mjs`; `release.yml` lines 3-6 (binaries are artifacts, not signed, no GitHub release). Rechecked on 2026-12-21: `ci.sh` lines 10-12 and 21, `test.sh:94`, root `package.json` lines 5-6, 19, 38 and 63, the `files.includes` of `biome.json`, `.github/workflows/pr-ci.yml`, `release.yml` lines 3-6. The other items in this bullet are marked in "Not verified".
- Versions: `@types/vscode` 1.150.0 exists (`npm pack @types/vscode@1.150.0` run 2026-12-21); `@vscode/vsce` 4.1.1 (engines node >= 22; depends on `@vscode/vsce-sign`, whose `postinstall` script exists, and `@napi-rs/keyring`, `@azure/identity`) and `esbuild` 0.28.2 were read with `npm view` earlier and not rechecked on 2026-12-21. `cross-spawn` 7.0.6, `@types/cross-spawn` 6.0.6 and `esbuild` 0.28.2 are in `package-lock.json`; `playwright-core` 1.64.0-alpha-1790635538000 is in `package-lock.json` (lines 5790-5791) and pinned by `packages/desktop/package.json:14`.
- VS Code API facts read from `@types/vscode` 1.150.0 `index.d.ts` (the npm tarball, 2026-12-21):
  - `registerWebviewViewProvider(viewId, provider, options?)`: `viewId` "should match the `id` from the `views` contribution"; `options.webviewOptions.retainContextWhenHidden` (lines 11757-11781). The same text says "You cannot send messages to a hidden webview, even with `retainContextWhenHidden` enabled" and that scripts and dynamic content of such a hidden webview are suspended (lines 11768-11774).
  - `Webview.postMessage`: messages "are only delivered if the webview is live (either visible or in the background with `retainContextWhenHidden`)"; the promise resolves `true` if posted (lines 10002-10022). This contradicts the sentence above; A6.
  - `WebviewViewResolveContext`: the document of a view that is not visible is deallocated and recreated when visible again, unless `retainContextWhenHidden` is set (lines 10300-10312).
- VS Code documentation pages fetched on 2026-12-21, and what each confirms:
  - Contribution points reference (`code.visualstudio.com/api/references/contribution-points`): documents view entry properties `id`, `name`, `when`, `icon`, `contextualTitle`; does not document `type` or `"type": "webview"`; says a view can be populated "With a WebviewView" through `registerWebviewViewProvider`.
  - Webview guide (`.../api/extension-guides/webview`): "Webviews can also access VS Code theme colors using CSS variables" with names prefixed `vscode` (confirms A3); `retainContextWhenHidden` "has high memory overhead and should only be used when other persistence techniques will not work"; the page does not show a `views` entry with `type: "webview"`.
  - Extension anatomy and manifest reference: `main` is "The extension entry point"; examples are `./out/extension.js` and `./out/extension`; neither page says anything about `.cjs`, ES modules or `"type": "module"` (A1 is not confirmed by documentation).
  - Official sample `microsoft/vscode-extension-samples`, `webview-view-sample/package.json` (GitHub): `contributes.views.explorer` has an entry with `"type": "webview"`, an `id` and a `name`; `main` is `./out/extension.js`; no top-level `"type"` field. This is the only source seen that shows `type: "webview"` (confirms A2 by sample, not by a documentation page).
  - Workspace trust guide (`.../extension-guides/workspace-trust`) and workspace trust page (`code.visualstudio.com/docs/editor/workspace-trust`): `supported: false` means the extension "will remain disabled until Workspace Trust is granted" and is not activated until trust is given; the workbench shows a banner and a status-bar badge.
  - Testing extensions page (`.../working-with-extensions/testing-extension`): documents the CLI parameter `--extensionDevelopmentPath` (shown with `--extensionTestsPath`).

### Assumptions (how to confirm)
- A1: VS Code loads `main: ./dist/extension.cjs` from a package whose `type` is `module`. Not confirmed by documentation (see above); confirm at the F5 gate at the end of Phase 1. If it fails, the implementer applies the fallback and records it in the pull request (D23): `type: "commonjs"` (or no `type`) and `main: "./dist/extension.js"`. Files that change: `packages/vscode/package.json` (`type`, `main`), `packages/vscode/scripts/build.mjs` (output name `extension.js`), `packages/vscode/test/manifest.test.ts` ("main points at the file the build writes").
- A2: `views` entries accept `type: "webview"`. The contribution-points page does not document it; the official `webview-view-sample` manifest uses it (see above), so it is confirmed by a sample, not by a documentation page. Confirm at the F5 gate. If the view does not appear, the implementer stops and asks the user (D23): the fallback changes what the user sees. Fallback: a webview panel in the editor area (`window.createWebviewPanel`, not read) opened by a command `relay.open`, instead of a sidebar view. Files that change: `packages/vscode/package.json` (remove `views` and `viewsContainers`, add the command), `host/view-provider.ts` (a panel provider; same bridge and `WebviewPort`), `host/extension.ts`, `test/manifest.test.ts` (the view-id test), `README.md`. The webview, bridge and protocol do not change.
- A3: `--vscode-*` CSS variables are available inside webviews for theming. The webview guide (above) documents the prefix only. The F5 gate shows it with the stub's text colour; the individual variable names used by `styles.css` are not checked there (the stub stylesheet is empty) and are checked in Phase 3 by smoke item 20.
- A4: `view.show(true)` brings a hidden container's view forward; the `d.ts` says it "reveals the view" and expands a collapsed one. The notification button is the fallback.
- A5: `relay --mode rpc` with no extra flags starts a fresh session and does not prompt on stdout (`docs/cli.md`, `docs/rpc.md`). Confirm with the real binary in the smoke.
- A6: with `retainContextWhenHidden: true`, a hidden view still receives `postMessage` and keeps its DOM, including a partial assistant message and an open approval overlay. Not verified, and the declaration file is inconsistent about it: `Webview.postMessage` says hidden retained webviews are live (lines 10002-10022), while the option's own text says messages cannot be sent to a hidden webview even with the option (lines 11768-11774). Record the result at the Phase 1 F5 gate (when D8 is approved) and at checklist item 5 in the real view. The fallback (D24) is built whatever the result (R17, Q11).
- A7: relay exits when its stdin closes after the extension host dies (the handler at `rpc-mode.ts:959-962` calls `shutdown`). Code read, no test covers a dead host; confirm at checklist item 7. The `deactivate()` time limit is not verified.

### Not verified
- No code exists, so no test, build or check was run, and no VS Code instance was started. Everything under "Verification" is not run.
- Any VS Code API behavior at run time: A1, A4, A6, A7, the `deactivate()` time limit, `workbench.action.openSettings` with an argument, the command that focuses the view container, remote windows, the text the user sees for a disabled extension.
- The extension host's Node version against `engines.node >=22.19.0`; the `lib` ES2022 choice is made for that reason.
- Whether other VS Code-compatible editors accept `engines.vscode ^1.150.0` (Q2). The VS Code updates page lists 1.151 as the latest stable.
- `get_available_models` with no credentials: empty list or error.
- The lockfile diff and whether `check:install-lock:coding-agent` stays unchanged.
- Whether `npm ci --ignore-scripts` fails when the lockfile lacks the new workspace (expected from how `npm ci` works, not run).
- Relay's behavior for `steer` sent just after a run ended (the webview chooses `steer` or `prompt` from its own state; the desktop has the same race).
- The `vsce` flags needed to package a workspace member with bundled devDependencies, and whether `vsce package` needs `@vscode/vsce-sign`'s `postinstall`: Phase 5 only.
- Read earlier and not rechecked on 2026-12-21: the root `tsconfig.json` `exclude`, what the `scripts/check-*.mjs` do, `docs/cli.md`, `docs/rpc.md`, `rpc-commands.md`, `rpc-extension-ui.md`, `rpc-client.ts:103`, `main.rs:58-78`, the `view.show` text of `index.d.ts` (A4) and the latest stable VS Code version on the updates page (Q2). The Chat Participant API was not read (ADR-1).
- Relay's answer to a `switch_session` path that is not a session file (`agent-session-runtime.ts:210` opens any path); what relay does with its pending request when `new_session` or `switch_session` tears the session down; whether closing stdin ends a running tool subprocess.

### Constraints the plan must respect

Each line states a constraint and the check that will show it is met. No code exists, so none has been checked yet.
- Strategy fixed to a new package that is a client of `relay --mode rpc`, nothing removed: the file boundary creates files and edits four root files minimally (`package.json`, `package-lock.json`, `tsconfig.json`, `AGENTS.md`); ADR-1.
- First delivery is chat only: non-goals exclude editor integration and sign-in.
- Decisions Q1 to Q7, Q10, Q11 and D1 to D24 (D8 open): see "Decisions recorded" and "Open questions".
- Agent logic stays in relay: no agent code in the extension; gaps G1 to G3 are named as RPC proposals, not worked around with logic.
- `textContent` only, CSP with `default-src 'none'`, a fixed command allowlist, allowlist with format validation: see "Webview content", ADR-2, tests. The allowlist's limit is stated in ADR-2 and R11.
- Erasable TypeScript, no inline imports, no `any` unless necessary: `tsconfig.base.json` sets `erasableSyntaxOnly: true`, which the new package inherits through `extends`.
- Exact pins, `--ignore-scripts`, lifecycle scripts reviewed: manifest devDependencies (implementation specification, Phase 1); Q8 and R7 for `vsce`.
- Not committed; `npm run build`, `npm test` and `bash ./ci.sh` not run; nothing installed. The install, lockfile and smoke-build steps need the user's approval when implementation starts (D8).
