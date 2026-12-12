/**
 * Runs sample prompts through the omlx-router tier selection and prints the
 * result of each stage (regex rule, classifier, fallback) next to an expected
 * tier, so the tier descriptions and thresholds can be tuned offline.
 *
 *   node --experimental-strip-types scripts/eval-omlx-router.ts [prompts.json]
 *
 * prompts.json is a list of { prompt, expected }. Without it, the built-in
 * samples run. The config is loaded the same way as the extension. Set
 * OMLX_ROUTER_NO_RULES=1 to skip the regex rules and test the classifier alone.
 */
import { readFileSync } from "node:fs";
import { classify, loadConfig, matchRule } from "../extensions/omlx-router.ts";

interface Sample {
	prompt: string;
	expected?: string;
}

const SAMPLES: Sample[] = [
	// quick
	{ prompt: "/commit", expected: "quick" },
	{ prompt: "write a conventional commit message for the staged changes", expected: "quick" },
	{ prompt: "convert this JSON to YAML:\n{\"a\": 1, \"b\": [1, 2]}", expected: "quick" },
	{ prompt: "fix the eslint errors in src/auth.ts", expected: "quick" },
	{ prompt: "what does the `??` operator do in TypeScript?", expected: "quick" },
	{ prompt: "proofread this README paragraph and fix the grammar", expected: "quick" },
	// general
	{ prompt: "add a --dry-run flag to the local CLI that skips publishing", expected: "general" },
	{ prompt: "the test test_dismissals.py fails on main with a KeyError, can you fix it", expected: "general" },
	{ prompt: "write unit tests for the pricing table loader in metrics/pricing.py", expected: "general" },
	{ prompt: "explain how the orchestrator and adjudicator interact in this repo", expected: "general" },
	{ prompt: "refactor repo_config.py to use a dataclass for the subagent allowlist", expected: "general" },
	// frontier
	{ prompt: "review this pull request for security issues and race conditions", expected: "frontier" },
	{ prompt: "design a retry and circuit-breaker strategy for the LLM registry failures across subagents", expected: "frontier" },
	{ prompt: "plan a migration of the review pipeline from Gemini-only to provider-agnostic model routing", expected: "frontier" },
	{ prompt: "debug why the review run deadlocks intermittently under concurrent PR updates", expected: "frontier" },
];

async function main(): Promise<void> {
	const samples: Sample[] = process.argv[2] ? (JSON.parse(readFileSync(process.argv[2], "utf8")) as Sample[]) : SAMPLES;
	const config = process.env.OMLX_ROUTER_NO_RULES ? { ...loadConfig(), rules: [] } : loadConfig();
	console.log(`model ${config.model} at ${config.serverUrl}; tiers ${Object.keys(config.tiers).join(", ")}; minConfidence ${config.minConfidence}\n`);

	let correct = 0;
	for (const { prompt, expected } of samples) {
		const label = prompt.replace(/\s+/g, " ").slice(0, 60);
		const rule = matchRule(config, prompt);
		if (rule) {
			correct += Number(rule === expected);
			console.log(`${mark(rule === expected)} ${rule.padEnd(8)} rule               ${label}`);
			continue;
		}

		const started = performance.now();
		try {
			const decision = await classify(config, prompt);
			const accepted = decision.confidence >= config.minConfidence;
			const tier = accepted ? decision.tier : config.fallbackTier;
			correct += Number(tier === expected);
			const probabilities = Object.entries(decision.probabilities)
				.map(([tier, probability]) => `${tier} ${probability.toFixed(2)}`)
				.join("  ");
			console.log(
				`${mark(tier === expected)} ${tier.padEnd(8)} ${(accepted ? "classifier" : "low confidence, fallback").padEnd(22)}` +
					` ${decision.confidence.toFixed(2)}  ${Math.round(performance.now() - started)}ms  ${label}\n           ${probabilities}`,
			);
		} catch (error) {
			correct += Number(config.fallbackTier === expected);
			console.log(`${mark(false)} ${config.fallbackTier.padEnd(8)} error: ${String(error).replace(/^Error: /, "")}  ${label}`);
		}
	}
	console.log(`\n${correct}/${samples.length} match the expected tier`);
}

function mark(ok: boolean): string {
	return ok ? "✓" : "✗";
}

void main();
