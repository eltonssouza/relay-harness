import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { VIEW_ID } from "../src/shared/protocol.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

function readJson(path: string) {
	return JSON.parse(readFileSync(join(packageDir, path), "utf8"));
}

const manifest = readJson("package.json");
const outDir = mkdtempSync(join(tmpdir(), "relay-vscode-manifest-"));

afterAll(() => {
	rmSync(outDir, { recursive: true, force: true });
});

describe("manifest", () => {
	it("engines.vscode is ^ the pinned @types/vscode version", () => {
		const typesVersion = manifest.devDependencies["@types/vscode"];
		expect(typesVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(manifest.engines.vscode).toBe(`^${typesVersion}`);
	});

	it("main points at the file the build writes", () => {
		execFileSync(process.execPath, ["scripts/build.mjs", "--out", outDir], { cwd: packageDir });
		const mainInDist = relative(join(packageDir, "dist"), join(packageDir, manifest.main));
		expect(mainInDist).toBe("extension.cjs");
		expect(existsSync(join(outDir, mainInDist))).toBe(true);
	});

	it("the view id in contributes.views equals VIEW_ID", () => {
		expect(manifest.contributes.views.relay.map((view: { id: string }) => view.id)).toEqual([VIEW_ID]);
	});

	it("relay.executablePath has scope machine", () => {
		expect(manifest.contributes.configuration.properties["relay.executablePath"].scope).toBe("machine");
	});

	it("untrustedWorkspaces is unsupported and extensionKind is workspace", () => {
		expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
		expect(manifest.extensionKind).toEqual(["workspace"]);
	});

	it("version equals packages/coding-agent/package.json version", () => {
		expect(manifest.version).toBe(readJson("../coding-agent/package.json").version);
	});
});
