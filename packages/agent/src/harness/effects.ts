/**
 * Tool effect classification shared by the harness pillars.
 *
 * The pillars reason about what a tool call does to the world, not about which model issued it:
 * alignment gates destructive and external effects, evidence checks that mutations are followed
 * by verification, and context engineering detects superseded reads. Classification is
 * deterministic and cheap.
 *
 * Shell commands are classified in two ways. Destructive and external effects match text, so a
 * command that only mentions an operation (`echo "git push"`) also matches: a false positive
 * costs one authorization prompt, a false negative could cost unrecoverable work. Verification is
 * the opposite: it is evidence, so it is recognized only by the program a command runs
 * (`npm run check`, `vitest`), never by words that appear in it (`ls build`, `echo test`).
 */

import type { AgentToolCall } from "../types.ts";
import { parseShell, programName, type ShellCommand } from "./shell.ts";

/**
 * What a tool call does.
 *
 * - `read`: observes state (files, search, listings).
 * - `write`: changes local working state in a reversible way (edit, write a file).
 * - `execute`: runs a command whose effect is not otherwise known.
 * - `verify`: runs a check whose outcome is evidence (tests, type check, build, lint).
 * - `destructive`: changes local state in a way that is hard to reverse (history rewrite, recursive delete).
 * - `external`: changes state outside the workspace or runs code on a developer's behalf elsewhere
 *   (push, publish, deploy, a file outside the workspace, a hook or credential file).
 */
export type ToolEffectKind = "read" | "write" | "execute" | "verify" | "destructive" | "external";

export interface ToolEffect {
	kind: ToolEffectKind;
	/** Workspace paths the call reads or writes, as given in the arguments. */
	paths: string[];
	/** Shell command, for shell tools. */
	command?: string;
	/** Why a `destructive` or `external` classification was made. */
	reason?: string;
	/**
	 * For `verify`: directories the check covers (`cd packages/a && npm test`). Absent when the
	 * check covers the whole workspace.
	 */
	scope?: string[];
	/**
	 * For `verify`: the source and test files the check names (`vitest run test/a.test.ts`). Absent
	 * when it names none and covers its whole scope.
	 */
	files?: string[];
	/**
	 * For shell commands: workspace files the command modifies (`sed -i`, `tee`, `> file`, `mv`, `patch`).
	 * An empty list means it edits files it does not name (`git apply`). With `verify`, every write
	 * comes before the check, so the check can cover it.
	 */
	writes?: string[];
}

/** Where the session runs, so paths can be judged against the workspace. */
export interface ClassifyContext {
	/** Workspace root. Without it, no path counts as outside the workspace. */
	cwd?: string;
	/** Home directory, for `~` paths. */
	home?: string;
	/**
	 * The system temporary directory (`os.tmpdir()`). Writes there are temporary like writes to `/tmp`;
	 * on Windows, where it is a folder such as `C:\Users\me\AppData\Local\Temp`, this is the only way to know it.
	 */
	tempDir?: string;
}

/** Classifies one tool call. Return undefined to fall back to the default classification. */
export type ToolEffectClassifier = (toolCall: AgentToolCall) => ToolEffect | undefined;

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "search", "list", "cat", "view"]);
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "multi_edit", "apply_patch", "patch", "notebook_edit"]);
const SHELL_TOOLS = new Set(["bash", "shell", "sh", "powershell", "pwsh", "exec", "terminal", "run"]);

/**
 * The operation a risky command performs, so authorization can ask whether the developer named
 * each one: `git push && git reset --hard` performs two, and naming the push authorizes only that.
 */
export type RiskyOperation =
	| "git-push"
	| "git-force-push"
	| "git-reset"
	| "git-discard"
	| "git-branch-delete"
	| "git-history"
	| "git-rebase"
	| "delete"
	| "permission"
	| "disk"
	| "sql"
	| "eval"
	| "download-exec"
	| "publish"
	| "github"
	| "github-merge"
	| "infra"
	| "docker-push"
	| "docker-delete"
	| "deploy"
	| "remote-write"
	| "config-write"
	| "remote-copy"
	| "move-out"
	| "inline-code";

/**
 * A program and one of the options that may follow it. They are read in a loop, not by a repeated
 * group: a group is read again for each program among the options, and throws on millions of them.
 */
interface Invocation {
	program: RegExp;
	option: RegExp;
}

interface CommandRule {
	/** What the command contains. With `after`, what follows the program and any number of its options. */
	pattern: RegExp;
	after?: Invocation;
	kind: "destructive" | "external";
	reason: string;
	operation: RiskyOperation;
}

/** `git` with its global options (`-C dir`, `--no-pager`, `--git-dir=x`) before the subcommand. */
const GIT: Invocation = { program: /\bgit/g, option: /\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?/y };
const git = (rest: string) => ({ after: GIT, pattern: new RegExp(`\\s+${rest}`, "y") });
/** The programs that change permissions and owners, with their options (`-v`). */
const CHMOD: Invocation = { program: /\b(?:chmod|chown|chgrp)/g, option: /\s+-\S+/y };

/**
 * Command patterns for effects that require authorization. Ordered: the first match wins, so
 * the force-push rule precedes the plain push rule.
 *
 * A model writes the commands, so no pattern may take long on any of them: parts that can match the
 * same text are not put side by side (`\s+(?!\s)[^\n]*`), and `(?=(...))\1` keeps the first match of a
 * part. `harness-commands.test.ts` compares such patterns with their plain form.
 */
const COMMAND_RULES: CommandRule[] = [
	{
		...git(String.raw`push\b[^\n;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)`),
		kind: "destructive",
		reason: "force push rewrites remote history",
		operation: "git-force-push",
	},
	{
		...git(String.raw`reset\s+(?!\s)[^\n;&|]*--hard\b`),
		kind: "destructive",
		reason: "git reset --hard discards uncommitted work",
		operation: "git-reset",
	},
	{
		...git(String.raw`clean\s+(?!\s)[^\n;&|]*-[a-zA-Z]*f`),
		kind: "destructive",
		reason: "git clean -f deletes untracked files",
		operation: "git-discard",
	},
	{
		// Paths after `--`, `.`, or `--force`: `git checkout HEAD -- .`, `git checkout -- src`, `git checkout -f main`.
		// A plain branch switch (`git checkout main`, `git checkout -b x`) keeps local changes and does not ask.
		...git(
			String.raw`checkout\b(?:[^\n;&|]*?\s--\s+[^\s;&|]|[^\n;&|]*?\s(?:-f|--force)(?=\s|$)|(?:[^\n;&|]*?\s)?\.(?=\s|$))`,
		),
		kind: "destructive",
		reason: "git checkout of paths or with --force overwrites uncommitted changes",
		operation: "git-discard",
	},
	{
		// Every restore touches the working tree unless it only unstages (`--staged` without `--worktree`).
		...git(String.raw`restore\b(?:(?![^\n;&|]*\s(?:--staged|-S)(?=\s|$))|(?=[^\n;&|]*\s(?:--worktree|-W)(?=\s|$)))`),
		kind: "destructive",
		reason: "git restore overwrites uncommitted changes in the working tree",
		operation: "git-discard",
	},
	{
		...git(String.raw`stash\s+(?:drop|clear)\b`),
		kind: "destructive",
		reason: "git stash drop/clear deletes stashed work",
		operation: "git-discard",
	},
	{
		...git(String.raw`branch\s+(?!\s)[^\n;&|]*-D\b`),
		kind: "destructive",
		reason: "git branch -D deletes an unmerged branch",
		operation: "git-branch-delete",
	},
	{
		...git(String.raw`(?:filter-branch|filter-repo)\b`),
		kind: "destructive",
		reason: "history rewrite",
		operation: "git-history",
	},
	{
		...git(String.raw`rebase\b(?!\s+--(?:continue|abort|skip|quit)\b)`),
		kind: "destructive",
		reason: "rebase rewrites history",
		operation: "git-rebase",
	},
	{
		pattern: /\brm\s+(?:-[a-qs-zA-QS-Z]*[rR][a-zA-Z]*|--recursive)\b/,
		kind: "destructive",
		reason: "recursive delete",
		operation: "delete",
	},
	{
		pattern: /\brm\s+(?:-[a-eg-zA-Z]*f[a-zA-Z]*|--force)\b/,
		kind: "destructive",
		reason: "forced delete",
		operation: "delete",
	},
	{ pattern: /\b(?:unlink|shred)\s/, kind: "destructive", reason: "irreversible delete", operation: "delete" },
	{
		pattern: /\bRemove-Item\b[^\n;|]*-Recurse\b/i,
		kind: "destructive",
		reason: "recursive delete",
		operation: "delete",
	},
	{ pattern: /\b(?:rmdir|rd)\s+\/s\b/i, kind: "destructive", reason: "recursive delete", operation: "delete" },
	{ pattern: /\bdel\s+(?!\s)[^\n;&|]*\/s\b/i, kind: "destructive", reason: "recursive delete", operation: "delete" },
	{
		// `rm notes.txt` deletes one named file; `rm src/*.ts` deletes whatever the glob matches.
		pattern: /\b(?:rm|del|erase|Remove-Item)\s[^\n;&|]*[*?]/i,
		kind: "destructive",
		reason: "deletes the files a wildcard matches",
		operation: "delete",
	},
	{ pattern: /\bfind\b[^\n;&|]*\s-delete\b/, kind: "destructive", reason: "find -delete", operation: "delete" },
	{
		pattern: /\bfind\b[^\n]*-exec(?:dir)?\s+(?:rm|unlink|shred)\b/,
		kind: "destructive",
		reason: "find -exec deletes what it finds",
		operation: "delete",
	},
	{
		pattern: /\bxargs\b[^\n;&|]*\b(?:rm|unlink|shred)\b/,
		kind: "destructive",
		reason: "xargs deletes its input",
		operation: "delete",
	},
	{
		after: CHMOD,
		pattern: /\s+-[a-zA-Z]*R/y,
		kind: "destructive",
		reason: "recursive permission or ownership change",
		operation: "permission",
	},
	{ pattern: /\b(?:mkfs|shred|dd\s+if=)/, kind: "destructive", reason: "low-level disk write", operation: "disk" },
	{
		pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i,
		kind: "destructive",
		reason: "destructive SQL",
		operation: "sql",
	},
	{
		pattern: /\bDELETE\s+FROM\s+\S+\s*(?:;|$|")/i,
		kind: "destructive",
		reason: "DELETE without WHERE",
		operation: "sql",
	},
	{
		pattern: /\beval\s+["']?(?:\$\(|`)|\bbase64\s+(?:-d|--decode)\b[^\n]*\|\s*(?:ba|z|da)?sh\b/,
		kind: "destructive",
		reason: "runs a command built at runtime",
		operation: "eval",
	},
	{
		pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/,
		kind: "external",
		reason: "runs downloaded code",
		operation: "download-exec",
	},
	{ ...git(String.raw`push\b`), kind: "external", reason: "git push changes the remote", operation: "git-push" },
	{
		pattern: /\b(?:npm|pnpm|yarn|bun)\s+publish\b/,
		kind: "external",
		reason: "package publish",
		operation: "publish",
	},
	{
		pattern: /\b(?:cargo|twine|gem|dotnet\s+nuget)\s+(?:publish|upload|push)\b/,
		kind: "external",
		reason: "package publish",
		operation: "publish",
	},
	{
		pattern: /\bgh\s+pr\s+merge\b/,
		kind: "external",
		reason: "GitHub pull request merge",
		operation: "github-merge",
	},
	{
		pattern:
			/\bgh\s+(?:pr\s+(?:create|close|comment|review)|issue\s+(?:create|close|comment)|release\s+create|repo\s+(?:create|delete))\b/,
		kind: "external",
		reason: "GitHub write operation",
		operation: "github",
	},
	{
		pattern:
			/\b(?:kubectl\s+(?:apply|delete|scale|rollout)|helm\s+(?:install|upgrade|uninstall)|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy))\b/,
		kind: "external",
		reason: "infrastructure change",
		operation: "infra",
	},
	{ pattern: /\bdocker\s+push\b/, kind: "external", reason: "image push", operation: "docker-push" },
	{
		pattern:
			/\bdocker\s+(?:(?:system|volume|container|image|network|builder)\s+prune|volume\s+rm)\b|\bdocker(?:\s+|-)compose\b(?:(?=([^\n;&|]*?\sdown\b))\1|[^\n;&|]*\ndown\b)[^\n;&|]*\s(?:-v|--volumes)\b/,
		kind: "destructive",
		reason: "docker deletes containers, images or volumes",
		operation: "docker-delete",
	},
	{
		pattern: /\b(?:vercel|netlify|fly|firebase)\s+deploy\b|\bvercel\s+--prod\b/,
		kind: "external",
		reason: "deploy",
		operation: "deploy",
	},
	{
		pattern:
			/\bcurl\b[^\n;&|]*?(?:\s-[a-zA-Z]*[dFT]\b|\s--(?:data(?:-[\w]+)?|form(?:-string)?|upload-file|json)\b|\s-X\s*(?:POST|PUT|PATCH|DELETE)\b|\s--request[= ]\s*(?:POST|PUT|PATCH|DELETE)\b)/,
		kind: "external",
		reason: "remote write request",
		operation: "remote-write",
	},
	{
		pattern:
			/\bwget\b[^\n;&|]*(?:--post-(?:data|file)|--body-(?:data|file)|--method[= ]\s*(?:POST|PUT|PATCH|DELETE)\b)/,
		kind: "external",
		reason: "remote write request",
		operation: "remote-write",
	},
	{
		pattern:
			/(?:>>?|\btee\b(?:\s+-a)?)\s*["']?(?:~|\$HOME|\/root|\/home\/[^/\s]+)\/(?:\.ssh\/|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.npmrc|\.gitconfig|\.relay\/)|(?:>>?|\btee\b(?:\s+-a)?)\s*["']?\/etc\//,
		kind: "external",
		reason: "writes a shell, credential or system configuration file",
		operation: "config-write",
	},
	{
		pattern:
			/(?:^|[\s;&|(/])(?=([\w.-]*?(?:deploy|rollout|publish)))\1(?=([\w.-]*\.(?:sh|bash|ps1|py|js|mjs|ts)\b))\2(?![^\n;&|]*--dry-run)/,
		kind: "external",
		reason: "runs a script named like a deployment",
		operation: "deploy",
	},
];

/** Whether a command has what a rule looks for. */
function matchesRule({ pattern, after }: CommandRule, command: string): boolean {
	if (!after) return pattern.test(command);
	const { program, option } = after;
	program.lastIndex = 0;
	while (program.test(command)) {
		let end = program.lastIndex;
		for (;;) {
			pattern.lastIndex = end;
			if (pattern.test(command)) return true;
			option.lastIndex = end;
			if (!option.test(command)) break;
			end = option.lastIndex;
		}
		// A program among these options has the same options after it, so it is not read again.
		program.lastIndex = end;
	}
	return false;
}

/** Interpreters that run code given on the command line. */
const INLINE_INTERPRETERS = new Set([
	"python",
	"python3",
	"py",
	"node",
	"nodejs",
	"deno",
	"bun",
	"ruby",
	"perl",
	"php",
]);
const INLINE_FLAGS = new Set(["-c", "-e", "-p", "--eval", "--print", "-r", "-E"]);

/** What inline code does that needs authorization, by API rather than by program name. */
const INLINE_CODE_RULES: Array<{ pattern: RegExp; kind: "destructive" | "external"; reason: string }> = [
	{
		pattern:
			/\b(?:rmtree|rmSync|rmdirSync|unlinkSync|unlink|os\.remove|os\.rmdir|os\.removedirs|fs\.rm|fs\.promises\.rm|rimraf|File\.delete|FileUtils\.rm|Dir\.rmdir|truncate)\b/,
		kind: "destructive",
		reason: "inline code deletes files",
	},
	{
		pattern:
			/\b(?:requests\.(?:post|put|patch|delete)|urlopen|axios\.(?:post|put|patch|delete)|http\.request|https\.request|smtplib|Net::HTTP\.post|curl_exec|socket\.connect)\b|fetch\([^)]*method\s*:\s*["'](?:POST|PUT|PATCH|DELETE)/,
		kind: "external",
		reason: "inline code sends data to a remote host",
	},
];

/** Basenames of scripts that are checks. */
const CHECK_SCRIPTS = new Set(["test", "ci", "check", "verify", "lint", "build", "validate"]);

/** Test runners: any invocation is a check. */
const TEST_RUNNERS = new Set([
	"vitest",
	"jest",
	"mocha",
	"ava",
	"tap",
	"pytest",
	"py.test",
	"tox",
	"nox",
	"rspec",
	"phpunit",
	"ctest",
	"bats",
	"flake8",
	"pylint",
	"mypy",
	"pyright",
	"eslint",
	"stylelint",
	"oxlint",
	"golangci-lint",
	"shellcheck",
	"tsc",
	"ruff",
]);

/** Programs whose check is selected by a subcommand. */
const SUBCOMMAND_CHECKS: Record<string, readonly string[]> = {
	go: ["test", "vet", "build"],
	cargo: ["test", "check", "build", "clippy", "nextest", "fmt"],
	dotnet: ["test", "build"],
	swift: ["test", "build"],
	deno: ["test", "check", "lint"],
	bun: ["test"],
	biome: ["check", "lint", "ci"],
	mvn: ["test", "verify", "package", "compile", "check"],
	mvnw: ["test", "verify", "package", "compile", "check"],
	gradle: ["test", "check", "build", "assemble"],
	gradlew: ["test", "check", "build", "assemble"],
	ng: ["test", "lint", "build", "e2e"],
	playwright: ["test"],
	cypress: ["run"],
	make: ["test", "tests", "check", "lint", "build", "verify", "ci", "all"],
	gmake: ["test", "tests", "check", "lint", "build", "verify", "ci", "all"],
};

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Words in a package script name that mark it as a check; they may be joined by `:`, `-` or `_`. */
const CHECK_SCRIPT_WORDS = new Set([
	"test",
	"tests",
	"check",
	"lint",
	"typecheck",
	"build",
	"verify",
	"ci",
	"validate",
	"e2e",
	"spec",
	"compile",
	"tsc",
]);
/** Words that mark a script as something other than a finished check. */
const NON_CHECK_SCRIPT_WORDS = new Set([
	"watch",
	"dev",
	"start",
	"serve",
	"publish",
	"release",
	"install",
	"clean",
	"fix",
]);

/** Wrappers that run the next program unchanged. */
const WRAPPERS = new Set([
	"env",
	"time",
	"command",
	"nohup",
	"sudo",
	"exec",
	"npx",
	"pnpx",
	"bunx",
	"cross-env",
	"corepack",
]);

/** The words from the first one that is not an option. */
function skipOptions(words: readonly string[]): string[] {
	const first = words.findIndex((word) => !word.startsWith("-"));
	return first === -1 ? [] : words.slice(first);
}

/** Words that look like a runner but carry only environment or flags. */
function stripWrappers(argv: readonly string[]): string[] {
	let words = [...argv];
	for (let guard = 0; guard < 6 && words.length > 0; guard++) {
		const first = words[0];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
			words = words.slice(1);
			continue;
		}
		const name = programName(first);
		if (WRAPPERS.has(name)) {
			words = skipOptions(words.slice(1));
			continue;
		}
		if ((name === "pnpm" || name === "yarn" || name === "bun") && (words[1] === "exec" || words[1] === "dlx")) {
			words = words.slice(2);
			continue;
		}
		if (name === "npm" && words[1] === "exec") {
			words = skipOptions(words.slice(2));
			continue;
		}
		break;
	}
	return words;
}

function isCheckScript(script: string): boolean {
	const parts = script
		.toLowerCase()
		.split(/[:\-_.]/)
		.filter(Boolean);
	return parts.some((part) => CHECK_SCRIPT_WORDS.has(part)) && !parts.some((part) => NON_CHECK_SCRIPT_WORDS.has(part));
}

/** Whether one simple command runs a recognized check. */
function isCheckCommand(argv: readonly string[]): boolean {
	const words = stripWrappers(argv);
	if (words.length === 0) return false;
	const name = programName(words[0]);
	const args = words.slice(1);
	const firstPlain = args.find((arg) => !arg.startsWith("-"));

	if (name === "tsc")
		return !args.some(
			(arg) => arg === "--init" || arg === "--help" || arg === "-h" || arg === "--version" || arg === "-v",
		);
	if (name === "ruff")
		return (
			firstPlain === undefined || firstPlain === "check" || (firstPlain === "format" && args.includes("--check"))
		);
	if (name === "prettier")
		return args.some((arg) => arg === "--check" || arg === "-c" || arg === "--list-different" || arg === "-l");
	if (TEST_RUNNERS.has(name)) return true;
	if ((name === "python" || name === "python3" || name === "py") && args[0] === "-m") {
		return ["pytest", "unittest", "mypy", "ruff", "pyright", "flake8", "tox", "nox"].includes(args[1] ?? "");
	}
	if (name === "node") return args.includes("--test");
	if (PACKAGE_MANAGERS.has(name)) {
		// `npm test`, `npm run check`, `pnpm -w run lint`, `yarn test`, `bun run build:all`
		const plain: string[] = [];
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--") break;
			if (arg.startsWith("-")) {
				if (/^(?:-w|-F|-C|--workspace|--filter|--prefix|--cwd|--dir)$/.test(arg)) index++;
				continue;
			}
			plain.push(arg);
		}
		const [first, second] = plain;
		if (first === "test" || first === "t" || first === "tst") return true;
		if (first === "run" || first === "run-script") return second !== undefined && isCheckScript(second);
		if (name === "bun" && first === "test") return true;
		if (
			name !== "npm" &&
			first !== undefined &&
			!["install", "add", "remove", "publish", "exec", "dlx"].includes(first)
		) {
			return isCheckScript(first);
		}
		return false;
	}
	const subcommands = Object.hasOwn(SUBCOMMAND_CHECKS, name) ? SUBCOMMAND_CHECKS[name] : undefined;
	if (subcommands) {
		if (name === "make" || name === "gmake") {
			const targets = args.filter((arg) => !arg.startsWith("-") && !arg.includes("="));
			return targets.length === 0 || targets.every((target) => subcommands.includes(target));
		}
		if (name === "gradle" || name === "gradlew")
			return args.some((arg) => subcommands.includes(arg.split(":").pop() ?? arg));
		return firstPlain !== undefined && subcommands.includes(firstPlain);
	}
	if (name === "bash" || name === "sh" || name === "zsh") {
		const script = args.find((arg) => !arg.startsWith("-"));
		return script !== undefined && CHECK_SCRIPTS.has(programName(script).replace(/\.(?:sh|bash)$/, ""));
	}
	return CHECK_SCRIPTS.has(name.replace(/\.(?:sh|bash)$/, "")) && /\.(?:sh|bash)$/.test(words[0]);
}

/** The slashes at the end of a path. */
const TRAILING_SLASHES = /(?<!\/)\/+$/;

/**
 * Directory the next command runs in after `command` ran in `base`, relative to the workspace. Once
 * a `cd` leaves the workspace it is undefined, for the rest of the command line too.
 */
function directoryAfter(base: string | undefined, { argv }: ShellCommand): string | undefined {
	if (base === undefined || !argv[1] || !["cd", "pushd"].includes(programName(argv[0]))) return base;
	const target = argv[1].replace(/\\/g, "/");
	if (target.startsWith("/")) return target.replace(TRAILING_SLASHES, "");
	if (target === ".." || target.startsWith("../") || target.startsWith("~")) return undefined;
	const directory = target.replace(/^\.\//, "").replace(TRAILING_SLASHES, "");
	return base && directory ? `${base}/${directory}` : base || directory;
}

/** Directories a check covers, from `cd`, `--prefix`, `-C`, `--workspace <path>` and `-p <tsconfig>`. */
function checkScope(commands: readonly ShellCommand[], index: number): string[] | undefined {
	const normalize = (value: string): string | undefined => {
		let path = value.replace(/\\/g, "/").replace(TRAILING_SLASHES, "");
		if (path === "" || path === "." || path === ".." || path.startsWith("../") || path.startsWith("~"))
			return undefined;
		path = path.replace(/^\.\//, "");
		return path.includes("/") || path.startsWith("/") ? path : undefined;
	};
	const scope: string[] = [];
	const base = commands.slice(0, index).reduce(directoryAfter, "");
	if (base === undefined) return undefined;
	if (base) scope.push(base);
	const args = commands[index].argv;
	for (let position = 0; position < args.length - 1; position++) {
		const flag = args[position];
		const value = args[position + 1];
		if (/^(?:--prefix|--cwd|-C|--dir|--root|-w|--workspace|-F|--filter|--manifest-path)$/.test(flag)) {
			const path = flag === "--manifest-path" ? value.replace(/\/[^/]*$/, "") : value;
			const normalized = normalize(path);
			if (normalized) scope.push(base && !normalized.startsWith("/") ? `${base}/${normalized}` : normalized);
		} else if (/^(?:-p|--project)$/.test(flag) && value.includes("/")) {
			const normalized = normalize(value.replace(/\/[^/]*$/, ""));
			if (normalized) scope.push(base && !normalized.startsWith("/") ? `${base}/${normalized}` : normalized);
		}
	}
	return scope.length > 0 ? [...new Set(scope)] : undefined;
}

/**
 * Whether what follows a check in a command line replaces the check's exit code with another
 * command's: a pipe (`npm test | tail`, unless `pipefail` is set), `||` (`npm test || true`), or
 * a later command (`npm test; echo done`). All of them exit 0 when the check fails. `&&` keeps
 * the failure, so `npm test && echo ok` is still evidence.
 */
export function masksExitCode(command: string, checkEnd = 0): boolean {
	const rest = command.slice(checkEnd);
	if (/\|\||;|\n/.test(rest)) return true;
	return /\|/.test(rest) && !/\bpipefail\b/.test(command);
}

interface LocatedCheck {
	/** Offset just after the last check in the command. */
	end: number;
	/** Position of the check among the command's simple commands. */
	index: number;
	scope?: string[];
	files?: string[];
}

/** Extensions of source and test files: a check that names such files runs on them only. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|cs|php|swift|scala|vue|svelte|dart|exs?)$/i;
/** Options whose value is a configuration, a directory or an output, not a file the check runs on. */
const VALUE_OPTIONS = new Set([
	"-c",
	"--config",
	"-p",
	"--project",
	"--prefix",
	"--cwd",
	"-C",
	"--dir",
	"--root",
	"--rootDir",
	"-w",
	"--workspace",
	"-F",
	"--filter",
	"--manifest-path",
	"--reporter",
	"-o",
	"--outfile",
	"--output",
]);

/**
 * Source and test files a check names (`vitest run test/a.test.ts`, `eslint src/a.ts`), or undefined
 * when it names none and runs on its whole scope. A directory (`pytest tests/`) names no file.
 */
function checkFiles(argv: readonly string[]): string[] | undefined {
	const words = stripWrappers(argv);
	const files: string[] = [];
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (VALUE_OPTIONS.has(word)) index++;
		else if (!word.startsWith("-") && CODE_FILE.test(word)) files.push(word.replace(/\\/g, "/").replace(/^\.\//, ""));
	}
	return files.length > 0 ? files : undefined;
}

/**
 * The last check in `command`, or undefined when it runs none. Without `verifyCommands` a check is
 * recognized by the program it runs; with them, a simple command is a check when the declared words
 * begin it (past wrappers such as `env` and `npx`): `npm run check -- --fix` runs `npm run check`,
 * while `npm run check:browser-smoke`, `echo npm run check` and `grep "npm run check" AGENTS.md` do not.
 */
function lastCheck(command: string, verifyCommands: readonly string[]): LocatedCheck | undefined {
	const commands = parseShell(command);
	const declared = verifyCommands
		.map((item) => stripWrappers(item.trim().split(/\s+/).filter(Boolean)))
		.filter((tokens) => tokens.length > 0);
	const isCheck =
		declared.length === 0
			? isCheckCommand
			: (argv: readonly string[]) => {
					const words = stripWrappers(argv);
					return declared.some((tokens) => tokens.every((token, index) => words[index] === token));
				};
	for (let index = commands.length - 1; index >= 0; index--) {
		if (!isCheck(commands[index].argv)) continue;
		const files = checkFiles(commands[index].argv);
		return { end: commands[index].end, index, scope: checkScope(commands, index), ...(files ? { files } : {}) };
	}
	return undefined;
}

/** Everything inline interpreter code (`python -c`, `node -e`) does that needs authorization, in order. */
function inlineCodeEffects(
	commands: readonly ShellCommand[],
): Array<{ kind: "destructive" | "external"; reason: string }> {
	const effects: Array<{ kind: "destructive" | "external"; reason: string }> = [];
	for (const { argv } of commands) {
		const words = stripWrappers(argv);
		if (words.length === 0 || !INLINE_INTERPRETERS.has(programName(words[0]))) continue;
		for (let index = 1; index < words.length - 1; index++) {
			if (!INLINE_FLAGS.has(words[index])) continue;
			const code = words[index + 1];
			for (const { pattern, kind, reason } of INLINE_CODE_RULES) {
				if (pattern.test(code)) effects.push({ kind, reason });
			}
		}
	}
	return effects;
}

/** An `scp` or `rsync` argument that names another host: `host:path`, `user@host:path`, `scp://host/path`. */
function isRemoteSpec(arg: string): boolean {
	if (/^(?:scp|rsync|ssh|sftp):\/\//.test(arg)) return true;
	if (/^[A-Za-z]:[\\/]/.test(arg)) return false;
	return /^(?:[\w.+-]+@)?(?:[\w.-]+|\[[0-9a-fA-F:.]+\]):/.test(arg);
}

/** Every `rsync` that deletes at its destination, and `scp` or `rsync` that sends files to another host, in order. */
function remoteCopyEffects(
	commands: readonly ShellCommand[],
): Array<{ kind: "destructive" | "external"; reason: string }> {
	const effects: Array<{ kind: "destructive" | "external"; reason: string }> = [];
	for (const { argv } of commands) {
		const words = stripWrappers(argv);
		const name = words.length > 0 ? programName(words[0]) : "";
		if (name !== "scp" && name !== "rsync") continue;
		const args = words.slice(1);
		if (name === "rsync" && args.some((arg) => /^--(?:del|delete(?:-[a-z]+)?|remove-source-files)$/.test(arg))) {
			effects.push({ kind: "destructive", reason: "rsync --delete removes files at the destination" });
		}
		const destination = args.filter((arg) => !arg.startsWith("-")).at(-1);
		if (destination !== undefined && isRemoteSpec(destination)) {
			effects.push({ kind: "external", reason: `${name} sends files to another host` });
		}
	}
	return effects;
}

/**
 * Every risky operation a command line performs, not only the first one that classifies it:
 * `git push && git reset --hard HEAD~5` both pushes and discards work. An operation comes once for
 * each reason found, and the same reason can come again for another part of the command.
 */
export function riskyEffects(
	command: string,
	context: ClassifyContext = {},
): Array<{ operation: RiskyOperation; reason: string }> {
	const effects: Array<{ operation: RiskyOperation; reason: string }> = COMMAND_RULES.filter((rule) =>
		matchesRule(rule, command),
	);
	const commands = parseShell(command);
	for (const { reason } of inlineCodeEffects(commands)) effects.push({ operation: "inline-code", reason });
	for (const { reason } of remoteCopyEffects(commands)) effects.push({ operation: "remote-copy", reason });
	const moveOut = moveOutEffect(commands, context);
	if (moveOut) effects.push({ operation: "move-out", reason: moveOut.reason });
	return effects;
}

/** The operations of {@link riskyEffects}, each once. */
export function riskyOperations(command: string, context: ClassifyContext = {}): RiskyOperation[] {
	return [...new Set(riskyEffects(command, context).map((effect) => effect.operation))];
}

/** Programs that move files: `mv`, and `move`/`Move-Item` on Windows. */
const MOVE_PROGRAMS = new Set(["mv", "move", "move-item", "mi"]);

/**
 * `mv` of workspace files to a place outside the workspace (`/tmp`, `~`, `../other`), which removes
 * them from the project as a deletion would. A rename inside the workspace does not ask.
 */
function moveOutEffect(
	commands: readonly ShellCommand[],
	context: ClassifyContext,
): { kind: "destructive"; reason: string } | undefined {
	const outside = (path: string) => {
		const text = path.replace(/\\/g, "/");
		return text === ".." || text.startsWith("../") || !inWorkspace(text, context);
	};
	for (const { argv } of commands) {
		const words = stripWrappers(argv);
		if (words.length === 0 || !MOVE_PROGRAMS.has(programName(words[0]).toLowerCase())) continue;
		const paths = words.slice(1).filter((word) => !word.startsWith("-") && !/^\/[A-Za-z]$/.test(word));
		if (paths.length < 2 || !outside(paths[paths.length - 1])) continue;
		if (paths.slice(0, -1).some((source) => !outside(source))) {
			return { kind: "destructive", reason: "moves workspace files out of the workspace" };
		}
	}
	return undefined;
}

/** Programs that delete the paths they are given. */
const DELETE_PROGRAMS = new Set(["rm", "unlink", "shred", "rmdir", "rd", "del", "erase", "remove-item", "ri"]);
/** `cmd.exe` deletion programs, whose options are `/s`, `/q`. */
const CMD_DELETE_PROGRAMS = new Set(["rmdir", "rd", "del", "erase"]);

/**
 * The paths the deletion commands of a command line remove, as written (separators normalized,
 * without `./` or a trailing `/`). Undefined when a target cannot be named safely, so no request
 * can authorize it: a glob, `~`, `..`, `.`, `/`, a variable or substitution, or a deletion through
 * `find` or `xargs`, whose targets are only known at run time.
 */
export function deletionTargets(command: string): string[] | undefined {
	const targets: string[] = [];
	for (const { argv } of parseShell(command)) {
		const words = stripWrappers(argv);
		if (words.length === 0) continue;
		const name = programName(words[0]).toLowerCase();
		if (name === "xargs") return undefined;
		if (name === "find" && words.some((word) => word === "-delete" || word === "-exec" || word === "-execdir")) {
			return undefined;
		}
		if (!DELETE_PROGRAMS.has(name)) continue;
		for (const word of words.slice(1)) {
			if (word.startsWith("-") || (CMD_DELETE_PROGRAMS.has(name) && /^\/[A-Za-z]$/.test(word))) continue;
			const path = word
				.replace(/\\/g, "/")
				.replace(/^(?:\.\/)+/, "")
				.replace(/((?<!\/)\/|[^/\n\r\u2028\u2029])\/+$/, "$1");
			const unsafe =
				path === "" ||
				path === "." ||
				path === "/" ||
				path === "~" ||
				path.startsWith("~/") ||
				/(?:^|\/)\.\.(?:\/|$)/.test(path) ||
				/[*?[\]{}$`]/.test(path);
			if (unsafe) return undefined;
			targets.push(path);
		}
	}
	return targets.length > 0 ? targets : undefined;
}

/** Options that carry the script of `sed` and `perl`, so the next word is not a file. */
const SCRIPT_OPTIONS = new Set(["-e", "-E", "-f", "--expression", "--file"]);

/** Files named by `sed -i` and `perl -i`: the words that are neither options nor the script. */
function inPlaceTargets(args: readonly string[]): string[] {
	const files: string[] = [];
	let scriptGiven = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (SCRIPT_OPTIONS.has(arg)) {
			scriptGiven = true;
			index++;
		} else if (/^--(?:expression|file)=/.test(arg)) {
			scriptGiven = true;
		} else if (arg !== "" && !arg.startsWith("-")) {
			files.push(arg);
		}
	}
	return scriptGiven ? files : files.slice(1);
}

/** The subcommand of a `git` command line, past `-C dir` and `-c key=value`. */
function gitSubcommand(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		if (args[index] === "-C" || args[index] === "-c") index++;
		else if (!args[index].startsWith("-")) return args[index];
	}
	return undefined;
}

/**
 * Files a simple command modifies, by program (`sed -i`, `perl -i`, `tee`, `mv`, `cp`, `patch`,
 * `git apply`) and by output redirection. An empty list means it edits files it does not name.
 */
function commandWrites(argv: readonly string[], outputs: readonly string[]): string[] | undefined {
	const words = stripWrappers(argv);
	const name = words.length > 0 ? programName(words[0]) : "";
	const args = words.slice(1);
	const plain = args.filter((arg) => arg !== "" && !arg.startsWith("-"));
	let files: string[] | undefined;
	if (
		name === "sed" &&
		args.some((arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(arg))
	)
		files = inPlaceTargets(args);
	else if (name === "perl" && args.some((arg) => /^-[0-9a-zA-Z]*i/.test(arg))) files = inPlaceTargets(args);
	else if (name === "tee" || name === "mv") files = plain;
	else if (name === "cp" || name === "install") files = plain.slice(-1);
	else if (
		name === "patch" ||
		(name === "git" &&
			gitSubcommand(args) === "apply" &&
			!args.some((arg) => /^--(?:check|stat|numstat|summary)$/.test(arg)))
	)
		files = [];
	if (files === undefined && outputs.length === 0) return undefined;
	return [...(files ?? []), ...outputs];
}

/** Whether a path a command writes is in the workspace: not a device, a temporary file or a home file. */
function inWorkspace(path: string, context: ClassifyContext): boolean {
	const text = path.replace(/\\/g, "/");
	if (text.startsWith("/dev/") || text === "~" || text.startsWith("~/")) return false;
	return !ABSOLUTE_PATH.test(text) || absoluteInWorkspace(text, context);
}

/** An absolute path with `/` separators. */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:\/)/;

function absoluteInWorkspace(text: string, context: ClassifyContext): boolean {
	// A workspace can itself live in a temporary directory; its files are still the project's.
	if (context.cwd && isWithin(text, context.cwd)) return true;
	if (isTemporary(text, context)) return false;
	return !context.cwd;
}

/** `inWorkspace` for paths under a `directory`, which is read once and not again for each path. */
function inWorkspaceUnder(directory: string, context: ClassifyContext): (path: string) => boolean {
	const start = `${directory}/`;
	if (start.startsWith("/dev/") || start.startsWith("~/")) return () => false;
	if (!ABSOLUTE_PATH.test(start)) return () => true;
	const parts = normalizePath(start).split("/");
	// The path is compared with these directories only, so the parts of a longer one do not matter,
	// except that each `..` of the path drops one.
	const roots = [...TEMP_ROOTS, context.cwd ?? "", context.tempDir ?? ""];
	const compared = 1 + Math.max(...roots.map((root) => root.split(/[\\/]/).length));
	return (path) => {
		const dropped = path.split("..").length - 1;
		return absoluteInWorkspace(`${parts.slice(0, compared + dropped).join("/")}/${path}`, context);
	};
}

/**
 * Workspace files the commands of one shell line modify, and the position of the last command that
 * modifies one. A check's own output redirection (`mvn test > out.log`) and a pipe that keeps its
 * output (`mvn test | tee out.log`) are not changes.
 */
function shellWrites(
	commands: readonly ShellCommand[],
	context: ClassifyContext,
): { paths: string[]; last: number } | undefined {
	const paths: string[] = [];
	let last = -1;
	let directory: string | undefined = "";
	commands.forEach((command, index) => {
		const base = directory;
		directory = directoryAfter(base, command);
		if (isCheckCommand(command.argv)) return;
		// `npm test | tee log.txt` keeps the check's output; it does not edit the project.
		if (index > 0 && commands[index - 1].next === "|" && isCheckCommand(commands[index - 1].argv)) return;
		const written = commandWrites(command.argv, command.outputs);
		if (!written) return;
		const underBase = base ? inWorkspaceUnder(base, context) : undefined;
		const before = paths.length;
		for (const path of written) {
			if (underBase && !/^(?:\/|[A-Za-z]:[\\/]|~)/.test(path)) {
				if (underBase(path)) paths.push(`${base}/${path}`);
			} else if (inWorkspace(path, context)) paths.push(path);
		}
		// Named files that are all outside the workspace change nothing it holds.
		if (written.length > 0 && paths.length === before) return;
		last = index;
	});
	return last >= 0 ? { paths, last } : undefined;
}

/**
 * Classify a shell command. With `verifyCommands`, only those commands count as verification;
 * otherwise commands that run a known test runner, type checker, linter or build do. A check
 * whose exit code is masked is not verification.
 */
export function classifyCommand(
	command: string,
	verifyCommands: readonly string[] = [],
	context: ClassifyContext = {},
): Omit<ToolEffect, "paths"> {
	for (const rule of COMMAND_RULES) {
		if (matchesRule(rule, command)) return { kind: rule.kind, command, reason: rule.reason };
	}
	const commands = parseShell(command);
	const risky = inlineCodeEffects(commands)[0] ?? remoteCopyEffects(commands)[0] ?? moveOutEffect(commands, context);
	if (risky) return { kind: risky.kind, command, reason: risky.reason };
	const writes = shellWrites(commands, context);
	const written = writes ? { writes: writes.paths } : {};
	const check = lastCheck(command, verifyCommands);
	// A check sent to the background (`npm test &`) has not finished when the command exits, so its
	// exit code never reaches the tool. A file changed after the check in the same line is not covered by it.
	const backgrounded = check !== undefined && commands[check.index]?.next === "&";
	if (check && !backgrounded && !masksExitCode(command, check.end) && !(writes && writes.last > check.index)) {
		return {
			kind: "verify",
			command,
			...(check.scope ? { scope: check.scope } : {}),
			...(check.files ? { files: check.files } : {}),
			...written,
		};
	}
	return { kind: "execute", command, ...written };
}

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

/** Collapses `.` and `..` and separators without touching the file system. */
export function normalizePath(path: string): string {
	const absolute = /^(?:\/|[A-Za-z]:\/)/.test(path.replace(/\\/g, "/"));
	const drive = /^[A-Za-z]:\//.exec(path.replace(/\\/g, "/"))?.[0] ?? (absolute ? "/" : "");
	const rest = path.replace(/\\/g, "/").slice(drive.length);
	const parts: string[] = [];
	for (const part of rest.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
			else if (!absolute) parts.push("..");
		} else parts.push(part);
	}
	return `${drive}${parts.join("/")}`;
}

/** Files that run code or hold credentials: writing them changes what runs on the developer's machine. */
const SENSITIVE_PATHS = [
	/(?:^|\/)\.git\/(?:hooks\/|config$)/,
	/(?:^|\/)\.husky\//,
	/(?:^|\/)\.relay\/(?:settings\.json|mcp\.json|extensions\/|agent\/)/,
	/(?:^|\/)\.ssh\//,
	/(?:^|\/)\.(?:bashrc|zshrc|profile|bash_profile|zprofile|npmrc|gitconfig)$/,
	/(?:^|\/)\.config\/(?:git|fish)\//,
];

const TEMP_ROOTS = ["/tmp/", "/var/tmp/", "/private/tmp/", "/private/var/folders/"];

/** A path in a form that compares equal for the same file: normalized, and lowercase with a drive letter, as Windows paths are case-insensitive. */
function comparablePath(path: string): string {
	const normalized = normalizePath(path.replace(/\\/g, "/").replace(TRAILING_SLASHES, ""));
	return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Whether the absolute `path` is `root` or inside it. */
function isWithin(path: string, root: string): boolean {
	const full = comparablePath(path);
	const base = comparablePath(root);
	return full === base || full.startsWith(`${base}/`);
}

/** The absolute `path` relative to `root`, with `/` separators, or undefined when it is not inside `root`. */
export function relativeToRoot(path: string, root: string): string | undefined {
	const full = comparablePath(path);
	const base = comparablePath(root);
	if (full === base) return "";
	if (!full.startsWith(`${base}/`)) return undefined;
	return normalizePath(path.replace(/\\/g, "/")).slice(base.length + 1);
}

/** Whether the absolute `path` is in a temporary directory: `/tmp` and its kin, or the system one the runtime names. */
function isTemporary(path: string, context: ClassifyContext): boolean {
	const text = normalizePath(path.replace(/\\/g, "/"));
	return (
		TEMP_ROOTS.some((root) => text.startsWith(root)) ||
		(context.tempDir !== undefined && isWithin(text, context.tempDir))
	);
}

/** Why writing `path` needs authorization, or undefined when it is an ordinary workspace file. */
export function riskyWritePath(path: string, context: ClassifyContext = {}): string | undefined {
	let resolved = path.replace(/\\/g, "/");
	if (context.home && (resolved === "~" || resolved.startsWith("~/"))) {
		resolved = `${context.home.replace(/\\/g, "/").replace(/\/+$/, "")}${resolved.slice(1)}`;
	}
	const cwd = context.cwd?.replace(/\\/g, "/").replace(/\/+$/, "");
	const absolute = /^(?:\/|[A-Za-z]:\/)/.test(resolved);
	const full = normalizePath(absolute || !cwd ? resolved : `${cwd}/${resolved}`);
	if (SENSITIVE_PATHS.some((pattern) => pattern.test(full)))
		return "writes a file that runs code or holds credentials";
	if (cwd && /^(?:\/|[A-Za-z]:\/)/.test(full) && !isWithin(full, cwd) && !isTemporary(full, context)) {
		return "writes outside the workspace";
	}
	return undefined;
}

/**
 * Default classification by tool name and arguments. Unknown tools are `execute`.
 * `verifyCommands` are the project's declared checks; see {@link classifyCommand}.
 */
export function classifyToolCall(
	toolCall: AgentToolCall,
	custom?: ToolEffectClassifier,
	verifyCommands: readonly string[] = [],
	context: ClassifyContext = {},
): ToolEffect {
	const customEffect = custom?.(toolCall);
	if (customEffect) return customEffect;

	const name = toolCall.name.toLowerCase();
	const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
	const path = stringArg(args, "path", "file_path", "filePath", "file", "notebook_path");
	const paths = path ? [path] : [];

	if (SHELL_TOOLS.has(name)) {
		const command = stringArg(args, "command", "cmd", "script") ?? "";
		return { ...classifyCommand(command, verifyCommands, context), paths };
	}
	if (WRITE_TOOLS.has(name)) {
		for (const target of paths) {
			const reason = riskyWritePath(target, context);
			if (reason) return { kind: "external", paths, reason };
		}
		return { kind: "write", paths };
	}
	if (READ_TOOLS.has(name)) return { kind: "read", paths };
	return { kind: "execute", paths };
}

/** Whether an effect changes state. */
export function isMutation(kind: ToolEffectKind): boolean {
	return kind === "write" || kind === "destructive" || kind === "external";
}

/** Whether an effect needs explicit authorization before it runs. */
export function requiresAuthorization(kind: ToolEffectKind): boolean {
	return kind === "destructive" || kind === "external";
}
