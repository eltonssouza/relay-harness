import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findRouterData, type RouterData, routeRequest } from "../src/extensions/subagents/route.ts";
import type { RouteVocabulary } from "../src/extensions/subagents/router.ts";

interface Answer {
	query: string;
	clear_specialist: boolean;
	candidates: Array<{ name: string; score: number; strength: number; terms: string[]; exclusion_alert: string[] }>;
}

/** general-agents' routing catalog and what its `route.py` answered (`npm run harness:route-golden`). */
const golden = JSON.parse(
	readFileSync(fileURLToPath(new URL("./harness-bench/route.json", import.meta.url)), "utf8"),
) as Pick<RouterData, "agents" | "vocabulary"> & {
	cases: Array<{ query: string; top: number; domain?: string; expected: Answer }>;
};
const goldenData: RouterData = { packageRoot: "", ...golden };

const NO_ALIASES: RouteVocabulary = { words: [], phrases: [] };

/** The answer for a catalog of agents given as name and description. */
function route(agents: Array<[string, string]>, request: string, vocabulary = NO_ALIASES, top = 5): Answer {
	const entries = agents.map(([name, description]) => ({ name, description, domain: "01" }));
	return routeRequest({ packageRoot: "", agents: entries, vocabulary }, request, top) as Answer;
}

const names = (answer: Answer) => answer.candidates.map((candidate) => candidate.name);

describe("routeRequest", () => {
	it("answers every general-agents case as route.py does", () => {
		const byName = new Map(golden.agents.map((agent): [string, Record<string, unknown>] => [agent.name, agent]));
		expect(golden.cases).toHaveLength(180);
		for (const { query, top, domain, expected } of golden.cases) {
			// route.py --json copies these fields of the catalog entry into each candidate.
			const candidates = expected.candidates.map((candidate) => {
				const agent = byName.get(candidate.name);
				const { domain, kind, path, can_edit } = agent ?? {};
				return { ...candidate, domain, kind, model: agent?.model ?? {}, path, can_edit };
			});
			expect(routeRequest(goldenData, query, top, domain), query).toEqual({ ...expected, candidates });
		}
	});

	it("has cases for exclusion alerts and for requests no agent covers", () => {
		const alerts = golden.cases.filter(({ expected }) =>
			expected.candidates.some((candidate) => candidate.exclusion_alert.length > 0),
		);
		expect(alerts.length).toBeGreaterThanOrEqual(10);
		expect(golden.cases.filter(({ expected }) => !expected.clear_specialist).length).toBeGreaterThanOrEqual(6);
	});

	it("lists five candidates by default, and at least one", () => {
		const { query } = golden.cases[0];
		expect((routeRequest(goldenData, query) as Answer).candidates).toHaveLength(5);
		expect((routeRequest(goldenData, query, 0) as Answer).candidates).toHaveLength(1);
	});

	it("repeats the catalog's fields as they are, and marks the ones it does not have", () => {
		const agent = { name: "a-expert", description: "Parsers.", domain: "01" };
		const data = (extra: object) => ({ packageRoot: "", agents: [{ ...agent, ...extra }], vocabulary: NO_ALIASES });
		const [candidate] = (routeRequest(data({}), "a-expert") as Answer).candidates;
		expect(candidate).toMatchObject({ domain: "01", kind: null, model: {}, path: null, can_edit: null });
		const wrong = { kind: 1, model: null, path: ["x"], can_edit: "no" };
		expect((routeRequest(data(wrong), "a-expert") as Answer).candidates[0]).toMatchObject(wrong);
	});

	describe("a catalog that is not what route.py expects", () => {
		it("skips aliases that are not text", () => {
			const vocabulary = {
				words: [null, 1, true, ["parser"], { a: "parser" }].map((value): [string, unknown] => ["ir", value]),
				phrases: [null, 1, ["parser"]].map((value): [string, unknown] => ["base de dados", value]),
			};
			const agents: Array<[string, string]> = [["parser-tool", "Parsers."], ...others(8)];
			expect(names(route(agents, "ir base de dados", vocabulary))).toEqual([]);
			vocabulary.words.push(["ir", "parser"]);
			expect(names(route(agents, "ir", vocabulary))).toEqual(["parser-tool"]);
		});

		it("reads a word alias that is a term with punctuation", () => {
			const terms = {
				"c#": "csharp",
				"node.js": "node",
				"next.js": "nextjs",
				"vue.js": "vue",
				"tf.js": "tensorflow",
			};
			for (const [alias, term] of Object.entries(terms)) {
				const vocabulary: RouteVocabulary = { words: [["linguagem", `xyz ${alias}`]], phrases: [] };
				const [candidate] = route([[`${term}-tool`, "Tools."], ...others(8)], "linguagem", vocabulary).candidates;
				expect(candidate, alias).toMatchObject({ name: `${term}-tool`, terms: [term] });
			}
		});

		it("takes the names of object members as plain words", () => {
			const members = ["__proto__", "constructor", "toString", "hasOwnProperty"];
			const prototype = Object.getOwnPropertyNames(Object.prototype);
			const file = JSON.parse(
				'{"words":{"__proto__":"parser","constructor":"parser"},"phrases":{"__proto__":"parser","to string":"parser"}}',
			) as { words: object; phrases: object };
			const vocabulary = { words: Object.entries(file.words), phrases: Object.entries(file.phrases) };
			const agents: Array<[string, string]> = [["parser-tool", "Parsers."], ...others(8)];

			// Without an alias they match nothing.
			expect(names(route(agents, members.join(" ")))).toEqual([]);
			expect(names(route(agents, "constructor", vocabulary))).toEqual(["parser-tool"]);
			expect(names(route(agents, "a __proto__ b", vocabulary))).toEqual(["parser-tool"]);
			// As the name of an agent or in its description they match themselves only.
			const named = [...members.map((name): [string, string] => [name.toLowerCase(), `${name}.`]), ...agents];
			for (const name of members) expect(names(route(named, name))[0]).toBe(name.toLowerCase());
			expect(names(route(named, "valueof"))).toEqual([]);

			expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(prototype);
			expect(({} as Record<string, unknown>).parser).toBeUndefined();
		});

		it("reads the characters of an alias literally", () => {
			const agents: Array<[string, string]> = [["parser-tool", "Parsers."], ...others(8)];
			const vocabulary = (phrase: string, value = "parser") => ({
				words: [],
				phrases: [[phrase, value]] as Array<[string, string]>,
			});
			for (const phrase of [".*", "(a|b)+", "x.y", "[a-z]", "\\w", "a{2}", "("]) {
				expect(names(route(agents, `use ${phrase} now`, vocabulary(phrase)))).toEqual(["parser-tool"]);
				expect(names(route(agents, "use xzy aa b now", vocabulary(phrase)))).toEqual([]);
			}
			// `$&` in a value is not the matched text.
			expect(names(route(agents, "x y", vocabulary("x y", "$& $1 parser")))).toEqual(["parser-tool"]);
			expect(names(route([["y-tool", "Y."], ...others(8)], "xx yy", vocabulary("xx yy", "$&")))).toEqual([]);
		});

		it("does not match an empty name or an empty phrase", () => {
			const vocabulary = { words: [], phrases: [["", "parser"]] as Array<[string, string]> };
			const agents: Array<[string, string]> = [["", "Lexers."], ["parser-tool", "Parsers."], ...others(8)];
			expect(names(route(agents, "a b c", vocabulary))).toEqual([]);
		});

		it("reports a file whose agents have a field of the wrong type", () => {
			const root = mkdtempSync(join(tmpdir(), "relay-route-"));
			try {
				mkdirSync(join(root, "scripts"));
				writeFileSync(join(root, "scripts", "vocab_pt.json"), "{}");
				for (const field of ["name", "description", "domain"]) {
					const agent = { name: "a", description: "d", domain: "01", [field]: 1 };
					writeFileSync(join(root, "scripts", "catalog.json"), JSON.stringify({ agents: [agent] }));
					const { data, unreadable } = findRouterData([{ directory: root, packageRoot: root }]);
					expect(data).toBeUndefined();
					expect(unreadable).toHaveLength(1);
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	});

	describe("work in proportion to the request and the catalog", () => {
		const many = (count: number, item: (index: number) => string) => Array.from({ length: count }, (_, i) => item(i));

		it.each<[string, () => void]>([
			["a request of many terms", () => routeRequest(goldenData, many(100_000, (i) => `w${i}`).join(" "))],
			["a request with a long version number", () => routeRequest(goldenData, "1.".repeat(400_000))],
			["a request with a long run of spaces", () => routeRequest(goldenData, `a${" ".repeat(800_000)}b`)],
			["a request with long runs of accents", () => routeRequest(goldenData, "\u0301\u0334".repeat(200_000))],
			["a description of one clause", () => route([["a", "route x ".repeat(100_000)]], "a")],
			["a description of spaces", () => route([["a", `a${" ".repeat(800_000)}b`]], "a")],
			[
				"phrases that contain one another",
				() => {
					const phrases = Array.from({ length: 60 }, (_, i): [string, string] => [
						`k${i + 10}`,
						`k${i + 11} k${i + 11}`,
					]);
					routeRequest({ ...goldenData, vocabulary: { words: [], phrases } }, "k10");
				},
			],
			[
				"a long alias of a repeated word",
				() => {
					const aliases: Array<[string, string]> = [["a", "x y z ".repeat(50_000)]];
					routeRequest({ ...goldenData, vocabulary: { words: aliases, phrases: aliases } }, "a ".repeat(100_000));
				},
			],
		])("%s", (_case, run) => {
			const start = performance.now();
			run();
			// Each takes less than 1 s.
			expect(performance.now() - start).toBeLessThan(10_000);
		});
	});
});

/** Agents about something else, which make the terms of the others rare. */
function others(count: number): Array<[string, string]> {
	return Array.from({ length: count }, (_, index) => [`other${index}`, "Gardening."]);
}
