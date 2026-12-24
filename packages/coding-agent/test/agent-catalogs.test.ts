import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgentsCommand } from "../src/cli/agents-command.ts";
import {
	INSTALL_RECORD,
	type InstallRecord,
	installCatalog,
	installedCatalogSources,
	marketplaceSources,
} from "../src/extensions/subagents/catalogs.ts";
import { agentPrompt, loadAgentCatalog } from "../src/extensions/subagents/definitions.ts";
import { definitionSources } from "../src/extensions/subagents/index.ts";
import { findRouterData } from "../src/extensions/subagents/route.ts";

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const definition = (name: string, body: string) =>
	`---\nname: ${name}\ndescription: ${name} agent\ntools: Read, Grep, Glob, Bash\nmodel: sonnet\n---\n${body}\n`;

/** A catalog of two agents in the general-agents layout, with files an install leaves out. */
function createCatalog(root: string): void {
	write(
		join(root, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name: "mini",
			plugins: [
				{ name: "alpha", source: "./01_group/_agents/alpha" },
				{ name: "beta", source: "./02_group/_agents/beta" },
				{ name: "outside", source: "../outside" },
			],
		}),
	);
	const alpha = join(root, "01_group", "_agents", "alpha");
	write(join(alpha, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha", version: "1.0.0" }));
	write(join(alpha, ".claude-plugin", "icon.png"), "png");
	write(join(alpha, "agents", "alpha.md"), definition("alpha", "You are alpha."));
	write(join(alpha, ".github", "agents", "alpha.agent.md"), "copilot copy");
	write(join(alpha, "tests", "test_alpha.py"), "assert True");
	write(join(alpha, "scripts", "lookup.py"), "print('ok')");
	const beta = join(root, "02_group", "_agents", "beta");
	write(join(beta, "agents", "beta.md"), definition("beta", "Run <PKG>/scripts/route.py; agents live under <ROOT>."));
}

function git(args: string[], cwd: string): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitAll(root: string): string {
	git(["init", "--quiet"], root);
	git(["add", "."], root);
	git(["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "catalog"], root);
	return git(["rev-parse", "HEAD"], root);
}

describe("agent catalogs", () => {
	const directories: string[] = [];
	const temp = () => {
		const directory = mkdtempSync(join(tmpdir(), "relay-catalog-"));
		directories.push(directory);
		return directory;
	};
	afterEach(() => {
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
	});

	it("installs a local copy without tests, icons and Copilot copies, and fills the placeholders", () => {
		const source = temp();
		const agentDir = temp();
		createCatalog(source);

		const result = installCatalog({ agentDir, from: source });

		expect(result.catalog.agents.map((agent) => agent.name)).toEqual(["alpha", "beta"]);
		const alpha = join(result.directory, "01_group", "_agents", "alpha");
		expect(existsSync(join(alpha, "scripts", "lookup.py"))).toBe(true);
		expect(existsSync(join(alpha, "tests"))).toBe(false);
		expect(existsSync(join(alpha, ".github"))).toBe(false);
		expect(existsSync(join(alpha, ".claude-plugin", "icon.png"))).toBe(false);
		expect(existsSync(join(alpha, ".claude-plugin", "plugin.json"))).toBe(true);
		const record = JSON.parse(readFileSync(join(result.directory, INSTALL_RECORD), "utf8")) as InstallRecord;
		expect(record.commit).toBeUndefined();
		const beta = result.catalog.agents.find((agent) => agent.name === "beta");
		expect(beta && agentPrompt(beta)).toBe(
			`Run ${join(result.directory, "02_group", "_agents", "beta")}/scripts/route.py; agents live under ${result.directory}.`,
		);
		// The plugin whose source points outside the catalog is not loaded.
		expect(marketplaceSources(result.directory)).toHaveLength(2);
	});

	it("refuses a git checkout that is not at the pinned commit", () => {
		const source = temp();
		createCatalog(source);
		commitAll(source);

		expect(() =>
			installCatalog({
				agentDir: temp(),
				from: source,
				pin: { name: "mini", repository: source, commit: "0".repeat(40) },
			}),
		).toThrow(`but Relay installs mini at ${"0".repeat(40)}`);
	});

	it("fetches the pinned commit and replaces an earlier install", () => {
		const repository = temp();
		const agentDir = temp();
		createCatalog(repository);
		const commit = commitAll(repository);
		const pin = { name: "mini", repository, commit };

		const first = installCatalog({ agentDir, pin });
		writeFileSync(join(first.directory, "stale.txt"), "left over");
		const second = installCatalog({ agentDir, pin });

		expect(second.commit).toBe(commit);
		expect(existsSync(join(second.directory, "stale.txt"))).toBe(false);
		expect(existsSync(join(second.directory, ".git"))).toBe(false);
		expect(installedCatalogSources(agentDir).map((source) => source.packageRoot)).toEqual([
			join(agentDir, "agent-catalogs", "mini", "01_group", "_agents", "alpha"),
			join(agentDir, "agent-catalogs", "mini", "02_group", "_agents", "beta"),
		]);
	});

	it("lets a user definition replace a catalog definition of the same name", () => {
		const source = temp();
		const agentDir = temp();
		createCatalog(source);
		const installed = installCatalog({ agentDir, from: source });
		write(join(agentDir, "agents", "alpha.md"), definition("alpha", "Your own alpha."));

		const catalog = loadAgentCatalog([
			{ directory: join(agentDir, "agents") },
			...marketplaceSources(installed.directory),
		]);

		expect(catalog.agents.find((agent) => agent.name === "alpha")?.prompt).toBe("Your own alpha.");
	});

	it("installs and lists through relay agents", async () => {
		const source = temp();
		const agentDir = temp();
		createCatalog(source);
		const lines: string[] = [];
		const errors: string[] = [];
		const options = {
			agentDir,
			cwd: temp(),
			log: (line: string) => lines.push(line),
			error: (line: string) => errors.push(line),
		};

		// Help never installs.
		expect(await runAgentsCommand(["install", "--help"], options)).toBe(0);
		expect(lines[0]).toMatch(/^Usage:/);
		expect(await runAgentsCommand(["install", "--from"], options)).toBe(1);
		expect(errors).toEqual(["--from needs a path"]);
		// The command installs the catalog pinned in Relay, so the copy is named general-agents.
		expect(await runAgentsCommand(["install", "--from", source], options)).toBe(0);
		expect(lines.some((line) => line.startsWith("Installed 2 agents into "))).toBe(true);
	});

	describe("a broken catalog", () => {
		/** An agent home with the valid catalog `good`, and one more definition of the user's. */
		function agentHome(): string {
			const agentDir = temp();
			createCatalog(join(agentDir, "agent-catalogs", "good"));
			write(join(agentDir, "agents", "mine.md"), definition("mine", "Yours."));
			vi.stubEnv("RELAY_CODING_AGENT_DIR", agentDir);
			return agentDir;
		}

		async function run(args: string[], agentDir: string) {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAgentsCommand(args, {
				agentDir,
				cwd: agentDir,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		}

		const loaded = [
			"alpha (balanced; read, grep, find, bash)",
			"beta (balanced; read, grep, find, bash)",
			"mine (balanced; read, grep, find, bash)",
		];
		const shape = "`plugins` in marketplace.json must be a list of objects";

		it.each([
			["invalid JSON", "{ plugins", /^Expected property name/],
			["null", "null", shape],
			["a list", "[]", shape],
			["no plugins", "{}", shape],
			["plugins that is not a list", '{"plugins":"alpha"}', shape],
			["a null plugin", '{"plugins":[null]}', shape],
			["control characters", "\x1b]0;t\x07\nfake line", /^Unexpected token/],
		])("with %s is left out and listed, and cannot be installed", async (_case, content, reason) => {
			const agentDir = agentHome();
			// Its name sorts before the valid catalog's.
			const file = join(agentDir, "agent-catalogs", "bad", ".claude-plugin", "marketplace.json");
			write(file, content);

			const { code, lines } = await run(["list"], agentDir);
			expect(code).toBe(0);
			expect(lines.slice(0, 3)).toEqual(loaded);
			expect(lines).toHaveLength(4);
			const prefix = `not loaded: ${file}: `;
			expect(lines[3].slice(0, prefix.length)).toBe(prefix);
			expect(lines[3].slice(prefix.length)).toEqual(
				typeof reason === "string" ? reason : expect.stringMatching(reason),
			);

			const install = await run(["install", "--from", join(agentDir, "agent-catalogs", "bad")], agentDir);
			expect(install.code).toBe(1);
			expect(install.errors).toHaveLength(1);
			expect(install.errors[0].slice(0, `relay agents install: ${file}: `.length)).toBe(
				`relay agents install: ${file}: `,
			);
			for (const line of [...lines, ...install.errors]) expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
			expect(existsSync(join(agentDir, "agent-catalogs", "general-agents"))).toBe(false);
		});

		it("shows a definition it could not install on one line", async () => {
			const source = temp();
			createCatalog(source);
			write(
				join(source, "01_group", "_agents", "alpha", "agents", "bad.md"),
				'---\nname: bad\ndescription: d\ndisallowedTools: ["\\e]52;c;SGk=\\a\\nfake line"]\n---\n',
			);
			const { code, lines } = await run(["install", "--from", source], temp());
			expect(code).toBe(0);
			expect(lines.filter((line) => line.startsWith("not loaded: "))).toEqual([
				expect.stringMatching(/bad\.md: `disallowedTools`: tool ` fake line` is not available in Relay$/),
			]);
			expect(lines.join("")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		});

		it("shows the copy it installs from and the folder it installs into on one line each", async () => {
			const agentDir = join(temp(), "home\x7f\x9d2J");
			const missing = await run(["install", "--from", "copy\x1b]0;t\x07\x9d\nfake line"], agentDir);
			expect(missing.code).toBe(1);
			expect(missing.lines).toEqual(["Installing general-agents from copy fake line..."]);

			const source = temp();
			createCatalog(source);
			const { code, lines } = await run(["install", "--from", source], agentDir);
			expect(code).toBe(0);
			expect(lines[1]).toMatch(/^Installed 2 agents into .*home 2J.*general-agents\.$/);
			expect(lines.join("")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		});

		const agentsShape = "`agents` must be a list of objects with `name`, `description` and `domain`";
		const vocabularyShape = "`words` and `phrases` must be objects";

		it.each([
			["catalog.json", "{ agents", /^Expected property name/],
			["catalog.json", "null", agentsShape],
			["catalog.json", '{"agents":{}}', agentsShape],
			["catalog.json", '{"agents":[null]}', agentsShape],
			["catalog.json", '{"agents":[{"name":"a"}]}', agentsShape],
			["vocab_pt.json", "{ words", /^Expected property name/],
			["vocab_pt.json", "null", vocabularyShape],
			["vocab_pt.json", '{"words":null}', vocabularyShape],
			["vocab_pt.json", '{"phrases":["a"]}', vocabularyShape],
		])(
			"with a routing file %s that contains %s leaves its agents and the other catalog's routing",
			async (name, content, reason) => {
				const agentDir = agentHome();
				const bad = join(agentDir, "agent-catalogs", "bad");
				write(join(bad, ".claude-plugin", "marketplace.json"), '{"plugins":[{"source":"./orch"}]}');
				write(join(bad, "orch", "agents", "orch.md"), definition("orch", "You route."));
				const good = join(agentDir, "agent-catalogs", "good", "01_group", "_agents", "alpha");
				for (const root of [join(bad, "orch"), good]) {
					write(join(root, "scripts", "catalog.json"), '{"agents":[{"name":"a","description":"d","domain":"1"}]}');
					write(join(root, "scripts", "vocab_pt.json"), '{"words":{"ir":"go"}}');
				}
				const file = join(bad, "orch", "scripts", name);
				write(file, content);

				const { data } = findRouterData(installedCatalogSources(agentDir));
				expect(data).toMatchObject({ packageRoot: good, vocabulary: { words: [["ir", "go"]], phrases: [] } });
				const catalog = loadAgentCatalog(definitionSources({ cwd: agentDir, isProjectTrusted: () => false }));
				expect(catalog.agents.map((agent) => agent.name)).toEqual(["alpha", "beta", "mine", "orch"]);
				expect(catalog.rejected).toEqual([
					{ filePath: file, reason: typeof reason === "string" ? reason : expect.stringMatching(reason) },
				]);
				expect((await run(["list"], agentDir)).lines).toHaveLength(5);
			},
		);

		const packageRoot = join("01_group", "_agents", "alpha");

		it.each<[string, string, string, string | RegExp]>([
			[
				"a file in place of a package's agents folder",
				join(packageRoot, "agents"),
				"text",
				/^cannot be read: ENOTDIR/,
			],
			["invalid agents for routing", join(packageRoot, "scripts", "catalog.json"), "null", agentsShape],
			[
				"invalid words for routing",
				join(packageRoot, "scripts", "vocab_pt.json"),
				'{"words":null}',
				vocabularyShape,
			],
			["an invalid marketplace.json", join(".claude-plugin", "marketplace.json"), "null", shape],
		])("with %s is not installed, and the earlier install stays", async (_case, path, content, reason) => {
			const agentDir = temp();
			// The error must show the folder's name as it is.
			const source = join(temp(), "copy $& $1");
			createCatalog(source);
			write(join(source, packageRoot, "scripts", "catalog.json"), '{"agents":[]}');
			write(join(source, packageRoot, "scripts", "vocab_pt.json"), "{}");
			expect((await run(["install", "--from", source], agentDir)).code).toBe(0);
			const installed = join(agentDir, "agent-catalogs", "general-agents");
			const files = () =>
				readdirSync(installed, { recursive: true, withFileTypes: true })
					.filter((entry) => entry.isFile())
					.map((entry) => join(entry.parentPath, entry.name))
					.sort()
					.map((file) => [file, readFileSync(file, "utf8")]);
			const before = files();

			const file = join(source, path);
			rmSync(file, { recursive: true });
			write(file, content);
			const { code, errors } = await run(["install", "--from", source], agentDir);

			expect(code).toBe(1);
			expect(errors).toHaveLength(1);
			const prefix = `relay agents install: ${file}: `;
			expect(errors[0].slice(0, prefix.length)).toBe(prefix);
			expect(errors[0].slice(prefix.length)).toEqual(
				typeof reason === "string" ? reason : expect.stringMatching(reason),
			);
			expect(files()).toEqual(before);
			expect(readdirSync(join(agentDir, "agent-catalogs"))).toEqual(["general-agents"]);
		});
	});
});
