import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { chooseTier, pickModel, type Decision } from "../extensions/omlx-router.ts";
import { assertNoUnmockedCalls, blockNetwork, fakeOmlx, makeConfig, makeConfigWithRemote, type RecordedRequest } from "./helpers.ts";

const realError = console.error;
let warnings: string[] = [];
beforeEach(() => {
	warnings = [];
	console.error = (message: string) => void warnings.push(String(message));
});
afterEach(() => {
	console.error = realError;
	blockNetwork();
	assertNoUnmockedCalls();
});

const remoteSays = (tier: string, calls: string[] = []) => async (prompt: string): Promise<Decision> => {
	calls.push(prompt);
	return { tier, confidence: 1, probabilities: { [tier]: 1 } };
};
const remoteFails = (calls: string[] = []) => async (prompt: string): Promise<Decision> => {
	calls.push(prompt);
	throw new Error("HTTP 500");
};

describe("chooseTier: rules, follow-ups and the local classifier", () => {
	it("a matching rule decides, and no model is called", async () => {
		const omlx = fakeOmlx();
		const outcome = await chooseTier(makeConfig(), "do a code review of this", undefined, false);
		assert.deepEqual(outcome, { tier: "frontier", state: { tier: "frontier", source: "regex" } });
		assert.equal(omlx.requests.length, 0);
	});

	it("a rule wins over the follow-up shortcut and over the remote classifier", async () => {
		const omlx = fakeOmlx();
		const calls: string[] = [];
		const config = makeConfigWithRemote();
		const outcome = await chooseTier(config, `fix lint ${"x".repeat(200)}`, { tier: "general", source: "classifier" }, true, true, remoteSays("frontier", calls));
		assert.equal(outcome.tier, "quick");
		assert.equal(calls.length, 0);
		assert.equal(omlx.requests.length, 0);
	});

	it("a short reply keeps the current category without calling anything", async () => {
		const omlx = fakeOmlx();
		const outcome = await chooseTier(makeConfig(), "yes, do it", { tier: "frontier", source: "classifier" }, true);
		assert.deepEqual(outcome, { tier: "frontier" });
		assert.equal(omlx.requests.length, 0);
	});

	it("does not treat a prompt as a follow-up when there is no earlier answer, no stored tier, or it is too long", async () => {
		const state = { tier: "frontier", source: "classifier" } as const;
		for (const args of [
			["yes, do it", state, false],
			["yes, do it", undefined, true],
			["a prompt that is longer than twenty chars", state, true],
		] as const) {
			const omlx = fakeOmlx({ tier: "quick" });
			const outcome = await chooseTier(makeConfig(), args[0], args[1], args[2]);
			assert.equal(outcome.tier, "quick", `should classify: ${args[0]}`);
			assert.equal(omlx.requests.length, 1);
			blockNetwork();
		}
	});

	it("stickyFollowUps: false classifies every prompt", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const config = makeConfig({ classifier: { stickyFollowUps: false } });
		const outcome = await chooseTier(config, "yes", { tier: "frontier", source: "classifier" }, true);
		assert.equal(outcome.tier, "quick");
		assert.equal(omlx.requests.length, 1);
	});

	it("uses the classifier's category when it is confident enough", async () => {
		fakeOmlx({ tier: "frontier", confidence: 0.84 });
		const outcome = await chooseTier(makeConfig(), "design a retry strategy", undefined, false);
		assert.deepEqual(outcome, { tier: "frontier", state: { tier: "frontier", source: "classifier", confidence: 0.84 } });
	});

	it("accepts a confidence exactly at minConfidence", async () => {
		fakeOmlx({ tier: "quick", confidence: 0.6 });
		const outcome = await chooseTier(makeConfig(), "something", undefined, false);
		assert.equal(outcome.state?.source, "classifier");
	});

	it("falls back to the default category when the classifier is unsure", async () => {
		fakeOmlx({ tier: "frontier", confidence: 0.45 });
		const outcome = await chooseTier(makeConfig(), "something", undefined, false);
		assert.deepEqual(outcome, { tier: "general", state: { tier: "general", source: "fallback" } });
		assert.match(warnings.join("\n"), /classifier unsure \(frontier at 0\.45 < 0\.6\); using general/);
	});

	it("falls back to the default category when oMLX is down", async () => {
		fakeOmlx({ networkError: "fetch failed" });
		const outcome = await chooseTier(makeConfig(), "something", undefined, false);
		assert.deepEqual(outcome.state, { tier: "general", source: "fallback" });
		assert.match(warnings.join("\n"), /classifier failed: .*fetch failed; using general/);
	});

	it("never calls a classifier when it is switched off", async () => {
		const omlx = fakeOmlx();
		const calls: string[] = [];
		const config = makeConfigWithRemote();
		const outcome = await chooseTier(config, "x".repeat(500), undefined, false, false, remoteSays("frontier", calls));
		assert.deepEqual(outcome.state, { tier: "general", source: "fallback" });
		assert.equal(omlx.requests.length, 0);
		assert.equal(calls.length, 0);
	});

	it("honours classifier.enabled: false from the config", async () => {
		const omlx = fakeOmlx();
		const outcome = await chooseTier(makeConfig({ classifier: { enabled: false } }), "something", undefined, false);
		assert.equal(outcome.state?.source, "fallback");
		assert.equal(omlx.requests.length, 0);
	});
});

describe("chooseTier: long prompts and the hosted classifier", () => {
	const longPrompt = "z".repeat(101); // localMaxChars is 100 in the fixture
	const ofLength = (n: number) => "z".repeat(n);

	it("sends a prompt longer than localMaxChars to the hosted model, not oMLX", async () => {
		const omlx = fakeOmlx();
		const calls: string[] = [];
		const outcome = await chooseTier(makeConfigWithRemote(), longPrompt, undefined, false, true, remoteSays("frontier", calls));
		assert.deepEqual(outcome, { tier: "frontier", state: { tier: "frontier", source: "remote" } });
		assert.deepEqual(calls, [longPrompt]);
		assert.equal(omlx.requests.length, 0);
	});

	it("keeps a prompt of exactly localMaxChars on oMLX", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const calls: string[] = [];
		const outcome = await chooseTier(makeConfigWithRemote(), ofLength(100), undefined, false, true, remoteSays("frontier", calls));
		assert.equal(outcome.state?.source, "classifier");
		assert.equal(calls.length, 0);
		assert.equal(omlx.requests.length, 1);
	});

	it("keeps short prompts on oMLX even when a hosted model is configured", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const calls: string[] = [];
		await chooseTier(makeConfigWithRemote(), "short prompt", undefined, false, true, remoteSays("frontier", calls));
		assert.equal(calls.length, 0);
		assert.equal(omlx.requests.length, 1);
	});

	it("when the hosted model fails, oMLX reads only the first localMaxChars characters", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const calls: string[] = [];
		const outcome = await chooseTier(makeConfigWithRemote(), ofLength(400), undefined, false, true, remoteFails(calls));
		assert.equal(calls.length, 1);
		assert.deepEqual(outcome.state, { tier: "quick", source: "classifier", confidence: 0.9 });
		assert.match(warnings.join("\n"), /remote classifier failed: HTTP 500; trying the local classifier on the first 100 characters/);
		const sent = (omlx.requests as RecordedRequest[])[0].body.state.prompt as string;
		assert.equal(sent.length, 100);
	});

	it("when both fail, the default category is used", async () => {
		fakeOmlx({ networkError: "fetch failed" });
		const outcome = await chooseTier(makeConfigWithRemote(), longPrompt, undefined, false, true, remoteFails());
		assert.deepEqual(outcome.state, { tier: "general", source: "fallback" });
	});

	it("without a hosted model, a long prompt stays on oMLX and is cut to maxPromptChars", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const outcome = await chooseTier(makeConfig({ classifier: { maxPromptChars: 50 } }), ofLength(400), undefined, false, true, remoteSays("frontier"));
		assert.equal(outcome.state?.source, "classifier");
		assert.equal((omlx.requests[0].body.state.prompt as string).length, 50);
	});

	it("is not used when no hosted classifier function is supplied", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		await chooseTier(makeConfigWithRemote(), longPrompt, undefined, false, true, undefined);
		assert.equal(omlx.requests.length, 1);
	});
});

describe("pickModel", () => {
	it("takes the first model of a category with the first strategy", () => {
		assert.deepEqual(pickModel(makeConfig(), "frontier"), { provider: "openrouter", id: "anthropic/claude-opus-5.5" });
	});

	it("splits the provider from a model id that has slashes", () => {
		assert.deepEqual(pickModel(makeConfig(), "quick"), { provider: "openrouter", id: "anthropic/claude-haiku-5.5" });
	});

	it("picks at random with the random strategy", (t) => {
		const config = makeConfig({ strategy: "random" });
		t.mock.method(Math, "random", () => 0);
		assert.equal(pickModel(config, "quick").id, "anthropic/claude-haiku-5.5");
		t.mock.method(Math, "random", () => 0.99);
		assert.equal(pickModel(config, "quick").id, "z-ai/glm-5.4");
	});

	it("lets categoryStrategies override the global strategy per category", (t) => {
		const config = makeConfig({ strategy: "first", categoryStrategies: { quick: "random" } });
		t.mock.method(Math, "random", () => 0.99);
		assert.equal(pickModel(config, "quick").id, "z-ai/glm-5.4");
		assert.equal(pickModel(config, "frontier").id, "anthropic/claude-opus-5.5");
	});

	it("uses the default category's models for an empty or unknown category", () => {
		const config = makeConfig({ models: { quick: ["p/q"], general: ["p/g"], frontier: [] } });
		assert.equal(pickModel(config, "frontier").id, "g");
		assert.equal(pickModel(config, "nope").id, "g");
	});

	it("uses the router's provider for a model name without one", () => {
		const config = makeConfig({ models: { quick: ["bare-model"], general: ["bare-model"], frontier: ["bare-model"] } });
		assert.deepEqual(pickModel(config, "quick"), { provider: "omlx", id: "bare-model" });
	});

	it("throws when neither the category nor the default has a model", () => {
		const config = makeConfig({ models: { quick: [], general: [], frontier: [] } });
		assert.throws(() => pickModel(config, "quick"), /no models configured/);
	});
});
