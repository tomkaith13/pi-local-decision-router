import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildConfig, matchRule } from "../extensions/omlx-router.ts";
import { HAIKU, makeConfig, makeConfigWithRemote, rawConfig } from "./helpers.ts";
import { assertNoUnmockedCalls } from "./helpers.ts";

afterEach(() => assertNoUnmockedCalls());

describe("buildConfig", () => {
	let warnings: string[];
	const realError = console.error;
	beforeEach(() => {
		warnings = [];
		console.error = (message: string) => void warnings.push(String(message));
	});
	afterEach(() => {
		console.error = realError;
	});

	it("uses the built-in defaults for every omitted key", () => {
		const config = buildConfig({ models: { quick: ["p/a"], general: ["p/b"], frontier: ["p/c"] } }, {}, "/x.json");
		assert.equal(config.fallbackTier, "general");
		assert.equal(config.strategy, "first");
		assert.equal(config.minConfidence, 0.6);
		assert.equal(config.timeoutMs, 5000);
		assert.equal(config.localMaxChars, 10_000);
		assert.equal(config.maxPromptChars, 16_000);
		assert.equal(config.stickyFollowUps, true);
		assert.equal(config.followUpMaxChars, 60);
		assert.equal(config.classifierEnabled, true);
		assert.equal(config.remote, undefined);
		assert.deepEqual(config.virtual, { provider: "omlx", id: "auto", name: "Auto (oMLX)" });
	});

	it("takes models, rules and strategies from bifrost.json when the router config omits them", () => {
		const config = buildConfig(
			{ default: "quick" },
			{
				models: { quick: ["p/a"], general: ["p/b"] },
				strategy: "random",
				categoryStrategies: { quick: "first" },
				rules: [{ pattern: "hello", model: "quick" }],
			},
			"/x.json",
		);
		assert.deepEqual(config.tiers, { quick: ["p/a"], general: ["p/b"] });
		assert.equal(config.strategy, "random");
		assert.deepEqual(config.categoryStrategies, { quick: "first" });
		assert.deepEqual(config.rules, [{ pattern: "hello", tier: "quick" }]);
	});

	it("prefers the router config over bifrost.json", () => {
		const config = buildConfig(rawConfig(), { models: { other: ["p/z"] }, rules: [{ pattern: "x", model: "other" }], strategy: "random" }, "/x.json");
		assert.ok("frontier" in config.tiers);
		assert.ok(!("other" in config.tiers));
		assert.equal(config.strategy, "first");
		assert.equal(config.rules.length, 2);
	});

	it("rejects a config with no model categories", () => {
		assert.throws(() => buildConfig({}, {}, "/x.json"), /no model categories/);
		assert.throws(() => buildConfig({ models: {} }, {}, "/x.json"), /no model categories/);
	});

	it("rejects a default category that does not exist", () => {
		assert.throws(() => buildConfig(rawConfig({ default: "nope" }), {}, "/x.json"), /default category "nope"/);
	});

	it("uses configured category descriptions, then built-in ones, then the category name", () => {
		const config = buildConfig({ models: { quick: ["p/a"], general: ["p/b"], odd: ["p/c"] }, default: "general", classifier: { criteria: { quick: "custom quick" } } }, {}, "/x.json");
		assert.equal(config.criteria.quick, "custom quick");
		assert.match(config.criteria.general, /Everyday software work/);
		assert.equal(config.criteria.odd, "odd");
	});

	it("warns about a rule that names an unknown category, and never matches it", () => {
		const config = buildConfig(rawConfig({ rules: [{ pattern: "hello", model: "ghost" }] }), {}, "/x.json");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /unknown category "ghost"/);
		assert.equal(matchRule(config, "hello there"), undefined);
	});

	it("switches the classifier off from either level", () => {
		assert.equal(buildConfig(rawConfig({ enabled: false }), {}, "/x.json").classifierEnabled, false);
		assert.equal(buildConfig(rawConfig({ classifier: { enabled: false } }), {}, "/x.json").classifierEnabled, false);
	});

	it("enables the hosted classifier only when remote.model is set, with defaults for the rest", () => {
		assert.equal(makeConfig().remote, undefined);
		assert.equal(buildConfig(rawConfig({ classifier: { remote: {} } }), {}, "/x.json").remote, undefined);
		const remote = buildConfig(rawConfig({ classifier: { remote: { model: HAIKU } } }), {}, "/x.json").remote;
		assert.deepEqual(remote, { model: HAIKU, timeoutMs: 20_000, maxPromptChars: 40_000 });
		assert.equal(makeConfigWithRemote().remote?.model, HAIKU);
	});
});

describe("matchRule", () => {
	const config = makeConfig();

	it("returns the category of the first matching rule, ignoring case", () => {
		assert.equal(matchRule(config, "please do a CODE REVIEW"), "frontier");
		assert.equal(matchRule(config, "write a commit message"), "quick");
	});

	it("returns undefined when no rule matches", () => {
		assert.equal(matchRule(config, "implement the feature"), undefined);
	});

	it("uses the first rule when several match", () => {
		assert.equal(matchRule(config, "commit message for the security audit"), "quick");
	});
});
