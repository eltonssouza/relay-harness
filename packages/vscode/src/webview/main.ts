/** Entry point of the webview: render, then tell the host the document can receive messages. */

import { App } from "./app.ts";
import { createHostBridge } from "./host-bridge.ts";

const root = document.getElementById("app");
if (!root) throw new Error("#app is missing");
try {
	const bridge = createHostBridge();
	new App(root, bridge);
	// Last: every listener is registered, so the host's answer is not lost.
	bridge.post({ kind: "ready" });
} catch (error) {
	root.textContent = error instanceof Error ? error.message : String(error);
}
