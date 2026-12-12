import { existsSync } from "node:fs";
import { classify, type Decision } from "./classify.ts";
import { configPath, type RouterConfig } from "./config.ts";
import { classifyRemote, type RemoteRegistry } from "./remote.ts";

export const TEST_PROMPT = "design a retry and circuit-breaker strategy across the services";

function hintFor(message: string, config: RouterConfig): string {
	if (/HTTP 401/.test(message)) return "check classifier.apiKey (or OMLX_API_KEY) against the key in oMLX's settings";
	if (/HTTP 404/.test(message)) return `classifier.model "${config.model}" must be a model name that oMLX lists in /v1/models`;
	if (/HTTP 400/.test(message)) return "oMLX rejected the request; the model may not be a decision model";
	if (/timeout|aborted/i.test(message)) return `no answer within ${config.timeoutMs} ms; the model may still be loading, so retry, or raise classifier.timeoutMs`;
	if (/fetch failed|ECONNREFUSED|connect/i.test(message)) return `is oMLX running? check classifier.serverUrl (${config.serverUrl})`;
	return "see the message above";
}

/** Step-by-step connection check. Unlike routing, it never falls back: every failure is reported. */
export async function testClassifier(config: RouterConfig, prompt: string, switchedOn: boolean): Promise<{ ok: boolean; lines: string[] }> {
	const lines: string[] = [];
	const step = (ok: boolean, text: string) => lines.push(`${ok ? "✓" : "✗"} ${text}`);
	const fail = (hint: string) => {
		lines.push(`  → ${hint}`);
		lines.push("Not connected: the router will fall back to the default category until this is fixed.");
		return { ok: false, lines };
	};

	step(true, `config: ${configPath()}${existsSync(configPath()) ? "" : " (not found, using defaults)"}`);
	if (!config.apiKey) step(false, "no API key set (classifier.apiKey or OMLX_API_KEY); oMLX will probably reject the request");
	if (!switchedOn) lines.push("  note: the classifier is switched off (/omlx-router classifier on); this test runs anyway");

	// 1. Server, key and model
	let ids: string[];
	try {
		const response = await fetch(`${config.serverUrl.replace(/\/$/, "")}/v1/models`, {
			headers: { authorization: `Bearer ${config.apiKey}` },
			signal: AbortSignal.timeout(3000),
		});
		if (response.status === 401) {
			step(false, `oMLX at ${config.serverUrl} rejected the API key (HTTP 401)`);
			return fail("check classifier.apiKey (or OMLX_API_KEY) against the key in oMLX's settings");
		}
		if (!response.ok) {
			step(false, `oMLX at ${config.serverUrl} answered HTTP ${response.status} for /v1/models`);
			return fail("is this the oMLX server URL and port?");
		}
		ids = ((await response.json()) as { data?: { id: string }[] }).data?.map((model) => model.id) ?? [];
	} catch (error) {
		const reason = String(error).replace(/^\w*Error: /, "");
		step(false, `cannot reach oMLX at ${config.serverUrl} (${reason})`);
		return fail(hintFor(reason, config));
	}
	step(true, `oMLX reachable at ${config.serverUrl}, API key accepted`);
	if (!ids.includes(config.model)) {
		step(false, `model "${config.model}" is not listed by oMLX (found: ${ids.join(", ") || "none"})`);
		return fail("set classifier.model to one of the names above, or download and load the model in oMLX");
	}
	step(true, `model "${config.model}" is loaded`);

	// 2. A real classification, twice: the first call can include model warm-up.
	const timings: number[] = [];
	let decision: Decision | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const started = performance.now();
		try {
			decision = await classify(config, prompt);
			timings.push(Math.round(performance.now() - started));
		} catch (error) {
			const reason = String(error).replace(/^Error: /, "");
			step(false, `classification ${attempt === 0 ? "" : "(second call) "}failed: ${reason}`);
			return fail(hintFor(reason, config));
		}
	}
	const probabilities = Object.entries(decision!.probabilities).map(([tier, value]) => `${tier} ${value.toFixed(2)}`).join("  ");
	step(true, `classified "${prompt.slice(0, 50)}${prompt.length > 50 ? "…" : ""}" as ${decision!.tier} (confidence ${decision!.confidence.toFixed(2)}; ${probabilities})`);
	step(true, `latency: ${timings[0]} ms first call, ${timings[1]} ms second call`);
	if (decision!.confidence < config.minConfidence) {
		lines.push(`  note: confidence is below minConfidence ${config.minConfidence}, so routing this prompt would use "${config.fallbackTier}"`);
	}
	lines.push("Connected: the oMLX classifier is working.");
	return { ok: true, lines };
}

/** One paid call to the hosted classifier. Unlike routing it reports a failure instead of falling back. */
export async function testRemoteClassifier(config: RouterConfig, prompt: string, registry: RemoteRegistry): Promise<string> {
	if (!config.remote) return "No remote classifier is configured. Set classifier.remote.model in " + configPath();
	const lines = [`remote classifier: ${config.remote.model}, used for prompts over ${config.localMaxChars} characters`, `sent: ${prompt.length} characters`];
	const started = performance.now();
	try {
		const decision = await classifyRemote(config, prompt, registry);
		lines.push(`✓ answered ${decision.tier} (${Math.round(performance.now() - started)} ms)`);
	} catch (error) {
		lines.push(`✗ failed: ${String(error).replace(/^Error: /, "")}`);
	}
	return lines.join("\n");
}
