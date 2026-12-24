import { describe, expect, it } from "vitest";
import { AlignmentPolicy } from "../src/harness/alignment.ts";
import {
	type ClassifyContext,
	classifyCommand,
	deletionTargets,
	normalizePath,
	type RiskyOperation,
	relativeToRoot,
	riskyOperations,
} from "../src/harness/effects.ts";
import { EvidenceLedger } from "../src/harness/evidence.ts";

/** Mulberry32: the same numbers on every run. */
function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * below);
	};
}

/** Texts of 1 to `length` pieces, half of them with a space after each piece. */
function texts(pieces: readonly string[], count: number, length = 12): string[] {
	const below = random(20260923);
	return Array.from({ length: count }, () => {
		const separator = below(2) === 0 ? " " : "";
		return Array.from({ length: 1 + below(length) }, () => pieces[below(pieces.length)]).join(separator);
	});
}

const SEPARATORS = [" ", " ", "  ", "\t", "\n", "\r\n", "\u00a0", ";", "&&", "|", "(", ")", "'", '"', "-", "é", "x"];

/** The first definition of a rule: operation, reason and expression. */
type Rule = [operation: string, reason: string, pattern: RegExp];

const GIT = String.raw`\bgit(?:\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?)*`;
const git = (rest: string) => new RegExp(`${GIT}\\s+${rest}`);

/**
 * The rules whose expressions were rewritten to read a long command once, as they were before, with
 * the other rules that the same words trigger. Each group is compared on commands made of its words.
 */
const REFERENCE: Record<string, { rules: Rule[]; words: string[] }> = {
	git: {
		rules: [
			[
				"git-force-push",
				"force push rewrites remote history",
				git(String.raw`push\b[^\n;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)`),
			],
			["git-reset", "git reset --hard discards uncommitted work", git(String.raw`reset\s+[^\n;&|]*--hard\b`)],
			["git-discard", "git clean -f deletes untracked files", git(String.raw`clean\s+[^\n;&|]*-[a-zA-Z]*f`)],
			[
				"git-discard",
				"git checkout of paths or with --force overwrites uncommitted changes",
				git(
					String.raw`checkout\b(?:[^\n;&|]*?\s--\s+[^\s;&|]|[^\n;&|]*?\s(?:-f|--force)(?=\s|$)|(?:[^\n;&|]*?\s)?\.(?=\s|$))`,
				),
			],
			[
				"git-discard",
				"git restore overwrites uncommitted changes in the working tree",
				git(
					String.raw`restore\b(?:(?![^\n;&|]*\s(?:--staged|-S)(?=\s|$))|(?=[^\n;&|]*\s(?:--worktree|-W)(?=\s|$)))`,
				),
			],
			["git-discard", "git stash drop/clear deletes stashed work", git(String.raw`stash\s+(?:drop|clear)\b`)],
			["git-branch-delete", "git branch -D deletes an unmerged branch", git(String.raw`branch\s+[^\n;&|]*-D\b`)],
			["git-history", "history rewrite", git(String.raw`(?:filter-branch|filter-repo)\b`)],
			["git-rebase", "rebase rewrites history", git(String.raw`rebase\b(?!\s+--(?:continue|abort|skip|quit)\b)`)],
			["git-push", "git push changes the remote", git(String.raw`push\b`)],
		],
		words: [
			...["git", "git", "git", "git ", "git ", "Git", "legit", "git.", "-C", "-c", "-C a", "-c git", "-C git "],
			...["--no-pager", "--git-dir=x", "--a=", "--a=git", "=", "--", "--git", "-C --a", "-C -C"],
			...["push", "push", "reset", "clean", "checkout", "restore", "stash", "branch", "rebase", "filter-repo"],
			...["git reset ", "git branch ", "git restore ", "--hardx", "-Dx"],
			...["--force", "-f", "+a", "--hard", "-df", "-D", "--staged", "-W", ".", "drop", "--abort", "pushx", "-a"],
		],
	},
	deletion: {
		rules: [
			["delete", "recursive delete", /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/],
			["delete", "forced delete", /\brm\s+(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b/],
			["delete", "recursive delete", /\bRemove-Item\b[^\n;|]*-Recurse\b/i],
			["delete", "recursive delete", /\bdel\s+[^\n;&|]*\/s\b/i],
			["delete", "deletes the files a wildcard matches", /\b(?:rm|del|erase|Remove-Item)\s[^\n;&|]*?[^\s;&|]*[*?]/i],
		],
		words: [
			...["rm", "rm", "rm ", "RM", "del", "DEL", "del ", "erase", "Erase ", "Remove-Item", "remove-item ", "arm"],
			...[
				"rmx",
				"model",
				"rm-",
				"-r",
				"-R",
				"-f",
				"-fr",
				"-xRf",
				"-Rf",
				"-rfx",
				"-ab",
				"-r_",
				"-r1",
				"-ré",
				"r",
				"f",
			],
			...["/s", "/S", "/sx", "/s/q", "*", "?", "*.ts", "a?", "--recursive", "--force", "-Recurse", "-", "/", "a"],
		],
	},
	permission: {
		rules: [
			[
				"permission",
				"recursive permission or ownership change",
				/\b(?:chmod|chown|chgrp)\s+(?:-\S+\s+)*-[a-zA-Z]*R/,
			],
		],
		words: [
			...["chmod", "chmod ", "chown", "chgrp ", "CHMOD", "xchmod", "chmodx", "-chmod", "-v", "--", "-", "-R", "R"],
			...["-vR", "-v1", "-1R", "--Rx", "-c-R", "a", "755", "-é", "-éR"],
		],
	},
	docker: {
		rules: [
			[
				"docker-delete",
				"docker deletes containers, images or volumes",
				/\bdocker\s+(?:(?:system|volume|container|image|network|builder)\s+prune|volume\s+rm)\b|\bdocker(?:\s+|-)compose\b[^\n;&|]*\sdown\b[^\n;&|]*\s(?:-v|--volumes)\b/,
			],
		],
		words: [
			...["docker", "docker compose", "docker compose", "docker-compose", "docker-compose ", "compose", "Docker"],
			...["down", " down", " down ", "\ndown", "\ndown ", "downx", "-down", " down;", "-v", " -v", "-v ", "-vx"],
			...["\n-v", "--volumes", " --volumes", "-f a", "up", "volume", "system", "prune"],
		],
	},
	deploy: {
		rules: [
			[
				"deploy",
				"runs a script named like a deployment",
				/(?:^|[\s;&|(])(?:\.\/|\S*\/)?[\w.-]*(?:deploy|rollout|publish)[\w.-]*\.(?:sh|bash|ps1|py|js|mjs|ts)\b(?![^\n;&|]*--dry-run)/,
			],
		],
		words: [
			...["deploy", "deploy", "rollout", "publish", "Deploy", "deplo", "y", "deploy.sh", "deploy.sh ", "./", "/"],
			...["/", "\\", ".", ".sh", ".sh", ".js", ".mjs", ".ts", ".tsx", ".sh_", ".md", "--dry-run", " --dry-run"],
			...["-dry-run", "--dry-runs", "_", "a", "$(", "=", "&", "scripts/", ":"],
		],
	},
};

describe("the rules for risky commands", () => {
	it.each(Object.entries(REFERENCE))("classify as their first definition: %s", (_group, { rules, words }) => {
		const differences: string[] = [];
		const found = new Set<string>();
		let compared = 0;
		for (const command of texts([...words, ...words, ...SEPARATORS], 15_000)) {
			const matching = rules.filter(([, , pattern]) => pattern.test(command));
			const operations = [...new Set(matching.map(([operation]) => operation))].sort();
			for (const [, , pattern] of matching) found.add(pattern.source);
			const read = riskyOperations(command);
			// Quotes, line continuations and options in another place hide a deletion or another rule from its expression.
			const mayHide =
				/['"\\\n]/.test(command) || (/\b(?:rm|remove-item)\b/i.test(command) && read.includes("delete"));
			const isSame = mayHide
				? operations.every((operation) => read.includes(operation as RiskyOperation))
				: classifyCommand(command).reason === matching[0]?.[1] && read.sort().join() === operations.join();
			if (!isSame) differences.push(command);
			if (!mayHide) compared++;
		}
		expect(differences).toEqual([]);
		// Every expression has to match some of the commands, or the comparison says nothing about it.
		expect(found.size).toBe(rules.length);
		expect(compared).toBeGreaterThan(5_000);
	});

	it.each<[string, string, string | undefined]>([
		["a line that continues after the compose file", "docker compose -f a\ndown -v", "docker-delete"],
		["two lines that go down", "docker compose down\ndown -v", "docker-delete"],
		["volumes of another command", "docker compose down; x -v", undefined],
		["a script whose first extension is not the last", "./deploy.sh.txt", "deploy"],
		["a dry run of a script with two extensions", "deploy.sh.js --dry-run", undefined],
		["a script in a folder named like a deployment", "deploy/run.sh", undefined],
		["a program given as the directory of another", "git -C git push", "git-push"],
		["an option that takes the subcommand", "git -C push", undefined],
	])("%s", (_case, command, operation) => {
		expect(riskyOperations(command)).toEqual(operation ? [operation] : []);
	});
});

/** Where a session runs, on Linux, on Windows, and with a deeper temporary directory. */
const CONTEXTS: ClassifyContext[] = [
	{},
	{ cwd: "/w/app", home: "/home/me" },
	{ cwd: "/w/app/", tempDir: "/t/u/v" },
	{ cwd: "C:\\w\\App", tempDir: "C:\\t" },
	{ cwd: "/tmp/w/app" },
];

describe("the files a command writes", () => {
	const absolute = (path: string) => /^(?:\/|[A-Za-z]:\/)/.test(path);
	const isWithin = (path: string, root: string) => {
		const comparable = (value: string) => {
			const normalized = normalizePath(value.replace(/\\/g, "/").replace(/\/+$/, ""));
			return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
		};
		return comparable(path) === comparable(root) || comparable(path).startsWith(`${comparable(root)}/`);
	};
	/** Whether a path is on another machine: `//server/share` on Windows. */
	const isShare = (path: string, cwd = "") => /^\/\/[^/]/.test(path) && cwd.startsWith("C:");
	const inWorkspace = (path: string, { cwd, tempDir }: ClassifyContext) => {
		const text = path.replace(/\\/g, "/");
		if (text === "~" || text.startsWith("~/")) return false;
		if (!absolute(text)) return true;
		if (isShare(text, cwd)) return false;
		if (normalizePath(text).startsWith("/dev/")) return false;
		if (cwd && isWithin(text, cwd)) return true;
		const temporary = ["/tmp/", "/var/tmp/", "/private/tmp/", "/private/var/folders/"].some((root) =>
			`${normalizePath(text)}/`.startsWith(root),
		);
		return !temporary && !(tempDir !== undefined && isWithin(text, tempDir)) && !cwd;
	};
	/** The directory after the `cd` commands before a command, read from the start for each command. */
	const directoryBefore = (commands: readonly string[][], index: number): string | undefined => {
		let base = "";
		for (const argv of commands.slice(0, index)) {
			if (argv[0] !== "cd" || !argv[1]) continue;
			const target = argv[1].replace(/\\/g, "/");
			if (target.startsWith("/")) base = target.replace(/\/+$/, "");
			else if (target === ".." || target.startsWith("../") || target.startsWith("~")) return undefined;
			else base = [base, target.replace(/^\.\//, "").replace(/\/+$/, "")].filter(Boolean).join("/");
		}
		return base;
	};

	/**
	 * Whether a command writes to a device or outside the workspace. It runs after the `cd` commands with a plain
	 * path before the first other command, and else in every directory that the ones that worked can lead to.
	 */
	const writesOutside = (commands: readonly string[][], { cwd, home, tempDir }: ClassifyContext) => {
		const roots = [cwd, tempDir, "/tmp", "/var/tmp", "/private/tmp", "/private/var/folders"];
		const workspace = (cwd ?? "").replace(/\\/g, "/");
		let directories: Array<string | undefined> = [workspace];
		let [isPlain, isCertain] = [true, true];
		return commands.some(([name, ...paths]) => {
			const placesFrom = (directory: string | undefined) =>
				paths.map((path) => {
					if (path === "~" || path.startsWith("~/"))
						return home ? `${home}${path.slice(1)}` : `/no-home/a/b/c${path.slice(1)}`;
					if (/^~[\w.-]/.test(path)) return "/another-home/a/b/c";
					if (absolute(path)) return isShare(path, cwd) ? "/server/share/a/b/c" : normalizePath(path);
					if (directory === undefined) return undefined;
					return directory ? normalizePath(`${directory}/${path}`) : path;
				});
			const places = (isCertain ? directories.slice(0, 1) : directories).flatMap(placesFrom);
			isPlain &&= name === "cd" && /^(?:[A-Za-z]:(?=\/))?[^~:]+$/.test(paths[0]);
			if (name === "cd") {
				const all = [...new Set([...places, ...directories])];
				directories = all.length > 8 ? [all[0], undefined, workspace] : all;
				isCertain = isPlain;
			}
			return (
				name === "tee" &&
				places.some(
					(path) =>
						path !== undefined &&
						(path.startsWith("/dev/") || (cwd && !roots.some((root) => root && isWithin(path, root)))),
				)
			);
		});
	};

	it("are resolved against the directory before each command", () => {
		const pieces = [
			...[
				"/",
				"/",
				"//",
				"///",
				"/w",
				"/w/app",
				"/w/app/",
				"/dev",
				"/tmp",
				"/t/u/v",
				"/private/var/folders",
				"//dev/a",
			],
			...[
				"C:",
				"C:/",
				"c:/W/app",
				"C:/t",
				"D:/a",
				"~",
				"~/a",
				".",
				"./",
				"..",
				"../",
				"/..",
				"/../",
				"a",
				"b/",
				"a..b",
			],
			...["app", "w/app", "/a/b/c/d/e/f/g", "é"],
		];
		const below = random(7);
		const path = () => Array.from({ length: 1 + below(5) }, () => pieces[below(pieces.length)]).join("");
		const differences: string[] = [];
		let outside = 0;
		let asked = 0;
		for (let run = 0; run < 15_000; run++) {
			const commands = Array.from({ length: 1 + below(5) }, () =>
				below(2) === 0 ? ["cd", path()] : ["tee", ...Array.from({ length: 1 + below(3) }, path)],
			);
			const context = CONTEXTS[below(CONTEXTS.length)];
			const expected: string[] = [];
			commands.forEach(([name, ...paths], index) => {
				if (name !== "tee") return;
				const base = directoryBefore(commands, index);
				for (const written of paths) {
					const resolved = base && !/^(?:\/|[A-Za-z]:[\\/]|~)/.test(written) ? `${base}/${written}` : written;
					if (inWorkspace(resolved, context)) expected.push(resolved);
					else outside++;
				}
			});
			const command = commands.map((argv) => argv.join(" ")).join(" && ");
			const { kind, writes } = classifyCommand(command, [], context);
			const isOutside = writesOutside(commands, context);
			if (isOutside) asked++;
			// A command that asks still says what it writes in the workspace.
			if (isOutside !== (kind !== "execute") || JSON.stringify(writes ?? []) !== JSON.stringify(expected)) {
				differences.push(`${JSON.stringify(context)} ${command}`);
			}
		}
		expect(differences).toEqual([]);
		expect(outside).toBeGreaterThan(2_500);
		expect(asked).toBeGreaterThan(2_500);
	});

	it("may be several directories above a long one", () => {
		const { writes } = classifyCommand("cd /w/app/b/c/d/e/f/g && tee ../../../../x", [], { cwd: "/w/app" });
		expect(writes).toEqual(["/w/app/b/c/d/e/f/g/../../../../x"]);
	});

	it("are those of the program behind its wrappers", () => {
		const wrappers = new Set(["env", "time", "sudo", "npx", "exec"]);
		const strip = (argv: readonly string[]) => {
			let words = [...argv];
			while (words.length > 0) {
				const skipOptions = () => {
					while (words.length > 0 && words[0].startsWith("-")) words = words.slice(1);
				};
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
				else if (wrappers.has(words[0])) {
					words = words.slice(1);
					skipOptions();
				} else if (
					(words[0] === "pnpm" && words[1] === "dlx") ||
					(/^p?npm$/.test(words[0]) && words[1] === "exec")
				) {
					words = words.slice(2);
					skipOptions();
				} else break;
			}
			return words;
		};
		const pieces = [...wrappers, "A=1", "-a", "--", "-", "--b=c", "npm", "pnpm", "dlx", "tee", "tee", "tee", "a"];
		const differences: string[] = [];
		for (const command of texts(pieces, 20_000)) {
			const words = strip(command.split(" "));
			const written = words[0] === "tee" ? words.slice(1).filter((word) => !word.startsWith("-")) : [];
			if (JSON.stringify(classifyCommand(command).writes ?? []) !== JSON.stringify(written))
				differences.push(command);
		}
		expect(differences).toEqual([]);
	});
});

describe("paths with trailing separators", () => {
	const pieces = ["/", "/", "//", "///", "a", "b/", "/c", "é", "\u00a0", "~", "."];

	it("are the same deletion targets", () => {
		let named = 0;
		for (const word of texts(pieces, 40_000, 8)) {
			if (/\s/.test(word)) continue;
			const path = word
				.replace(/\\/g, "/")
				.replace(/^(?:\.\/)+/, "")
				.replace(/(.)\/+$/, "$1");
			const unsafe =
				["", ".", "/", "~"].includes(path) || path.startsWith("~/") || /(?:^|\/)\.\.(?:\/|$)/.test(path);
			expect(deletionTargets(`rm ${word}`), word).toEqual(unsafe ? undefined : [path]);
			if (!unsafe) named++;
		}
		expect(named).toBeGreaterThan(5_000);
	});

	it("keep a separator after a line break", () => {
		expect(deletionTargets("rm 'a\n//'")).toEqual(["a\n/"]);
		expect(deletionTargets("rm '//\n//'")).toEqual(["//\n/"]);
	});

	it("are the same file", () => {
		const comparable = (path: string) => normalizePath(path.replace(/\/+$/, ""));
		for (const root of texts(pieces, 20_000, 6)) {
			if (root.includes("..")) continue;
			expect(relativeToRoot(`/w/${root}/a`, `/w/${root}`), root).toBe(
				comparable(`/w/${root}/a`).slice(comparable(`/w/${root}`).length + 1),
			);
		}
	});
});

describe("a request that names what a command deletes", () => {
	it("names each path as a whole", async () => {
		/** As `namesPath` was first defined, for one path. */
		const named = (path: string) => {
			const escaped = path.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			return new RegExp(`(?<![\\p{L}\\p{N}_./-])${escaped}(?![\\p{L}\\p{N}_-]|[/.][\\p{L}\\p{N}_])`, "u");
		};
		const below = random(11);
		const pieces = [
			"a",
			"a",
			"b",
			"aa",
			"/",
			"/",
			"-",
			"_",
			".",
			"é",
			"1",
			"+",
			"😀",
			"\ud83d",
			"\ude00",
			"𝒜",
			"(",
			" ",
		];
		const text = (length: number) =>
			Array.from({ length: 1 + below(length) }, () => pieces[below(pieces.length)]).join("");
		const differences: string[] = [];
		const counts = { allowed: 0, blocked: 0 };
		for (let run = 0; run < 500; run++) {
			const path = text(4).replace(/ /g, "");
			const command = `rm -r '${path}'`;
			// The expressions take most of the time to compile, so each path has several requests.
			const targets = deletionTargets(command)?.map(named);
			if (!targets) continue;
			for (let request = 0; request < 12; request++) {
				const words = below(2) === 0 ? text(12) : `${text(4)}${path}${text(4)}`;
				// Clauses end at a period before a space, and `./` before a path is dropped.
				const message = `delete ${words}`.replace(/\.(?=\s|$)/g, "").replace(/(^|\s)(?:\.\/)+/g, "$1");
				const policy = new AlignmentPolicy();
				policy.observeDeveloperMessage(message);
				const decision = await policy.check("bash", { kind: "destructive", command, paths: [] });
				const expected = targets.every((target) => target.test(message.trim()));
				if ((decision.action === "allow") !== expected) differences.push(`${message} | ${command}`);
				if (expected) counts.allowed++;
				else if (message.includes(path)) counts.blocked++;
			}
		}
		expect(differences).toEqual([]);
		// Requests that name the path, and requests that only contain it.
		expect(counts.allowed).toBeGreaterThan(250);
		expect(counts.blocked).toBeGreaterThan(1_200);
	});

	it("finds a path that overlaps an earlier place with the same text", async () => {
		const policy = new AlignmentPolicy();
		policy.observeDeveloperMessage("delete a+++");
		const effect = { kind: "destructive" as const, command: "rm -r '++'", paths: [] };
		expect((await policy.check("bash", effect)).action).toBe("allow");
	});
});

describe("the changes a check covers", () => {
	/** As `inScope` and `codeStem` were first defined, for one path and one directory. */
	const inScope = (file: string, dir: string, cwd: string | undefined): boolean => {
		const scope = normalizePath(dir);
		const absoluteFile = /^(?:\/|[A-Za-z]:\/)/.test(file);
		if (absoluteFile === /^(?:\/|[A-Za-z]:\/)/.test(scope)) return file === scope || file.startsWith(`${scope}/`);
		if (absoluteFile) {
			const relative = cwd ? relativeToRoot(file, cwd) : undefined;
			return relative !== undefined
				? relative === scope || relative.startsWith(`${scope}/`)
				: file.includes(`/${scope}/`);
		}
		const parts = file.split("/");
		parts.pop();
		return parts.some((_, index) => scope.endsWith(`/${parts.slice(0, index + 1).join("/")}`));
	};
	const codeStem = (path: string) =>
		(path.split("/").pop() ?? path)
			.replace(/\.[^.]+$/, "")
			.replace(/[._-](?:test|tests|spec|specs)$/i, "")
			.replace(/^(?:test|spec)[._-]/i, "")
			.replace(/(?:Test|Tests|Spec|IT)$/, "")
			.toLowerCase();

	it("are the ones in its directories with the name of its files", () => {
		const below = random(5);
		const pick = (pieces: readonly string[]) => pieces[below(pieces.length)];
		const pieces = ["a", "a", "b", "ab", "/", "/", "/", "//", "./", "../", ".", "/w/", "/w/a", "C:/", "c:/", "\\"];
		const path = () => Array.from({ length: 1 + below(5) }, () => pick(pieces)).join("");
		const file = () => path() + pick(["", "/x.ts", "/x.test.ts", "/test_x.py", "/XTest.java", "/y.ts"]);
		const list = <T>(make: () => T) => Array.from({ length: below(4) }, make);
		const differences: string[] = [];
		const counts = { covered: 0, pending: 0 };
		for (let run = 0; run < 20_000; run++) {
			const cwd = pick(["/w", "/w/a/", "C:/", ""]) || undefined;
			const [paths, scope] = [[file(), ...list(file)], list(path)];
			const files = below(3) === 0 ? [file(), ...list(file)] : undefined;
			const ledger = new EvidenceLedger({ cwd });
			ledger.recordToolOutcome({ kind: "write", paths }, false);
			ledger.recordToolOutcome({ kind: "verify", paths: [], command: "npm test", scope, files }, false);
			const pending = paths.filter((changed) => {
				const normalized = normalizePath(changed.replace(/\\/g, "/"));
				if (scope.length > 0 && !scope.some((dir) => inScope(normalized, dir, cwd))) return true;
				return files !== undefined && !files.some((named) => codeStem(named) === codeStem(normalized));
			});
			if (JSON.stringify(ledger.pendingChanges() ?? []) !== JSON.stringify([...new Set(pending)])) {
				differences.push(JSON.stringify({ cwd, paths, scope, files }));
			}
			counts.pending += pending.length;
			counts.covered += paths.length - pending.length;
		}
		expect(differences).toEqual([]);
		expect(Math.min(counts.covered, counts.pending)).toBeGreaterThan(6_000);
	});

	it.each<[string, (index: number) => string]>([
		["directories", (index) => `-C a/${index}`],
		["files", (index) => `q${index}.ts`],
	])("take little time to find for many files and %s", (_case, argument) => {
		const many = (count: number, item: (index: number) => string) => Array.from({ length: count }, (_, i) => item(i));
		const paths = many(1_500, (index) => `/work/app/d/${index}`).join(" ");
		const command = `tee ${paths}; npx vitest ${many(1_500, argument).join(" ")}`;
		const ledger = new EvidenceLedger({ cwd: "/work/app" });
		ledger.recordToolOutcome({ ...classifyCommand(command), paths: [] }, false);
		const start = performance.now();
		expect(ledger.pendingChanges()).toHaveLength(1_500);
		// About 0.1 s.
		expect(performance.now() - start).toBeLessThan(3_000);
	});
});

describe("a check that ran no tests", () => {
	it("is recognized on any line of its output", () => {
		const patterns = [/^\s*Tests:\s+0 total/m, /^\s*Test Suites:\s+0 total/m, /^\s*0 passing\b/m];
		const pieces = [
			...["Tests:", "Tests:", "Test Suites:", "0 total", "0 total", " 0 total", "0 passing", "0 passing", "10", "x"],
			...[" ", "  ", "\t", "\n", "\n", "\r", "\r\n", "\u2028", "\u2029", "\u00a0", "\ufeff", "\v", "é"],
		];
		const differences: string[] = [];
		let empty = 0;
		for (const output of texts(pieces, 30_000, 8)) {
			const ledger = new EvidenceLedger();
			ledger.recordToolOutcome({ kind: "verify", paths: [], command: "npm test" }, false, output);
			const expected = patterns.some((pattern) => pattern.test(output));
			if (ledger.assess("").verifications[0].empty !== expected) differences.push(output);
			if (expected) empty++;
		}
		expect(differences).toEqual([]);
		expect(empty).toBeGreaterThan(2_500);
	});
});

describe("any command", () => {
	const context = { cwd: "/work/app", home: "/home/dev", tempDir: "/tmp" };

	it("may be named like a member of an object", () => {
		for (const name of [...Object.getOwnPropertyNames(Object.prototype), "prototype", "length"]) {
			for (const command of [`${name} x`, `npx ${name} test`, `npm run ${name}`, `./${name}.sh`]) {
				expect(classifyCommand(command, [], context), command).toEqual({ kind: "execute", command });
				expect(riskyOperations(command, context)).toEqual([]);
				expect(deletionTargets(command)).toBeUndefined();
			}
		}
	});

	it("may have many arguments", () => {
		expect(classifyCommand(`mv ${"a ".repeat(450_000)}`, [], context).writes).toHaveLength(450_000);
	});

	it("may have many options before its subcommand", () => {
		// The first definitions throw from 1.6 million of these options of git, and 2.1 million of chmod.
		expect(riskyOperations(`git ${"-C a ".repeat(1_700_000)}push`)).toEqual(["git-push"]);
		expect(riskyOperations(`chmod ${"-a ".repeat(2_300_000)}-R`)).toEqual(["permission"]);
	}, 60_000);

	it("may delete a long path", async () => {
		const path = "a".repeat(200_000);
		const policy = new AlignmentPolicy();
		const effect = { kind: "destructive" as const, command: `rm -r ${path}`, paths: [] };
		policy.observeDeveloperMessage("delete dist");
		expect((await policy.check("bash", effect)).action).toBe("block");
		policy.observeDeveloperMessage(`delete ${path}`);
		expect((await policy.check("bash", effect)).action).toBe("allow");
	});

	const fill = (piece: string, length: number) => piece.repeat(length / piece.length);
	it.each<[string, (length: number) => string]>([
		// Shorter: the time of these three grows with the square of the length.
		["a deletion repeated before a long word", (length) => fill("rm ", length / 8) + fill("a", length / 8)],
		["containers", (length) => fill("docker compose ", length / 4) + fill(" down", length / 4)],
		["directories", (length) => fill("cd a;tee b;", length / 2)],
		["one deletion of a long word", (length) => `rm ${fill("a", length)}`],
		["options without their letter", (length) => `rm -${fill("r", length)}_`],
		["spaces after a subcommand", (length) => `git reset${fill(" ", length)}`],
		["options before a subcommand", (length) => fill("git -C ", length)],
		["parentheses before a script name", (length) => `${fill("(", length / 2)}/${fill("deploy", length / 2)}`],
		["script names", (length) => `/${fill("deploy", length / 2)}${fill(".sh", length / 2)} --dry-run`],
		["separators", (length) => fill(";", length)],
		["substitutions", (length) => fill("$(", length)],
		["a long directory", (length) => `cd ${fill("/a", length / 2)}; tee ${fill("a ", length / 2)}`],
		["a long directory left again", (length) => `cd ${fill("/a", length / 2)}; tee ${fill("../a ", length / 2)}`],
		["moves", (length) => fill("mv a /b;", length)],
		["options of a wrapper", (length) => `env ${fill("-a ", length)}`],
		["slashes", (length) => `rm -r ${fill("/", length)}x`],
	])("takes little time: %s", (_case, build) => {
		const command = build(120_000);
		const start = performance.now();
		classifyCommand(command, [], context);
		riskyOperations(command, context);
		deletionTargets(command);
		// About 0.5 s at most. A command is expected to have at most a sixth of this length.
		expect(performance.now() - start).toBeLessThan(5_000);
	});

	it("takes little time to read a check's output of line breaks", () => {
		const start = performance.now();
		const ledger = new EvidenceLedger();
		ledger.recordToolOutcome({ kind: "verify", paths: [], command: "npm test" }, false, "\n".repeat(200_000));
		expect(performance.now() - start).toBeLessThan(5_000);
	});
});
