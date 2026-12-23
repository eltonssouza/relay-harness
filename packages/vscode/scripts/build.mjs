import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { out: { type: "string" } } });
if (values.out === "") {
	throw new Error("--out needs a directory");
}
const outDir = values.out === undefined ? join(packageDir, "dist") : resolve(values.out);

await mkdir(join(outDir, "webview"), { recursive: true });
await Promise.all([
	build({
		absWorkingDir: packageDir,
		entryPoints: ["src/host/extension.ts"],
		outfile: join(outDir, "extension.cjs"),
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "es2022",
		external: ["vscode"],
		sourcemap: true,
	}),
	build({
		absWorkingDir: packageDir,
		entryPoints: ["src/webview/main.ts"],
		outfile: join(outDir, "webview", "main.js"),
		bundle: true,
		platform: "browser",
		format: "iife",
		target: "es2022",
	}),
	copyFile(join(packageDir, "src", "webview", "styles.css"), join(outDir, "webview", "styles.css")),
]);
