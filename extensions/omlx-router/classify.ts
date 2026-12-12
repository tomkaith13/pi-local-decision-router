import type { RouterConfig } from "./config.ts";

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
	if (typeof confidence !== "number" || !Number.isFinite(confidence)) throw new Error("classifier answer has no confidence");
	return { tier: answer.choice, confidence, probabilities: answer.probabilities ?? { [answer.choice]: confidence } };
}
