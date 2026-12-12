import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { warn } from "./log.ts";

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

export interface RawConfig {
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
		localMaxChars?: number;
		remote?: { model?: string; timeoutMs?: number; maxPromptChars?: number };
		stickyFollowUps?: boolean;
		followUpMaxChars?: number;
		criteria?: Record<string, string>;
	};
}

export interface RouterConfig {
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
	/** Prompts longer than this skip the local model when `remote` is set. */
	readonly localMaxChars: number;
	/** Hosted chat model that classifies long prompts. Unset = long prompts stay local. */
	readonly remote?: { readonly model: string; readonly timeoutMs: number; readonly maxPromptChars: number };
}

const AGENT_DIR = join(homedir(), ".pi", "agent");

const DEFAULT_CRITERIA: Record<string, string> = {
	quick: "Mechanical or short tasks: commit messages, formatting, simple text or data conversion, proofreading, one-line answers.",
	general: "Everyday software work: implementing a feature, fixing a bug, writing or updating tests, explaining or refactoring a single module.",
	frontier: "Hard, consequential or wide-reaching work: architecture and design, code review, security audits, subtle debugging, cross-cutting changes.",
};

export const DEFAULTS = {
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
	localMaxChars: 10_000,
	remoteTimeoutMs: 20_000,
	remoteMaxPromptChars: 40_000,
} as const;

let cachedConfig: RouterConfig | undefined;

export function configPath(): string {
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

/** Test hook: forget the config loaded from disk. */
export function resetConfigCache(): void {
	cachedConfig = undefined;
}

export function loadConfig(): RouterConfig {
	if (cachedConfig) return cachedConfig;
	const path = configPath();
	const file = readJson<RawConfig>(path);
	// bifrost.json only matters for keys the router config omits, so do not read it otherwise.
	const needsBifrost = !file?.models || !file?.rules || !file?.strategy || !file?.categoryStrategies;
	cachedConfig = buildConfig(file, needsBifrost ? bifrostDefaults() : {}, path);
	return cachedConfig;
}

/** Merge the router config with bifrost's defaults and validate it. No file or network access. */
export function buildConfig(
	file: RawConfig | undefined,
	bifrost: Pick<RawConfig, "models" | "rules" | "categoryStrategies" | "strategy">,
	path = configPath(),
): RouterConfig {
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

	return {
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
		localMaxChars: classifier?.localMaxChars ?? DEFAULTS.localMaxChars,
		remote: classifier?.remote?.model
			? {
					model: classifier.remote.model,
					timeoutMs: classifier.remote.timeoutMs ?? DEFAULTS.remoteTimeoutMs,
					maxPromptChars: classifier.remote.maxPromptChars ?? DEFAULTS.remoteMaxPromptChars,
				}
			: undefined,
	};
}

/** "openrouter/anthropic/claude-haiku-5.5" is provider "openrouter", id "anthropic/claude-haiku-5.5". */
export function splitModelRef(ref: string, defaultProvider: string): { provider: string; id: string } {
	const slash = ref.indexOf("/");
	return slash > 0 ? { provider: ref.slice(0, slash), id: ref.slice(slash + 1) } : { provider: defaultProvider, id: ref };
}
