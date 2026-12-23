import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { activate, deactivate } from "../src/host/extension.ts";

const fakeRelay = fileURLToPath(new URL("./fixtures/fake-relay.mjs", import.meta.url));
const packageDir = fileURLToPath(new URL("..", import.meta.url));

const host = vi.hoisted(() => ({
	lines: [] as string[],
	/** Writes attempted after the channel was disposed. */
	late: [] as string[],
	disposed: false,
	provider: undefined as { resolveWebviewView(view: unknown): void } | undefined,
	commands: new Map<string, () => unknown>(),
	relayPath: "",
	folder: "",
}));

// The channel behaves as VS Code 1.151's log output channel: a write after dispose throws.
vi.mock("vscode", () => {
	const disposable = { dispose: () => {} };
	return {
		window: {
			createOutputChannel: () => ({
				info(line: string) {
					if (host.disposed) {
						host.late.push(line);
						throw new Error("Channel has been closed");
					}
					host.lines.push(line);
				},
				show() {},
				dispose() {
					host.disposed = true;
				},
			}),
			registerWebviewViewProvider: (_id: string, provider: { resolveWebviewView(view: unknown): void }) => {
				host.provider = provider;
				return disposable;
			},
		},
		commands: {
			registerCommand: (name: string, run: () => unknown) => {
				host.commands.set(name, run);
				return disposable;
			},
		},
		workspace: {
			get workspaceFolders() {
				return [{ uri: { scheme: "file", fsPath: host.folder } }];
			},
			getConfiguration: () => ({ get: () => host.relayPath }),
			onDidChangeConfiguration: () => disposable,
		},
		Uri: { joinPath: (_base: unknown, ...parts: string[]) => parts.join("/") },
	};
});

/** Activates the extension, opens the view and waits until relay answers. */
async function activateWithRelay() {
	const subscriptions: { dispose(): unknown }[] = [];
	activate({ subscriptions, extensionUri: {} } as unknown as vscode.ExtensionContext);
	const disposable = { dispose: () => {} };
	host.provider?.resolveWebviewView({
		visible: true,
		webview: {
			cspSource: "csp",
			asWebviewUri: (uri: unknown) => uri,
			onDidReceiveMessage: () => disposable,
			postMessage: () => Promise.resolve(true),
		},
		onDidChangeVisibility: () => disposable,
		onDidDispose: () => disposable,
	});
	await vi.waitFor(() => expect(host.lines).toContain("probe succeeded"), { timeout: 10_000 });
	return () => {
		for (const each of subscriptions) each.dispose();
	};
}

beforeEach(() => {
	host.lines.length = 0;
	host.late.length = 0;
	host.disposed = false;
	host.commands.clear();
	host.relayPath = fakeRelay;
	host.folder = packageDir;
});

afterEach(async () => {
	await deactivate();
});

describe("extension shutdown", () => {
	it("writes nothing to the disposed log channel when the relay exit follows the disposal", async () => {
		const disposeSubscriptions = await activateWithRelay();

		// VS Code disposes the subscriptions right after deactivate() returns, without awaiting it.
		const stopped = deactivate();
		disposeSubscriptions();
		await stopped;

		expect(host.disposed).toBe(true);
		expect(host.late).toEqual([]);
	});

	it("logs the relay exit while the channel is alive", async () => {
		const disposeSubscriptions = await activateWithRelay();

		await deactivate();
		disposeSubscriptions();

		expect(host.lines.filter((line) => line.startsWith("relay exited: code "))).toHaveLength(1);
	});
});
