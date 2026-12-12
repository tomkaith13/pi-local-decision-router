import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { splitModelRef, type RouterConfig } from "./config.ts";
import { classify, matchRule, type Decision } from "./classify.ts";
import { warn } from "./log.ts";

export interface RouterState {
	readonly tier: string;
	readonly source: "classifier" | "remote" | "regex" | "fallback";
	readonly confidence?: number;
}

type RouteOutcome = { tier: string; state?: RouterState };

export function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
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
	classifierEnabled: boolean = config.classifierEnabled,
	remote?: (prompt: string) => Promise<Decision>,
): Promise<RouteOutcome> {
	const rule = matchRule(config, prompt);
	if (rule) return { tier: rule, state: { tier: rule, source: "regex" } };

	if (config.stickyFollowUps && state && hasPreviousResponse && prompt.trim().length <= config.followUpMaxChars) {
		return { tier: state.tier };
	}

	if (!classifierEnabled) return { tier: config.fallbackTier, state: { tier: config.fallbackTier, source: "fallback" } };

	// Long prompts go to the hosted model. If it fails, the local model reads the start of the prompt.
	let localPrompt = prompt;
	if (config.remote && remote && prompt.length > config.localMaxChars) {
		try {
			const decision = await remote(prompt);
			return { tier: decision.tier, state: { tier: decision.tier, source: "remote" } };
		} catch (error) {
			warn(`remote classifier failed: ${String(error).replace(/^Error: /, "")}; trying the local classifier on the first ${config.localMaxChars} characters`);
			localPrompt = prompt.slice(0, config.localMaxChars);
		}
	}

	try {
		const decision = await classify(config, localPrompt);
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
	if (chosen === undefined) throw new Error(`no models configured for tier "${tier}"`);
	return splitModelRef(chosen, config.virtual.provider);
}

export interface RouteContext {
	modelRegistry: { find(provider: string, id: string): Model<Api> | undefined; hasConfiguredAuth(model: Model<Api>): boolean };
}

export function routeTo(
	ctx: RouteContext,
	config: RouterConfig,
	tier: string,
	thinkingLevel: ModelThinkingLevel,
	state?: RouterState,
) {
	const { provider, id } = pickModel(config, tier);
	const model = ctx.modelRegistry.find(provider, id);
	if (!model) throw new Error(`model ${provider}/${id} is not in the catalog`);
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`model ${provider}/${id} has no credentials`);
	return { model, thinkingLevel, ...(state ? { state } : {}) };
}
