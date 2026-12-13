import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionUIContext,
	type ProviderConfig,
	type SessionBeforeCompactEvent,
	type SessionCompactEvent,
	SessionManager,
	Settings,
} from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { type AntigravityBridgeOverrides, createAntigravityBridgeExtension } from "../index.ts";
import { stubExtensionApi, stubExtensionContext, UnstubbedHostMember } from "../omomp-shared/host-stub.ts";
import { gateHooksStaged } from "../src/bridge/approval-hook.ts";
import { OMP_APPROVAL_TOOL_NAME } from "../src/bridge/approval-tool.ts";
import { approvalHookScriptPath, bridgeRealm, pidTag, resetRealmForTests } from "../src/bridge/realm.ts";
import type { DriverActivity, DriverSnapshot, DriverState, TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../src/contracts.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS } from "../src/provider/models.ts";
import { makeSessionKey, SessionStore } from "../src/provider/sessions.ts";
import { createNativeFileOps, NATIVE_EVENT_CARD } from "../src/view/cards.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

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
	#activeHandle: TurnHandle | null = null;
	#conversationId: string | undefined;
	#turnCount = 0;
	#state: DriverState = "idle";

	constructor(turns: readonly FakeTurnSpec[] = []) {
		this.#turns = [...turns];
	}

	get state(): DriverState {
		return this.#state;
	}

	get activeHandle(): TurnHandle | null {
		return this.#activeHandle;
	}

	async run(request: TurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const spec = this.#turns.shift() ?? {
			conversationId: "conv-default",
			activities: [{ kind: "text", delta: "ok" }],
		};
		this.#turnCount += 1;
		this.#conversationId = spec.conversationId;
		this.#state = "running";

		const deferred = Promise.withResolvers<TurnOutcome>();
		const handle: TurnHandle = {
			outcome: deferred.promise,
			conversationId: () => spec.conversationId,
			pauseTimeouts: () => {},
			resumeTimeouts: () => {},
			abort: () => {},
		};
		this.#activeHandle = handle;

		queueMicrotask(() => {
			for (const activity of spec.activities) {
				request.onActivity(activity);
			}
			const outcome: TurnOutcome = {
				status: spec.status ?? "OK",
				conversationId: spec.conversationId,
				error: spec.error,
			};
			this.#activeHandle = null;
			this.#state = "idle";
			this.onTurnEnd?.(outcome);
			deferred.resolve(outcome);
		});

		return handle;
	}

	async close(mode: "recycle" | "shutdown", reason: string): Promise<void> {
		this.closeReasons.push({ mode, reason });
		this.#activeHandle = null;
		this.#state = "closed";
	}

	snapshot(): DriverSnapshot {
		return {
			state: this.#state,
			conversationId: this.#conversationId,
			stats: {
				spawns: this.#turnCount > 0 ? 1 : 0,
				turns: this.#turnCount,
				reused: Math.max(0, this.#turnCount - 1),
				reconnects: 0,
			},
			lifecycle: [],
		};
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
	readonly commands: Map<string, CommandHandler>;
	readonly getTool: (name: string) => ReturnType<Awaited<ReturnType<typeof loadExtensionFromFactory>>["tools"]["get"]>;
	readonly emitSessionStart: (ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionBeforeCompact: (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionCompact: (event: SessionCompactEvent, ctx: ExtensionContext) => Promise<void>;
	readonly emitSessionShutdown: (ctx: ExtensionContext) => Promise<void>;
}

async function mountExtension(
	overrides: AntigravityBridgeOverrides,
	settings: Settings = Settings.isolated({ "tools.approvalMode": "write" }),
): Promise<ExtensionHarness> {
	const providers = new Map<string, ProviderConfig>();
	const commands = new Map<string, CommandHandler>();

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
		pi: { ...baseApi.pi, settings },
		on: baseApi.on,
		registerProvider: (name, config) => {
			providers.set(name, config);
		},
		registerCommand: (name, options) => {
			commands.set(name, options.handler);
		},
		registerTool: baseApi.registerTool,
		registerMessageRenderer: baseApi.registerMessageRenderer,
		sendMessage: () => {},
		appendEntry: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		getCommands: () => [],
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
		commands,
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
	readonly model?: ExtensionContext["model"];
	readonly notifications?: string[];
	readonly statuses?: Map<string, string | undefined>;
}

function makeSessionManager(cwd: string, sessionId: string): ExtensionContext["sessionManager"] {
	const manager = SessionManager.inMemory(cwd);
	manager.getSessionId = () => sessionId;
	return manager;
}

function makeExtensionContext(options: ContextStubOptions): ExtensionCommandContext {
	const notifications = options.notifications ?? [];
	const statuses = options.statuses ?? new Map<string, string | undefined>();
	const ui: ExtensionUIContext = {
		...createNoOpUIContext(() => false),
		notify: (message) => {
			notifications.push(message);
		},
		setStatus: (key, text) => {
			statuses.set(key, text);
		},
	};
	const unstubbed = (member: string) => () => Promise.reject(new UnstubbedHostMember("ExtensionCommandContext", member));
	return Object.assign(
		stubExtensionContext({
			ui,
			hasUI: true,
			mode: "tui",
			cwd: options.cwd,
			model: options.model,
			sessionManager: makeSessionManager(options.cwd, options.sessionId),
			agent: {
				kind: options.kind ?? "main",
				id: options.sessionId,
				name: options.kind === "sub" ? "subagent" : "main",
				depth: options.kind === "sub" ? 1 : 0,
			},
		}),
		{
			waitForIdle: unstubbed("waitForIdle"),
			newSession: unstubbed("newSession"),
			branch: unstubbed("branch"),
			navigateTree: unstubbed("navigateTree"),
			switchSession: unstubbed("switchSession"),
			reload: unstubbed("reload"),
		},
	);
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

		const harness = await mountExtension({
			agentDir,
			driver,
			skipBridgeServer: true,
		});

		const provider = harness.providers.get("antigravity");
		expect(provider).toBeDefined();
		expect(provider?.api).toBe(ANTIGRAVITY_API);
		expect(provider?.streamSimple).toBe(bridgeRealm().streamSimple);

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

	test("attaches real MCP server on session_start, stages approval gate with session ctx.cwd, and tears down cleanly on session_shutdown", async () => {
		const agentDir = makeTempDir("agy-ext-mcp-agent-");
		const sessionCwd = makeTempDir("agy-ext-mcp-cwd-");
		expect(path.resolve(sessionCwd)).not.toBe(path.resolve(process.cwd()));

		const driver = new FakeTurnDriver();
		const harness = await mountExtension({
			agentDir,
			driver,
			initialSettings: {
				bridgeTools: "all",
				approvalsGateMode: "dedicated",
			},
		});

		const notifications: string[] = [];
		const ctx = makeExtensionContext({ cwd: sessionCwd, sessionId: "sess-mcp-1", notifications });
		await harness.emitSessionStart(ctx);

		const bridgeDir = path.join(agentDir, "antigravity-bridge", "bridge", `realm-${pidTag()}`);
		const scriptPath = approvalHookScriptPath(path.join(agentDir, "antigravity-bridge", "logs"));

		expect(bridgeRealm().memberCount()).toBe(1);
		expect(gateHooksStaged(bridgeDir)).toBe(true);
		expect(fs.existsSync(scriptPath)).toBe(true);

		const agyCommand = harness.commands.get("agy");
		expect(agyCommand).toBeDefined();
		await agyCommand?.("status", ctx);
		const statusOut = notifications.at(-1) ?? "";
		expect(statusOut).toMatch(/port \d+/);

		const registeredApproval = harness.getTool(OMP_APPROVAL_TOOL_NAME);
		expect(registeredApproval).toBeDefined();
		const approvalTool = registeredApproval?.definition;
		expect(typeof approvalTool?.approvalCacheTargets).toBe("function");

		const relativeTarget = "nested/target.ts";
		const cacheTargets = approvalTool?.approvalCacheTargets?.({
			tool: "write_to_file",
			path: relativeTarget,
			__agyTicket: "ticket-1",
		});
		const expectedSessionKey = approvalTargetKey(sessionCwd, relativeTarget);
		const processCwdKey = approvalTargetKey(process.cwd(), relativeTarget);
		expect(expectedSessionKey).toBeDefined();
		expect(expectedSessionKey).not.toBe(processCwdKey);
		expect(cacheTargets).toEqual(expectedSessionKey ? [expectedSessionKey] : []);

		await harness.emitSessionShutdown(ctx);

		expect(bridgeRealm().memberCount()).toBe(0);
		expect(gateHooksStaged(bridgeDir)).toBe(false);
		expect(fs.existsSync(scriptPath)).toBe(false);
		expect(driver.closeReasons.some((entry) => entry.mode === "recycle")).toBe(true);
	});

	test("handles session_before_compact (collectNativeFileOps + claim) and session_compact (rotateOnCompaction)", async () => {
		const agentDir = makeTempDir("agy-ext-compact-agent-");
		const mainCwd = makeTempDir("agy-ext-compact-main-");
		const subCwd = makeTempDir("agy-ext-compact-sub-");
		const store = new SessionStore({ agentDir, debounceMs: 0 });

		const mainDriver = new FakeTurnDriver([{ conversationId: "conv-main", activities: [{ kind: "text", delta: "from-main" }] }]);
		const subDriver = new FakeTurnDriver([{ conversationId: "conv-sub", activities: [{ kind: "text", delta: "from-sub" }] }]);

		const mainHarness = await mountExtension({ agentDir, driver: mainDriver, store, skipBridgeServer: true });
		const subHarness = await mountExtension({ agentDir, driver: subDriver, store, skipBridgeServer: true });

		const mainCtx = makeExtensionContext({ cwd: mainCwd, sessionId: "sess-main", kind: "main" });
		const subCtx = makeExtensionContext({ cwd: subCwd, sessionId: "sess-sub", kind: "sub" });
		await mainHarness.emitSessionStart(mainCtx);
		await subHarness.emitSessionStart(subCtx);

		const sessionKey = makeSessionKey({ sessionId: "sess-sub", cwd: subCwd, lean: false });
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

	test("handles /agy status, /agy clear, /agy tools, and /agy steps via the registered command handler", async () => {
		const agentDir = makeTempDir("agy-ext-cmd-agent-");
		const sessionCwd = makeTempDir("agy-ext-cmd-cwd-");
		const store = new SessionStore({ agentDir, debounceMs: 0 });
		store.set("sid:one@acp", { conversationId: "conv-1", updatedAt: Date.now() });
		store.set("sid:two@acp", { conversationId: "conv-2", updatedAt: Date.now() });

		const driver = new FakeTurnDriver();
		const harness = await mountExtension({
			agentDir,
			driver,
			store,
			skipBridgeServer: true,
			initialSettings: {
				bridgeTools: "all",
				nativeSteps: "inline",
			},
		});

		const notifications: string[] = [];
		const ctx = makeExtensionContext({ cwd: sessionCwd, sessionId: "sess-cmd-1", notifications });
		await harness.emitSessionStart(ctx);

		const agy = harness.commands.get("agy");
		expect(agy).toBeDefined();
		if (!agy) return;

		await agy("status", ctx);
		expect(notifications.at(-1)).toContain("sessions:   2");
		expect(notifications.at(-1)).toContain("bridge:     all");
		expect(notifications.at(-1)).toContain("steps:      inline");

		await agy("tools mcp", ctx);
		expect(notifications.at(-1)).toContain("mcp");

		await agy("steps cards", ctx);
		expect(notifications.at(-1)).toContain("cards");

		await agy("clear", ctx);
		expect(notifications.at(-1)).toContain("2");
		expect(store.size).toBe(0);

		await agy("status", ctx);
		expect(notifications.at(-1)).toContain("sessions:   0");
		expect(notifications.at(-1)).toContain("bridge:     mcp");
		expect(notifications.at(-1)).toContain("steps:      cards");

		await agy("handoff sync", ctx);
		expect(notifications.at(-1)).toContain("sync");

		await agy("subagents", ctx);
		expect(notifications.at(-1)).toBeDefined();

		await agy("logs", ctx);
		expect(notifications.at(-1)).toContain("Logs directory:");

		await agy("tools hide custom_tool", ctx);
		await agy("tools list", ctx);
		expect(notifications.at(-1)).toContain("custom_tool");
		await agy("tools reset", ctx);

		await harness.emitSessionShutdown(ctx);
	});

	test("/agy quota names each bucket's reset once, from a real agy --print /usage run", async () => {
		const agentDir = makeTempDir("agy-ext-quota-agent-");
		const binDir = makeTempDir("agy-ext-quota-bin-");
		const binary = path.join(binDir, "agy");
		const sim = path.join(import.meta.dir, "sim", "agy-sim.ts");
		fs.writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${sim}' "$@"\n`, { mode: 0o755 });
		const harness = await mountExtension({ agentDir, driver: new FakeTurnDriver(), skipBridgeServer: true, initialSettings: { binary } });
		const notifications: string[] = [];
		const ctx = makeExtensionContext({ cwd: makeTempDir("agy-ext-quota-cwd-"), sessionId: "sess-quota", notifications });
		await harness.emitSessionStart(ctx);

		await harness.commands.get("agy")?.("quota", ctx);
		const report = notifications.at(-1) ?? "";
		expect(report).toMatch(/75% Daily requests · resets \d\d:\d\d(?: on \d+ \w+)?$/m);
		expect(report).not.toContain("resets resets");

		await harness.emitSessionShutdown(ctx);
	});

	test("registers tools from the project's plugin settings, not only from env", async () => {
		const agentDir = makeTempDir("agy-ext-web-agent-");
		const projectDir = makeTempDir("agy-ext-web-project-");
		fs.mkdirSync(path.join(projectDir, ".omp"));
		fs.writeFileSync(
			path.join(projectDir, ".omp", "plugin-overrides.json"),
			JSON.stringify({ settings: { "omp-antigravity-bridge": { webTools: true, askTool: false } } }),
		);
		const previousCwd = process.cwd();
		process.chdir(projectDir);
		try {
			const harness = await mountExtension({ agentDir, driver: new FakeTurnDriver(), skipBridgeServer: true });
			expect(harness.getTool("agy_web_search")).toBeDefined();
			expect(harness.getTool("agy_read_url")).toBeDefined();
			expect(harness.getTool("AskAntigravity")).toBeUndefined();
		} finally {
			process.chdir(previousCwd);
		}
	});
});
