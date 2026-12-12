/**
 * omlx-router: a virtual model that picks a model tier for each new user
 * prompt and routes the request to a physical model from that tier.
 *
 * The tier is chosen by a decision model served by a local oMLX server
 * (POST /v1/systemone). Regex rules run first and short follow-ups keep the
 * tier of the turn they belong to. If the classifier fails or is unsure, the
 * request goes to the fallback tier. Prompts longer than `classifier.localMaxChars`
 * can instead go to a hosted chat model (`classifier.remote`), because the local
 * model slows down on long input.
 *
 * Config: ~/.pi/agent/omlx-router.json (path override: OMLX_ROUTER_CONFIG),
 * shaped like ~/.pi/agent/bifrost.json. `models` and `rules` default to
 * bifrost.json when omitted. See omlx-router.example.json.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, loadConfig } from "./omlx-router/config.ts";
import { debug } from "./omlx-router/log.ts";
import { classifyRemote } from "./omlx-router/remote.ts";
import { chooseTier, lastUserText, routeTo, type RouterState } from "./omlx-router/routing.ts";
import { classifierOn, runtime, STATE_ENTRY, type RuntimeState } from "./omlx-router/state.ts";
import { handleCommand, SUBCOMMANDS, type CommandContext } from "./omlx-router/commands.ts";

// Public API. The tests and scripts/eval-omlx-router.ts import from this file.
export * from "./omlx-router/config.ts";
export * from "./omlx-router/classify.ts";
export * from "./omlx-router/remote.ts";
export * from "./omlx-router/routing.ts";
export * from "./omlx-router/diagnostics.ts";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("omlx-router", {
		description: "Turn the oMLX router on or off, switch its classifier, show status, or test a prompt",
		getArgumentCompletions: (prefix: string) => {
			const items = SUBCOMMANDS.filter((sub) => sub.startsWith(prefix.trimStart())).map((sub) => ({ value: sub, label: sub }));
			return items.length > 0 ? items : null;
		},
		handler: (args: string, ctx: unknown) => handleCommand(pi, args, ctx as CommandContext),
	});

	// Restore the switches after a restart, reload or resume.
	pi.on("session_start", (_event, ctx) => {
		const entries = (ctx as unknown as CommandContext).sessionManager.getEntries();
		const saved = entries.findLast((entry) => entry.type === "custom" && entry.customType === STATE_ENTRY)?.data as RuntimeState | undefined;
		runtime.classifier = saved?.classifier;
		runtime.previous = saved?.previous;
	});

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
			const remote = config.remote ? (text: string) => classifyRemote(config, text, ctx.modelRegistry, request.signal) : undefined;
			const outcome = await chooseTier(config, lastUserText(request.messages), request.state, Boolean(request.previous), classifierOn(config), remote);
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
