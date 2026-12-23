import { describe, expect, it } from "vitest";
import { isFileSafe, resolveRelayCommand } from "../src/host/resolve-command.ts";

function resolve(
	platform: NodeJS.Platform,
	files: string[],
	env: Record<string, string | undefined>,
	configuredPath = "",
) {
	return resolveRelayCommand({ configuredPath, platform, env, isFile: (path) => files.includes(path) });
}

describe("resolveRelayCommand", () => {
	it("a setting that is a file wins over PATH", () => {
		const result = resolve("linux", ["/opt/relay", "/usr/bin/relay"], { PATH: "/usr/bin" }, "/opt/relay");

		expect(result).toEqual({ ok: true, command: "/opt/relay", args: ["--mode", "rpc"], source: "setting" });
	});

	it("a setting that is missing fails and does not fall back to PATH", () => {
		const result = resolve("linux", ["/usr/bin/relay"], { PATH: "/usr/bin" }, "/opt/relay");

		expect(result).toEqual({ ok: false, reason: "not_found", tried: ["/opt/relay"], missing: "relay" });
	});

	it("a relative setting is not_found", () => {
		const result = resolve("linux", ["bin/relay"], {}, "bin/relay");

		expect(result).toEqual({ ok: false, reason: "not_found", tried: ["bin/relay"], missing: "relay" });
	});

	it("a setting with spaces is returned as one command", () => {
		const path = "C:\\Program Files\\Relay\\relay.exe";

		expect(resolve("win32", [path], {}, path)).toMatchObject({ ok: true, command: path, args: ["--mode", "rpc"] });
	});

	it("a win32 setting with an extension Windows cannot run is not_found with no PATH fallback", () => {
		const env = { PATH: "C:\\bin" };
		for (const name of ["relay", "relay.sh", "relay.ps1", "relay.vbs", "relay.exe.txt", "relay.d\\relay"]) {
			const setting = `C:\\tools\\${name}`;
			const result = resolve("win32", [setting, "C:\\bin\\relay.CMD", "C:\\bin\\node.EXE"], env, setting);

			expect(result).toEqual({ ok: false, reason: "not_found", tried: [setting], missing: "relay" });
		}
	});

	it("a win32 setting with a runnable extension is accepted in any case", () => {
		const env = { PATH: "C:\\bin" };
		for (const extension of ["js", "MJS", "cjs", "EXE", "com", "Cmd", "BAT"]) {
			const setting = `C:\\tools\\relay.${extension}`;
			const result = resolve("win32", [setting, "C:\\bin\\node.EXE"], env, setting);

			expect(result).toMatchObject({ ok: true, source: "setting" });
		}
	});

	it("a .js setting runs node with the file first and --mode rpc last", () => {
		for (const extension of ["js", "mjs", "cjs"]) {
			const cli = `/src/dist/cli.${extension}`;
			const result = resolve("linux", [cli, "/usr/bin/node"], { PATH: "/usr/bin" }, cli);

			expect(result).toEqual({
				ok: true,
				command: "/usr/bin/node",
				args: [cli, "--mode", "rpc"],
				source: "setting",
			});
		}
	});

	it("a .js setting without node on PATH is not_found for node", () => {
		const result = resolve("linux", ["/src/cli.js"], { PATH: "/usr/bin:/bin" }, "/src/cli.js");

		expect(result).toEqual({
			ok: false,
			reason: "not_found",
			tried: ["/usr/bin", "/bin"],
			missing: "node",
			setting: "/src/cli.js",
		});
	});

	it("isFileSafe is false when stat throws and when the entry is a directory", () => {
		const missing = () => {
			throw Object.assign(new Error("missing"), { code: "ENOENT" });
		};

		expect(isFileSafe("/nope", missing)).toBe(false);
		expect(isFileSafe("/dir", () => ({ isFile: () => false }))).toBe(false);
		expect(isFileSafe("/file", () => ({ isFile: () => true }))).toBe(true);
	});

	it("PATH search on win32 tries PATHEXT extensions and reads Path case-insensitively", () => {
		const env = { Path: "C:\\a;C:\\b", PathExt: ".COM;.CMD" };

		expect(resolve("win32", ["C:\\b\\relay.CMD"], env)).toMatchObject({ ok: true, command: "C:\\b\\relay.CMD" });
		expect(resolve("win32", ["C:\\b\\relay.EXE", "C:\\b\\relay"], env)).toMatchObject({ ok: false });
	});

	it("PATHEXT unset on win32 uses .EXE and .CMD", () => {
		const env = { PATH: "C:\\a" };

		expect(resolve("win32", ["C:\\a\\relay.CMD", "C:\\a\\relay.EXE"], env)).toMatchObject({
			command: "C:\\a\\relay.EXE",
		});
		expect(resolve("win32", ["C:\\a\\relay.CMD"], { ...env, PATHEXT: "" })).toMatchObject({
			command: "C:\\a\\relay.CMD",
		});
		expect(resolve("win32", ["C:\\a\\relay.BAT"], env)).toMatchObject({ ok: false });
	});

	it("PATH search on win32 skips PATHEXT entries that are not runnable binaries", () => {
		const env = { PATH: "C:\\a;C:\\b", PATHEXT: ".JS;.CMD" };

		expect(resolve("win32", ["C:\\a\\relay.JS", "C:\\b\\relay.CMD"], env)).toMatchObject({
			ok: true,
			command: "C:\\b\\relay.CMD",
		});
		const setting = "C:\\tools\\cli.js";
		const nodeEnv = { PATH: "C:\\a;C:\\b", PATHEXT: ".VBS;.EXE" };
		expect(resolve("win32", [setting, "C:\\a\\node.VBS", "C:\\b\\node.EXE"], nodeEnv, setting)).toMatchObject({
			ok: true,
			command: "C:\\b\\node.EXE",
		});
	});

	it("PATH search on win32 keeps the PATHEXT order of runnable binaries in any case", () => {
		const env = { PATH: "C:\\a", PATHEXT: ".PY;.bat;.Com;.exe" };
		const files = ["C:\\a\\relay.exe", "C:\\a\\relay.Com", "C:\\a\\relay.bat"];

		expect(resolve("win32", files, env)).toMatchObject({ command: "C:\\a\\relay.bat" });
		expect(resolve("win32", files.slice(0, 2), env)).toMatchObject({ command: "C:\\a\\relay.Com" });
	});

	it("PATHEXT without a runnable binary on win32 uses .EXE and .CMD", () => {
		const env = { PATH: "C:\\a", PATHEXT: ".JS;.VBS" };

		expect(resolve("win32", ["C:\\a\\relay.JS", "C:\\a\\relay.CMD"], env)).toMatchObject({
			command: "C:\\a\\relay.CMD",
		});
		expect(resolve("win32", ["C:\\a\\relay.JS"], env)).toMatchObject({ ok: false });
	});

	it("PATH search on linux uses the plain name and the colon separator", () => {
		const env = { PATH: "/a:/b", PATHEXT: ".EXE" };

		expect(resolve("linux", ["/b/relay"], env)).toMatchObject({ ok: true, command: "/b/relay", source: "path" });
		expect(resolve("linux", ["/b/relay.EXE"], env)).toMatchObject({ ok: false });
	});

	it("a PATH hit returns the full path", () => {
		const result = resolve("linux", ["/usr/local/bin/relay"], { PATH: "/usr/local/bin/" });

		expect(result).toEqual({ ok: true, command: "/usr/local/bin/relay", args: ["--mode", "rpc"], source: "path" });
	});

	it("a relative PATH entry is never searched", () => {
		const result = resolve("linux", ["relay", "bin/relay"], { PATH: ".:bin::/usr/bin" });

		expect(result).toEqual({ ok: false, reason: "not_found", tried: ["/usr/bin"], missing: "relay" });
	});

	it("nothing found lists every directory tried", () => {
		expect(resolve("win32", [], { PATH: "C:\\a;;C:\\b" })).toEqual({
			ok: false,
			reason: "not_found",
			tried: ["C:\\a", "C:\\b"],
			missing: "relay",
		});
	});
});
