import { posix, win32 } from "node:path";

export interface ResolveInput {
	configuredPath: string;
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	isFile(path: string): boolean;
}

export type ResolveResult =
	| { ok: true; command: string; args: string[]; source: "setting" | "path" }
	| {
			ok: false;
			reason: "not_found";
			tried: string[];
			missing: "relay" | "node";
			/** The setting that needs Node, when `missing` is `node`. */
			setting?: string;
	  };

const RPC_ARGS = ["--mode", "rpc"];
const NODE_ENTRY = /\.[cm]?js$/i;
// For any other file cross-spawn reads a shebang and looks its interpreter up in the workspace first.
const WINDOWS_BINARY = "exe|com|cmd|bat";
const WINDOWS_RUNNABLE = new RegExp(`\\.([cm]?js|${WINDOWS_BINARY})$`, "i");
const WINDOWS_BINARY_EXTENSION = new RegExp(`^\\.(${WINDOWS_BINARY})$`, "i");

/** False for a missing path (stat throws) and for anything that is not a file. */
export function isFileSafe(path: string, statSync: (path: string) => { isFile(): boolean }): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		// Every stat failure means the same to the lookup: this candidate cannot be run.
		return false;
	}
}

/** The setting wins, with no fallback; otherwise `relay` on PATH. */
export function resolveRelayCommand(input: ResolveInput): ResolveResult {
	const { configuredPath, platform, isFile } = input;
	if (configuredPath === "") {
		const relay = findOnPath("relay", input);
		return relay.path === undefined
			? { ok: false, reason: "not_found", tried: relay.tried, missing: "relay" }
			: { ok: true, command: relay.path, args: [...RPC_ARGS], source: "path" };
	}

	const paths = platform === "win32" ? win32 : posix;
	const runnable = platform !== "win32" || WINDOWS_RUNNABLE.test(configuredPath);
	if (!paths.isAbsolute(configuredPath) || !runnable || !isFile(configuredPath)) {
		return { ok: false, reason: "not_found", tried: [configuredPath], missing: "relay" };
	}
	if (!NODE_ENTRY.test(configuredPath)) {
		return { ok: true, command: configuredPath, args: [...RPC_ARGS], source: "setting" };
	}
	const node = findOnPath("node", input);
	return node.path === undefined
		? { ok: false, reason: "not_found", tried: node.tried, missing: "node", setting: configuredPath }
		: { ok: true, command: node.path, args: [configuredPath, ...RPC_ARGS], source: "setting" };
}

function findOnPath(name: string, { platform, env, isFile }: ResolveInput): { path?: string; tried: string[] } {
	const windows = platform === "win32";
	const paths = windows ? win32 : posix;
	const variable = (wanted: string) => {
		if (!windows) return env[wanted];
		const key = Object.keys(env).find((each) => each.toUpperCase() === wanted);
		return key === undefined ? undefined : env[key];
	};
	const extensions = windows ? windowsExtensions(variable("PATHEXT")) : [""];
	// A relative entry would resolve against the workspace, which must not choose the executable.
	const directories = (variable("PATH") ?? "").split(windows ? ";" : ":").filter((each) => paths.isAbsolute(each));

	for (const directory of directories) {
		for (const extension of extensions) {
			const candidate = paths.join(directory, `${name}${extension}`);
			if (isFile(candidate)) return { path: candidate, tried: directories };
		}
	}
	return { tried: directories };
}

/** The PATHEXT entries the lookup may run, in PATHEXT order; the default when there is none. */
function windowsExtensions(pathext = ""): string[] {
	const binaries = pathext.split(";").filter((each) => WINDOWS_BINARY_EXTENSION.test(each));
	return binaries.length > 0 ? binaries : [".EXE", ".CMD"];
}
