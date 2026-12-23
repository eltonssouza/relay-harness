/** VS Code wiring: settings, commands, the output channel, the chat view and the relay process. */

import { statSync } from "node:fs";
import * as vscode from "vscode";
import { VIEW_ID } from "../shared/protocol.ts";
import { ChatBridge, pickWorkspaceFolder } from "./chat-bridge.ts";
import { RelayProcess } from "./relay-process.ts";
import { isFileSafe, resolveRelayCommand } from "./resolve-command.ts";
import { RelayChatViewProvider } from "./view-provider.ts";

/** Shorter than a restart's: VS Code is closing and does not wait long for an extension. */
const DEACTIVATE_GRACE_MS = 2_000;

let shutDown: (() => Promise<void>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel("Relay", { log: true });
	const firstFolder = () => vscode.workspace.workspaceFolders?.[0];
	let relay: RelayProcess | undefined;
	// VS Code disposes the subscriptions as soon as deactivate() returns, while relay is still
	// stopping, and a write to a disposed channel throws.
	let logClosed = false;

	const bridge: ChatBridge = new ChatBridge({
		resolveFolder: () => {
			const uri = firstFolder()?.uri;
			return pickWorkspaceFolder(uri && { scheme: uri.scheme, fsPath: uri.fsPath });
		},
		resolveCommand: () => {
			const setting: unknown = vscode.workspace.getConfiguration("relay").get("executablePath", "");
			return resolveRelayCommand({
				// settings.json can hold any JSON: another type is shown as not found, never run.
				configuredPath: typeof setting === "string" ? setting : JSON.stringify(setting),
				platform: process.platform,
				env: process.env,
				isFile: (path) => isFileSafe(path, statSync),
			});
		},
		createProcess: (command, args, cwd) => {
			relay = new RelayProcess({ command, args, cwd, env: process.env, platform: process.platform });
			return relay;
		},
		log: (line) => {
			if (!logClosed) output.info(line);
		},
		notifyApproval: () => {
			provider.reveal();
			void vscode.window.showWarningMessage("Relay is waiting for your approval", "Show").then((choice) => {
				if (choice === "Show") provider.reveal();
			});
		},
	});
	const provider = new RelayChatViewProvider(context.extensionUri, bridge);

	shutDown = async () => {
		// The first stop of a process sets its grace; the bridge's stop then waits for the same one.
		await Promise.all([relay?.stop(DEACTIVATE_GRACE_MS), bridge.stop()]);
	};

	context.subscriptions.push(
		{
			dispose: () => {
				logClosed = true;
				output.dispose();
			},
		},
		vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand("relay.restart", () => bridge.restart()),
		vscode.commands.registerCommand("relay.showLog", () => output.show()),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("relay.executablePath")) bridge.configurationChanged();
		}),
	);
}

export function deactivate(): Promise<void> | undefined {
	return shutDown?.();
}
