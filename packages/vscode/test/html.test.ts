import { describe, expect, it } from "vitest";
import { newNonce, renderWebviewHtml } from "../src/host/html.ts";

const input = {
	cspSource: "https://*.vscode-cdn.net",
	nonce: "bm9uY2Utbm9uY2Utbm9uYw==",
	scriptUri: "https://file.vscode-cdn.net/dist/webview/main.js",
	styleUri: "https://file.vscode-cdn.net/dist/webview/styles.css",
};
const html = renderWebviewHtml(input);
const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1] ?? "";

describe("renderWebviewHtml", () => {
	it("CSP is default-src 'none' with the nonce and cspSource only", () => {
		expect(policy).toBe(
			`default-src 'none'; style-src ${input.cspSource}; script-src 'nonce-bm9uY2Utbm9uY2Utbm9uYw=='; form-action 'none'; base-uri 'none'`,
		);
		expect(html).toContain('<html lang="en">');
		expect(html).toContain('<div id="app"></div>');
		expect(html).toContain(`<link rel="stylesheet" href="${input.styleUri}">`);
	});

	it("the policy forbids form submission and a base element", () => {
		expect(policy.split("; ")).toEqual(expect.arrayContaining(["form-action 'none'", "base-uri 'none'"]));
	});

	it("the policy has no unsafe-inline, unsafe-eval or http: source", () => {
		expect(policy).not.toBe("");
		expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|http:/);
	});

	it("the script tag carries the nonce", () => {
		expect(html).toContain(`<script nonce="${input.nonce}" src="${input.scriptUri}"></script>`);
		expect(html.match(/<script/g)).toHaveLength(1);
	});

	it("no inline event handler or style attribute", () => {
		expect(html).not.toMatch(/\son\w+\s*=/i);
		expect(html).not.toMatch(/\sstyle\s*=|<style/i);
	});

	it("an attribute value cannot break out of its quotes", () => {
		const hostile = renderWebviewHtml({ ...input, scriptUri: '"><script>x()</script>' });

		expect(hostile).not.toContain("<script>x()");
	});
});

describe("newNonce", () => {
	it("newNonce returns 16 bytes in base64 and two calls differ", () => {
		const first = newNonce();

		expect(Buffer.from(first, "base64")).toHaveLength(16);
		expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
		expect(newNonce()).not.toBe(first);
	});
});
