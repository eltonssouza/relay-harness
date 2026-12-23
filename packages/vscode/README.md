# Relay for VS Code

A chat with the Relay agent in an Activity Bar view. The extension is a client of `relay --mode rpc`: the conversation, the model and thinking pickers, the session list and the approval dialog. The agent, its tools and its settings stay in relay.

relay must already be installed on the machine that runs the extension host (in an SSH, WSL or container window, the remote one). The extension does not install, download or sign in to it.

## Run from source

From the repository root, after `npm ci --ignore-scripts`:

```bash
node packages/vscode/scripts/build.mjs
code --extensionDevelopmentPath="$(pwd)/packages/vscode"
```

The build writes `packages/vscode/dist`. F5 also works with a local `.vscode/launch.json` of type `extensionHost` that passes the same `--extensionDevelopmentPath` argument; `.vscode/` is git-ignored.

Open a folder, then the Relay icon in the Activity Bar. relay starts when the view is first shown, in the first folder of the workspace. `Relay: Restart` also starts relay when it was never started.

## Finding relay

`relay.executablePath` (machine setting; a workspace cannot set it):

- Empty: `relay` on `PATH`. Relative `PATH` entries are ignored.
- Otherwise an absolute path to an existing file, with no fallback to `PATH`. On Windows its extension must be `.js`, `.mjs`, `.cjs`, `.exe`, `.com`, `.cmd` or `.bat`.
- A `.js`, `.mjs` or `.cjs` path, such as `packages/coding-agent/dist/cli.js` of a built checkout, runs with the `node` found on `PATH` (22.19.0 or later).

Changing the setting restarts relay only after a failure or an exit; otherwise run `Relay: Restart`. `Relay: Show Log` shows the command line, the process id and relay's stderr.

## Trust

Two separate layers apply:

1. VS Code workspace trust. The extension stays disabled in an untrusted workspace, because relay runs shell commands and edits files.
2. relay's project trust. In RPC mode relay cannot ask. It uses its saved decision or `defaultProjectTrust`; with `ask` or `never` and no saved decision it skips the protected project resources (`.relay/` settings, MCP servers, extensions, skills, prompts, themes, system prompt files and `.agents/skills`) without any notice. See [security.md](../coding-agent/docs/security.md).

Operations that relay's harness asks to authorize appear as a dialog in the view. "Allow once" is enabled after the end of the command has been on screen.

## Limits

- The first login happens outside VS Code: run `relay` in a terminal and use `/login`, then press Restart. relay reads credentials when it starts, so a later login is not seen until then. A provider API key set as an environment variable needs a VS Code restart.
- `Relay: Restart`, a change of the first workspace folder and closing the window ask nothing. A run in progress is stopped, its partial file edits stay on disk and a pending approval is discarded.
- Extension requests for input (`select`, `input`, `editor`) are cancelled with a notice.
- No images, sign-in, harness or settings panels, compaction, fork or export.

## Tests

From `packages/vscode`, in Git Bash on Windows, one file at a time:

```bash
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/webview.test.ts
```

Files: `jsonl`, `resolve-command`, `relay-process`, `chat-bridge`, `html`, `manifest` and `webview`. `webview.test.ts` needs the system Chrome. `view-provider.ts` and `extension.ts` have no automated test; check them in an Extension Development Host.
