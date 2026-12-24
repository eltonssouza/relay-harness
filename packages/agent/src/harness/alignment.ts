/**
 * Pillar 1: alignment with the developer.
 *
 * Problem: in 20,574 real sessions the most frequent failure was violating an explicit developer
 * constraint (38%), and the agent self-corrected without pushback in only 3% of resolved cases
 * (Tang et al., 2026). Constraints live as prose in an earlier message, so they fade as context
 * grows or is compacted; questions get treated as permission to edit; CLI agents run destructive
 * or external operations without asking.
 *
 * Solution, independent of the model:
 * - `ConstraintLedger` keeps developer constraints as state, outside the transcript, and the
 *   harness restates them next to the latest message on every request.
 * - `AuthorizationGate` blocks destructive and external effects until the developer authorizes
 *   them: by naming the operation in their request, by answering "yes" after the agent asks, or
 *   through an interactive `authorize` callback.
 * - The scope guard stops the first mutation in a turn where the developer only asked a question.
 */

import type { BeforeToolCallResult } from "../types.ts";
import {
	type ClassifyContext,
	commandLines,
	deletionTargets,
	isWriteTool,
	normalizePath,
	outsideWrites,
	type RiskyOperation,
	relativeToRoot,
	requiresAuthorization,
	riskyEffects,
	riskyWritePath,
	type ToolEffect,
} from "./effects.ts";
import { type ShellDialect, shellDialect } from "./shell.ts";
import { clip, developerProse, phrasePattern, wordsPattern } from "./text.ts";

// ============================================================================
// Constraint ledger
// ============================================================================

export interface DeveloperConstraint {
	id: string;
	text: string;
	/** `message` when extracted from a developer message, `api` when added programmatically. */
	source: "message" | "api";
	timestamp: number;
}

/**
 * Sentences that begin with a standing directive. "Always", "only", "sempre", "apenas" and
 * "somente" also open descriptions ("Only the Windows job fails", "Always seems to break"), so they
 * state a rule only before an action verb, which {@link DIRECTIVE_INNER} recognizes.
 */
const DIRECTIVE_START = new RegExp(
	`^(?:please\\s+|por favor,?\\s+)?${
		wordsPattern(["never", "avoid", "keep", "prefer", "stick to", "nunca", "jamais", "evite", "mantenha", "prefira"])
			.source
	}`,
	"iu",
);

/** "Keep" that asks the agent to go on, not to preserve something. */
const KEEP_GOING = /^(?:please\s+)?keep\s+(?:going|on|it up|at it|trying|working|up)(?![\p{L}])/iu;

/** Words after "não" that make a statement ("não consegui rodar"), not a rule ("não deve rodar"). */
const STATEMENT_WORDS = [
	"consegui",
	"consigo",
	"conseguimos",
	"conseguiu",
	"pude",
	"posso",
	"sei",
	"vou",
	"vai",
	"estou",
	"está",
	"esta",
	"estava",
	"era",
	"foi",
	"tenho",
	"tem",
	"deu",
	"dá",
	"sabe",
];

const CONSTRAINED_VERBS = [
	"use",
	"change",
	"modify",
	"touch",
	"edit",
	"commit",
	"push",
	"run",
	"add",
	"remove",
	"delete",
	"create",
	"install",
	"rename",
	"refactor",
	"call",
	"write",
	"break",
	"import",
	"update",
	"upgrade",
	"downgrade",
	"mock",
	"skip",
	"disable",
	"usar?",
	"altere",
	"alterar",
	"mude",
	"mudar",
	"mexa",
	"mexer",
	"toque",
	"tocar",
	"edite",
	"editar",
	"commite",
	"commitar",
	"faça",
	"fazer",
	"rode",
	"rodar",
	"execute",
	"executar",
	"adicione",
	"adicionar",
	"remova",
	"remover",
	"apague",
	"apagar",
	"deletar",
	"crie",
	"criar",
	"instale",
	"instalar",
	"renomeie",
	"renomear",
	"refatore",
	"refatorar",
	"chame",
	"chamar",
	"escreva",
	"escrever",
	"quebre",
	"quebrar",
	"importe",
	"importar",
	"atualize",
	"atualizar",
	"pule",
	"pular",
	"desative",
	"desativar",
];

/** A negated or restricting modal followed by an action verb anywhere in the sentence. */
const DIRECTIVE_INNER = phrasePattern(
	[
		"do not",
		"don't",
		"dont",
		"never",
		"must not",
		"mustn't",
		"should not",
		"shouldn't",
		"only",
		"always",
		"não",
		"nao",
		"nunca",
		"jamais",
		"sempre",
		"apenas",
		"somente",
		"só",
	],
	CONSTRAINED_VERBS,
	STATEMENT_WORDS,
);

/** "use X instead of Y". */
const DIRECTIVE_PREFERENCE =
	/\buse\s+.{1,60}\s+(?:instead of|rather than|em vez de|ao invés de|no lugar de)(?![\p{L}])/iu;

/**
 * Extract standing constraints from developer prose. Deterministic and conservative: a missed
 * constraint degrades to today's behavior, while a false one adds a stray reminder line.
 */
export function extractConstraints(text: string): string[] {
	const sentences = developerProse(text)
		.split(/\n+|(?<=[.!;])\s+/)
		.map((sentence) => sentence.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim())
		.filter((sentence) => sentence.length >= 8 && sentence.length <= 240 && !sentence.endsWith("?"));
	return sentences.filter(
		(sentence) =>
			(DIRECTIVE_START.test(sentence) && !KEEP_GOING.test(sentence)) ||
			DIRECTIVE_INNER.test(sentence) ||
			DIRECTIVE_PREFERENCE.test(sentence),
	);
}

export interface ConstraintLedgerOptions {
	/** Most constraints kept; the oldest are dropped first. Default: 12. */
	maxConstraints?: number;
}

/** Developer constraints kept as state, independent of the transcript and of compaction. */
export class ConstraintLedger {
	private constraints: DeveloperConstraint[] = [];
	private nextId = 1;
	private readonly maxConstraints: number;
	/** Called after every change with the current list. */
	onChange?: (constraints: readonly DeveloperConstraint[]) => void;

	constructor(options: ConstraintLedgerOptions = {}) {
		this.maxConstraints = options.maxConstraints ?? 12;
	}

	/** Extract and record the constraints stated in a developer message. Returns the new ones. */
	observeDeveloperText(text: string, timestamp = Date.now()): DeveloperConstraint[] {
		const added = extractConstraints(text).flatMap((sentence) => {
			const constraint = this.insert(sentence, "message", timestamp);
			return constraint ? [constraint] : [];
		});
		if (added.length > 0) this.onChange?.(this.constraints);
		return added;
	}

	/** Record a constraint directly, e.g. from configuration or a slash command. */
	add(text: string, timestamp = Date.now()): DeveloperConstraint | undefined {
		const constraint = this.insert(text, "api", timestamp);
		if (constraint) this.onChange?.(this.constraints);
		return constraint;
	}

	remove(id: string): boolean {
		const before = this.constraints.length;
		this.constraints = this.constraints.filter((constraint) => constraint.id !== id);
		if (this.constraints.length === before) return false;
		this.onChange?.(this.constraints);
		return true;
	}

	clear(): void {
		if (this.constraints.length === 0) return;
		this.constraints = [];
		this.onChange?.(this.constraints);
	}

	/** Replace the ledger with persisted constraints, without notifying `onChange`. */
	restore(constraints: readonly DeveloperConstraint[]): void {
		this.constraints = constraints.slice(-this.maxConstraints).map((constraint) => ({ ...constraint }));
		const ids = this.constraints.map((constraint) => Number.parseInt(constraint.id.replace(/^c/, ""), 10));
		this.nextId = Math.max(0, ...ids.filter(Number.isFinite)) + 1;
	}

	list(): readonly DeveloperConstraint[] {
		return this.constraints;
	}

	private insert(
		text: string,
		source: DeveloperConstraint["source"],
		timestamp: number,
	): DeveloperConstraint | undefined {
		const normalized = clip(text, 240);
		const key = normalized.toLowerCase();
		if (!normalized || this.constraints.some((constraint) => constraint.text.toLowerCase() === key)) return undefined;
		const constraint: DeveloperConstraint = { id: `c${this.nextId++}`, text: normalized, source, timestamp };
		this.constraints.push(constraint);
		if (this.constraints.length > this.maxConstraints) this.constraints.shift();
		return constraint;
	}
}

// ============================================================================
// Intent: questions versus requests
// ============================================================================

/**
 * Openings of explanatory questions. Auxiliaries ("do", "is") are left out: "Do the migration"
 * is an imperative; a question with an auxiliary still ends with "?".
 */
const INTERROGATIVE_START = new RegExp(
	`^${
		wordsPattern([
			"why",
			"how",
			"what",
			"where",
			"which",
			"who",
			"when",
			"could you explain",
			"can you explain",
			"explain",
			"por que",
			"porque",
			"por quê",
			"como",
			"qual",
			"quais",
			"onde",
			"quando",
			"quem",
			"o que",
			"existe",
			"será",
			"sera",
			"explique",
			"me explique",
		]).source
	}`,
	"iu",
);

const ACTION_WORDS = [
	"fix",
	"implement",
	"add",
	"change",
	"update",
	"refactor",
	"create",
	"write",
	"remove",
	"delete",
	"rename",
	"make",
	"build",
	"run",
	"apply",
	"edit",
	"move",
	"replace",
	"upgrade",
	"install",
	"migrate",
	"commit",
	"push",
	"corrija",
	"conserte",
	"corrigir",
	"implemente",
	"implementar",
	"adicione",
	"adicionar",
	"altere",
	"alterar",
	"mude",
	"mudar",
	"atualize",
	"atualizar",
	"refatore",
	"refatorar",
	"crie",
	"criar",
	"escreva",
	"escrever",
	"remova",
	"remover",
	"apague",
	"apagar",
	"renomeie",
	"renomear",
	"faça",
	"fazer",
	"aplique",
	"aplicar",
	"rode",
	"rodar",
	"execute",
	"executar",
	"edite",
	"editar",
	"mova",
	"mover",
	"substitua",
	"substituir",
	"instale",
	"instalar",
	"migre",
	"migrar",
	"commite",
	"commitar",
	"melhore",
	"melhorar",
	"improve",
];

const ACTION_REQUEST = wordsPattern(ACTION_WORDS);

/** A sentence that begins with an action verb, optionally softened: "Make it faster", "Please fix it". */
const IMPERATIVE_SENTENCE = new RegExp(
	`^\\s*(?:please\\s+|por favor,?\\s+|also\\s+|then\\s+|e\\s+|depois\\s+)?(?:${ACTION_WORDS.join("|")})(?![\\p{L}\\p{N}_])`,
	"iu",
);

/**
 * Words only English and Portuguese messages use (shared Romance words such as "de" or "que" are
 * left out). Intent is judged only for those languages; any other message fails open, so a Spanish
 * "¿Puedes arreglar esto?" is never mistaken for a question that blocks the first edit.
 */
const KNOWN_LANGUAGE = wordsPattern([
	"the",
	"is",
	"are",
	"this",
	"that",
	"it",
	"why",
	"how",
	"what",
	"does",
	"you",
	"can",
	"please",
	"não",
	"nao",
	"você",
	"voce",
	"isso",
	"esse",
	"essa",
	"uma",
	"também",
	"são",
	"pelo",
	"pela",
	"por que",
	"porque",
	"por quê",
	"como",
	"onde",
	"quando",
	"quem",
	"teste",
	"testes",
	"código",
	"função",
	"qual",
	"quais",
]);

/** Explicit request markers that turn a question into a request: "can you fix", "pode corrigir". */
const REQUEST_MARKER = wordsPattern([
	"can you",
	"could you",
	"would you",
	"please",
	"let's",
	"lets",
	"pode",
	"poderia",
	"consegue",
	"por favor",
	"vamos",
]);

/**
 * Whether a developer message asks only a question, without requesting a change.
 *
 * "Why does the build fail?" is a question even though "build" is an action verb: an
 * explanatory opening counts as a request only with an explicit marker ("Why does it fail?
 * Please fix it.") or a later sentence that starts with an action verb ("Why is this slow? Make it
 * faster."). Other questions are requests when they contain an action verb ("Can you fix the
 * test?"). Messages in other languages are never question-only.
 */
export function isQuestionOnly(text: string): boolean {
	const prose = developerProse(text);
	if (!prose || !KNOWN_LANGUAGE.test(prose)) return false;
	// "Why is this slow? Make it faster." asks, then requests: a later sentence led by an action verb decides.
	const sentences = prose.split(/(?<=[.!?])\s+|\n+/).filter((sentence) => sentence.trim().length > 0);
	if (sentences.slice(1).some((sentence) => IMPERATIVE_SENTENCE.test(sentence))) return false;
	const explanatory = INTERROGATIVE_START.test(prose);
	if (!explanatory && !prose.endsWith("?")) return false;
	if (explanatory && !REQUEST_MARKER.test(prose)) return true;
	return !ACTION_REQUEST.test(prose);
}

/** Whether a developer message requests a change. */
export function requestsAction(text: string): boolean {
	return ACTION_REQUEST.test(developerProse(text));
}

// ============================================================================
// Pair programming: corrections
// ============================================================================

/**
 * Collaboration rules for the system prompt. The developer brings the what and the why; the
 * agent brings the how. The how without the what produces correct code for the wrong problem.
 */
export const PAIR_PROGRAMMING_GUIDELINES: readonly string[] = [
	"The developer owns the what and the why; you own the how. If the goal or the reason behind a request is unclear, ask before building",
	"Prefer the simplest design that meets the stated requirements; propose a more complex one only by naming the requirement that needs it",
	"Treat context the developer gives about their environment, services, or domain as authoritative over your assumptions, even when it contradicts common practice",
];

/**
 * Openings of a message that pushes back on the agent's approach. Words that also open ordinary
 * sentences ("Não sei", "Para o módulo X", "No changes needed") count only when followed by
 * punctuation: "Não, ...", "Para!", "No.".
 */
const CORRECTION_START = new RegExp(
	[
		String.raw`^(?:no|nope|não|nao|para|pare|espera|wait|stop|hold on)\s*[,.!;:—]`,
		String.raw`^(?:wrong|that's wrong|not that|actually|instead|undo|revert|simplify|errado|errada|não é isso|na verdade|em vez disso|ao invés disso|desfaz|desfaça|volta|simplifica|simplifique)(?![\p{L}])`,
	].join("|"),
	"iu",
);

/** Pushback anywhere in a message: over-engineering and "this is not what I asked". */
const CORRECTION_ANYWHERE = wordsPattern([
	"too (?:complex|complicated|much)",
	"over-?engineer(?:ed|ing)?",
	"(?:that's|this is|that is) not what I",
	"complicad[oa] demais",
	"muito complicad[oa]",
	"não (?:é|era) (?:isso|o que eu)",
	"simplifica",
	"simplifique",
]);

/** Whether a developer message corrects the agent's previous approach. */
export function isCorrection(text: string): boolean {
	const prose = developerProse(text);
	return CORRECTION_START.test(prose) || CORRECTION_ANYWHERE.test(prose);
}

/** A correction the developer made, kept as a learning that may belong in the project's agent instructions. */
export interface DeveloperCorrection {
	text: string;
	timestamp: number;
}

// ============================================================================
// Authorization gate
// ============================================================================

export interface AuthorizationRequest {
	toolName: string;
	effect: ToolEffect;
	/** The operation on one short line. It may leave out part of a long call, so it does not identify one. */
	fingerprint: string;
	/** The arguments that `effect.command` does not show. A question must show them too: they change what runs. */
	otherArguments?: Record<string, unknown>;
	/** When `effect.command` is risky for more than one reason, all of them; `effect.reason` is only the first. */
	reasons?: readonly string[];
}

/**
 * Interactive authorization, e.g. a confirmation dialog. Resolve true to allow the call once,
 * false when the developer declines, and undefined when nobody can be asked right now (no UI);
 * the call is then blocked until the developer approves in chat.
 */
export type Authorizer = (
	request: AuthorizationRequest,
	signal?: AbortSignal,
) => Promise<boolean | undefined> | boolean | undefined;

/**
 * Whether `request` names `path` exactly, as a whole path: "delete dist" names `dist`, while
 * "remove the import in src/index.ts" does not name `src`, and "delete src/index.ts" does not name
 * `index.ts`. Both are lowercase with `/` separators.
 */
function namesPath(request: string, path: string): boolean {
	const name = path.toLowerCase();
	for (let start = request.indexOf(name); start !== -1; start = request.indexOf(name, start + 1)) {
		const end = start + name.length;
		if (splitsCharacter(request, start) || splitsCharacter(request, end)) continue;
		PATH_START.lastIndex = start;
		PATH_END.lastIndex = end;
		if (PATH_START.test(request) && PATH_END.test(request)) return true;
	}
	return false;
}

/**
 * Where a path can start and end in a request: `~/a` does not name `/a`. The path is not part of an
 * expression: a long one is too large.
 */
const PATH_START = /(?<![\p{L}\p{N}_./-])(?<![~:](?=\/))/uy;
const PATH_END = /(?![\p{L}\p{N}_-]|[/.][\p{L}\p{N}_])/uy;

/** Whether `index` is between the two halves of a character outside the basic plane. */
function splitsCharacter(text: string, index: number): boolean {
	return /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(Math.max(0, index - 1), index + 1));
}

/** Whether a request has to name a file by its path, or can leave out the directory. */
type FileMention = "path" | "name";

/**
 * Whether `request` names the file at `path`, by the path or by a trailing part of it: "edit docs/a.md" and,
 * where the `name` is enough, "edit a.md" name `../docs/a.md`, but "edit src/a.md" does not. A `path` needs a
 * directory: "update the docs" does not name `../docs`.
 */
function namesFile(request: string, path: string, mention: FileMention): boolean {
	const text = path.replace(/\\/g, "/").toLowerCase();
	const isNameEnough = mention === "name";
	if ((isNameEnough || /[/~:]/.test(text)) && namesPath(request, text)) return true;
	let name = "";
	for (const part of text.split("/").filter(Boolean).reverse()) {
		const isName = name === "";
		name = isName ? part : `${part}/${name}`;
		if (isName && !isNameEnough) continue;
		// A path can have more parts than the request has characters.
		if (name.length > request.length) return false;
		if (namesPath(request, name)) return true;
	}
	return false;
}

/**
 * Whether `request` names the file that a tool writes at `path`. The name is enough, except for a file that
 * runs code or holds credentials: only its path names it, as the call writes it, absolute, or from the
 * workspace or the home directory. "edit app/.npmrc" does not name the `.npmrc` of the workspace `/w/app`.
 */
function namesToolTarget(request: string, path: string, { cwd, home }: ClassifyContext = {}): boolean {
	const written = path.replace(/\\/g, "/");
	const expanded = home ? written.replace(/^~(?=\/)/, () => home) : written;
	const isAbsolute = /^(?:[/~]|[a-z]:\/)/i.test(expanded);
	const full = normalizePath(isAbsolute || !cwd ? expanded : `${cwd}/${expanded}`);
	// Without a workspace, only a sensitive file is risky.
	if (riskyWritePath(full) === undefined) return namesFile(request, path, "name");
	const inWorkspace = cwd && relativeToRoot(full, cwd);
	const inHome = home && relativeToRoot(full, home);
	const names = [written, full, inWorkspace, inHome && `~/${inHome}`];
	return names.some((name) => name && namesPath(request, name));
}

const DELETE_REQUEST = wordsPattern([
	"delete",
	"remove",
	"rm",
	"clean",
	"drop",
	"wipe",
	"apague",
	"apagar",
	"remova",
	"remover",
	"exclua",
	"excluir",
	"limpe",
	"limpar",
]);
const PUSH_REQUEST = wordsPattern(["push", "pushe", "faça push", "dê push"]);
const FORCE_PUSH_REQUEST = wordsPattern([
	"force push",
	"force-push",
	"push --force",
	"push -f",
	"forçar o push",
	"push forçado",
]);
/** "reset" alone also means resetting a counter or a form; the request has to be about git. */
const RESET_REQUEST = wordsPattern([
	"git reset",
	"reset --hard",
	"hard reset",
	"reset hard",
	"reset (?:the |o )?(?:branch|head|repo|repository|repositório)",
	"resete o (?:branch|repositório)",
	"resetar o (?:branch|repositório)",
]);
const REBASE_REQUEST = wordsPattern(["rebase"]);
const PUBLISH_REQUEST = wordsPattern(["publish", "publique", "publicar"]);
const DEPLOY_REQUEST = wordsPattern(["deploy", "implante", "implantar", "ship"]);
const GITHUB_REQUEST = phrasePattern(
	[
		"create",
		"open",
		"close",
		"comment",
		"post",
		"crie",
		"criar",
		"abra",
		"abrir",
		"feche",
		"fechar",
		"comente",
		"comentar",
	],
	["pr", "pull request", "issue", "release", "repo"],
);
/** "merge" alone also means merging two functions; the request has to name the pull request. */
const MERGE_REQUEST = phrasePattern(
	["merge", "mergear", "mergeie", "mescle", "mesclar", "faça o merge", "faça merge", "dê merge"],
	["pr", "pull request", "#\\d+"],
);
const DOCKER_PUSH_REQUEST = wordsPattern([
	"docker push",
	"push (?:the |an? )?image",
	"push (?:da |a )?imagem",
	"envie a imagem",
	"publique a imagem",
]);
/** Infrastructure changes, which the request must name with the tool and the subcommand: "terraform apply". */
const INFRA_COMMAND =
	/\b(?:kubectl\s+(?:apply|delete|scale|rollout)|helm\s+(?:install|upgrade|uninstall)|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy))\b/g;

/**
 * How the developer's latest request authorizes each risky operation it names. A command runs
 * without asking only when the request authorizes every operation in it. An operation missing here
 * always asks: discarding uncommitted work, deleting a branch, rewriting history, recursive
 * permission changes, low-level disk writes, destructive SQL, commands built at run time,
 * downloaded code, docker deletions, remote write requests, remote copies, writes to shell or
 * credential files, and inline interpreter code. A mention is too weak a signal for those.
 */
const MENTIONS: Partial<
	Record<
		RiskyOperation,
		(request: string, command: string, workspace: ClassifyContext | undefined, dialect: ShellDialect) => boolean
	>
> = {
	"git-push": (request) => PUSH_REQUEST.test(request),
	"git-force-push": (request) => FORCE_PUSH_REQUEST.test(request),
	"git-reset": (request) => RESET_REQUEST.test(request),
	"git-rebase": (request) => REBASE_REQUEST.test(request),
	// The request names the deletion and every target as the command writes it.
	delete: (request, command, workspace, dialect) => {
		if (!DELETE_REQUEST.test(request)) return false;
		return deletionTargets(command, workspace, dialect)?.every((target) => namesPath(request, target)) === true;
	},
	// The request names every file with its directory.
	"write-outside": (request, command, workspace, dialect) =>
		outsideWrites(command, workspace, dialect).every(
			({ written, path }) => namesFile(request, written, "path") || namesFile(request, path, "path"),
		),
	publish: (request) => PUBLISH_REQUEST.test(request),
	deploy: (request) => DEPLOY_REQUEST.test(request),
	github: (request) => GITHUB_REQUEST.test(request),
	"github-merge": (request) => MERGE_REQUEST.test(request),
	"docker-push": (request) => DOCKER_PUSH_REQUEST.test(request),
	infra: (request, command, workspace, dialect) => {
		const changes = commandLines(command, workspace, dialect).flatMap((line) => line.match(INFRA_COMMAND) ?? []);
		const names = new Set(changes.map((change) => change.replace(/\s+/g, " ").toLowerCase()));
		return names.size > 0 && Array.from(names).every((name) => request.includes(name));
	},
};

/**
 * Openings of a reply that approves. Portuguese words that also open ordinary sentences ("pode
 * quebrar algo", "vai apagar tudo", "isso falha") approve only with a following word that makes
 * them an approval, or alone (see {@link BARE_APPROVAL}).
 */
const AFFIRMATIVE = new RegExp(
	`^\\s*${
		wordsPattern([
			"y",
			"yes",
			"yep",
			"yeah",
			"sure",
			"ok",
			"okay",
			"go ahead",
			"proceed",
			"do it",
			"confirm",
			"confirmed",
			"approve",
			"approved",
			"sim",
			"s",
			"pode (?:sim|rodar|executar|seguir|continuar|fazer|mandar|ir|apagar|prosseguir)",
			"vai em frente",
			"manda ver",
			"confirmo",
			"autorizo",
			"prossiga",
			"faça isso",
			"faca isso",
			"isso mesmo",
		]).source
	}`,
	"iu",
);
/** A reply that is only one of these words approves: "Pode.", "Manda!". */
const BARE_APPROVAL = /^\s*(?:pode|vai|isso|manda|faça|faca)\s*[.!]*\s*$/iu;
/** Words that make a reply a question or a request for an explanation, so it approves nothing. */
const QUESTION_WORDS = wordsPattern([
	"what",
	"why",
	"how",
	"which",
	"where",
	"when",
	"who",
	"explain",
	"o que",
	"o quê",
	"por que",
	"porque",
	"por quê",
	"como",
	"qual",
	"quais",
	"onde",
	"quando",
	"quem",
	"explica",
	"explique",
]);
const RESERVATION = wordsPattern([
	"no",
	"not",
	"don't",
	"dont",
	"never",
	"but",
	"não",
	"nao",
	"nunca",
	"mas",
	"porém",
	"porem",
	"exceto",
	"except",
]);

/**
 * Whether a developer's reply approves the operations waiting for an answer: a short affirmative
 * reply with no reservation that asks nothing. "Isso vai apagar o quê?" asks what would happen;
 * it approves nothing.
 */
function approvesPending(text: string): boolean {
	const prose = developerProse(text);
	if (prose.includes("?") || QUESTION_WORDS.test(prose) || RESERVATION.test(prose)) return false;
	// A longer message is a new request, not an answer to the pending one.
	if (prose.split(/\s+/).filter(Boolean).length > 8) return false;
	return AFFIRMATIVE.test(prose) || BARE_APPROVAL.test(prose);
}

/** Refused questions since the developer's last message after which no more are asked: a script can retry forever. */
const MAX_REFUSALS = 3;

/** How a question to the developer ended. `repeated` and `limit` were not asked. */
type QuestionOutcome = "approved" | "declined" | "repeated" | "limit" | "stopped" | "unanswered";

/** Whether `value` is a number that JSON writes as `null`: `1e999` in the arguments reads as Infinity. */
const isNotFinite = (value: unknown) => typeof value === "number" && !Number.isFinite(value);

/** What identifies a call for an approval: its tool and every argument, whatever the order of the keys. */
function callKey(toolName: string, effect: ToolEffect, args: unknown): string {
	return JSON.stringify([toolName, args ?? { command: effect.command, paths: effect.paths }], (_key, value) => {
		// The keys of every other object are sorted, so none reads like this one.
		if (isNotFinite(value)) return { number: String(value), a: 0 };
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
			: value;
	});
}

/** The arguments other than those whose text is in `shown`, or undefined when there are none. */
function argumentsBesides(args: unknown, shown: readonly string[]): Record<string, unknown> | undefined {
	const entries = Object.entries(args ?? {});
	for (const text of shown) {
		const index = entries.findIndex(([, value]) => value === text);
		if (index !== -1) entries.splice(index, 1);
	}
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The command or the files of a call and the start of its other arguments, on one short line. */
function describeOperation(effect: ToolEffect, args: unknown): string {
	const shown = effect.command ? [effect.command] : effect.paths;
	const others = argumentsBesides(args, shown);
	const json = JSON.stringify(others, (_key, value) => (isNotFinite(value) ? `<${value}>` : value));
	return clip([shown.join(","), ...(others ? [json] : [])].join(" "), 160);
}

/** Why a risky call is blocked, for the agent. `call` is its short text. */
function blockReason(outcome: Exclude<QuestionOutcome, "approved">, effect: ToolEffect, call: string): string {
	const what = `${effect.kind} operation (${effect.reason ?? "unspecified effect"})`;
	switch (outcome) {
		case "declined":
			return `Blocked: the developer declined this ${what}. Do not retry it; continue without it or ask how to proceed.`;
		case "repeated":
			return (
				`Blocked: the developer already declined this ${what}, and is not asked again before their next message. ` +
				"Do not retry it; continue without it or ask in the chat how to proceed."
			);
		case "limit":
			return (
				`Blocked: the developer declined ${MAX_REFUSALS} operations since their last message, so no more questions are asked ` +
				`and every operation that needs approval is blocked, such as this ${what}. ` +
				"Stop and ask in the chat how to proceed."
			);
		case "stopped":
			return `Blocked: the call was stopped before the developer answered whether to allow this ${what}.`;
		case "unanswered":
			return (
				`Blocked by the harness alignment policy: \`${call}\` is a ${what} and the developer has not authorized it. ` +
				"Explain what it would do and ask the developer to confirm. If they confirm, retry the same call unchanged."
			);
	}
}

export interface AlignmentPolicyOptions extends ConstraintLedgerOptions {
	/** Interactive authorization for destructive and external effects. Without it, such calls are blocked until the developer approves in chat. */
	authorize?: Authorizer;
	/** Block the first mutation in a turn where the developer only asked a question. Default: true. */
	scopeGuard?: boolean;
	/** Gate destructive and external effects. Default: true. */
	authorizationGate?: boolean;
	/**
	 * The workspace the effects were classified with, so an operation that is risky only because of it,
	 * such as a move out of the project, is judged with the others of the command. `HarnessCore` sets it.
	 */
	workspace?: ClassifyContext;
}

export type AlignmentDecision =
	| { action: "allow"; via?: "request" | "grant" | "authorizer" }
	| { action: "block"; reason: string; kind: "authorization" | "scope" };

/** Alignment state and checks for one agent. */
export class AlignmentPolicy {
	readonly constraints: ConstraintLedger;
	private readonly authorize?: Authorizer;
	private readonly scopeGuard: boolean;
	private readonly authorizationGate: boolean;
	private readonly workspace?: ClassifyContext;
	/** Settles when no question asked so far is open. */
	private questions: Promise<unknown> = Promise.resolve();
	private latestRequest = "";
	private questionOnly = false;
	private scopeWarned = false;
	/** Operations blocked while waiting for the developer's answer: their text by {@link callKey}. */
	private pending = new Map<string, string>();
	/** One-shot grants from an affirmative answer, until the next message, by {@link callKey}. */
	private grants = new Set<string>();
	/** Operations refused on screen since the developer's last message, by {@link callKey}. */
	private refused = new Set<string>();
	private correctionList: DeveloperCorrection[] = [];
	/** Whether the latest developer message corrected the agent. */
	private correcting = false;
	/** Called after a correction is recorded, with every correction so far. */
	onCorrection?: (corrections: readonly DeveloperCorrection[]) => void;

	constructor(options: AlignmentPolicyOptions = {}) {
		this.constraints = new ConstraintLedger(options);
		this.authorize = options.authorize;
		this.scopeGuard = options.scopeGuard ?? true;
		this.authorizationGate = options.authorizationGate ?? true;
		this.workspace = options.workspace;
	}

	/**
	 * Observe a developer message: record constraints, intent, corrections, and answers to pending
	 * authorizations. `afterAgentWork` says whether the agent has already responded in this
	 * conversation; only then can a message correct it.
	 */
	observeDeveloperMessage(text: string, timestamp = Date.now(), afterAgentWork = true): void {
		this.constraints.observeDeveloperText(text, timestamp);
		this.latestRequest = developerProse(text);
		this.questionOnly = isQuestionOnly(text);
		this.scopeWarned = false;
		this.correcting = afterAgentWork && isCorrection(text);
		if (this.correcting) {
			this.correctionList.push({ text: clip(this.latestRequest, 240), timestamp });
			if (this.correctionList.length > 12) this.correctionList.shift();
			this.onCorrection?.(this.correctionList);
		}
		// A grant answers the message before it: an unused one must not outlive "não faça push".
		this.grants.clear();
		if (this.pending.size > 0 && approvesPending(text)) {
			for (const key of this.pending.keys()) this.grants.add(key);
		}
		this.pending.clear();
		this.refused.clear();
	}

	/**
	 * Drop state that belongs to the conversation as it was: pending approvals, one-shot grants,
	 * refusals and the latest request. The next developer message sets them again.
	 */
	resetConversationState(): void {
		this.pending.clear();
		this.grants.clear();
		this.refused.clear();
		this.latestRequest = "";
		this.questionOnly = false;
		this.scopeWarned = false;
		this.correcting = false;
	}

	/** Operations currently waiting for the developer's approval, each on one short line. */
	pendingAuthorizations(): string[] {
		return [...this.pending.values()];
	}

	/** Corrections the developer made in this conversation, oldest first. */
	corrections(): readonly DeveloperCorrection[] {
		return this.correctionList;
	}

	/** Replace the corrections with persisted ones, without notifying `onCorrection`. */
	restoreCorrections(corrections: readonly DeveloperCorrection[]): void {
		this.correctionList = corrections.slice(-12).map((correction) => ({ ...correction }));
	}

	/** Reminder for the request that follows a correction, or undefined otherwise. */
	renderCorrection(): string | undefined {
		if (!this.correcting) return undefined;
		return "The developer's latest message corrects your previous approach. Adopt the correction as stated, prefer the simplest design that satisfies it, and do not reintroduce what they rejected.";
	}

	/**
	 * Decide whether a tool call may run. `args` are its validated arguments: an approval holds for exactly
	 * these. Without them it holds for the command or the paths of `effect`.
	 */
	async check(toolName: string, effect: ToolEffect, signal?: AbortSignal, args?: unknown): Promise<AlignmentDecision> {
		if (this.authorizationGate && requiresAuthorization(effect.kind)) {
			return this.checkAuthorization(toolName, effect, signal, args);
		}
		// A shell command that edits files (`sed -i`, `>`, `git apply`) is an edit like the `edit` tool.
		const edits = effect.kind === "write" || effect.writes !== undefined;
		if (this.scopeGuard && this.questionOnly && !this.scopeWarned && edits) {
			this.scopeWarned = true;
			return {
				action: "block",
				kind: "scope",
				reason:
					"Blocked by the harness alignment policy: the developer asked a question and did not request changes. " +
					"Answer the question first, propose the change, and wait for approval. " +
					"If you are certain the developer's message requests this change, you may retry the call.",
			};
		}
		return { action: "allow" };
	}

	/** Convert a decision into the agent loop's hook result. */
	static toHookResult(decision: AlignmentDecision): BeforeToolCallResult | undefined {
		return decision.action === "block" ? { block: true, reason: decision.reason } : undefined;
	}

	/** Reminder text restating the active constraints, or undefined when there are none. */
	renderConstraints(): string | undefined {
		const constraints = this.constraints.list();
		if (constraints.length === 0) return undefined;
		return [
			"Developer constraints in force (stated earlier; they still apply):",
			...constraints.map((constraint) => `- ${constraint.text}`),
		].join("\n");
	}

	/**
	 * Ask the developer, once the questions asked before are answered: calls that run in parallel would
	 * otherwise open their questions at the same time. A call whose signal aborts stops waiting and makes
	 * way for the next question, whether its own question is open or not. Refusals are read when the turn
	 * of the question comes, so they also stop the questions that calls made at once still wait for.
	 */
	private async ask(key: string, request: AuthorizationRequest, signal?: AbortSignal): Promise<QuestionOutcome> {
		const { authorize } = this;
		if (!authorize) return "unanswered";
		const stopped = Promise.withResolvers<QuestionOutcome>();
		const stop = () => stopped.resolve("stopped");
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop, { once: true });
		const previous = this.questions;
		const asked = previous.then(async (): Promise<QuestionOutcome> => {
			if (signal?.aborted) return "stopped";
			if (this.refused.has(key)) return "repeated";
			if (this.refused.size >= MAX_REFUSALS) return "limit";
			const approved = await authorize(request, signal);
			// An abort closes the dialog, which then answers no: the developer refused nothing.
			if (signal?.aborted) return "stopped";
			if (approved === undefined) return "unanswered";
			if (approved) return "approved";
			this.refused.add(key);
			return "declined";
		});
		const answer = Promise.race([asked, stopped.promise]);
		// A question that failed is over too. Its own caller gets the error.
		this.questions = previous.then(() => answer).catch(() => undefined);
		try {
			return await answer;
		} finally {
			signal?.removeEventListener("abort", stop);
		}
	}

	private async checkAuthorization(
		toolName: string,
		effect: ToolEffect,
		signal: AbortSignal | undefined,
		args: unknown,
	): Promise<AlignmentDecision> {
		const key = callKey(toolName, effect, args);
		if (this.grants.delete(key)) return { action: "allow", via: "grant" };

		const command = effect.command ?? "";
		// Only affirmative clauses authorize: "não faça push ainda" names the operation to forbid it.
		const request = this.latestRequest
			.toLowerCase()
			.replace(/\\/g, "/")
			.split(/\.(?=\s|$)|[,;!?\n]|(?<![\p{L}])(?:but|mas|porém|porem)(?![\p{L}])/u)
			.filter((clause) => !RESERVATION.test(clause))
			.join(" . ")
			.replace(/(^|\s)(?:\.\/)+/g, "$1");
		// Every risky operation in the command must be named: "push the branch" authorizes the push
		// in `git push && git reset --hard`, not the reset.
		const dialect = shellDialect(toolName);
		const risks = command ? riskyEffects(command, this.workspace, dialect) : [];
		// Several rules can find one operation, and reading a long command again for each takes time.
		const operations = [...new Set(risks.map((risk) => risk.operation))];
		const named =
			operations.length > 0 &&
			operations.every((operation) => MENTIONS[operation]?.(request, command, this.workspace, dialect) === true);
		if (named) return { action: "allow", via: "request" };

		// A write to a sensitive or outside path is allowed when the request names that file. A file says
		// nothing about a tool that deletes, or that declares what else it changes.
		const onlyWrites = command === "" && isWriteTool(toolName) && effect.kind === "external" && !effect.declared;
		const namesTargets =
			effect.paths.length > 0 && effect.paths.every((path) => namesToolTarget(request, path, this.workspace));
		if (onlyWrites && namesTargets) return { action: "allow", via: "request" };

		const operation = describeOperation(effect, args);
		const fingerprint = `${toolName}:${operation}`;
		const otherArguments = argumentsBesides(args, command ? [command] : []);
		const reasons = [...new Set(risks.map((risk) => risk.reason))];
		const outcome = await this.ask(
			key,
			{
				toolName,
				effect,
				fingerprint,
				...(otherArguments ? { otherArguments } : {}),
				...(reasons.length > 1 ? { reasons } : {}),
			},
			signal,
		);
		if (outcome === "approved") return { action: "allow", via: "authorizer" };
		if (outcome === "unanswered") this.pending.set(key, fingerprint);
		const call = command ? operation : `${toolName} ${operation}`.trim();
		return { action: "block", kind: "authorization", reason: blockReason(outcome, effect, call) };
	}
}
