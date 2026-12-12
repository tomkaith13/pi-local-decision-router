import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import extension, { loadConfig, testClassifier } from "../extensions/omlx-router.ts";
import { HAIKU, assertNoUnmockedCalls, blockNetwork, fakeOmlx, fakePi, fakeRegistry, makeConfig, rawConfig, useConfigFile } from "./helpers.ts";

const realError = console.error;

beforeEach(() => {
	console.error = () => {}; // the router warns on fallbacks; the tests assert behaviour, not log lines
});
afterEach(() => {
	console.error = realError;
	blockNetwork();
	assertNoUnmockedCalls();
});

/** Load the extension against a fake pi, with the router config written to a temp file. */
async function setup(config = rawConfig(), registry = fakeRegistry()) {
	useConfigFile(config);
	const fake = fakePi();
	extension(fake.pi as never);
	await fake.startSession(); // resets the runtime switches, as pi does on startup
	const router = fake.virtualModels[0];
	/** Call route() like pi does. */
	const route = (request: Record<string, unknown>) =>
		router.route({ model: router, thinkingLevel: "medium", reason: "user", messages: [], ...request }, { modelRegistry: registry });
	return { ...fake, registry, route, router };
}

const userMessage = (text: string) => ({ role: "user", content: text });
/** What pi would store: it serialises the entry, which drops keys that are undefined. */
const stored = (entry?: { data?: unknown }) => JSON.parse(JSON.stringify(entry?.data ?? null));
const withRemote = () => rawConfig({ classifier: { remote: { model: HAIKU, timeoutMs: 200, maxPromptChars: 300 } } });

describe("registration", () => {
	it("registers the omlx/auto virtual model and the /omlx-router command", async () => {
		const { virtualModels, commands } = await setup();
		assert.equal(virtualModels.length, 1);
		assert.equal(virtualModels[0].provider, "omlx");
		assert.equal(virtualModels[0].id, "auto");
		assert.deepEqual(virtualModels[0].thinkingLevels, ["off", "low", "medium", "high", "xhigh"]);
		assert.ok(commands["omlx-router"]);
	});

	it("completes subcommands", async () => {
		const { commands } = await setup();
		const complete = commands["omlx-router"].getArgumentCompletions;
		assert.deepEqual(
			complete("cl").map((item: { value: string }) => item.value),
			["classifier on", "classifier off", "classifier test", "classifier test remote"],
		);
		assert.deepEqual(complete("st").map((item: { value: string }) => item.value), ["status"]);
		assert.equal(complete("zzz"), null);
		assert.equal(complete("").length, 8);
	});
});

describe("route()", () => {
	it("classifies a new prompt and routes to the first model of that category", async () => {
		const omlx = fakeOmlx({ tier: "frontier", confidence: 0.9 });
		const { route, registry } = await setup();
		const result = await route({ messages: [userMessage("design a retry strategy")], thinkingLevel: "high" });
		assert.deepEqual(result.model, registry.find("openrouter", "anthropic/claude-opus-5.5"));
		assert.equal(result.thinkingLevel, "high");
		assert.deepEqual(result.state, { tier: "frontier", source: "classifier", confidence: 0.9 });
		assert.equal(omlx.requests.length, 1);
	});

	it("reads the text of the last user message, including content blocks", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const { route } = await setup();
		await route({
			messages: [
				userMessage("an earlier prompt"),
				{ role: "assistant", content: "ok" },
				{ role: "user", content: [{ type: "text", text: "first part" }, { type: "image", data: "..." }, { type: "text", text: "second part" }] },
			],
		});
		assert.equal(omlx.requests[0].body.state.prompt, "first part\nsecond part");
	});

	it("uses a regex rule without calling any model", async () => {
		const omlx = fakeOmlx();
		const { route, registry } = await setup();
		const result = await route({ messages: [userMessage("please do a code review")] });
		assert.deepEqual(result.model, registry.find("openrouter", "anthropic/claude-opus-5.5"));
		assert.equal(result.state.source, "regex");
		assert.equal(omlx.requests.length, 0);
		assert.equal(registry.completeCalls.length, 0);
	});

	it("sends a long prompt to the hosted classifier instead of oMLX", async () => {
		const omlx = fakeOmlx();
		const registry = fakeRegistry({ reply: "frontier" });
		const { route } = await setup(withRemote(), registry);
		const result = await route({ messages: [userMessage("z".repeat(150))] });
		assert.equal(result.state.source, "remote");
		assert.equal(registry.completeCalls.length, 1);
		assert.equal(omlx.requests.length, 0);
		assert.equal(result.model.id, "anthropic/claude-opus-5.5");
	});

	it("keeps the model that already answered for tool follow-ups", async () => {
		const omlx = fakeOmlx();
		const { route, registry } = await setup();
		const previous = { model: registry.find("openrouter", "z-ai/glm-5.4"), thinkingLevel: "low" };
		const result = await route({ reason: "continuation", previous, messages: [userMessage("x")] });
		assert.deepEqual(result, { model: previous.model, thinkingLevel: "low" });
		assert.equal(omlx.requests.length, 0);
	});

	it("retries on the model that failed", async () => {
		const omlx = fakeOmlx();
		const { route, registry } = await setup();
		const failed = { model: registry.find("openrouter", "anthropic/claude-opus-5.5"), thinkingLevel: "high", message: {} };
		const previous = { model: registry.find("openrouter", "z-ai/glm-5.4") };
		const result = await route({ reason: "retry", failed, previous, messages: [] });
		assert.equal(result.model, failed.model);
		assert.equal(result.thinkingLevel, "high");
		assert.equal(omlx.requests.length, 0);
	});

	it("uses the stored category for a continuation that has no earlier answer", async () => {
		const { route } = await setup();
		const result = await route({ reason: "continuation", state: { tier: "frontier", source: "classifier" }, messages: [] });
		assert.equal(result.model.id, "anthropic/claude-opus-5.5");
	});

	it("uses the default category for a request outside the agent loop with no state", async () => {
		const { route } = await setup();
		const result = await route({ reason: "direct", messages: [] });
		assert.equal(result.model.id, "anthropic/claude-sonnet-5.5");
	});

	it("falls back to the default category when oMLX is down", async () => {
		fakeOmlx({ networkError: "fetch failed" });
		const { route } = await setup();
		const result = await route({ messages: [userMessage("something")] });
		assert.equal(result.model.id, "anthropic/claude-sonnet-5.5");
		assert.equal(result.state.source, "fallback");
	});

	it("fails clearly when the chosen model is not in the catalog", async () => {
		fakeOmlx({ tier: "frontier" });
		const { route } = await setup(rawConfig(), fakeRegistry({ catalog: ["omlx/auto"] }));
		await assert.rejects(route({ messages: [userMessage("something")] }), /openrouter\/anthropic\/claude-opus-5\.5 is not in the catalog/);
	});

	it("fails clearly when the chosen model has no credentials", async () => {
		fakeOmlx({ tier: "frontier" });
		const { route } = await setup(rawConfig(), fakeRegistry({ noAuth: ["openrouter/anthropic/claude-opus-5.5"] }));
		await assert.rejects(route({ messages: [userMessage("something")] }), /has no credentials/);
	});
});

describe("/omlx-router commands", () => {
	it("shows the help with no or an unknown subcommand", async () => {
		const { run } = await setup();
		const [help] = await run("");
		assert.equal(help.level, "info");
		for (const word of ["on", "off", "classifier on|off", "classifier test", "classifier test remote", "status", "test <prompt>"]) {
			assert.ok(help.message.includes(word), word);
		}
		const [unknown] = await run("bogus");
		assert.equal(unknown.level, "warning");
	});

	it("on: selects omlx/auto and remembers the current model", async () => {
		const { run, setCurrentModel, setModelCalls, entries } = await setup();
		setCurrentModel("openrouter/anthropic/claude-haiku-5.5");
		const [note] = await run("on");
		assert.deepEqual(setModelCalls.map((m) => `${m.provider}/${m.id}`), ["omlx/auto"]);
		assert.match(note.message, /omlx\/auto selected \(was openrouter\/anthropic\/claude-haiku-5\.5\)/);
		assert.equal(entries.at(-1)?.customType, "omlx-router");
		assert.deepEqual(stored(entries.at(-1)), { previous: { provider: "openrouter", id: "anthropic/claude-haiku-5.5" } });
	});

	it("on: reports an error when omlx/auto is not registered", async () => {
		const catalog = fakeRegistry({ catalog: ["openrouter/anthropic/claude-haiku-5.5"] });
		const { run } = await setup();
		const [note] = await run("on", catalog);
		assert.equal(note.level, "error");
	});

	it("off: switches back to the remembered model", async () => {
		const { run, setCurrentModel, setModelCalls } = await setup();
		setCurrentModel("openrouter/anthropic/claude-sonnet-5.5");
		await run("on");
		const [note] = await run("off");
		assert.deepEqual(setModelCalls.map((m) => `${m.provider}/${m.id}`), ["omlx/auto", "openrouter/anthropic/claude-sonnet-5.5"]);
		assert.match(note.message, /back on openrouter\/anthropic\/claude-sonnet-5\.5/);
	});

	it("off: says so when no earlier model is remembered", async () => {
		const { run, setModelCalls } = await setup();
		const [note] = await run("off");
		assert.equal(note.level, "warning");
		assert.match(note.message, /pick one with \/model/);
		assert.equal(setModelCalls.length, 0);
	});

	it("classifier off / on: stops and resumes oMLX calls, and saves the switch", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const { run, route, entries } = await setup();

		const [off] = await run("classifier off");
		assert.match(off.message, /classifier off: no oMLX calls/);
		assert.deepEqual(stored(entries.at(-1)), { classifier: false });
		const skipped = await route({ messages: [userMessage("something")] });
		assert.equal(skipped.state.source, "fallback");
		assert.equal(omlx.requests.length, 0);

		const [on] = await run("classifier on");
		assert.match(on.message, /classifier on/);
		assert.deepEqual(stored(entries.at(-1)), { classifier: true });
		const used = await route({ messages: [userMessage("something")] });
		assert.equal(used.state.source, "classifier");
		assert.equal(omlx.requests.length, 1);
	});

	it("classifier off also stops the hosted classifier", async () => {
		fakeOmlx();
		const registry = fakeRegistry();
		const { run, route } = await setup(withRemote(), registry);
		await run("classifier off");
		const result = await route({ messages: [userMessage("z".repeat(500))] });
		assert.equal(result.state.source, "fallback");
		assert.equal(registry.completeCalls.length, 0);
	});

	it("classifier with a bad argument shows usage and changes nothing", async () => {
		const { run, entries } = await setup();
		const [note] = await run("classifier maybe");
		assert.equal(note.level, "warning");
		assert.match(note.message, /usage: \/omlx-router classifier on\|off\|test/);
		assert.equal(entries.length, 0);
	});

	it("restores the switches saved in the session on startup, and clears them on a fresh session", async () => {
		const omlx = fakeOmlx({ tier: "quick" });
		const { route, entries, startSession } = await setup();
		entries.push({ type: "custom", customType: "omlx-router", data: { classifier: false } });
		await startSession();
		assert.equal((await route({ messages: [userMessage("something")] })).state.source, "fallback");
		assert.equal(omlx.requests.length, 0);

		entries.length = 0;
		await startSession();
		assert.equal((await route({ messages: [userMessage("something")] })).state.source, "classifier");
	});

	it("status: reports the switches, oMLX, remote classifier and config", async () => {
		fakeOmlx();
		const { run, setCurrentModel } = await setup(withRemote());
		setCurrentModel("omlx/auto");
		const [note] = await run("status");
		assert.match(note.message, /router: +selected \(omlx\/auto\)/);
		assert.match(note.message, /classifier: +on \(config\)/);
		assert.match(note.message, /reachable, model clef-flash-4bit is loaded/);
		assert.match(note.message, /remote: +openrouter\/anthropic\/claude-haiku-5\.5 for prompts over 100 characters/);
		assert.match(note.message, /categories: +quick, general, frontier; default general; 2 rules/);
	});

	it("status: says when the key is rejected, the model is missing or oMLX is unreachable", async () => {
		const { run } = await setup();
		fakeOmlx({ status: 401 });
		assert.match((await run("status"))[0].message, /API key was rejected \(HTTP 401\)/);
		fakeOmlx({ models: ["another-model"] });
		assert.match((await run("status"))[0].message, /model clef-flash-4bit is not listed \(found: another-model\)/);
		fakeOmlx({ networkError: "fetch failed" });
		assert.match((await run("status"))[0].message, /not reachable \(fetch failed\)/);
	});

	it("status: shows the classifier switch set by the command", async () => {
		fakeOmlx();
		const { run } = await setup();
		await run("classifier off");
		assert.match((await run("status"))[0].message, /classifier: +off \(set with \/omlx-router\)/);
	});

	it("test <prompt>: shows the category, how it was decided, and the model", async () => {
		fakeOmlx({ tier: "frontier", confidence: 0.9 });
		const { run } = await setup();
		assert.match((await run("test design a retry strategy"))[0].message, /^frontier via classifier 0\.90 \(\d+ ms\) -> openrouter\/anthropic\/claude-opus-5\.5$/);
		assert.match((await run("test write a commit message"))[0].message, /^quick via regex .* -> openrouter\/anthropic\/claude-haiku-5\.5$/);
		assert.equal((await run("test"))[0].level, "warning");
	});

	it("test <prompt>: uses the hosted classifier for a long prompt", async () => {
		const omlx = fakeOmlx();
		const registry = fakeRegistry({ reply: "frontier" });
		const { run } = await setup(withRemote(), registry);
		const [note] = await run(`test ${"z".repeat(150)}`, registry);
		assert.match(note.message, /^frontier via remote /);
		assert.equal(registry.completeCalls.length, 1);
		assert.equal(omlx.requests.length, 0);
	});

	it("classifier test: reports each step and succeeds against a working oMLX", async () => {
		const omlx = fakeOmlx({ tier: "frontier", confidence: 0.9 });
		const { run } = await setup();
		const [note] = await run("classifier test");
		assert.equal(note.level, "info");
		for (const text of [
			"✓ config:",
			"✓ oMLX reachable at http://omlx.test:8686, API key accepted",
			'✓ model "clef-flash-4bit" is loaded',
			"as frontier (confidence 0.90",
			"✓ latency:",
			"Connected: the oMLX classifier is working.",
		]) {
			assert.ok(note.message.includes(text), `missing: ${text}\n${note.message}`);
		}
		assert.equal(omlx.requests.filter((r) => r.url.endsWith("/v1/systemone")).length, 2, "one cold and one warm call");
	});

	it("classifier test <prompt>: classifies the prompt it is given", async () => {
		const omlx = fakeOmlx();
		const { run } = await setup();
		await run("classifier test write a haiku");
		assert.equal(omlx.requests.find((r) => r.url.endsWith("/v1/systemone"))?.body.state.prompt, "write a haiku");
	});

	it("classifier test: shows an error when the connection fails", async () => {
		fakeOmlx({ status: 401 });
		const { run } = await setup();
		const [note] = await run("classifier test");
		assert.equal(note.level, "error");
		assert.match(note.message, /rejected the API key/);
	});

	it("classifier test remote: makes one hosted call and reports it", async () => {
		const omlx = fakeOmlx();
		const registry = fakeRegistry({ reply: "quick" });
		const { run } = await setup(withRemote(), registry);
		const [note] = await run("classifier test remote say hello", registry);
		assert.match(note.message, /✓ answered quick/);
		assert.match(note.message, /sent: 9 characters/);
		assert.equal(registry.completeCalls.length, 1);
		assert.equal(omlx.requests.length, 0);
	});

	it("classifier test remote: says so when no hosted classifier is configured", async () => {
		const { run } = await setup();
		assert.match((await run("classifier test remote"))[0].message, /No remote classifier is configured/);
	});
});

describe("testClassifier (connection check)", () => {
	const text = (lines: string[]) => lines.join("\n");

	it("reports success with both timings", async () => {
		fakeOmlx({ tier: "quick", confidence: 0.91 });
		const result = await testClassifier(makeConfig(), "a prompt", true);
		assert.equal(result.ok, true);
		assert.match(text(result.lines), /latency: \d+ ms first call, \d+ ms second call/);
		assert.match(text(result.lines), /Connected: the oMLX classifier is working\./);
	});

	it("names a rejected API key", async () => {
		fakeOmlx({ status: 401 });
		const result = await testClassifier(makeConfig(), "x", true);
		assert.equal(result.ok, false);
		assert.match(text(result.lines), /✗ oMLX at http:\/\/omlx\.test:8686 rejected the API key \(HTTP 401\)/);
		assert.match(text(result.lines), /→ check classifier\.apiKey/);
		assert.match(text(result.lines), /Not connected/);
	});

	it("names an unreachable server", async () => {
		fakeOmlx({ networkError: "fetch failed" });
		const result = await testClassifier(makeConfig(), "x", true);
		assert.equal(result.ok, false);
		assert.match(text(result.lines), /✗ cannot reach oMLX at http:\/\/omlx\.test:8686 \(fetch failed\)/);
		assert.match(text(result.lines), /is oMLX running\?/);
	});

	it("names a server that answers with another error status", async () => {
		fakeOmlx({ status: 500 });
		const result = await testClassifier(makeConfig(), "x", true);
		assert.match(text(result.lines), /answered HTTP 500 for \/v1\/models/);
	});

	it("lists the models oMLX has when the configured one is missing", async () => {
		fakeOmlx({ models: ["other-a", "other-b"] });
		const result = await testClassifier(makeConfig(), "x", true);
		assert.equal(result.ok, false);
		assert.match(text(result.lines), /model "clef-flash-4bit" is not listed by oMLX \(found: other-a, other-b\)/);
	});

	it("reports a classification that fails", async () => {
		fakeOmlx();
		const models = globalThis.fetch;
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			if (String(input).endsWith("/v1/models")) return models(input as string, init);
			return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
		}) as typeof fetch;
		const result = await testClassifier(makeConfig(), "x", true);
		assert.equal(result.ok, false);
		assert.match(text(result.lines), /✓ model "clef-flash-4bit" is loaded/);
		assert.match(text(result.lines), /✗ classification failed: oMLX HTTP 500/);
	});

	it("reports a server that does not answer in time", async () => {
		fakeOmlx();
		const models = globalThis.fetch;
		globalThis.fetch = ((input: unknown, init?: RequestInit) =>
			String(input).endsWith("/v1/models")
				? models(input as string, init)
				: new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
		const started = Date.now();
		const result = await testClassifier(makeConfig({ classifier: { timeoutMs: 20 } }), "x", true);
		assert.ok(Date.now() - started < 1000, "should give up after timeoutMs, not wait for the model-list timeout");
		assert.equal(result.ok, false);
		assert.match(text(result.lines), /✗ classification failed/);
		assert.match(text(result.lines), /no answer within 20 ms|raise classifier\.timeoutMs/);
	});

	it("notes low confidence and a switched-off classifier without failing", async () => {
		fakeOmlx({ tier: "quick", confidence: 0.4 });
		const result = await testClassifier(makeConfig(), "x", false);
		assert.equal(result.ok, true);
		assert.match(text(result.lines), /switched off/);
		assert.match(text(result.lines), /below minConfidence 0\.6, so routing this prompt would use "general"/);
	});

	it("warns when no API key is set", async () => {
		fakeOmlx();
		const result = await testClassifier(makeConfig({ classifier: { apiKey: "" } }), "x", true);
		assert.match(text(result.lines), /✗ no API key set/);
	});
});

describe("config loading", () => {
	it("loadConfig reads the file named by OMLX_ROUTER_CONFIG", () => {
		useConfigFile(rawConfig({ default: "quick" }));
		assert.equal(loadConfig().fallbackTier, "quick");
	});
});
