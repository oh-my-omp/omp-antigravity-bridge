import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ProviderConfig,
	type SessionBeforeCompactEvent,
	type SessionCompactEvent,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { type AntigravityBridgeOverrides, createAntigravityBridgeExtension } from "../index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { bridgeRealm, resetRealmForTests } from "../src/bridge/realm.ts";
import type { DriverActivity, TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../src/contracts.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS } from "../src/provider/models.ts";
import { makeSessionKey, SessionStore } from "../src/provider/sessions.ts";
import { createNativeFileOps, NATIVE_EVENT_CARD } from "../src/view/cards.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await resetRealmForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

interface FakeTurnSpec {
	readonly conversationId: string;
	readonly activities: readonly DriverActivity[];
	readonly status?: TurnOutcome["status"];
	readonly error?: string;
}

class FakeTurnDriver implements TurnDriver {
	onTurnEnd?: (outcome: TurnOutcome) => void;
	readonly requests: TurnRequest[] = [];
	readonly closeReasons: Array<{ mode: "recycle" | "shutdown"; reason: string }> = [];
	#turns: FakeTurnSpec[];

	constructor(turns: readonly FakeTurnSpec[] = []) {
		this.#turns = [...turns];
	}

	async run(request: TurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const spec = this.#turns.shift() ?? {
			conversationId: "conv-default",
			activities: [{ kind: "text", delta: "ok" }],
		};

		const deferred = Promise.withResolvers<TurnOutcome>();
		const handle: TurnHandle = {
			outcome: deferred.promise,
			conversationId: () => spec.conversationId,
			prompted: Promise.resolve(),
			steer: () => false,
			abort: () => {},
		};
		queueMicrotask(() => {
			for (const activity of spec.activities) {
				request.onActivity(activity);
			}
			const outcome: TurnOutcome = {
				status: spec.status ?? "OK",
				conversationId: spec.conversationId,
				error: spec.error,
			};
			this.onTurnEnd?.(outcome);
			deferred.resolve(outcome);
		});

		return handle;
	}

	async close(mode: "recycle" | "shutdown", reason: string): Promise<void> {
		this.closeReasons.push({ mode, reason });
	}
}

function makeModel(id = "gemini-4-hydrogen"): Model<typeof ANTIGRAVITY_API> {
	return {
		id,
		name: "Gemini 4 Hydrogen",
		api: ANTIGRAVITY_API,
		provider: "antigravity",
		baseUrl: "agy-bridge://antigravity",
		identity: { class: "google", family: "gemini" },
		compat: undefined,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

function makeContext(userText: string): Context {
	return {
		systemPrompt: ["You are a helpful coding assistant."],
		messages: [
			{
				role: "user",
				content: userText,
				timestamp: Date.now(),
			},
		],
	};
}

interface ExtensionHarness {
	readonly providers: Map<string, ProviderConfig>;
	readonly getTool: (name: string) => ReturnType<Awaited<ReturnType<typeof loadExtensionFromFactory>>["tools"]["get"]>;
	readonly emitSessionStart: (ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionBeforeCompact: (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionCompact: (event: SessionCompactEvent, ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionShutdown: (ctx: ExtensionContext) => Promise<void>;
}

async function mountExtension(overrides: AntigravityBridgeOverrides): Promise<ExtensionHarness> {
	const providers = new Map<string, ProviderConfig>();

	const { promise: baseApiPromise, resolve: captureBaseApi } = Promise.withResolvers<ExtensionAPI>();
	const loaded = await loadExtensionFromFactory(
		captureBaseApi,
		process.cwd(),
		new EventBus(),
		new ExtensionRuntime(),
		"integration-harness",
	);
	const baseApi = await baseApiPromise;

	const api = stubExtensionApi({
		logger: { ...logger, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		on: baseApi.on,
		registerProvider: (name, config) => {
			providers.set(name, config);
		},
		registerTool: baseApi.registerTool,
		registerMessageRenderer: baseApi.registerMessageRenderer,
		sendMessage: () => {},
		appendEntry: () => {},
		getAllTools: () => [],
	});

	await createAntigravityBridgeExtension({
		models: FALLBACK_MODELS,
		skipSetupCheck: true,
		...overrides,
	})(api);

	const emit = async (name: string, event: unknown, ctx: ExtensionContext): Promise<void> => {
		const handlers = loaded.handlers.get(name) ?? [];
		for (const handler of handlers) {
			await handler(event, ctx);
		}
	};

	return {
		providers,
		getTool: (name) => loaded.tools.get(name),
		emitSessionStart: (ctx) => emit("session_start", { type: "session_start" }, ctx),
		emitSessionBeforeCompact: (event, ctx) => emit("session_before_compact", event, ctx),
		emitSessionCompact: (event, ctx) => emit("session_compact", event, ctx),
		emitSessionShutdown: (ctx) => emit("session_shutdown", { type: "session_shutdown" }, ctx),
	};
}

interface ContextStubOptions {
	readonly cwd: string;
	readonly sessionId: string;
	readonly kind?: "main" | "sub";
}

function makeSessionManager(cwd: string, sessionId: string): ExtensionContext["sessionManager"] {
	const manager = SessionManager.inMemory(cwd);
	manager.getSessionId = () => sessionId;
	return manager;
}

function makeExtensionContext(options: ContextStubOptions): ExtensionContext {
	return stubExtensionContext({
		ui: createNoOpUIContext(() => false),
		hasUI: true,
		mode: "tui",
		cwd: options.cwd,
		model: undefined,
		sessionManager: makeSessionManager(options.cwd, options.sessionId),
		agent: {
			kind: options.kind ?? "main",
			id: options.sessionId,
			name: options.kind === "sub" ? "subagent" : "main",
			depth: options.kind === "sub" ? 1 : 0,
		},
	});
}

describe("antigravity bridge extension integration", () => {
	test("registers antigravity provider and streams thinking/text deltas, usage.contextTokens, and done via realm.streamSimple", async () => {
		const agentDir = makeTempDir("agy-ext-stream-agent-");
		const sessionCwd = makeTempDir("agy-ext-stream-cwd-");
		const driver = new FakeTurnDriver([
			{
				conversationId: "conv-stream-1",
				activities: [
					{ kind: "thinking", delta: "Analyzing request... " },
					{ kind: "thinking", delta: "Done thinking." },
					{ kind: "text", delta: "Hello " },
					{ kind: "text", delta: "from Antigravity!" },
					{ kind: "usage", usage: { input: 120, output: 45, cacheRead: 30, cacheWrite: 0 } },
				],
			},
		]);

		const harness = await mountExtension({ agentDir, driver });

		const provider = harness.providers.get("antigravity");
		expect(provider).toBeDefined();
		expect(provider?.api).toBe(ANTIGRAVITY_API);

		const ctx = makeExtensionContext({ cwd: sessionCwd, sessionId: "sess-stream-1" });
		await harness.emitSessionStart(ctx);

		const streamFn = provider?.streamSimple;
		expect(streamFn).toBeDefined();
		if (!streamFn) return;

		const events: AssistantMessageEvent[] = [];
		const stream = streamFn(makeModel(), makeContext("Say hello"), { sessionId: "sess-stream-1" });
		for await (const event of stream) {
			events.push(event);
		}

		const thinkingDeltas = events
			.filter((event): event is Extract<AssistantMessageEvent, { type: "thinking_delta" }> => event.type === "thinking_delta")
			.map((event) => event.delta)
			.join("");
		const textDeltas = events
			.filter((event): event is Extract<AssistantMessageEvent, { type: "text_delta" }> => event.type === "text_delta")
			.map((event) => event.delta)
			.join("");
		const doneEvent = events.find((event): event is Extract<AssistantMessageEvent, { type: "done" }> => event.type === "done");

		expect(thinkingDeltas).toBe("Analyzing request... Done thinking.");
		expect(textDeltas).toBe("Hello from Antigravity!");
		expect(doneEvent).toBeDefined();
		expect(doneEvent?.reason).toBe("stop");
		expect(doneEvent?.message.usage.input).toBe(120);
		expect(doneEvent?.message.usage.output).toBe(45);
		expect(doneEvent?.message.usage.cacheRead).toBe(30);
		expect(doneEvent?.message.usage.contextTokens).toBe(195);
		expect(driver.requests[0]?.cwd).toBe(sessionCwd);

		await harness.emitSessionShutdown(ctx);
	});

	test("handles session_before_compact (collectNativeFileOps + claim) and session_compact (rotateOnCompaction)", async () => {
		const agentDir = makeTempDir("agy-ext-compact-agent-");
		const mainCwd = makeTempDir("agy-ext-compact-main-");
		const subCwd = makeTempDir("agy-ext-compact-sub-");
		const store = new SessionStore({ agentDir, debounceMs: 0 });

		const mainDriver = new FakeTurnDriver([{ conversationId: "conv-main", activities: [{ kind: "text", delta: "from-main" }] }]);
		const subDriver = new FakeTurnDriver([{ conversationId: "conv-sub", activities: [{ kind: "text", delta: "from-sub" }] }]);

		const mainHarness = await mountExtension({ agentDir, driver: mainDriver, store });
		const subHarness = await mountExtension({ agentDir, driver: subDriver, store });

		const mainCtx = makeExtensionContext({ cwd: mainCwd, sessionId: "sess-main", kind: "main" });
		const subCtx = makeExtensionContext({ cwd: subCwd, sessionId: "sess-sub", kind: "sub" });
		await mainHarness.emitSessionStart(mainCtx);
		await subHarness.emitSessionStart(subCtx);

		const sessionKey = makeSessionKey({ sessionId: "sess-sub", cwd: subCwd });
		store.set(sessionKey, { conversationId: "conv-before-compact", updatedAt: Date.now() });

		const fileOps = createNativeFileOps();
		const compactController = new AbortController();
		const branchEntries: SessionEntry[] = [
			{
				type: "custom",
				id: "entry-read",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: NATIVE_EVENT_CARD,
				data: { name: "view_file", status: "completed", path: path.join(subCwd, "src/read.ts") },
			},
			{
				type: "custom_message",
				id: "entry-edit",
				parentId: "entry-read",
				timestamp: new Date().toISOString(),
				customType: NATIVE_EVENT_CARD,
				content: "[agy-native-event] edit_file",
				display: true,
				details: { name: "edit_file", status: "completed", path: path.join(subCwd, "src/edited.ts") },
			},
			{
				type: "custom",
				id: "entry-brain",
				parentId: "entry-edit",
				timestamp: new Date().toISOString(),
				customType: NATIVE_EVENT_CARD,
				data: { name: "view_file", status: "completed", path: "/tmp/brain/internal.md" },
			},
		];

		await subHarness.emitSessionBeforeCompact(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					recentMessages: [],
					firstKeptEntryId: "entry-edit",
					tokensBefore: 1000,
					fileOps,
					isSplitTurn: false,
					settings: { enabled: true, keepRecentTokens: 20_000 },
				},
				branchEntries,
				signal: compactController.signal,
			},
			subCtx,
		);

		expect([...fileOps.read]).toEqual([path.join(subCwd, "src/read.ts")]);
		expect([...fileOps.edited]).toEqual([path.join(subCwd, "src/edited.ts")]);

		const events: AssistantMessageEvent[] = [];
		for await (const event of bridgeRealm().streamSimple(makeModel(), makeContext("Summarize compaction"), {
			signal: compactController.signal,
		})) {
			events.push(event);
		}
		const text = events
			.filter((event): event is Extract<AssistantMessageEvent, { type: "text_delta" }> => event.type === "text_delta")
			.map((event) => event.delta)
			.join("");
		expect(text).toBe("from-sub");
		expect(subDriver.requests.length).toBe(1);
		expect(mainDriver.requests.length).toBe(0);

		await subHarness.emitSessionCompact(
			{
				type: "session_compact",
				compactionEntry: {
					type: "compaction",
					id: "cmp-1",
					parentId: "entry-edit",
					timestamp: new Date().toISOString(),
					summary: "Compacted",
					firstKeptEntryId: "entry-edit",
					tokensBefore: 1000,
				},
				fromExtension: false,
			},
			subCtx,
		);

		expect(store.get(sessionKey)).toBeUndefined();
		expect(store.hasPendingCompactionHandoff(sessionKey)).toBe(true);

		await subHarness.emitSessionShutdown(subCtx);
		await mainHarness.emitSessionShutdown(mainCtx);
	});

	test("registers tools from the project's plugin settings, not only from env", async () => {
		const agentDir = makeTempDir("agy-ext-settings-agent-");
		const defaultDir = makeTempDir("agy-ext-settings-default-");
		const projectDir = makeTempDir("agy-ext-settings-project-");
		fs.mkdirSync(path.join(projectDir, ".omp"));
		fs.writeFileSync(
			path.join(projectDir, ".omp", "plugin-overrides.json"),
			JSON.stringify({ settings: { "omp-antigravity-bridge": { askTool: false } } }),
		);
		const previousCwd = process.cwd();
		try {
			process.chdir(defaultDir);
			const defaults = await mountExtension({ agentDir, driver: new FakeTurnDriver() });
			expect(defaults.getTool("AskAntigravity")).toBeDefined();

			process.chdir(projectDir);
			const configured = await mountExtension({ agentDir, driver: new FakeTurnDriver() });
			expect(configured.getTool("AskAntigravity")).toBeUndefined();
		} finally {
			process.chdir(previousCwd);
		}
	});
});
