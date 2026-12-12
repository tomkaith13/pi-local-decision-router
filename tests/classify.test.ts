import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { classify } from "../extensions/omlx-router.ts";
import { assertNoUnmockedCalls, blockNetwork, fakeOmlx, forgetUnmockedCalls, hangingFetch, makeConfig, restoreNetwork } from "./helpers.ts";

afterEach(() => {
	blockNetwork();
	assertNoUnmockedCalls();
});

describe("classify (local oMLX decision model)", () => {
	it("asks one choice question with the categories as options", async () => {
		const omlx = fakeOmlx({ tier: "frontier", confidence: 0.84, probabilities: { quick: 0.02, general: 0.14, frontier: 0.84 } });
		const config = makeConfig();
		const decision = await classify(config, "design a replication scheme");

		assert.equal(omlx.requests.length, 1);
		const [request] = omlx.requests;
		assert.equal(request.url, "http://omlx.test:8686/v1/systemone");
		assert.equal(request.method, "POST");
		assert.equal(request.headers.authorization, "Bearer test-key");
		assert.equal(request.body.model, "clef-flash-4bit");
		assert.deepEqual(request.body.state, { prompt: "design a replication scheme" });
		assert.equal(request.body.questions.tier.type, "choice");
		assert.deepEqual(request.body.questions.tier.criteria, { quick: "trivial things", general: "everyday coding", frontier: "hard and risky work" });
		assert.deepEqual(decision, { tier: "frontier", confidence: 0.84, probabilities: { quick: 0.02, general: 0.14, frontier: 0.84 } });
	});

	it("tolerates a trailing slash in serverUrl", async () => {
		const omlx = fakeOmlx();
		await classify(makeConfig({ classifier: { serverUrl: "http://omlx.test:8686/" } }), "hi");
		assert.equal(omlx.requests[0].url, "http://omlx.test:8686/v1/systemone");
	});

	it("sends at most maxPromptChars characters", async () => {
		const omlx = fakeOmlx();
		await classify(makeConfig({ classifier: { maxPromptChars: 50 } }), "x".repeat(400));
		assert.equal(omlx.requests[0].body.state.prompt.length, 50);
	});

	it("rejects a non-OK response, naming the status", async () => {
		fakeOmlx({ status: 401 });
		await assert.rejects(classify(makeConfig(), "hi"), /oMLX HTTP 401/);
	});

	it("rejects an answer from a different model than configured", async () => {
		fakeOmlx({ echoModel: "something-else" });
		await assert.rejects(classify(makeConfig(), "hi"), /unexpected \/v1\/systemone response/);
	});

	it("rejects a category the config does not know", async () => {
		fakeOmlx({ tier: "mystery" });
		await assert.rejects(classify(makeConfig(), "hi"), /unknown tier "mystery"/);
	});

	it("rejects an answer without a confidence", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ model: "clef-flash-4bit", answers: { tier: { type: "choice", choice: "quick" } } }))) as typeof fetch;
		await assert.rejects(classify(makeConfig(), "hi"), /no confidence/);
	});

	it("rejects a response that is not JSON", async () => {
		globalThis.fetch = (async () => new Response("<html>oops</html>")) as typeof fetch;
		await assert.rejects(classify(makeConfig(), "hi"));
	});

	it("propagates a connection failure", async () => {
		fakeOmlx({ networkError: "fetch failed" });
		await assert.rejects(classify(makeConfig(), "hi"), /fetch failed/);
	});

	it("gives up after timeoutMs", async () => {
		hangingFetch();
		const started = Date.now();
		await assert.rejects(classify(makeConfig({ classifier: { timeoutMs: 30 } }), "hi"));
		assert.ok(Date.now() - started < 1000, "should abort quickly");
	});

	it("aborts when the caller's signal aborts", async () => {
		hangingFetch();
		const controller = new AbortController();
		const pending = classify(makeConfig({ classifier: { timeoutMs: 5000 } }), "hi", { signal: controller.signal });
		controller.abort(new Error("user cancelled"));
		await assert.rejects(pending);
	});
});

it("the network guard blocks unstubbed calls", async () => {
	restoreNetwork();
	blockNetwork();
	await assert.rejects(fetch("http://example.com"), /unmocked network call/);
	assert.throws(() => assertNoUnmockedCalls(), /unmocked network call\(s\): http:\/\/example\.com/);
	forgetUnmockedCalls();
});
