import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, configPath, loadConfig, type RouterConfig } from "./config.ts";
import { testClassifier, testRemoteClassifier, TEST_PROMPT } from "./diagnostics.ts";
import { pickModel, chooseTier, type RouteContext } from "./routing.ts";
import { classifyRemote, type RemoteRegistry } from "./remote.ts";
import { classifierOn, runtime, STATE_ENTRY } from "./state.ts";

export const SUBCOMMANDS = ["on", "off", "status", "test", "classifier on", "classifier off", "classifier test", "classifier test remote"];

const HELP = [
	"/omlx-router on              select omlx/auto (remembers the current model)",
	"/omlx-router off             switch back to the model used before",
	"/omlx-router classifier on|off   use or skip the classifiers (oMLX and remote); rules and default still apply",
	"/omlx-router classifier test [prompt]   check the connection to oMLX step by step with a real classification",
	"/omlx-router classifier test remote [prompt]   check the hosted classifier for long prompts (one small paid call)",
	"/omlx-router status          show the switches, config and whether oMLX answers",
	"/omlx-router test <prompt>   show the tier and model a prompt would get; calls no routed model",
].join("\n");

export type CommandContext = {
	ui: { notify(message: string, level?: "info" | "warning" | "error"): void };
	model?: Model<Api>;
	modelRegistry: RouteContext["modelRegistry"] & { getAll(): Model<Api>[] } & Partial<Pick<RemoteRegistry, "complete">>;
	sessionManager: { getEntries(): { type: string; customType?: string; data?: unknown }[] };
};

function findModel(ctx: CommandContext, provider: string, id: string): Model<Api> | undefined {
	return ctx.modelRegistry.find(provider, id) ?? ctx.modelRegistry.getAll().find((model) => model.provider === provider && model.id === id);
}

async function oMlxStatus(config: RouterConfig): Promise<string> {
	try {
		const response = await fetch(`${config.serverUrl.replace(/\/$/, "")}/v1/models`, {
			headers: { authorization: `Bearer ${config.apiKey}` },
			signal: AbortSignal.timeout(2000),
		});
		if (response.status === 401) return `reachable, but the API key was rejected (HTTP 401)`;
		if (!response.ok) return `reachable, HTTP ${response.status}`;
		const body = (await response.json()) as { data?: { id: string }[] };
		const ids = body.data?.map((model) => model.id) ?? [];
		return ids.includes(config.model) ? `reachable, model ${config.model} is loaded` : `reachable, but model ${config.model} is not listed (found: ${ids.join(", ") || "none"})`;
	} catch (error) {
		return `not reachable (${String(error).replace(/^\w*Error: /, "")})`;
	}
}

export async function handleCommand(pi: ExtensionAPI, args: string, ctx: CommandContext): Promise<void> {
	const say = (message: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(message, level);
	const [command = "", ...rest] = args.trim().split(/\s+/);
	const { provider, id } = DEFAULTS.virtual;

	switch (command) {
		case "on": {
			const router = findModel(ctx, provider, id);
			if (!router) return say(`${provider}/${id} is not registered`, "error");
			const current = ctx.model;
			if (current && !(current.provider === provider && current.id === id)) {
				runtime.previous = { provider: current.provider, id: current.id };
				pi.appendEntry(STATE_ENTRY, { ...runtime });
			}
			if (!(await pi.setModel(router))) return say(`could not select ${provider}/${id}`, "error");
			return say(`omlx-router on: ${provider}/${id} selected${runtime.previous ? ` (was ${runtime.previous.provider}/${runtime.previous.id})` : ""}`);
		}
		case "off": {
			const target = runtime.previous && findModel(ctx, runtime.previous.provider, runtime.previous.id);
			if (!target) return say("no earlier model is remembered; pick one with /model", "warning");
			if (!(await pi.setModel(target))) return say(`could not select ${target.provider}/${target.id}`, "error");
			return say(`omlx-router off: back on ${target.provider}/${target.id}`);
		}
		case "classifier": {
			const value = rest[0];
			if (value === "test") {
				const config = loadConfig();
				const prompt = rest.slice(1).join(" ");
				if (rest[1] === "remote") return say(await testRemoteClassifier(config, rest.slice(2).join(" ") || TEST_PROMPT, ctx.modelRegistry as unknown as RemoteRegistry));
				const result = await testClassifier(config, prompt || TEST_PROMPT, classifierOn(config));
				return say(result.lines.join("\n"), result.ok ? "info" : "error");
			}
			if (value !== "on" && value !== "off") return say("usage: /omlx-router classifier on|off|test [prompt]", "warning");
			runtime.classifier = value === "on";
			pi.appendEntry(STATE_ENTRY, { ...runtime });
			return say(
				value === "on"
					? "classifier on: new prompts are classified by oMLX"
					: `classifier off: no oMLX calls; rules, then default (${loadConfig().fallbackTier}) decide`,
			);
		}
		case "status": {
			const config = loadConfig();
			const selected = ctx.model?.provider === provider && ctx.model?.id === id;
			const source = runtime.classifier === undefined ? "config" : "set with /omlx-router";
			return say(
				[
					`router:      ${selected ? "selected" : "not selected"} (${provider}/${id})`,
					`classifier:  ${classifierOn(config) ? "on" : "off"} (${source})`,
					`oMLX:        ${config.serverUrl}: ${await oMlxStatus(config)}`,
					`remote:      ${config.remote ? `${config.remote.model} for prompts over ${config.localMaxChars} characters` : "not configured; long prompts stay on oMLX"}`,
					`categories:  ${Object.keys(config.tiers).join(", ")}; default ${config.fallbackTier}; ${config.rules.length} rules`,
					`config:      ${configPath()}`,
				].join("\n"),
			);
		}
		case "test": {
			const prompt = rest.join(" ");
			if (!prompt) return say("usage: /omlx-router test <prompt>", "warning");
			const config = loadConfig();
			const started = performance.now();
			const remote = config.remote ? (text: string) => classifyRemote(config, text, ctx.modelRegistry as unknown as RemoteRegistry) : undefined;
			const outcome = await chooseTier(config, prompt, undefined, false, classifierOn(config), remote);
			const model = pickModel(config, outcome.tier);
			const how = outcome.state?.source ?? "sticky";
			const confidence = outcome.state?.confidence === undefined ? "" : ` ${outcome.state.confidence.toFixed(2)}`;
			return say(`${outcome.tier} via ${how}${confidence} (${Math.round(performance.now() - started)} ms) -> ${model.provider}/${model.id}`);
		}
		default:
			return say(HELP, command ? "warning" : "info");
	}
}
