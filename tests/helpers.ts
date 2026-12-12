/**
 * Test doubles. No test may reach a real model: oMLX is replaced by a stubbed
 * `fetch`, the hosted classifier by a fake model registry, and pi by a fake
 * ExtensionAPI. Importing this file also installs a guard that fails any
 * `fetch` a test did not stub.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig, resetConfigCache, type RawConfig, type RouterConfig } from "../extensions/omlx-router.ts";

// ── Network guard ──────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;

const unmocked: string[] = [];

export function blockNetwork(): void {
	globalThis.fetch = (async (input: unknown) => {
		unmocked.push(String(input));
		throw new Error(`unmocked network call to ${String(input)}`);
	}) as typeof fetch;
}

/**
 * The router catches network errors and falls back, so a test that reached for
 * the real network could still pass. Call this after each test to fail it instead.
 */
export function assertNoUnmockedCalls(): void {
	const calls = unmocked.splice(0);
	if (calls.length > 0) throw new Error(`test made unmocked network call(s): ${calls.join(", ")}`);
}

/** Forget calls a test made on purpose, for example to test the guard itself. */
export function forgetUnmockedCalls(): void {
	unmocked.length = 0;
}

export function restoreNetwork(): void {
	globalThis.fetch = realFetch;
}

blockNetwork();

// ── Config fixtures ────────────────────────────────────────────────────────

export const HAIKU = "openrouter/anthropic/claude-haiku-5.5";

/** A complete router config, so no test reads the developer's bifrost.json. */
export function rawConfig(overrides: Partial<RawConfig> & { classifier?: RawConfig["classifier"] } = {}): RawConfig {
	const { classifier, ...rest } = overrides;
	return {
		enabled: true,
		default: "general",
		strategy: "first",
		categoryStrategies: {},
		models: {
			quick: ["openrouter/anthropic/claude-haiku-5.5", "openrouter/z-ai/glm-5.4"],
			general: ["openrouter/anthropic/claude-sonnet-5.5"],
			frontier: ["openrouter/anthropic/claude-opus-5.5", "openrouter/openai/gpt-6.2-sol"],
		},
		rules: [
			{ pattern: "\\b(commit message|fix lint)\\b", model: "quick" },
			{ pattern: "\\b(code review|security audit)\\b", model: "frontier" },
		],
		classifier: {
			serverUrl: "http://omlx.test:8686",
			apiKey: "test-key",
			model: "clef-flash-4bit",
			minConfidence: 0.6,
			timeoutMs: 200,
			followUpMaxChars: 20,
			maxPromptChars: 500,
			localMaxChars: 100,
			criteria: { quick: "trivial things", general: "everyday coding", frontier: "hard and risky work" },
			...classifier,
		},
		...rest,
	};
}

export function makeConfig(overrides: Parameters<typeof rawConfig>[0] = {}): RouterConfig {
	return buildConfig(rawConfig(overrides), {}, "/test/omlx-router.json");
}

/** A config with the hosted classifier switched on. */
export function makeConfigWithRemote(overrides: Parameters<typeof rawConfig>[0] = {}): RouterConfig {
	const base = rawConfig(overrides);
	return buildConfig({ ...base, classifier: { ...base.classifier, remote: { model: HAIKU, timeoutMs: 200, maxPromptChars: 300, ...base.classifier?.remote } } }, {}, "/test/omlx-router.json");
}

/** Point the extension at a temporary config file, as pi would find it. */
export function useConfigFile(raw: RawConfig): string {
	const path = join(mkdtempSync(join(tmpdir(), "omlx-router-test-")), "omlx-router.json");
	writeFileSync(path, JSON.stringify(raw));
	process.env.OMLX_ROUTER_CONFIG = path;
	resetConfigCache();
	return path;
}

// ── Fake oMLX (fetch) ──────────────────────────────────────────────────────

export interface RecordedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: any;
}

export interface FakeOmlxOptions {
	/** Tier the decision model picks. */
	tier?: string;
	confidence?: number;
	probabilities?: Record<string, number>;
	/** Model names `/v1/models` lists. */
	models?: string[];
	/** HTTP status for `/v1/systemone` and `/v1/models`. */
	status?: number;
	/** Reject the fetch itself, like a closed port. */
	networkError?: string;
	/** Model name echoed by `/v1/systemone`. */
	echoModel?: string;
}

export function fakeOmlx(options: FakeOmlxOptions = {}): { requests: RecordedRequest[]; restore: () => void } {
	const requests: RecordedRequest[] = [];
	const tier = options.tier ?? "general";
	const confidence = options.confidence ?? 0.9;
	globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
		const url = String(input);
		const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
		requests.push({ url, method: init.method ?? "GET", headers, body: init.body ? JSON.parse(String(init.body)) : undefined });
		if (options.networkError) throw new TypeError(options.networkError);
		if (options.status && options.status !== 200) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: options.status });
		if (url.endsWith("/v1/models")) return json({ data: (options.models ?? ["clef-flash-4bit"]).map((id) => ({ id })) });
		if (url.endsWith("/v1/systemone")) {
			const others = ["quick", "general", "frontier"].filter((name) => name !== tier);
			const probabilities = options.probabilities ?? { [tier]: confidence, [others[0]]: (1 - confidence) / 2, [others[1]]: (1 - confidence) / 2 };
			return json({ model: options.echoModel ?? "clef-flash-4bit", answers: { tier: { type: "choice", choice: tier, confidence, probabilities } } });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	return { requests, restore: restoreNetwork };
}

/** A fetch that never answers until the request's signal aborts. */
export function hangingFetch(): void {
	globalThis.fetch = ((_input: unknown, init: RequestInit = {}) =>
		new Promise((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
		})) as typeof fetch;
}

function json(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

// ── Fake pi model registry (the hosted classifier and routed models) ───────

export interface FakeModel {
	provider: string;
	id: string;
}

export interface FakeRegistryOptions {
	/** `provider/id` strings present in the catalog. */
	catalog?: string[];
	/** `provider/id` strings without credentials. */
	noAuth?: string[];
	/** What the hosted classifier answers. */
	reply?: string;
	stopReason?: string;
	errorMessage?: string;
	/** Never answer until the request's signal aborts. */
	hang?: boolean;
}

export interface CompleteCall {
	model: FakeModel;
	context: { systemPrompt?: string; messages: { role: string; content: string }[] };
	options?: { signal?: AbortSignal; maxTokens?: number; temperature?: number };
}

export const DEFAULT_CATALOG = [
	"omlx/auto",
	"openrouter/anthropic/claude-haiku-5.5",
	"openrouter/z-ai/glm-5.4",
	"openrouter/anthropic/claude-sonnet-5.5",
	"openrouter/anthropic/claude-opus-5.5",
	"openrouter/openai/gpt-6.2-sol",
];

export function fakeRegistry(options: FakeRegistryOptions = {}) {
	const catalog = new Map<string, FakeModel>();
	for (const ref of options.catalog ?? DEFAULT_CATALOG) {
		const slash = ref.indexOf("/");
		catalog.set(ref, { provider: ref.slice(0, slash), id: ref.slice(slash + 1) });
	}
	const completeCalls: CompleteCall[] = [];
	return {
		completeCalls,
		find: (provider: string, id: string) => catalog.get(`${provider}/${id}`),
		getAll: () => [...catalog.values()],
		hasConfiguredAuth: (model: FakeModel) => !(options.noAuth ?? []).includes(`${model.provider}/${model.id}`),
		complete: async (model: FakeModel, context: CompleteCall["context"], callOptions?: CompleteCall["options"]) => {
			completeCalls.push({ model, context, options: callOptions });
			if (options.hang) {
				await new Promise<void>((resolve) => callOptions?.signal?.addEventListener("abort", () => resolve()));
				return { stopReason: "aborted", content: [] };
			}
			return {
				stopReason: options.stopReason ?? "stop",
				errorMessage: options.errorMessage,
				content: [{ type: "text", text: options.reply ?? "frontier" }],
			};
		},
	};
}

// ── Fake pi (ExtensionAPI) and command context ─────────────────────────────

export interface Notification {
	message: string;
	level?: string;
}

export function fakePi() {
	const entries: { type: "custom"; customType: string; data: unknown }[] = [];
	const virtualModels: any[] = [];
	const commands: Record<string, any> = {};
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const setModelCalls: FakeModel[] = [];
	const pi = {
		registerVirtualModel: (definition: unknown) => void virtualModels.push(definition),
		registerCommand: (name: string, options: unknown) => void (commands[name] = options),
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void (handlers[event] = handler),
		appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
		setModel: async (model: FakeModel) => {
			setModelCalls.push(model);
			context.model = model;
			return true;
		},
	};
	const notifications: Notification[] = [];
	const context: { model?: FakeModel; registry: ReturnType<typeof fakeRegistry> } & Record<string, unknown> = {
		model: undefined,
		registry: fakeRegistry(),
	};

	/** The `ctx` pi passes to command handlers and events. */
	const ctx = (registry = context.registry) => ({
		ui: { notify: (message: string, level?: string) => void notifications.push({ message, level }) },
		get model() {
			return context.model;
		},
		modelRegistry: registry,
		sessionManager: { getEntries: () => entries },
	});

	return {
		pi,
		entries,
		virtualModels,
		commands,
		handlers,
		setModelCalls,
		notifications,
		ctx,
		setCurrentModel: (ref: string | undefined) => {
			context.model = ref ? context.registry.find(ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)) : undefined;
		},
		/** Run a `/omlx-router ...` command and return what it told the user. */
		async run(args: string, registry = context.registry): Promise<Notification[]> {
			const before = notifications.length;
			await commands["omlx-router"].handler(args, ctx(registry));
			return notifications.slice(before);
		},
		/** Fire pi's `session_start` event, as pi does on startup, reload and resume. */
		startSession: () => handlers["session_start"]({ reason: "startup" }, ctx()),
	};
}
