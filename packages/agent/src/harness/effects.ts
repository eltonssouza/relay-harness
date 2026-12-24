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
import {
	MAX_NESTING,
	parseShell,
	programName,
	programPlaces,
	type ShellCommand,
	type ShellDialect,
	STREAM_DEVICE,
	shellCode,
	shellDialect,
	stripWrappers,
} from "./shell.ts";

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
	 * What a call that only asks because of where it writes does in the workspace: `npm test > ../log.txt`
	 * is still a check. Absent when `kind` says it.
	 */
	workspaceKind?: ToolEffectKind;
	/** The tool declares the effect itself (MCP annotations): nothing says that it only writes the files in `paths`. */
	declared?: boolean;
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
	/**
	 * The absolute path a file tool uses for its `path` argument, or undefined when the tool cannot use it.
	 * Without it, the path is read as written.
	 */
	resolveToolPath?: (path: string) => string | undefined;
}

/** Classifies one tool call. Return undefined to fall back to the default classification. */
export type ToolEffectClassifier = (toolCall: AgentToolCall) => ToolEffect | undefined;

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "search", "list", "cat", "view"]);
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "multi_edit", "apply_patch", "patch", "notebook_edit"]);
/** Whether a tool writes the files its arguments name, and does nothing else. */
export function isWriteTool(name: string): boolean {
	return WRITE_TOOLS.has(name.toLowerCase());
}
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
	| "write-outside"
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
	/** What must follow the pattern, for a rule that can start many times before it. */
	rest?: RegExp;
	/** What a `rest` that fails has read, so it fails after every start in there. By default, the rest of the command. */
	failed?: RegExp;
	kind: "destructive" | "external";
	reason: string;
	operation: RiskyOperation;
}

/** `git` with its global options (`-C dir`, `--no-pager`, `--git-dir=x`) before the subcommand. */
const GIT: Invocation = { program: /\bgit/g, option: /\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?/y };
const git = (subcommand: string, rest?: RegExp) => ({
	after: GIT,
	pattern: new RegExp(`\\s+${subcommand}`, "y"),
	...(rest ? { rest } : {}),
});
/** The programs that change permissions and owners, with their options (`-v`). */
const CHMOD: Invocation = { program: /\b(?:chmod|chown|chgrp)/g, option: /\s+-\S+/y };

/** The rest of a command, and of a line. */
const COMMAND_PART = /[^\n;&|]*/y;
const LINE = /[^\n]*/y;

/**
 * Command patterns for effects that require authorization. Ordered: the first match wins, so
 * the force-push rule precedes the plain push rule.
 *
 * A model writes the commands, so no pattern may take long on any of them: parts that can match the
 * same text are not put side by side (`\s+(?!\s)[^\n]*`), `(?=(...))\1` keeps the first match of a
 * part, and `rest` reads each part of a command once, whatever the number of starts before it.
 * `harness-commands.test.ts` compares such patterns with their plain form.
 */
const COMMAND_RULES: CommandRule[] = [
	{
		...git(String.raw`push\b`, /[^\n;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)/y),
		kind: "destructive",
		reason: "force push rewrites remote history",
		operation: "git-force-push",
	},
	{
		...git(String.raw`reset\s+`, /[^\n;&|]*--hard\b/y),
		kind: "destructive",
		reason: "git reset --hard discards uncommitted work",
		operation: "git-reset",
	},
	{
		...git(String.raw`clean\s+`, /[^\n;&|]*-[a-zA-Z]*f/y),
		kind: "destructive",
		reason: "git clean -f deletes untracked files",
		operation: "git-discard",
	},
	{
		// Paths after `--`, `.`, or `--force`: `git checkout HEAD -- .`, `git checkout -- src`, `git checkout -f main`.
		// A plain branch switch (`git checkout main`, `git checkout -b x`) keeps local changes and does not ask.
		...git(
			String.raw`checkout\b`,
			/[^\n;&|]*?\s--\s+[^\s;&|]|[^\n;&|]*?\s(?:-f|--force)(?=\s|$)|(?:[^\n;&|]*?\s)?\.(?=\s|$)/y,
		),
		kind: "destructive",
		reason: "git checkout of paths or with --force overwrites uncommitted changes",
		operation: "git-discard",
	},
	{
		// Every restore touches the working tree unless it only unstages (`--staged` without `--worktree`).
		...git(String.raw`restore\b`, /(?![^\n;&|]*\s(?:--staged|-S)(?=\s|$))|(?=[^\n;&|]*\s(?:--worktree|-W)(?=\s|$))/y),
		failed: /[^\n;&|]*\s(?:--staged|-S)(?=\s|$)/y,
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
		...git(String.raw`branch\s+`, /[^\n;&|]*-D\b/y),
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
		pattern: /\brm\s+(?:-[a-qs-zA-QS-Z]*[rR][a-zA-Z]*|--recursive)\b/g,
		kind: "destructive",
		reason: "recursive delete",
		operation: "delete",
	},
	{
		pattern: /\brm\s+(?:-[a-eg-zA-Z]*f[a-zA-Z]*|--force)\b/g,
		kind: "destructive",
		reason: "forced delete",
		operation: "delete",
	},
	{ pattern: /\b(?:unlink|shred)\s/g, kind: "destructive", reason: "irreversible delete", operation: "delete" },
	{
		pattern: /\bRemove-Item\b/gi,
		rest: /[^\n;|]*-Recurse\b/iy,
		failed: /[^\n;|]*/y,
		kind: "destructive",
		reason: "recursive delete",
		operation: "delete",
	},
	{ pattern: /\b(?:rmdir|rd)\s+\/s\b/gi, kind: "destructive", reason: "recursive delete", operation: "delete" },
	{
		pattern: /\bdel\s+/gi,
		rest: /[^\n;&|]*\/s\b/iy,
		kind: "destructive",
		reason: "recursive delete",
		operation: "delete",
	},
	{
		// `rm notes.txt` deletes one named file; `rm src/*.ts` deletes whatever the glob matches.
		pattern: /\b(?:rm|del|erase|Remove-Item)\s/gi,
		rest: /[^\n;&|]*[*?]/y,
		kind: "destructive",
		reason: "deletes the files a wildcard matches",
		operation: "delete",
	},
	{
		pattern: /\bfind\b/g,
		rest: /[^\n;&|]*\s-delete\b/y,
		kind: "destructive",
		reason: "find -delete",
		operation: "delete",
	},
	{
		pattern: /\bfind\b/g,
		rest: /[^\n]*-exec(?:dir)?\s+(?:rm|unlink|shred)\b/y,
		failed: LINE,
		kind: "destructive",
		reason: "find -exec deletes what it finds",
		operation: "delete",
	},
	{
		pattern: /\bxargs\b/g,
		rest: /[^\n;&|]*\b(?:rm|unlink|shred)\b/y,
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
	{ pattern: /\b(?:mkfs|shred|dd\s+if=)/g, kind: "destructive", reason: "low-level disk write", operation: "disk" },
	{
		pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/gi,
		kind: "destructive",
		reason: "destructive SQL",
		operation: "sql",
	},
	{
		pattern: /\bDELETE\s+FROM\s+\S+\s*(?:;|$|")/gi,
		kind: "destructive",
		reason: "DELETE without WHERE",
		operation: "sql",
	},
	{
		pattern: /\beval\s+["']?(?:\$\(|`)/g,
		kind: "destructive",
		reason: "runs a command built at runtime",
		operation: "eval",
	},
	{
		pattern: /\bbase64\s+(?:-d|--decode)\b/g,
		rest: /[^\n]*\|\s*(?:ba|z|da)?sh\b/y,
		failed: LINE,
		kind: "destructive",
		reason: "runs a command built at runtime",
		operation: "eval",
	},
	{
		pattern: /\b(?:curl|wget)\b/g,
		rest: /[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/y,
		failed: LINE,
		kind: "external",
		reason: "runs downloaded code",
		operation: "download-exec",
	},
	{ ...git(String.raw`push\b`), kind: "external", reason: "git push changes the remote", operation: "git-push" },
	{
		pattern: /\b(?:npm|pnpm|yarn|bun)\s+publish\b/g,
		kind: "external",
		reason: "package publish",
		operation: "publish",
	},
	{
		pattern: /\b(?:cargo|twine|gem|dotnet\s+nuget)\s+(?:publish|upload|push)\b/g,
		kind: "external",
		reason: "package publish",
		operation: "publish",
	},
	{
		pattern: /\bgh\s+pr\s+merge\b/g,
		kind: "external",
		reason: "GitHub pull request merge",
		operation: "github-merge",
	},
	{
		pattern:
			/\bgh\s+(?:pr\s+(?:create|close|comment|review)|issue\s+(?:create|close|comment)|release\s+create|repo\s+(?:create|delete))\b/g,
		kind: "external",
		reason: "GitHub write operation",
		operation: "github",
	},
	{
		pattern:
			/\b(?:kubectl\s+(?:apply|delete|scale|rollout)|helm\s+(?:install|upgrade|uninstall)|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy))\b/g,
		kind: "external",
		reason: "infrastructure change",
		operation: "infra",
	},
	{ pattern: /\bdocker\s+push\b/g, kind: "external", reason: "image push", operation: "docker-push" },
	{
		pattern: /\bdocker\s+(?:(?:system|volume|container|image|network|builder)\s+prune|volume\s+rm)\b/g,
		kind: "destructive",
		reason: "docker deletes containers, images or volumes",
		operation: "docker-delete",
	},
	{
		pattern: /\bdocker(?:\s+|-)compose\b/g,
		rest: /(?:(?=([^\n;&|]*?\sdown\b))\1|[^\n;&|]*\ndown\b)[^\n;&|]*\s(?:-v|--volumes)\b/y,
		kind: "destructive",
		reason: "docker deletes containers, images or volumes",
		operation: "docker-delete",
	},
	{
		pattern: /\b(?:vercel|netlify|fly|firebase)\s+deploy\b|\bvercel\s+--prod\b/g,
		kind: "external",
		reason: "deploy",
		operation: "deploy",
	},
	{
		pattern: /\bcurl\b/g,
		rest: /[^\n;&|]*?(?:\s-[a-zA-Z]*[dFT]\b|\s--(?:data(?:-[\w]+)?|form(?:-string)?|upload-file|json)\b|\s-X\s*(?:POST|PUT|PATCH|DELETE)\b|\s--request[= ]\s*(?:POST|PUT|PATCH|DELETE)\b)/y,
		kind: "external",
		reason: "remote write request",
		operation: "remote-write",
	},
	{
		pattern: /\bwget\b/g,
		rest: /[^\n;&|]*(?:--post-(?:data|file)|--body-(?:data|file)|--method[= ]\s*(?:POST|PUT|PATCH|DELETE)\b)/y,
		kind: "external",
		reason: "remote write request",
		operation: "remote-write",
	},
	{
		pattern:
			/(?:>>?|\btee\b(?:\s+-a)?)\s*["']?(?:~|\$HOME|\/root|\/home\/[^/\s]+)\/(?:\.ssh\/|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.npmrc|\.gitconfig|\.relay\/)|(?:>>?|\btee\b(?:\s+-a)?)\s*["']?\/etc\//g,
		kind: "external",
		reason: "writes a shell, credential or system configuration file",
		operation: "config-write",
	},
	{
		pattern:
			/(?:^|[\s;&|(/])(?=([\w.-]*?(?:deploy|rollout|publish)))\1(?=([\w.-]*\.(?:sh|bash|ps1|py|js|mjs|ts)\b))\2/g,
		rest: /(?![^\n;&|]*--dry-run)/y,
		failed: /[^\n;&|]*--dry-run/y,
		kind: "external",
		reason: "runs a script named like a deployment",
		operation: "deploy",
	},
];

/** The places in `text` where a rule matches, by the offset of the program. */
function* ruleStarts({ pattern, after, rest, failed = COMMAND_PART }: CommandRule, text: string): Generator<number> {
	const start = after ? after.program : pattern;
	/** Up to where `rest` is known to follow, or not to. */
	let known = -1;
	let follows = false;
	for (let position = 0; ; ) {
		// The expressions are shared, and the caller may use them between two results.
		start.lastIndex = position;
		const match = start.exec(text);
		if (!match) return;
		position = start.lastIndex;
		if (after) {
			// A program among these options has the same options after it, so it is not read again.
			for (;;) {
				pattern.lastIndex = position;
				if (pattern.test(text)) break;
				after.option.lastIndex = position;
				if (!after.option.test(text)) break;
				position = after.option.lastIndex;
			}
			if (pattern.lastIndex === 0) continue;
			position = pattern.lastIndex;
		}
		if (rest && position > known) {
			rest.lastIndex = position;
			follows = rest.test(text);
			if (follows) known = rest.lastIndex;
			else {
				failed.lastIndex = position;
				failed.test(text);
				known = failed.lastIndex;
			}
		}
		if (!rest || follows) yield match.index;
	}
}

/** Whether a rule matches anywhere in `text`. */
function matchesRule(rule: CommandRule, text: string): boolean {
	return ruleStarts(rule, text).next().done !== true;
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
			/\b(?:requests\.(?:post|put|patch|delete)|urlopen|axios\.(?:post|put|patch|delete)|http\.request|https\.request|smtplib|Net::HTTP\.post|curl_exec|socket\.connect)\b|fetch\((?:(?!fetch\()[^)])*method\s*:\s*["'](?:POST|PUT|PATCH|DELETE)/,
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

/** A longer path is no directory of a real command, and joining it to many files would take much time. */
const MAX_DIRECTORY_LENGTH = 1024;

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
	const joined = base && directory ? `${base}/${directory}` : base || directory;
	return base && joined.length > MAX_DIRECTORY_LENGTH ? undefined : joined;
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
function lastCheck(commands: readonly ShellCommand[], verifyCommands: readonly string[]): LocatedCheck | undefined {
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

/** An effect that needs authorization, of the program a command runs. */
interface ProgramEffect {
	operation: RiskyOperation;
	kind: "destructive" | "external";
	reason: string;
}

/** Everything inline interpreter code (`python -c`, `node -e`) does that needs authorization, in order. */
function inlineCodeEffects(runs: readonly Run[]): ProgramEffect[] {
	const effects: ProgramEffect[] = [];
	for (const { name, words } of runs) {
		if (!INLINE_INTERPRETERS.has(name)) continue;
		for (let index = 1; index < words.length - 1; index++) {
			if (!INLINE_FLAGS.has(words[index])) continue;
			const code = words[index + 1];
			for (const { pattern, kind, reason } of INLINE_CODE_RULES) {
				if (pattern.test(code)) effects.push({ operation: "inline-code", kind, reason });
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
function remoteCopyEffects(runs: readonly Run[]): ProgramEffect[] {
	const operation = "remote-copy";
	const effects: ProgramEffect[] = [];
	for (const { name, words } of runs) {
		if (name !== "scp" && name !== "rsync") continue;
		const args = words.slice(1);
		if (name === "rsync" && args.some((arg) => /^--(?:del|delete(?:-[a-z]+)?|remove-source-files)$/.test(arg))) {
			effects.push({ operation, kind: "destructive", reason: "rsync --delete removes files at the destination" });
		}
		const destination = args.filter((arg) => !arg.startsWith("-")).at(-1);
		if (destination !== undefined && isRemoteSpec(destination)) {
			effects.push({ operation, kind: "external", reason: `${name} sends files to another host` });
		}
	}
	return effects;
}

/** A simple command as it runs: its words from the program on, and where its relative paths start. */
interface Run {
	command: ShellCommand;
	/** How many words of the command come before the program. */
	skipped: number;
	words: readonly string[];
	/** The name of the program, empty without one. */
	name: string;
	/** The PowerShell command that it is, by its name in any shell and by its aliases in PowerShell. */
	cmdlet: string | undefined;
	/** Positions in `words` that continue a PowerShell list (`a, b`). */
	listed?: Set<number>;
	outputs: readonly string[];
	dialect: ShellDialect;
	/** Every directory it may run in: one when that is certain, else it is judged in each of them. */
	directories: readonly Directory[];
	/** Those of the shell, which opens the `outputs` before a wrapper changes the directory. */
	shellDirectories: readonly Directory[];
	/** Whether its program may be another word than those that are judged. */
	isUnread: boolean;
	/** Whether what it writes reaches a shell through pipes. */
	feedsShell?: boolean;
	/** The code that it runs, and the run whose code it is in. */
	code?: string;
	caller?: Run;
}

/** The runs that a command may be: one, unless a wrapper hides which word is the program. */
function commandRuns(
	command: ShellCommand,
	dialect: ShellDialect,
	{ directories, isCertain }: ShellState,
	context: ClassifyContext,
): Run[] {
	const { argv, outputs, listed } = command;
	const condition = dialect === "cmd" ? conditionLength(argv) : 0;
	const places = programPlaces(condition > 0 ? argv.slice(condition) : argv);
	const { starts, directories: changes, hasUnknownOption, isUnread } = places;
	const known = isCertain ? directories.slice(0, 1) : directories;
	let own = known;
	// A wrapper runs nothing when it cannot change to the directory, so a literal one is certain.
	if (hasUnknownOption || !changes.every((change) => LITERAL_PATH.test(change))) own = known.concat(undefined);
	else for (const change of changes) own = changeDirectories(own, change, dialect, context);
	return starts.map((start) => {
		const skipped = start + condition;
		const words = skipped > 0 ? argv.slice(skipped) : argv;
		const name = words.length > 0 ? programName(words[0]) : "";
		return {
			command,
			skipped,
			words,
			name,
			cmdlet: cmdletName(name.toLowerCase(), dialect),
			outputs,
			dialect,
			directories: own,
			shellDirectories: known,
			isUnread,
			...(listed ? { listed: new Set(Array.from(listed, (index) => index - skipped)) } : {}),
		};
	});
}

/** How many words the condition of an `if` of `cmd` takes before the command: `if not exist a rd b`. */
function conditionLength(argv: readonly string[]): number {
	const start = argv.findIndex((word) => !/^(?:\/i|not)$/i.test(word));
	if (start === -1) return 0;
	if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(argv[start])) return start + 2;
	if (/^(?:==|equ|neq|lss|leq|gtr|geq)$/i.test(argv[start + 1] ?? "")) return start + 3;
	return argv[start].includes("==") ? start + 1 : 0;
}

/** A normalized directory, empty for an unknown workspace, or undefined when it is not known. */
type Directory = string | undefined;

/** The directories that a change to `target` leads to, each once. */
function changeDirectories(
	from: readonly Directory[],
	target: string,
	dialect: ShellDialect,
	context: ClassifyContext,
): Directory[] {
	const reached = from.map((directory) => {
		const { place, path } = locate(target, dialect, context, directory);
		return target === "-" || place === "unknown" || path.length > MAX_DIRECTORY_LENGTH ? undefined : path;
	});
	return Array.from(new Set(reached));
}

/** Where a shell is. A change makes a new state, so a subshell can go on from the one before. */
interface ShellState {
	/** The directory when every change worked, and those where the shell is when one did not. */
	directories: readonly Directory[];
	/** Whether the shell is in the first one: the changes to it worked if the next command runs. */
	isCertain: boolean;
	/** Whether nothing but such changes ran before, so nothing gave `cd` another meaning. */
	isStart: boolean;
}

/** With more directories than this, a shell may be anywhere: also outside the workspace, for which `/` stands. */
const MAX_DIRECTORIES = 8;
/** A path without an expansion, an option or a wildcard. */
const LITERAL_PATH = /^(?:[A-Za-z]:(?=[\\/]))?[\p{L}\p{N}_.\\/][\p{L}\p{N}_.\\/ @+-]*$/u;

/** What a command line runs. */
interface CommandReading {
	command: string;
	/** The commands of the line itself. */
	commands: ShellCommand[];
	/** Every command, those in nested code too, in the order they run. */
	runs: Run[];
	/** Whether some code cannot be read: a variable, an encoded command or code nested too deep. */
	unread: boolean;
	/** Its effects, once they were asked for. */
	effects?: CommandEffects;
}

/** What a command does that needs authorization. */
interface CommandEffects {
	/** The rules that match it, and those among them that its text does not show. */
	rules: CommandRule[];
	hidden: ReadonlySet<CommandRule>;
	programs: ProgramEffect[];
}

/** What stands for the output of code in a word that is code too: `eval "$(cat a)"`. */
const UNKNOWN_TEXT = "$OUTPUT";

/** The words of a run with {@link UNKNOWN_TEXT} for the code that was run to make them, which is not read twice. */
function wordsAfterCode({ command, skipped, words }: Run): readonly string[] {
	if (command.nested.length === 0) return words;
	const result = words.slice();
	for (let index = 0; index < command.nested.length; ) {
		const { word } = command.nested[index];
		const text = result[word - skipped];
		const parts: string[] = [];
		let end = 0;
		for (; command.nested[index]?.word === word; index++) {
			const { offset, length } = command.nested[index];
			parts.push(text?.slice(end, offset) ?? "", UNKNOWN_TEXT);
			end = offset + length;
		}
		if (text !== undefined) result[word - skipped] = parts.join("") + text.slice(end);
	}
	return result;
}

class CommandReader {
	readonly runs: Run[] = [];
	unread = false;
	private readonly context: ClassifyContext;

	constructor(context: ClassifyContext) {
		this.context = context;
	}

	/** Reads the commands of a text, or of code in it, that `shell` runs. */
	read(
		commands: readonly ShellCommand[],
		dialect: ShellDialect,
		shell: { state: ShellState },
		depth: number,
		caller?: Run,
	): void {
		// Only PowerShell runs `(...)` in the shell itself: a `cd` in a subshell ends with it.
		const hasSubshells = dialect === "posix";
		/** What each open `(` goes back to. */
		const groups: ShellState[] = [];
		const feedsShell = shellInputs(commands);
		let last: ShellCommand | undefined;
		for (const [index, command] of commands.entries()) {
			if (hasSubshells && groups.length > command.fewestGroups) {
				shell.state = groups[command.fewestGroups];
				groups.length = command.fewestGroups;
			}
			// Only after `&&` is it certain that what came before worked.
			if (last && last.next !== "&&") shell.state = { ...shell.state, isCertain: false };
			while (hasSubshells && groups.length < command.groups) groups.push(shell.state);
			for (const { commands: nested } of command.nested) {
				// A block of PowerShell may run many times.
				const inner = { state: hasSubshells ? shell.state : { ...shell.state, isCertain: false } };
				this.read(nested, dialect, inner, depth + 1, caller);
				if (!hasSubshells && inner.state.directories !== shell.state.directories) shell.state = inner.state;
			}
			const runs = commandRuns(command, dialect, shell.state, this.context);
			/** The code that a run of this command gets: most often the same for all. */
			const codes = new Set<string>();
			for (const run of runs) {
				if (feedsShell[index]) run.feedsShell = true;
				if (caller) run.caller = caller;
				this.runs.push(run);
				this.readCode(run, shell, depth, codes);
			}
			const before = command.source.slice(last?.end ?? 0, command.start).trim();
			shell.state = this.stateAfter(runs[0], shell.state, ["", "(", "&&"].includes(before));
			last = command;
		}
		shell.state = { ...shell.state, isCertain: false };
	}

	/** Reads the code that a run gets as an argument, unless it is in `codes`: that was read for the command. */
	private readCode(run: Run, shell: { state: ShellState }, depth: number, codes: Set<string>): void {
		const code = shellCode(wordsAfterCode(run), run.dialect);
		const key = JSON.stringify(code);
		if (!code || codes.has(key)) return;
		codes.add(key);
		if (code === "unread" || depth === MAX_NESTING) {
			this.unread = true;
			return;
		}
		const { commands, unread } = parseShell(code.source, code.dialect, depth + 1);
		// The program is a variable: `bash -c "$COMMAND"`.
		const isVariable = commands.some(({ argv }) => /^[$`%]/.test(stripWrappers(argv)[0] ?? ""));
		this.unread ||= unread || isVariable;
		run.code = code.source;
		const { directories } = run;
		const isStart = shell.state.isStart && run.skipped === 0;
		const state = { directories, isCertain: directories.length === 1, isStart };
		this.read(commands, code.dialect, code.inPlace ? shell : { state }, depth + 1, run);
	}

	/**
	 * Where the shell is after a run. A change of directory is certain only as a plain `cd <path>` before any
	 * other command, once the next one follows after `&&`. After every other one (`pushd`, `cd "$DIR"`,
	 * `! cd a`, `true | cd a`) the shell may also be where it was.
	 */
	private stateAfter(run: Run, state: ShellState, isPlain: boolean): ShellState {
		const { cmdlet, words, dialect } = run;
		const { directories, isCertain } = state;
		const name = run.name.toLowerCase();
		// `popd` goes back to a directory that the shell was in, and a script that is sourced may do so too.
		if (/^(?:popd|pop-location|source|\.)$/.test(name)) return { directories, isCertain: false, isStart: false };
		const isPush = name === "pushd" || name === "push-location";
		if (!cmdlet?.endsWith("-location") && name !== "cd" && name !== "chdir" && !isPush) {
			return state.isStart ? { ...state, isStart: false } : state;
		}
		// `cd` alone goes home; `pushd` alone and `cd` in the other shells go nowhere new.
		const target = cmdlet
			? cmdletArguments(run, cmdlet).get("path")?.[0]
			: (words.slice(1).find((word) => word === "-" || !/^(?:-|\/d$)/i.test(word)) ??
				(name === "cd" && dialect === "posix" ? "~" : undefined));
		const from = target === undefined ? [] : isCertain ? directories.slice(0, 1) : directories;
		const reached = changeDirectories(from, target ?? "", dialect, this.context);
		const all = Array.from(new Set(reached.concat(directories)));
		const isSure =
			isPlain &&
			isCertain &&
			state.isStart &&
			!isPush &&
			dialect !== "cmd" &&
			run.skipped === 0 &&
			words.length === 2 &&
			LITERAL_PATH.test(words[1]);
		return {
			directories: all.length > MAX_DIRECTORIES ? [all[0], undefined, workspaceOf(this.context), "/"] : all,
			isCertain: isSure,
			isStart: isSure,
		};
	}
}

/** For each command, whether what it writes reaches a shell through pipes. */
function shellInputs(commands: readonly ShellCommand[]): boolean[] {
	const result = new Array<boolean>(commands.length).fill(false);
	for (let index = commands.length - 2; index >= 0; index--) {
		if (commands[index].next !== "|") continue;
		const { argv } = commands[index + 1];
		const isShell = (start: number) => /^(?:ba|z|da)?sh$/.test(programName(argv[start] ?? ""));
		result[index] = result[index + 1] || programPlaces(argv).starts.some(isShell);
	}
	return result;
}

/** The last command that was read: one call asks about its command several times. */
let lastReading: { key: readonly unknown[]; reading: CommandReading } | undefined;

function readCommand(command: string, context: ClassifyContext, dialect: ShellDialect): CommandReading {
	const key = [command, dialect, context.cwd, context.home, context.tempDir];
	if (lastReading?.key.every((value, index) => value === key[index])) return lastReading.reading;
	const { commands, unread } = parseShell(command, dialect);
	const reader = new CommandReader(context);
	const state = { directories: [workspaceOf(context)], isCertain: true, isStart: true };
	reader.read(commands, dialect, { state }, 0);
	const reading = { command, commands, runs: reader.runs, unread: unread || reader.unread };
	lastReading = { key, reading };
	return reading;
}

/** The workspace as a normalized directory, empty when the context names none. */
function workspaceOf({ cwd }: ClassifyContext): string {
	return cwd ? normalizePath(cwd) : "";
}

/** The rules that can start with each program. Their expressions contain its name. */
const PROGRAM_RULES = new Map(
	[
		"git rm unlink shred Remove-Item rmdir rd del erase find xargs chmod chown chgrp mkfs dd eval base64 curl wget",
		"npm pnpm yarn bun cargo twine gem dotnet gh kubectl helm terraform pulumi docker vercel netlify fly firebase",
	]
		.flatMap((names) => names.split(" "))
		.map((name): [string, CommandRule[]] => [
			name.toLowerCase(),
			COMMAND_RULES.filter(({ pattern, after }) => (after?.program ?? pattern).source.includes(name)),
		]),
);

/** A run on one line without quotes, line continuations, and white space or operators in its words. */
function commandLine({ name, words, feedsShell }: Run): string {
	const args = words.slice(1).map((word) => word.replace(/[\s;&|]/g, "_"));
	return `${name} ${args.join(" ")}${feedsShell ? " | sh" : ""}`;
}

/** The {@link commandLine} of a run, with the options of a deletion where the rules look for them. */
function ruleLine(run: Run): string {
	const line = commandLine(run);
	const isCmdlet = run.cmdlet === "remove-item";
	if (!isCmdlet && !line.startsWith("rm ")) return line;
	const args = line.split(" ").slice(1);
	if (isCmdlet) {
		// PowerShell lets you shorten the name of the option.
		const isRecurse = (word: string) =>
			word.length > 1 && "-recurse".startsWith(word.toLowerCase().replace(/:\$true$/, ""));
		return `Remove-Item ${args.map((word) => (isRecurse(word) ? "-Recurse" : word)).join(" ")}`;
	}
	const end = args.indexOf("--");
	const options = end === -1 ? args : args.slice(0, end);
	const isGiven = (letters: RegExp, name: string) =>
		options.some((word) => letters.test(word) || (word.length > 2 && name.startsWith(word)));
	const [recursive, force] = [isGiven(/^-[a-zA-Z]*[rR]/, "--recursive"), isGiven(/^-[a-zA-Z]*f/, "--force")];
	const given = `${recursive ? "r" : ""}${force ? "f" : ""}`;
	return `rm ${given && `-${given} `}${args.join(" ")}`;
}

/** The part of the text that a run was read from. */
function sourceText({ command: { source, start, end } }: Run): string {
	return source.slice(start, end);
}

/**
 * The rules that a run matches and its text does not show, as a line continuation, a quote or an operator in
 * a word cuts it. Only the program of the run counts: what its arguments say was judged in the text.
 */
function hiddenRules(run: Run, command: string): readonly CommandRule[] {
	const name = run.cmdlet === "remove-item" ? run.cmdlet : run.name;
	const rules = PROGRAM_RULES.get(name.toLowerCase().replace(/-compose$/, ""));
	if (!rules) return [];
	const [line, text] = [ruleLine(run), sourceText(run)];
	if (line === text && run.command.source === command) return [];
	const shown = new Set(rules.filter((rule) => matchesRule(rule, text)).map((rule) => rule.operation));
	return rules.filter((rule) => !shown.has(rule.operation) && ruleStarts(rule, line).next().value === 0);
}

/** Whether a PowerShell deletion does not say what it deletes: the pipeline sends it, or a variable holds it. */
function deletesUnknown(run: Run, context: ClassifyContext): boolean {
	if (run.cmdlet !== "remove-item") return false;
	// `ri` is a program of its own in the other shells.
	if (run.dialect !== "powershell" && run.name.toLowerCase() !== "remove-item") return false;
	const targets = cmdletArguments(run, "remove-item").get("path") ?? [];
	if (targets.length === 0) return true;
	return targets.some((target) => {
		const { place, path } = locate(target, run.dialect, context, workspaceOf(context));
		return place === "unknown" || /\$[\w{(]/.test(path);
	});
}

/** What the programs of the commands do that needs authorization: the effects no command pattern finds. */
function programEffects(runs: readonly Run[], context: ClassifyContext): ProgramEffect[] {
	const { movesOut, writesSensitive, writesDevice, outside } = placeEffects(runs, context);
	const found: Array<[boolean, ProgramEffect]> = [
		[
			runs.some((run) => run.isUnread),
			{ operation: "eval", kind: "destructive", reason: "runs a program that its options hide" },
		],
		[movesOut, { operation: "move-out", kind: "destructive", reason: "moves workspace files out of the workspace" }],
		[
			runs.some((run) => deletesUnknown(run, context)),
			{ operation: "delete", kind: "destructive", reason: "deletes files that are only known when it runs" },
		],
		[writesDevice, { operation: "disk", kind: "destructive", reason: "low-level disk write" }],
		[writesSensitive, { operation: "config-write", kind: "external", reason: SENSITIVE_WRITE }],
		[outside.length > 0, { operation: "write-outside", kind: "external", reason: OUTSIDE_WRITE }],
	];
	const effects = inlineCodeEffects(runs).concat(remoteCopyEffects(runs));
	for (const [isFound, effect] of found) if (isFound) effects.push(effect);
	return effects;
}

/** The effects of a command, first those of the rules that its text shows and hides, in the order of the rules. */
function readEffects(command: string, context: ClassifyContext, dialect: ShellDialect): CommandEffects {
	const reading = readCommand(command, context, dialect);
	if (!reading.effects) {
		const hidden = new Set<CommandRule>();
		for (const run of reading.runs) for (const rule of hiddenRules(run, command)) hidden.add(rule);
		const rules = COMMAND_RULES.filter((rule) => {
			const isShown = matchesRule(rule, command);
			if (isShown) hidden.delete(rule);
			return isShown || hidden.has(rule);
		});
		reading.effects = { rules, hidden, programs: programEffects(reading.runs, context) };
	}
	return reading.effects;
}

/**
 * Every risky operation a command line performs, not only the first one that classifies it:
 * `git push && git reset --hard HEAD~5` both pushes and discards work. An operation comes once for
 * each reason found, and the same reason can come again for another part of the command.
 */
export function riskyEffects(
	command: string,
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): Array<{ operation: RiskyOperation; reason: string }> {
	const { rules, programs } = readEffects(command, context, dialect);
	return [...rules, ...programs];
}

/** The operations of {@link riskyEffects}, each once. */
export function riskyOperations(
	command: string,
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): RiskyOperation[] {
	return [...new Set(riskyEffects(command, context, dialect).map((effect) => effect.operation))];
}

/** The text of a command, and each of its commands on one line for what the text hides. */
export function commandLines(
	command: string,
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): string[] {
	const { runs } = readCommand(command, context, dialect);
	return [command].concat(runs.filter((run) => run.words.length > 0).map(commandLine));
}

/**
 * The parameters of the PowerShell commands that change files or the directory, in the order of the
 * arguments given without a name. `-LiteralPath` counts as the first one.
 */
const CMDLETS: Record<string, readonly string[]> = {
	"move-item": ["path", "destination"],
	"copy-item": ["path", "destination"],
	"remove-item": ["path"],
	"set-content": ["path", "value"],
	"add-content": ["path", "value"],
	"out-file": ["filepath", "encoding"],
	"tee-object": ["filepath"],
	"new-item": ["path"],
	"set-location": ["path"],
	"push-location": ["path"],
};
const CMDLET_ALIASES: Record<string, string> = {
	mi: "move-item",
	mv: "move-item",
	move: "move-item",
	cpi: "copy-item",
	cp: "copy-item",
	copy: "copy-item",
	ri: "remove-item",
	rm: "remove-item",
	rmdir: "remove-item",
	rd: "remove-item",
	del: "remove-item",
	erase: "remove-item",
	sc: "set-content",
	ac: "add-content",
	tee: "tee-object",
	ni: "new-item",
	cd: "set-location",
	chdir: "set-location",
	sl: "set-location",
	pushd: "push-location",
};
/** Other parameters that take a value. The rest are switches (`-Force`, `-Recurse`). */
const CMDLET_VALUES = [
	"literalpath lp pspath destination filter include exclude value name itemtype type target encoding credential inputobject variable width stream",
	"delimiter stackname erroraction ea warningaction wa informationaction errorvariable ev outvariable ov",
].flatMap((names) => names.split(" "));

function cmdletName(name: string, dialect: ShellDialect): string | undefined {
	if (Object.hasOwn(CMDLETS, name)) return name;
	const isAlias = dialect === "powershell" || name === "mi" || name === "ri";
	return isAlias && Object.hasOwn(CMDLET_ALIASES, name) ? CMDLET_ALIASES[name] : undefined;
}

/**
 * The arguments of a PowerShell command by parameter, whose name may be shortened (`-Dest x`) and have
 * its value after a colon (`-Dest:x`). Arguments beyond the known positions count for the first parameter,
 * and are under `rest` too.
 */
function cmdletArguments({ words, listed }: Run, cmdlet: string): Map<string, string[]> {
	const positions = CMDLETS[cmdlet];
	const named = new Map<string, string[]>();
	const positional: string[][] = [];
	/** The list that takes the next word, and the one that a further item belongs to. */
	let waiting: string[] | undefined;
	let current: string[] | undefined;
	const end = words.indexOf("--");
	for (let index = 1; index < words.length; index++) {
		if (index === end) continue;
		const word = words[index];
		const parameter = end === -1 || index < end ? /^-([a-z]+)(?::(.*))?$/is.exec(word) : null;
		if (listed?.has(index) && current) current.push(word);
		else if (parameter) {
			const given = parameter[1].toLowerCase();
			// One letter is ambiguous in PowerShell, and an option in `mv` or `rm` of Linux.
			const isName = (known: string) => given.length > 1 && known.startsWith(given);
			const name = positions.find(isName) ?? CMDLET_VALUES.find(isName);
			waiting = undefined;
			current = undefined;
			if (name === undefined) continue;
			const values: string[] = [];
			named.set(name === "literalpath" || name === "lp" || name === "pspath" ? positions[0] : name, values);
			if (parameter[2]) values.push(parameter[2]);
			else waiting = values;
			current = values;
		} else if (waiting) {
			waiting.push(word);
			waiting = undefined;
		} else {
			current = [word];
			positional.push(current);
		}
	}
	for (const position of positions) {
		if (!named.has(position) && positional.length > 0) named.set(position, positional.shift() ?? []);
	}
	const first = named.get(positions[0]);
	if (first && positional.length > 0) {
		const rest = positional.flat();
		for (const value of rest) first.push(value);
		named.set("rest", rest);
	}
	return named;
}

/** What moves and copies do: `mv`, `cp`, `install`, `move` and `copy` of Windows, and the PowerShell commands. */
interface Transfer {
	isMove: boolean;
	sources: string[];
	destination?: string;
	/** Whether an option says that the destination is a directory. */
	isIntoDirectory?: boolean;
}

const TRANSFER_PROGRAMS: Record<string, { isMove: boolean; hasSlashOptions?: boolean }> = {
	mv: { isMove: true },
	move: { isMove: true, hasSlashOptions: true },
	cp: { isMove: false },
	install: { isMove: false },
	copy: { isMove: false, hasSlashOptions: true },
};

function transferOf(run: Run): Transfer | undefined {
	const { cmdlet } = run;
	if (cmdlet === "move-item" || cmdlet === "copy-item") {
		const values = cmdletArguments(run, cmdlet);
		const sources = values.get("path") ?? [];
		const second = values.get("destination")?.[0];
		// With more arguments it is the program: PowerShell has no `mv` of its own on Linux.
		const last = values.get("rest")?.at(-1);
		return {
			isMove: cmdlet === "move-item",
			sources: last === undefined || second === undefined ? sources : sources.concat(second),
			destination: last ?? second,
		};
	}
	const name = run.name.toLowerCase();
	const program = Object.hasOwn(TRANSFER_PROGRAMS, name) ? TRANSFER_PROGRAMS[name] : undefined;
	if (!program) return undefined;
	const sources: string[] = [];
	let destination: string | undefined;
	let isIntoDirectory = false;
	let onlyFiles = false;
	for (let index = 1; index < run.words.length; index++) {
		const word = run.words[index];
		if (word === "" || (!onlyFiles && program.hasSlashOptions && /^\/-?[A-Za-z]$/.test(word))) continue;
		if (onlyFiles || !word.startsWith("-")) {
			sources.push(word);
			continue;
		}
		if (word === "--") onlyFiles = true;
		// `-t dir`, `-vt dir`, `-tdir`, `--target-directory=dir` and its shorter forms.
		const target = /^(?:-[a-su-zA-RT-Z]*t|--t[a-z-]*(?:=|$))(.*)$/s.exec(word);
		if (!target || (word.startsWith("--") && !"--target-directory".startsWith(word.split("=", 1)[0]))) continue;
		destination = target[1] || run.words[++index];
		isIntoDirectory = true;
	}
	if (destination === undefined && sources.length > 1) destination = sources.pop();
	return { isMove: program.isMove, sources, destination, isIntoDirectory };
}

/**
 * Whether a command moves workspace files to a place outside the workspace (`/tmp`, `~`, `../other`),
 * which removes them from the project as a deletion would. A rename inside the workspace does not count,
 * nor one from a variable or an unknown directory to the same one (`mv "$f" "$f.bak"`), unless it goes up
 * from there.
 */
function movesOut(run: Run, { isMove, sources, destination }: Transfer, context: ClassifyContext): boolean {
	if (!isMove || destination === undefined) return false;
	// `$f/../x`, `$(echo ../$f)`: how far up it goes is only known when it runs.
	// PowerShell runs a word in parentheses: `(Join-Path .. $f)`.
	const expansion = destination.search(run.dialect === "powershell" ? /^\(|[$`%]/ : /[$`%]/);
	const goesUpLater = expansion !== -1 && destination.includes("..", expansion);
	return run.directories.some((directory) => {
		const target = locate(destination, run.dialect, context, directory);
		const goesUp = goesUpLater || target.goesUp;
		if (target.place === "inside" && !goesUp) return false;
		// `Get-ChildItem src | Move-Item -Destination D:\x`: the files come from the command before it.
		if (sources.length === 0) return true;
		const variable = goesUp ? undefined : (target.variable ?? renamedVariable(run, destination));
		for (const word of new Set(sources)) {
			const source = locate(word, run.dialect, context, directory);
			if (source.place === "inside") return true;
			if (source.place === "unknown" && (source.variable === undefined || source.variable !== variable)) return true;
		}
		return false;
	});
}

/**
 * The variable whose value a destination changes with the code it starts with, as in
 * `mv "$f" "$(basename "$f" .txt).md"`: that code names no other variable and no path of its own.
 */
function renamedVariable({ command, skipped, words }: Run, destination: string): string | undefined {
	const code = command.nested.find(({ word, offset }) => offset === 0 && words[word - skipped] === destination);
	if (!code) return undefined;
	const text = destination.slice(0, code.length);
	if (/(?:^|[\s"'(=,])(?:[\\/~]|[A-Za-z]:)/.test(text)) return undefined;
	const names = new Set(Array.from(text.matchAll(/\$\{?(?:env:)?(\w+)/gi), (match) => match[1]));
	return names.size === 1 ? names.values().next().value : undefined;
}

/** A file a command writes outside the workspace: as the command names it, and its path. */
export interface OutsideWrite {
	written: string;
	path: string;
}

/** The effects of commands that depend on where their files are. */
function placeEffects(
	runs: readonly Run[],
	context: ClassifyContext,
): { movesOut: boolean; writesSensitive: boolean; writesDevice: boolean; outside: OutsideWrite[] } {
	const effects = { movesOut: false, writesSensitive: false, writesDevice: false, outside: [] as OutsideWrite[] };
	for (const run of runs) {
		const transfer = transferOf(run);
		if (transfer && movesOut(run, transfer, context)) {
			effects.movesOut = true;
			continue;
		}
		if (transfer) effects.writesSensitive ||= transfersSensitive(run, transfer, context);
		const addWrites = (files: readonly string[], directories: readonly Directory[], isAllowed = false) => {
			for (const written of new Set(files)) {
				for (const directory of directories) {
					const { place, path, goesUp } = locate(written, run.dialect, context, directory);
					if (isSensitiveWrite(path)) effects.writesSensitive = true;
					else if (place === "device") effects.writesDevice = true;
					// Another path that starts with a variable would ask all the time.
					else if (context.cwd && !isAllowed && (place === "outside" || goesUp))
						effects.outside.push({ written, path });
				}
			}
		};
		const files = programWrites(run, transfer) ?? [];
		addWrites(files, run.directories, staysBelow(files, run, context));
		addWrites(run.outputs, run.shellDirectories);
	}
	return effects;
}

/**
 * Whether a command writes only below the directory that its wrapper changes to: `sudo -D /srv mv a b`. It asks
 * only when it would from the directory of the shell.
 */
function staysBelow(files: readonly string[], run: Run, context: ClassifyContext): boolean {
	if (run.directories === run.shellDirectories) return false;
	return files.every((file) => {
		const { variable, goesUp } = locate(file, run.dialect, context, undefined);
		if (variable !== "." || goesUp) return false;
		return run.shellDirectories.every((from) => locate(file, run.dialect, context, from).place !== "outside");
	});
}

/** Whether a command writes a sensitive file, or a directory of such files. */
function isSensitiveWrite(path: string): boolean {
	return isSensitive(path) || isSensitive(`${path}/`);
}

/** Whether a move or a copy into a directory gives one of its files a sensitive path: `cp settings.json .relay/`. */
function transfersSensitive(run: Run, transfer: Transfer, context: ClassifyContext): boolean {
	const { sources, destination, isIntoDirectory } = transfer;
	if (destination === undefined) return false;
	return run.directories.some((from) => {
		const { path } = locate(destination, run.dialect, context, from);
		const isDirectory =
			isIntoDirectory ||
			sources.length > 1 ||
			/(?:^|[\\/])(?:\.{0,2}|~)$/.test(destination) ||
			[context.cwd, context.home].some((root) => root !== undefined && contains(path, normalizePath(root)));
		// Longer than any sensitive directory, and short enough to join to many names.
		const directory = lastPart(path).slice(-20);
		return sources.some((source) => {
			const name = lastPart(normalizePath(source));
			// `cp .npmrc a` may make a file `a`, while `.relay` is a directory.
			if (!isDirectory && isSensitiveWrite(name)) return false;
			return isSensitiveWrite(`${directory}/${name}`);
		});
	});
}

function lastPart(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

/** The files a command line writes outside the workspace, other than those that always ask. */
export function outsideWrites(
	command: string,
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): OutsideWrite[] {
	return placeEffects(readCommand(command, context, dialect).runs, context).outside;
}

/** Programs that delete the paths they are given. */
const DELETE_PROGRAMS = new Set(["rm", "unlink", "shred", "rmdir", "rd", "del", "erase"]);
/** `cmd.exe` deletion programs, whose options are `/s`, `/q`. */
const CMD_DELETE_PROGRAMS = new Set(["rmdir", "rd", "del", "erase"]);

/**
 * The paths the deletion commands of a command line remove, as written (separators normalized,
 * without `./` or a trailing `/`). Undefined when a target cannot be named safely, so no request
 * can authorize it: a glob, `~`, `..`, `.`, `/`, a variable or substitution, a name in a directory
 * outside the workspace, a deletion through `find` or `xargs`, whose targets are only known at run
 * time, or any deletion next to code that cannot be read or to one that only the text shows (`git rm -r`).
 */
export function deletionTargets(
	command: string,
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): string[] | undefined {
	const targets: string[] = [];
	const { runs, unread } = readCommand(command, context, dialect);
	if (unread) return undefined;
	const read = new Set<Run>();
	for (const run of runs) {
		const { words } = run;
		if (words.length === 0) continue;
		const name = run.name.toLowerCase();
		if (name === "xargs") return undefined;
		if (name === "find" && words.some((word) => word === "-delete" || word === "-exec" || word === "-execdir")) {
			return undefined;
		}
		const isCmdlet = run.cmdlet === "remove-item";
		if (!isCmdlet && !DELETE_PROGRAMS.has(name)) continue;
		read.add(run);
		const given = isCmdlet
			? (cmdletArguments(run, "remove-item").get("path") ?? [])
			: words.slice(1).filter((word) => !word.startsWith("-"));
		// `Get-ChildItem src | Remove-Item`: the files come from the command before it.
		if (isCmdlet && given.length === 0) return undefined;
		for (const word of given) {
			if (CMD_DELETE_PROGRAMS.has(name) && /^\/[A-Za-z]$/.test(word)) continue;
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
				(run.dialect === "posix" ? /[*?[\]{}$`]/ : /[*?[\]{}$`()%]/).test(path) ||
				(!ABSOLUTE_PATH.test(path) &&
					run.directories.some(
						(directory) => directory === undefined || placeOf(directory, context) !== "inside",
					));
			if (unsafe) return undefined;
			targets.push(path);
		}
	}
	return targets.length > 0 && !hidesDeletion(command, runs, read) ? targets : undefined;
}

/** Whether `command`, or code in it, shows more deletions than the ones that were `read` from it. */
function hidesDeletion(command: string, runs: readonly Run[], read: ReadonlySet<Run>): boolean {
	/** How many of the deletions that the text around the code of a run shows were read. */
	const found = new Map<Run | undefined, number>();
	// The runs in the code of a run come after it.
	for (let index = runs.length - 1; index >= 0; index--) {
		const run = runs[index];
		const inCode = found.get(run) ?? 0;
		if (run.code !== undefined && countDeletions(run.code) > inCode) return true;
		if (inCode === 0 && !read.has(run)) continue;
		// A deletion that the text does not show may not stand for one that it shows.
		const shown = Math.min(Math.max(inCode, 1), countDeletions(sourceText(run)));
		found.set(run.caller, (found.get(run.caller) ?? 0) + shown);
	}
	return countDeletions(command) > (found.get(undefined) ?? 0);
}

const DELETE_RULES = COMMAND_RULES.filter((rule) => rule.operation === "delete");

/** How many deletions a text shows. */
function countDeletions(text: string): number {
	const starts = new Set<number>();
	for (const rule of DELETE_RULES) for (const start of ruleStarts(rule, text)) starts.add(start);
	return starts.size;
}

/** Options of `sed` and `perl` that take the next word as the script, or that have it attached. */
const SCRIPT_OPTIONS: Record<string, { valued: RegExp; attached: RegExp }> = {
	sed: {
		valued: /^(?:-[nErsuzb]*[ef]|--(?:expression|file))$/,
		attached: /^(?:-[nErsuzb]*[ef].|--(?:expression|file)=)/s,
	},
	// The rest of a word after `i`, `I`, `M` or `m` is the value of that option.
	perl: { valued: /^-[0-9a-hj-ln-zA-HJ-LN-Z]*[eE]$/, attached: /^-[0-9a-hj-ln-zA-HJ-LN-Z]*[eE]./s },
};

/** Files named by `sed -i` and `perl -i`: the words that are neither options nor the script. */
function inPlaceTargets(program: "sed" | "perl", args: readonly string[]): string[] {
	const { valued, attached } = SCRIPT_OPTIONS[program];
	const files: string[] = [];
	let scriptGiven = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (valued.test(arg)) {
			scriptGiven = true;
			index++;
		} else if (attached.test(arg)) scriptGiven = true;
		else if (arg !== "" && !arg.startsWith("-")) files.push(arg);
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
 * Files a command modifies, by program (`sed -i`, `perl -i`, `tee`, `mv`, `cp`, `patch`, `git apply`,
 * `Set-Content`) and by output redirection. An empty list means it edits files it does not name.
 */
function commandWrites(run: Run): readonly string[] | undefined {
	const { outputs } = run;
	const files = programWrites(run, transferOf(run));
	return files && outputs.length > 0 ? files.concat(outputs) : (files ?? (outputs.length > 0 ? outputs : undefined));
}

function transferWrites({ isMove, sources, destination }: Transfer): string[] {
	if (isMove) return destination === undefined ? sources : sources.concat(destination);
	return destination === undefined ? sources.slice(-1) : [destination];
}

/** The files that the program itself modifies, without the redirections. */
function programWrites(run: Run, transfer: Transfer | undefined): string[] | undefined {
	if (transfer) return transferWrites(transfer);
	const { name, cmdlet } = run;
	const args = run.words.slice(1);
	if (cmdlet?.endsWith("-content") || cmdlet === "out-file" || cmdlet === "tee-object" || cmdlet === "new-item") {
		const values = cmdletArguments(run, cmdlet);
		const paths = values.get(CMDLETS[cmdlet][0]) ?? [];
		const item = values.get("name")?.[0];
		if (item === undefined) return paths.length > 0 ? paths : undefined;
		if (paths.length === 0) return [item];
		// Joining a name that is too long for a file to many paths would take much time: one has all of it.
		const short = item.length > MAX_DIRECTORY_LENGTH ? normalizePath(item).slice(0, MAX_DIRECTORY_LENGTH) : item;
		return paths.map((path, index) => `${path}/${index === 0 ? item : short}`);
	}
	switch (name) {
		case "sed": {
			const inPlace = (arg: string) =>
				arg === "--in-place" || arg.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(arg);
			return args.some(inPlace) ? inPlaceTargets(name, args) : undefined;
		}
		case "perl":
			// The `i` of `-MList::Util` and `-Ilib` belongs to the value of another option.
			return args.some((arg) => /^-(?![eEIMm])(?:[0-9a-zA-Z](?![eEIMm]))*i/.test(arg))
				? inPlaceTargets(name, args)
				: undefined;
		case "tee":
			return args.filter((arg) => arg !== "" && !arg.startsWith("-"));
		case "patch":
			return [];
		case "git": {
			const onlyReads = args.some((arg) => /^--(?:check|stat|numstat|summary)$/.test(arg));
			return gitSubcommand(args) === "apply" && !onlyReads ? [] : undefined;
		}
		default:
			return undefined;
	}
}

/** Whether a path a command writes is in the workspace: not a device, a temporary file or a home file. */
function inWorkspace(path: string, context: ClassifyContext, dialect: ShellDialect): boolean {
	const text = path.replace(/\\/g, "/");
	if (text === "~" || text.startsWith("~/")) return false;
	if (dialect !== "posix" && DRIVE_PATH.test(text))
		return resolvePlace(text, workspaceOf(context), context, dialect).place === "inside";
	return !ABSOLUTE_PATH.test(text) || placeOf(pathLike(context.cwd, text, dialect), context) === "inside";
}

/** An absolute path with `/` separators. */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:\/)/;
/** A path in the current directory of a drive of Windows: `D:` and `D:x`. */
const DRIVE_PATH = /^([A-Za-z]):(?!\/)/;

/** `inWorkspace` for paths under a `directory`, which is read once and not again for each path. */
function inWorkspaceUnder(
	directory: string,
	context: ClassifyContext,
	dialect: ShellDialect,
): (path: string) => boolean {
	const start = `${directory}/`;
	if (start.startsWith("~/")) return () => false;
	if (!ABSOLUTE_PATH.test(start)) return () => true;
	const parts = pathLike(context.cwd, start, dialect).split("/");
	// The path is compared with these directories only, so the parts of a longer one do not matter,
	// except that each `..` of the path drops one.
	const roots = [...TEMP_ROOTS, context.cwd ?? "", context.tempDir ?? ""];
	const compared = 1 + Math.max(...roots.map((root) => root.split(/[\\/]/).length));
	return (path) => {
		const dropped = path.split("..").length - 1;
		return placeOf(normalizePath(`${parts.slice(0, compared + dropped).join("/")}/${path}`), context) === "inside";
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
	dialect: ShellDialect,
): { paths: string[]; last: number } | undefined {
	const paths: string[] = [];
	let last = -1;
	/** Adds what commands write from a directory on, and returns the one after them. `outer` is the position of their block. */
	const add = (list: readonly ShellCommand[], start: Directory, outer?: number): Directory => {
		let directory = start;
		for (const [index, command] of list.entries()) {
			const position = outer ?? index;
			for (const code of command.nested) {
				const after = add(code.commands, directory, position);
				if (dialect === "powershell") directory = after;
			}
			const base = directory;
			directory = directoryAfter(base, command);
			if (isCheckCommand(command.argv)) continue;
			// `npm test | tee log.txt` keeps the check's output; it does not edit the project.
			if (index > 0 && list[index - 1].next === "|" && isCheckCommand(list[index - 1].argv)) continue;
			const [run] = commandRuns(command, dialect, { directories: [""], isCertain: true, isStart: true }, context);
			const written = commandWrites(run);
			if (!written) continue;
			const underBase = base ? inWorkspaceUnder(base, context, dialect) : undefined;
			const before = paths.length;
			for (const path of written) {
				const isAbsolute = (dialect === "posix" ? /^(?:\/|[A-Za-z]:[\\/]|~)/ : /^(?:[\\/~]|[A-Za-z]:)/).test(path);
				if (underBase && !isAbsolute) {
					if (underBase(path)) paths.push(`${base}/${path}`);
				} else if (inWorkspace(path, context, dialect)) paths.push(path);
			}
			// Named files that are all outside the workspace change nothing it holds.
			if (written.length === 0 || paths.length > before) last = position;
		}
		return directory;
	};
	add(commands, "");
	return last >= 0 ? { paths, last } : undefined;
}

/**
 * Classify a shell command. With `verifyCommands`, only those commands count as verification;
 * otherwise commands that run a known test runner, type checker, linter or build do. A check
 * whose exit code is masked is not verification. `dialect` is that of the shell that runs the command.
 */
export function classifyCommand(
	command: string,
	verifyCommands: readonly string[] = [],
	context: ClassifyContext = {},
	dialect: ShellDialect = "posix",
): Omit<ToolEffect, "paths"> {
	const { rules, hidden, programs } = readEffects(command, context, dialect);
	const [risky] = [...rules, ...programs];
	const isShown =
		rules.some((rule) => !hidden.has(rule)) || programs.some(({ operation }) => HIDES_WRITES.has(operation));
	if (risky && isShown) return { kind: risky.kind, command, reason: risky.reason };
	const { commands } = readCommand(command, context, dialect);
	const writes = shellWrites(commands, context, dialect);
	const written = writes ? { writes: writes.paths } : {};
	const check = lastCheck(commands, verifyCommands);
	// A check sent to the background (`npm test &`) has not finished when the command exits, so its
	// exit code never reaches the tool. A file changed after the check in the same line is not covered by it.
	const backgrounded = check !== undefined && commands[check.index]?.next === "&";
	const verifies =
		check && !backgrounded && !masksExitCode(command, check.end) && !(writes && writes.last > check.index);
	const effect: Omit<ToolEffect, "paths"> = {
		kind: verifies ? "verify" : "execute",
		command,
		...(verifies && check.scope ? { scope: check.scope } : {}),
		...(verifies && check.files ? { files: check.files } : {}),
		...written,
	};
	if (!risky) return effect;
	const { kind, reason } = risky;
	const onlyWrites = rules.length === 0 && programs.every(({ operation }) => WRITE_OPERATIONS.has(operation));
	return onlyWrites ? { ...effect, kind, reason, workspaceKind: effect.kind } : { kind, command, reason, ...written };
}

/** Operations that only ask because of where a file is written. */
const WRITE_OPERATIONS = new Set<RiskyOperation>(["config-write", "write-outside", "disk"]);
/** Operations whose effect does not say what else the command writes, as for the rules that its text matches. */
const HIDES_WRITES = new Set<RiskyOperation>(["inline-code", "remote-copy", "move-out"]);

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

/**
 * A path, normalized and in the form of `root`. Next to a Windows path, `/c/x` is `c:/x` in Git Bash (the
 * `posix` dialect), and `//server/share` keeps its slashes, as it is on another machine.
 */
function pathLike(root: string | undefined, path: string, dialect?: ShellDialect): string {
	const normalized = normalizePath(path);
	if (!root || !/^[A-Za-z]:/.test(root)) return normalized;
	if (/^[\\/]{2}[^\\/]/.test(path)) return `/${normalized}`;
	return dialect === "posix" ? normalized.replace(/^\/([A-Za-z])(?:\/|$)/, "$1:/") : normalized;
}

/** A normalized path in a form that compares equal for the same file: Windows paths are case-insensitive. */
function caseless(normalized: string): string {
	return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** A path in a form that compares equal for the same file. */
function comparablePath(path: string): string {
	return caseless(normalizePath(path.replace(/\\/g, "/").replace(TRAILING_SLASHES, "")));
}

/** Whether a normalized path is `root` or inside it. */
function contains(root: string, normalized: string): boolean {
	const full = caseless(normalized);
	const base = comparablePath(root);
	return full === base || full.startsWith(base.endsWith("/") ? base : `${base}/`);
}

/** The absolute `path` of a file tool or Git Bash relative to `root`, with `/` separators, or undefined outside it. */
export function relativeToRoot(path: string, root: string): string | undefined {
	const text = pathLike(root, path, "posix");
	return contains(root, text) ? text.slice(comparablePath(root).length).replace(/^\//, "") : undefined;
}

/**
 * Where a file is: in the workspace, elsewhere, in a temporary directory, nowhere (`/dev/null` and the
 * output of the command), a device such as a disk, or not known because the path starts with a variable or
 * runs from an unknown directory.
 */
type Place = "inside" | "outside" | "temporary" | "stream" | "device" | "unknown";

interface Location {
	place: Place;
	/** The normalized path, absolute when the workspace is known. */
	path: string;
	/** For an unknown place, the variable the path starts with, or `.` for the directory of the command. */
	variable?: string;
	/** Whether the path has a `..` and starts from an unknown directory, so it may leave the workspace. */
	goesUp?: boolean;
}

/** The place of a normalized path. Without a workspace, no absolute path counts as outside it. */
function placeOf(path: string, context: ClassifyContext): Place {
	// Shared memory and the network connections of Bash are no files that stay.
	if (STREAM_DEVICE.test(path) || /^\/dev\/(?:shm|tcp|udp)\//.test(path)) return "stream";
	if (path.startsWith("/dev/")) return "device";
	if (path.startsWith("~") || path === ".." || path.startsWith("../")) return "outside";
	const { cwd, tempDir } = context;
	if (!ABSOLUTE_PATH.test(path) || (cwd && contains(cwd, path))) return "inside";
	const isTemporary = TEMP_ROOTS.some((root) => `${path}/`.startsWith(root)) || (tempDir && contains(tempDir, path));
	if (isTemporary) return "temporary";
	return cwd ? "outside" : "inside";
}

/**
 * `path` from a normalized `directory`, normalized. The directory is not read again for each path: a command
 * can name many.
 */
function joinPaths(directory: string, path: string): string {
	let rest = normalizePath(path);
	// The home directory of another user, whose place is not known.
	if (directory.startsWith("~")) return `${directory}/${rest}`;
	if (!ABSOLUTE_PATH.test(directory)) return directory ? normalizePath(`${directory}/${rest}`) : rest;
	const root = directory.indexOf("/") + 1;
	let end = directory.length;
	while (rest === ".." || rest.startsWith("../")) {
		rest = rest.slice(3);
		end = Math.max(root, directory.lastIndexOf("/", end - 1));
	}
	if (rest === "") return directory.slice(0, end);
	return end === root ? directory.slice(0, root) + rest : `${directory.slice(0, end)}/${rest}`;
}

/** A `..` in a path. */
const PARENT_PART = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/** The place of a path as a program gets it, from the `directory` the program runs in. A file tool has no `dialect`. */
function resolvePlace(
	path: string,
	directory: string | undefined,
	context: ClassifyContext,
	dialect?: ShellDialect,
): Location {
	let text = path.replace(/^~(?=\/|$)/, () => context.home?.replace(/\\/g, "/") ?? "~");
	// Without a home directory, `~` is still not the workspace.
	if (/^~(?:\/|$)/.test(text)) return { place: "outside", path: text };
	const drive = dialect && dialect !== "posix" ? DRIVE_PATH.exec(text)?.[1] : undefined;
	if (drive) {
		const isCurrent = (directory ?? "").toLowerCase().startsWith(`${drive.toLowerCase()}:`);
		text = isCurrent ? text.slice(2) || "." : `${drive}:/${text.slice(2)}`;
	}
	const isAbsolute = ABSOLUTE_PATH.test(text);
	if (!isAbsolute && directory === undefined)
		return { place: "unknown", path: normalizePath(text), variable: ".", goesUp: PARENT_PART.test(text) };
	const full = isAbsolute ? pathLike(context.cwd ?? context.home, text, dialect) : joinPaths(directory ?? "", text);
	return { place: placeOf(full, context), path: full };
}

/** A variable at the start of a word, and what names the directory of the command. */
const VARIABLE = /^(?:\$(?:env:)?(\w+)|\$\{(?:env:)?(\w+)(?::?-[^}]*)?\}|\$\(pwd\)|`pwd`)/i;
const CMD_VARIABLE = /^%(\w+)%/;

/**
 * The place of a word of a command, by the rules of its shell: `~`, `$HOME`, the variables of the
 * temporary directory and `$PWD` are known, and any other variable or substitution at its start is not.
 */
function locate(word: string, dialect: ShellDialect, context: ClassifyContext, directory: Directory): Location {
	const text = word.replace(/\\/g, "/");
	// The start script of PowerShell counts as the one of the other shells.
	if (dialect === "powershell" && /^\$\{?profile\b/i.test(text)) return { place: "outside", path: "~/.profile" };
	const variable = (dialect === "cmd" ? CMD_VARIABLE : VARIABLE).exec(text);
	let goesUp = false;
	if (variable) {
		const given = variable[1] ?? variable[2] ?? "PWD";
		const name = dialect === "posix" ? given : given.toUpperCase();
		const value = variableValue(name, directory, context);
		if (value !== undefined) {
			return resolvePlace(value + text.slice(variable[0].length), directory, context, dialect);
		}
		goesUp = name === "PWD" && PARENT_PART.test(text);
	}
	if (dialect === "powershell" ? /^[$(@[]/.test(text) : /^[$`]/.test(text) || (dialect === "cmd" && variable)) {
		const first = /^\$\{?(?:env:)?(\w+)/i.exec(text)?.[1];
		return { place: "unknown", path: normalizePath(text), variable: first, goesUp };
	}
	// `~name` is the home directory of another user, and `~+` and `~-` are directories of the shell.
	if (dialect === "posix" && /^~[\w.+-]/.test(text)) return { place: "outside", path: text };
	return resolvePlace(text, directory, context, dialect);
}

function variableValue(name: string, directory: string | undefined, context: ClassifyContext): string | undefined {
	switch (name) {
		case "HOME":
		case "USERPROFILE":
			return context.home?.replace(/\\/g, "/") ?? "~";
		case "TMPDIR":
		case "TEMP":
		case "TMP":
			return (context.tempDir ?? "/tmp").replace(/\\/g, "/");
		case "PWD":
			return directory === "" ? "." : directory;
		default:
			return undefined;
	}
}

const SENSITIVE_WRITE = "writes a file that runs code or holds credentials";
const OUTSIDE_WRITE = "writes outside the workspace";

function isSensitive(path: string): boolean {
	// Each of these files or its directory starts with a period.
	return (path.startsWith(".") || path.includes("/.")) && SENSITIVE_PATHS.some((pattern) => pattern.test(path));
}

/** Why writing `path` needs authorization, or undefined when it is an ordinary workspace file. */
export function riskyWritePath(path: string, context: ClassifyContext = {}): string | undefined {
	const { place, path: full } = resolvePlace(path.replace(/\\/g, "/"), workspaceOf(context), context);
	if (isSensitive(full)) return SENSITIVE_WRITE;
	return context.cwd && place !== "inside" && place !== "temporary" ? OUTSIDE_WRITE : undefined;
}

/**
 * The path of a file tool's argument that the tool will use: as written when both readings give the same
 * file, and otherwise relative to the workspace or absolute. Undefined when the tool cannot use it.
 */
function usedPath(path: string, context: ClassifyContext): string | undefined {
	if (!context.resolveToolPath) return path;
	const used = context.resolveToolPath(path)?.replace(/\\/g, "/");
	if (used === undefined) return undefined;
	const written = resolvePlace(path.replace(/\\/g, "/"), workspaceOf(context), context).path;
	if (comparablePath(written) === comparablePath(used)) return path;
	return (context.cwd && relativeToRoot(used, context.cwd)) || used;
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

	if (SHELL_TOOLS.has(name)) {
		const command = stringArg(args, "command", "cmd", "script") ?? "";
		return { ...classifyCommand(command, verifyCommands, context, shellDialect(name)), paths: path ? [path] : [] };
	}
	const used = path ? usedPath(path, context) : undefined;
	const paths = path ? [used ?? path] : [];
	if (isWriteTool(name)) {
		if (path && used === undefined)
			return { kind: "external", paths, reason: "writes to a path that cannot be read" };
		const reason = used === undefined ? undefined : riskyWritePath(used, context);
		return reason ? { kind: "external", paths, reason } : { kind: "write", paths };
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
