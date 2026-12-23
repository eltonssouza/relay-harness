import { randomBytes } from "node:crypto";

const ENTITIES: Record<string, string> = { "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" };

const attribute = (value: string) => value.replace(/[&"<>]/g, (character) => ENTITIES[character]);

export function newNonce(): string {
	return randomBytes(16).toString("base64");
}

/** The webview page: nothing loads but the linked stylesheet and the script with this nonce. */
export function renderWebviewHtml(input: {
	cspSource: string;
	nonce: string;
	scriptUri: string;
	styleUri: string;
}): string {
	const nonce = attribute(input.nonce);
	const policy = `default-src 'none'; style-src ${attribute(input.cspSource)}; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${attribute(input.styleUri)}">
<title>Relay</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${attribute(input.scriptUri)}"></script>
</body>
</html>`;
}
