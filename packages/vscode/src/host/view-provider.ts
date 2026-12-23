/** The Activity Bar view: the webview's options, page and message channel around the chat bridge. */

import * as vscode from "vscode";
import { VIEW_ID } from "../shared/protocol.ts";
import type { ChatBridge } from "./chat-bridge.ts";
import { newNonce, renderWebviewHtml } from "./html.ts";

const SETTING = "relay.executablePath";

export class RelayChatViewProvider implements vscode.WebviewViewProvider {
	private readonly extensionUri: vscode.Uri;
	private readonly bridge: ChatBridge;
	/** The live view. */
	private current: vscode.WebviewView | undefined;

	constructor(extensionUri: vscode.Uri, bridge: ChatBridge) {
		this.extensionUri = extensionUri;
		this.bridge = bridge;
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		const root = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
		const { webview } = view;
		// Only the built page's folder: the default would include the workspace.
		webview.options = { enableScripts: true, localResourceRoots: [root] };
		const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
		webview.html = renderWebviewHtml({
			cspSource: webview.cspSource,
			nonce: newNonce(),
			scriptUri: asset("main.js"),
			styleUri: asset("styles.css"),
		});
		const received = webview.onDidReceiveMessage((message: unknown) => this.receive(message));

		this.current = view;
		const visibility = view.onDidChangeVisibility(() => {
			// A hidden webview may have dropped messages.
			if (this.current === view && view.visible) this.bridge.resend();
		});
		view.onDidDispose(() => {
			received.dispose();
			visibility.dispose();
			// A late dispose of an old view must not detach a newer one.
			if (this.current !== view) return;
			this.current = undefined;
			this.bridge.attach(undefined);
		});
		this.bridge.attach({
			post: (message) => Promise.resolve(webview.postMessage(message)),
			get visible() {
				return view.visible;
			},
		});
	}

	reveal(): void {
		if (this.current) this.current.show(true);
		else void vscode.commands.executeCommand(`${VIEW_ID}.focus`);
	}

	private receive(message: unknown): void {
		if ((message as { kind?: unknown } | null | undefined)?.kind === "open_settings") this.openSettings();
		else this.bridge.handle(message);
	}

	/** The argument is fixed: nothing the webview sends reaches a VS Code command. */
	private openSettings(): void {
		vscode.commands.executeCommand("workbench.action.openSettings", SETTING).then(undefined, () => {
			void vscode.window.showInformationMessage(`Open Settings and search for ${SETTING}`);
		});
	}
}
