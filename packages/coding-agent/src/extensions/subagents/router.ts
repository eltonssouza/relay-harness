/**
 * Ranks a catalog's agents for a request: a port of general-agents' `scripts/route.py`, so an
 * orchestrator routes without Python. `route-agent.test.ts` compares it with the answers of the
 * script (`npm run harness:route-golden` records them).
 *
 * The strength of an agent is the overlap between the request's terms and the agent's name (weight
 * 3) and description (weight 1), where a rare term counts more (its IDF, inverse document
 * frequency); it decides whether a specialist exists. The score, which orders the agents, is the
 * strength times the square of the share of the request the agent covers. Clauses such as "Do not use
 * for React" carry no weight; a request term found only there raises an exclusion alert.
 *
 * The regular expressions below spell out what Python's `\s`, `\d` and `\b` match where JavaScript's
 * differ. The catalog and its alias tables come from an installed package: they are looked up in
 * maps only, and no expression is built from them.
 */

/** An agent of `catalog.json`, with the other fields the answer repeats. */
export interface RouteAgent extends Record<string, unknown> {
	name: string;
	description: string;
	domain: string;
}

/** The alias tables of `vocab_pt.json`, from Portuguese to the catalog's English, in file order. */
export interface RouteVocabulary {
	words: Array<[string, unknown]>;
	phrases: Array<[string, unknown]>;
}

/** Strength an agent needs to be listed. */
const MIN_SCORE = 3;
/** Strength the best agent needs to be a clear specialist. */
const STRONG_SCORE = 6;

const SPACE = String.raw`[\p{White_Space}\x1c-\x1f]`;
const SPACES = new RegExp(`${SPACE}+`, "u");
const OUTER_SPACES = new RegExp(`^${SPACE}+|(?<!${SPACE})${SPACE}+$`, "gu");
/** Between two clauses: after a period or semicolon, or around a dash before a capital letter. */
const CLAUSE_END = new RegExp(`(?<=[.;])${SPACE}+|(?<!${SPACE})${SPACE}+-${SPACE}+(?=[A-Z])`, "u");
const TERM = /\p{Nd}+(?:\.\p{Nd}+)*|[a-z0-9][a-z0-9+]*/gu;

const NOT_COVERED = new RegExp(
	String.raw`(?<![\p{L}\p{N}_])(?:do(?:es)? not (?:cover|use|replace|give|treat|handle|provide|include|support|apply|` +
		"know|test|substitute)|not (?:covered|a substitute|a manual|a technical)|no coverage|out of scope|outside |" +
		"belongs? to|(?:is|are) routed|other (?:agents|specialists|experts)|" +
		String.raw`redirects?(?![\p{L}\p{N}_])|exist only in|those topics are declared|everything else)`,
	"u",
);
const ROUTES = /(?<![\p{L}\p{N}_])routes? /u;

/** Variants with punctuation, replaced before the text is split into terms; longest first. */
const PUNCTUATED_VARIANTS = [
	["node.js", "node"],
	["next.js", "nextjs"],
	["vue.js", "vue"],
	["tf.js", "tensorflow"],
	["c#", "csharp"],
] as const;
/** Spelling variants of terms. A word alias can have a term with punctuation. */
const VARIANTS = new Map<string, string>([
	...PUNCTUATED_VARIANTS,
	["k8s", "kubernetes"],
	["js", "javascript"],
	["py", "python"],
	["pg", "postgresql"],
	["postgres", "postgresql"],
	["ts", "typescript"],
	["golang", "go"],
	["nodejs", "node"],
	["tfjs", "tensorflow"],
	["llms", "llm"],
]);

const STOP_WORDS = new Set(
	normalize(`
a o as os um uma uns umas de da do das dos em no na nos nas por para pra com sem sobre entre
e ou que qual quais quando como onde porque por que se sua seu suas seus meu minha meus minhas
este esta isto esse essa isso aquele aquela ao aos à às é ser são foi está estão tem ter há
mais menos muito pouco já não sim também só ainda até cada todo toda todos todas outro outra
use usar uso usa faz fazer quero preciso ajuda ajude me eu nós você vocês ele ela eles elas
expert especialista agent agents base baseada baseado livro livros fonte fontes pdf págs pags
the of and or to in for on with is are be what how why when which this that from by an it as
ex exemplo exemplos gatilho gatilhos sigla edição ed cita página paginas marca datado
código codigo revise revisar revisa revisão explica explicar
do does not our your my we you i can should would could will using used uses
specialist specialists book books source sources trigger triggers example examples eg based grounded
page pages cites cite cited covers cover covered also any each such these those their its into than then
about between over under per via
`)
		.trim()
		.split(/\s+/),
);

/** Whether a mark combines with the character before it (its canonical combining class is not 0). */
function combines(mark: string): boolean {
	// Normalization sorts such marks by class. U+0345 has the highest class and U+0334 the lowest, so
	// a mark that stays in place next to both has none.
	return `\u0345${mark}`.normalize("NFD") !== `\u0345${mark}` || `${mark}\u0334`.normalize("NFD") !== `${mark}\u0334`;
}

/** Lower case, variants with punctuation spelled out, compatibility forms unified, accents removed. */
function normalize(text: string): string {
	let normalized = text.toLowerCase();
	for (const [variant, term] of PUNCTUATED_VARIANTS) normalized = normalized.replaceAll(variant, ` ${term} `);
	// In short runs, because sorting a long run of marks takes quadratic time.
	return normalized.replace(/[^\0-\x7f]{1,64}/gu, (run) =>
		run.normalize("NFKD").replace(/\p{M}/gu, (mark) => (combines(mark) ? "" : mark)),
	);
}

/** Replaces `key` where no term character touches it, while the result stays within `maxLength`. */
function replacePhrase(text: string, key: string, replacement: string, maxLength: number): string {
	const inTerm = (index: number) => /[a-z0-9]/.test(text.charAt(index));
	let result = "";
	let rest = 0;
	for (let at = text.indexOf(key); at !== -1; ) {
		const end = at + key.length;
		if (inTerm(at - 1) || inTerm(end)) {
			at = text.indexOf(key, at + 1);
			continue;
		}
		if (result.length + (text.length - rest) + replacement.length > maxLength) break;
		result += text.slice(rest, at) + replacement;
		rest = end;
		at = text.indexOf(key, end);
	}
	return result + text.slice(rest);
}

/** Reads a request's terms; an alias that is not text is skipped. */
class Vocabulary {
	readonly words = new Map<string, string[]>();
	/** Longest phrase first, in file order among phrases of the same length. */
	private readonly phrases: Array<[string, string]>;

	constructor({ words, phrases }: RouteVocabulary) {
		for (const [word, terms] of words) {
			if (typeof terms === "string") this.words.set(normalize(word), terms.split(SPACES).filter(Boolean));
		}
		this.phrases = phrases
			.flatMap(([phrase, terms]): Array<[string, string]> => {
				const key = normalize(phrase);
				return typeof terms === "string" && key !== "" ? [[key, ` ${terms} `]] : [];
			})
			.sort(([a], [b]) => b.length - a.length);
	}

	/** Phrases replaced in a normalized request. One may introduce another, so the growth is limited. */
	expand(request: string): string {
		const maxLength = 10 * request.length + 10_000;
		return this.phrases.reduce((text, [key, terms]) => replacePhrase(text, key, terms, maxLength), request);
	}
}

/** Most parts of a version number that become terms. */
const MAX_VERSION_PARTS = 16;

/** The distinct terms of a text, in order. `vocabulary` maps a request's Portuguese words. */
function readTerms(text: string, vocabulary?: Vocabulary): Set<string> {
	const normalized = normalize(text);
	const found = new Set((vocabulary?.expand(normalized) ?? normalized).match(TERM));
	const terms = new Set<string>();
	for (const term of found) {
		if (!/^[a-z]/.test(term)) {
			// "2.7.18" is "2", "2.7" and "2.7.18", so that "Spring Boot 3" finds "3.2.x".
			const parts = term.split(".", MAX_VERSION_PARTS);
			for (let count = 1; count <= parts.length; count++) terms.add(parts.slice(0, count).join("."));
			continue;
		}
		for (const word of vocabulary?.words.get(term) ?? [term]) {
			const known = VARIANTS.get(word) ?? word;
			if (!STOP_WORDS.has(known) && (known.length > 1 || known === "r")) terms.add(known);
		}
	}
	return terms;
}

/** Whether a clause says what the agent does not cover. */
function isExclusion(clause: string): boolean {
	const text = normalize(clause);
	if (NOT_COVERED.test(text)) return true;
	// "Routes X to another agent", within one sentence.
	return text.split(/[.;]/).some((sentence) => {
		const routes = ROUTES.exec(sentence);
		return routes !== null && sentence.includes(" to ", routes.index + routes[0].length);
	});
}

/** An agent's terms with their weights, and the clauses that say what it does not cover. */
function readAgent({ name, description }: RouteAgent): { weights: Map<string, number>; excluded: string } {
	const clauses = description.split(CLAUSE_END).map((text) => ({ text, excluded: isExclusion(text) }));
	const join = (excluded: boolean) =>
		clauses
			.filter((clause) => clause.excluded === excluded)
			.map((clause) => clause.text)
			.join(" ");
	const weights = new Map<string, number>();
	for (const term of readTerms(join(false))) weights.set(term, 1);
	for (const term of readTerms(name.replaceAll("-", " "))) weights.set(term, 3);
	return { weights, excluded: join(true) };
}

/** A term of an agent, with its position among the agent's terms. */
interface TermUse {
	agent: number;
	term: string;
	weight: number;
	position: number;
}

/** The agents that use each term of a catalog, so that a request's term reads only its own matches. */
class TermIndex {
	private readonly agentCount: number;
	private readonly uses = new Map<string, TermUse[]>();
	/** The terms that extend a prefix by 1 to 4 characters. */
	private readonly extensions = new Map<string, string[]>();

	constructor(agents: ReadonlyArray<{ weights: ReadonlyMap<string, number> }>) {
		this.agentCount = agents.length;
		const append = <T>(lists: Map<string, T[]>, key: string, item: T) => {
			const list = lists.get(key);
			if (list) list.push(item);
			else lists.set(key, [item]);
		};
		agents.forEach(({ weights }, agent) => {
			let position = 0;
			for (const [term, weight] of weights) append(this.uses, term, { agent, term, weight, position: position++ });
		});
		for (const term of this.uses.keys()) {
			for (let length = Math.max(5, term.length - 4); length < term.length; length++) {
				append(this.extensions, term.slice(0, length), term);
			}
		}
	}

	/** The inverse document frequency of a term: high for a term few agents use. */
	idf(term: string): number {
		return Math.log(1 + this.agentCount / (this.uses.get(term)?.length ?? 1));
	}

	/** The term each agent uses for a request's term: itself, its plural or singular, or a close prefix. */
	find(term: string): Iterable<TermUse> {
		const length = /^\p{N}/u.test(term) ? 0 : term.length;
		const spellings = [term];
		if (length >= 4) {
			for (const suffix of ["s", "es"]) {
				spellings.push(term + suffix);
				if (term.endsWith(suffix)) spellings.push(term.slice(0, -suffix.length));
			}
		}
		const found = new Map<number, TermUse>();
		for (const use of spellings.flatMap((spelling) => this.uses.get(spelling) ?? [])) {
			if (!found.has(use.agent)) found.set(use.agent, use);
		}
		if (length < 5) return found.values();

		// Close variations such as "postgres" and "postgresql", never "java" and "javascript": the first
		// one among the agent's terms.
		const close = [...(this.extensions.get(term) ?? [])];
		for (let end = Math.max(5, length - 4); end < length; end++) close.push(term.slice(0, end));
		const closest = new Map<number, TermUse>();
		for (const use of close.flatMap((spelling) => this.uses.get(spelling) ?? [])) {
			const other = closest.get(use.agent);
			if (!found.has(use.agent) && (!other || use.position < other.position)) closest.set(use.agent, use);
		}
		return [...found.values(), ...closest.values()];
	}
}

/** One ranked agent. */
export interface RouteCandidate {
	agent: RouteAgent;
	score: number;
	strength: number;
	/** The request's terms the agent matches, and its name when the request has it. */
	terms: string[];
	/** The request's terms found only in what the agent says it does not cover. */
	exclusionAlert: string[];
}

export interface RouteResult {
	/** The request without the spaces around it. */
	query: string;
	clearSpecialist: boolean;
	candidates: RouteCandidate[];
}

/** The `top` agents that match a request, best first; `domain` keeps those whose domain starts with it. */
export function rankAgents(
	agents: readonly RouteAgent[],
	vocabulary: RouteVocabulary,
	request: string,
	top: number,
	domain = "",
): RouteResult {
	const query = request.replace(OUTER_SPACES, "");
	const read = agents.map(readAgent);
	const index = new TermIndex(read);
	const terms = new Map([...readTerms(query, new Vocabulary(vocabulary))].map((term) => [term, index.idf(term)]));
	const sum = (weights: Iterable<number>) => [...weights].reduce((total, weight) => total + weight, 0);
	const total = sum(terms.values());

	const matches = agents.map(() => ({ strength: 0, terms: [] as string[] }));
	for (const term of terms.keys()) {
		for (const use of index.find(term)) {
			matches[use.agent].strength += use.weight * index.idf(use.term);
			matches[use.agent].terms.push(term);
		}
	}
	const normalized = normalize(query);
	// Python's `round(value, 2)`: `toFixed` rounds the exact binary value too.
	const round = (value: number) => Number(value.toFixed(2));
	const candidates = agents
		.map((agent, position) => {
			const match = matches[position];
			if (agent.name !== "" && normalized.includes(agent.name)) {
				match.strength += 20;
				match.terms.push(agent.name);
			}
			const covered = total === 0 ? 1 : sum(match.terms.map((term) => terms.get(term) ?? 0)) / total;
			return {
				agent,
				position,
				score: round(match.strength * covered ** 2),
				strength: round(match.strength),
				terms: match.terms,
			};
		})
		.filter(({ agent, strength }) => strength >= MIN_SCORE && agent.domain.startsWith(domain))
		.sort(
			(a, b) =>
				b.score - a.score ||
				b.strength - a.strength ||
				(a.agent.name < b.agent.name ? -1 : a.agent.name > b.agent.name ? 1 : 0),
		)
		.slice(0, Math.max(1, top))
		.map(({ position, ...candidate }) => {
			const { weights, excluded } = read[position];
			const excludedTerms = readTerms(excluded);
			const exclusionAlert = [...terms.keys()].filter((term) => excludedTerms.has(term) && !weights.has(term));
			return { ...candidate, exclusionAlert };
		});
	return { query, clearSpecialist: (candidates[0]?.strength ?? 0) >= STRONG_SCORE, candidates };
}
