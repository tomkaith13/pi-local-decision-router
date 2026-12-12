/**
 * omlx-router: a virtual model that picks a model tier for each new user
 * prompt and routes the request to a physical model from that tier.
 *
 * The tier is chosen by a decision model served by a local oMLX server
 * (POST /v1/systemone). Regex rules run first and short follow-ups keep the
 * tier of the turn they belong to. If the classifier fails or is unsure, the
 * request goes to the fallback tier.
 *
 * Config: ~/.pi/agent/omlx-router.json (path override: OMLX_ROUTER_CONFIG),
 * shaped like ~/.pi/agent/bifrost.json. `models` and `rules` default to
 * bifrost.json when omitted. See omlx-router.example.json.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ── Config ─────────────────────────────────────────────────────────────────
//
// The config file mirrors ~/.pi/agent/bifrost.json: the same `models`,
// `default`, `strategy`, `categoryStrategies` and `rules` keys, plus a
// `classifier` block that points at the oMLX decision model and describes,
// per category, when it should be chosen (`classifier.criteria`).

type Strategy = "first" | "random";

interface RouterRule {
	readonly pattern: string;
	readonly tier: string;
}

interface RawConfig {
	enabled?: boolean;
	default?: string;
	strategy?: Strategy;
	categoryStrategies?: Record<string, Strategy>;
	models?: Record<string, string[]>;
	rules?: { pattern: string; model: string }[];
	virtual?: { provider?: string; id?: string; name?: string };
	classifier?: {
		enabled?: boolean;
		serverUrl?: string;
		apiKey?: string;
		model?: string;
		minConfidence?: number;
		timeoutMs?: number;
		maxPromptChars?: number;
		stickyFollowUps?: boolean;
		followUpMaxChars?: number;
		criteria?: Record<string, string>;
	};
}

interface RouterConfig {
	readonly virtual: { provider: string; id: string; name: string };
	readonly classifierEnabled: boolean;
	readonly serverUrl: string;
	readonly apiKey: string;
	readonly model: string;
	readonly tiers: Readonly<Record<string, readonly string[]>>;
	readonly strategy: Strategy;
	readonly categoryStrategies: Readonly<Record<string, Strategy>>;
	readonly rules: readonly RouterRule[];
	readonly criteria: Readonly<Record<string, string>>;
	readonly fallbackTier: string;
	readonly minConfidence: number;
	readonly timeoutMs: number;
	readonly stickyFollowUps: boolean;
	readonly followUpMaxChars: number;
	readonly maxPromptChars: number;
}

const AGENT_DIR = join(homedir(), ".pi", "agent");

const DEFAULT_CRITERIA: Record<string, string> = {
	quick: "Mechanical or short tasks: commit messages, formatting, simple text or data conversion, proofreading, one-line answers.",
	general: "Everyday software work: implementing a feature, fixing a bug, writing or updating tests, explaining or refactoring a single module.",
	frontier: "Hard, consequential or wide-reaching work: architecture and design, code review, security audits, subtle debugging, cross-cutting changes.",
};

const DEFAULTS = {
	virtual: { provider: "omlx", id: "auto", name: "Auto (oMLX)" },
	serverUrl: process.env.OMLX_BASE_URL ?? "http://127.0.0.1:8686",
	apiKey: process.env.OMLX_API_KEY ?? "",
	model: process.env.OMLX_MODEL ?? "clef-flash-4bit",
	strategy: "first",
	fallbackTier: "general",
	minConfidence: 0.6,
	timeoutMs: 5000,
	stickyFollowUps: true,
	followUpMaxChars: 60,
	maxPromptChars: 16_000,
} as const;

let cachedConfig: RouterConfig | undefined;

function configPath(): string {
	return process.env.OMLX_ROUTER_CONFIG ?? join(AGENT_DIR, "omlx-router.json");
}

function readJson<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** `models` and `rules` from pi-bifrost's config, used when omlx-router.json omits them. */
function bifrostDefaults(): Pick<RawConfig, "models" | "rules" | "categoryStrategies" | "strategy"> {
	try {
		return readJson<RawConfig>(join(AGENT_DIR, "bifrost.json")) ?? {};
	} catch (error) {
		warn(`cannot read ${join(AGENT_DIR, "bifrost.json")}: ${String(error)}`);
		return {};
	}
}

export function loadConfig(): RouterConfig {
	if (cachedConfig) return cachedConfig;
	const path = configPath();
	const file = readJson<RawConfig>(path);
	const bifrost = bifrostDefaults();
	const classifier = file?.classifier;

	const tiers = file?.models ?? bifrost.models;
	if (!tiers || Object.keys(tiers).length === 0) {
		throw new Error(`no model categories: set "models" in ${path} or in ${join(AGENT_DIR, "bifrost.json")}`);
	}
	const fallbackTier = file?.default ?? DEFAULTS.fallbackTier;
	if (!(fallbackTier in tiers)) throw new Error(`default category "${fallbackTier}" is not in "models"`);

	const criteria: Record<string, string> = {};
	for (const tier of Object.keys(tiers)) criteria[tier] = classifier?.criteria?.[tier] ?? DEFAULT_CRITERIA[tier] ?? tier;

	const rules = (file?.rules ?? bifrost.rules ?? []).map((rule) => ({ pattern: rule.pattern, tier: rule.model }));
	for (const rule of rules) {
		if (!(rule.tier in tiers)) warn(`rule /${rule.pattern.slice(0, 40)}/ names unknown category "${rule.tier}"; it is ignored`);
	}

	cachedConfig = {
		virtual: { ...DEFAULTS.virtual, ...file?.virtual },
		classifierEnabled: file?.enabled !== false && classifier?.enabled !== false,
		serverUrl: classifier?.serverUrl ?? DEFAULTS.serverUrl,
		apiKey: classifier?.apiKey ?? DEFAULTS.apiKey,
		model: classifier?.model ?? DEFAULTS.model,
		tiers,
		strategy: file?.strategy ?? bifrost.strategy ?? DEFAULTS.strategy,
		categoryStrategies: file?.categoryStrategies ?? bifrost.categoryStrategies ?? {},
		rules,
		criteria,
		fallbackTier,
		minConfidence: classifier?.minConfidence ?? DEFAULTS.minConfidence,
		timeoutMs: classifier?.timeoutMs ?? DEFAULTS.timeoutMs,
		stickyFollowUps: classifier?.stickyFollowUps ?? DEFAULTS.stickyFollowUps,
		followUpMaxChars: classifier?.followUpMaxChars ?? DEFAULTS.followUpMaxChars,
		maxPromptChars: classifier?.maxPromptChars ?? DEFAULTS.maxPromptChars,
	};
	return cachedConfig;
}

// ── Classification ─────────────────────────────────────────────────────────

export interface Decision {
	readonly tier: string;
	readonly confidence: number;
	readonly probabilities: Record<string, number>;
}

const compiledRules = new Map<string, RegExp>();

function ruleRegex(pattern: string): RegExp {
	let regex = compiledRules.get(pattern);
	if (!regex) {
		regex = new RegExp(pattern, "i");
		compiledRules.set(pattern, regex);
	}
	return regex;
}

export function matchRule(config: RouterConfig, prompt: string): string | undefined {
	return config.rules.find((rule) => rule.tier in config.tiers && ruleRegex(rule.pattern).test(prompt))?.tier;
}

/** Ask the decision model which tier fits `prompt`. Throws on transport errors and malformed answers. */
export async function classify(
	config: RouterConfig,
	prompt: string,
	options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Decision> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeout = AbortSignal.timeout(config.timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

	const response = await fetchImpl(`${config.serverUrl.replace(/\/$/, "")}/v1/systemone`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
		body: JSON.stringify({
			model: config.model,
			state: { prompt: prompt.slice(0, config.maxPromptChars) },
			questions: {
				tier: {
					type: "choice",
					instructions: "Which model tier best fits this coding-agent request? Judge task complexity and consequence, not stated preference or price.",
					criteria: config.criteria,
				},
			},
		}),
		signal,
	});
	if (!response.ok) throw new Error(`oMLX HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);

	const body = (await response.json()) as { model?: string; answers?: { tier?: { type?: string; choice?: string; confidence?: number; probabilities?: Record<string, number> } } };
	const answer = body.answers?.tier;
	if (body.model !== config.model || answer?.type !== "choice" || typeof answer.choice !== "string") {
		throw new Error("unexpected /v1/systemone response");
	}
	if (!(answer.choice in config.tiers)) throw new Error(`classifier chose unknown tier "${answer.choice}"`);
	const confidence = answer.confidence;
	if (!Number.isFinite(confidence)) throw new Error("classifier answer has no confidence");
	return { tier: answer.choice, confidence, probabilities: answer.probabilities ?? { [answer.choice]: confidence } };
}

// ── Routing ────────────────────────────────────────────────────────────────

interface RouterState {
	readonly tier: string;
	readonly source: "classifier" | "regex" | "fallback";
	readonly confidence?: number;
}

type RouteOutcome = { tier: string; state?: RouterState };

function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
	const message = messages.findLast((candidate) => candidate.role === "user");
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.flatMap((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? [(block as { text: string }).text] : []))
		.join("\n");
}

/** Regex rules, then short follow-ups, then the classifier. */
export async function chooseTier(
	config: RouterConfig,
	prompt: string,
	state: RouterState | undefined,
	hasPreviousResponse: boolean,
): Promise<RouteOutcome> {
	const rule = matchRule(config, prompt);
	if (rule) return { tier: rule, state: { tier: rule, source: "regex" } };

	if (config.stickyFollowUps && state && hasPreviousResponse && prompt.trim().length <= config.followUpMaxChars) {
		return { tier: state.tier };
	}

	if (!config.classifierEnabled) return { tier: config.fallbackTier, state: { tier: config.fallbackTier, source: "fallback" } };

	try {
		const decision = await classify(config, prompt);
		if (decision.confidence >= config.minConfidence) {
			return { tier: decision.tier, state: { tier: decision.tier, source: "classifier", confidence: decision.confidence } };
		}
		warn(`classifier unsure (${decision.tier} at ${decision.confidence.toFixed(2)} < ${config.minConfidence}); using ${config.fallbackTier}`);
	} catch (error) {
		warn(`classifier failed: ${String(error).replace(/^Error: /, "")}; using ${config.fallbackTier}`);
	}
	return { tier: config.fallbackTier, state: { tier: config.fallbackTier, source: "fallback" } };
}

export function pickModel(config: RouterConfig, tier: string): { provider: string; id: string } {
	const candidates = config.tiers[tier] ?? [];
	const available = candidates.length > 0 ? candidates : config.tiers[config.fallbackTier] ?? [];
	if (available.length === 0) throw new Error(`no models configured for tier "${tier}"`);
	const strategy = config.categoryStrategies[tier] ?? config.strategy;
	const chosen = strategy === "random" ? available[Math.floor(Math.random() * available.length)] : available[0];
	const slash = chosen.indexOf("/");
	// "openrouter/anthropic/claude-haiku-5.5" is provider "openrouter", id "anthropic/claude-haiku-5.5".
	return slash > 0 ? { provider: chosen.slice(0, slash), id: chosen.slice(slash + 1) } : { provider: config.virtual.provider, id: chosen };
}

function debug(event: string, detail: Record<string, unknown>): void {
	if (process.env.OMLX_ROUTER_DEBUG) console.error(`[omlx-router] ${event} ${JSON.stringify(detail)}`);
}

function warn(message: string): void {
	console.error(`[omlx-router] ${message}`);
}

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel<RouterState>({
		...DEFAULTS.virtual,
		thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
		contextWindow: 200_000,
		maxTokens: 64_000,

		async route(request, ctx) {
			const config = loadConfig();

			// Tool follow-ups, retries and out-of-loop requests stay on a model that already answered.
			const sticky = request.failed ?? request.previous;
			if (request.reason !== "user") {
				if (sticky) return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel };
				const { tier } = request.state ?? { tier: config.fallbackTier };
				return routeTo(ctx, config, tier, request.thinkingLevel);
			}

			const started = performance.now();
			const outcome = await chooseTier(config, lastUserText(request.messages), request.state, Boolean(request.previous));
			debug("classified", {
				tier: outcome.tier,
				source: outcome.state?.source ?? "sticky",
				confidence: outcome.state?.confidence,
				ms: Math.round(performance.now() - started),
			});
			return routeTo(ctx, config, outcome.tier, request.thinkingLevel, outcome.state);
		},
	});
}

interface RouteContext {
	modelRegistry: { find(provider: string, id: string): Model<Api> | undefined; hasConfiguredAuth(model: Model<Api>): boolean };
}

function routeTo(
	ctx: RouteContext,
	config: RouterConfig,
	tier: string,
	thinkingLevel: string,
	state?: RouterState,
) {
	const { provider, id } = pickModel(config, tier);
	const model = ctx.modelRegistry.find(provider, id);
	if (!model) throw new Error(`model ${provider}/${id} is not in the catalog`);
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`model ${provider}/${id} has no credentials`);
	return { model, thinkingLevel, ...(state ? { state } : {}) };
}
