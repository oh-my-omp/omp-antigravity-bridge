import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Message, Model, SimpleStreamOptions, Tool } from "@oh-my-pi/pi-ai";
import type {
	BridgeSettings,
	DriverActivity,
	DriverSnapshot,
	DriverState,
	NativeBackgroundInfo,
	NativeDisplayEvent,
	PromptImageBlock,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
	TurnRequest,
} from "../src/contracts.ts";
import {
	ACP_DIGEST_UNCAPPED,
	ACP_MESSAGE_BUDGET_BYTES,
	acpDigest,
	acpMessageBytes,
	boundaryFingerprint,
	buildContextDigest,
	buildContextDigestResult,
	buildEmbeddedContextResource,
	COMPACTION_RESUME_PROMPT,
	compactionFingerprint,
	DIGEST_PREAMBLE,
	extractTrailingUserRun,
	findLastCompactionIdx,
	hashSysPrompt,
	isEphemeralCall,
	isHandoffUncappedCall,
	planAcpPromptPackage,
	planSystemPrompt,
	RESUME_PROMPT,
	resolveRetryResume,
	SYS_PROMPT_UPDATE_CAP,
	TOOLS_DISABLED_NOTE,
	TOOLS_DISABLED_RESULT,
} from "../src/provider/digest.ts";
import { buildSyncTranscript, packPromptFrame, SYNC_HISTORY_URI, SYNC_IMAGE_BUDGET_BYTES } from "../src/provider/history-sync.ts";
import {
	ANTIGRAVITY_API,
	clampThinkingTier,
	FALLBACK_MODELS,
	loadModelCatalog,
	parseAgyModelsOutput,
	readModelsCache,
	resolveModelAndEffort,
	toProviderModelConfig,
	toProviderModelConfigs,
	writeModelsCache,
} from "../src/provider/models.ts";
import { makeSessionKey, SessionStore } from "../src/provider/sessions.ts";
import {
	applyUsageCounters,
	COMPACTION_PREEMPT_CAUSE,
	clampOverflowUsage,
	createAntigravityStreamSimple,
	type ParkedToolCall,
	preemptParkedTurnForCompaction,
	type RoundTripBridge,
	StreamSanitizer,
	stampContextTokens,
	zeroUsage,
} from "../src/provider/stream.ts";

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		api: "omp-antigravity-bridge" as Api,
		provider: "antigravity",
		baseUrl: "agy-acp://antigravity",
		identity: { class: "google", family: "gemini" },
		compat: undefined,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		...overrides,
	};
}

function makeSettings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
	return {
		binary: "agy",
		bridgeTools: "all",
		nativeSteps: "inline",
		approvalsGateMode: "auto",
		approvalsMode: "inherit",
		digest: true,
		handoff: "digest",
		systemPrompt: true,
		askTool: true,
		webTools: false,
		backgroundWatch: true,
		leanAgent: false,
		readOnly: false,
		turnTimeoutMin: 15,
		inactivityTimeoutMin: 5,
		acpSessionTimeoutMs: 30_000,
		acpUsageEstimate: "estimate",
		defaultModel: "gemini-4-hydrogen",
		defaultThinking: "medium",
		debug: false,
		...overrides,
	};
}

function makeTool(name = "read"): Tool {
	return {
		name,
		description: `Tool ${name}`,
		parameters: { type: "object", properties: {} },
	};
}

function userMsg(text: string, timestamp = 1_000, images: readonly PromptImageBlock[] = []): Message {
	if (images.length === 0) {
		return { role: "user", content: text, timestamp };
	}
	return {
		role: "user",
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
		],
		timestamp,
	};
}

function assistantMsg(
	text: string,
	provider = "antigravity",
	timestamp = 2_000,
	toolCalls: ReadonlyArray<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
): AssistantMessage {
	return {
		role: "assistant",
		provider,
		api: ANTIGRAVITY_API,
		model: "gemini-4-hydrogen",
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...toolCalls.map((tc) => ({
				type: "toolCall" as const,
				id: tc.id,
				name: tc.name,
				arguments: tc.arguments,
			})),
		],
		usage: zeroUsage(),
		stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
		timestamp,
	};
}

function toolResultMsg(
	toolCallId: string,
	toolName: string,
	text: string,
	isError = false,
	timestamp = 3_000,
	images: readonly PromptImageBlock[] = [],
): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }, ...images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))],
		isError,
		timestamp,
	};
}

interface ControlledTurn {
	readonly request: TurnRequest;
	readonly handle: TurnHandle;
	emit(activity: DriverActivity): void;
	settle(outcome: TurnOutcome): void;
	paused: number;
	resumed: number;
	abortedReasons: string[];
	convId: string | undefined;
}

class FakeTurnDriver implements TurnDriver {
	state: DriverState = "idle";
	activeHandle: TurnHandle | null = null;
	onTurnEnd?: (outcome: TurnOutcome) => void;
	readonly requests: TurnRequest[] = [];
	readonly turns: ControlledTurn[] = [];
	readonly closeCalls: Array<{ mode: "recycle" | "shutdown"; reason?: string }> = [];
	failNextRunWith?: Error;
	hangCloseMs = 0;
	nextConversationId = "conv-1";
	autoBehavior?: (turn: ControlledTurn) => void;

	async run(request: TurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		if (this.failNextRunWith) {
			const err = this.failNextRunWith;
			this.failNextRunWith = undefined;
			throw err;
		}
		this.state = "running";
		let resolveOutcome!: (outcome: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((resolve) => {
			resolveOutcome = resolve;
		});
		const assignedConvId = request.conversationId ?? this.nextConversationId;
		const controlled: ControlledTurn = {
			request,
			handle: {
				outcome,
				conversationId: () => controlled.convId,
				pauseTimeouts: () => {
					controlled.paused += 1;
				},
				resumeTimeouts: () => {
					controlled.resumed += 1;
				},
				abort: (reason?: string) => {
					controlled.abortedReasons.push(reason ?? "aborted");
				},
			},
			emit: (activity) => request.onActivity(activity),
			settle: (result) => {
				if (this.activeHandle === controlled.handle) {
					this.activeHandle = null;
					this.state = "idle";
				}
				this.onTurnEnd?.(result);
				resolveOutcome(result);
			},
			paused: 0,
			resumed: 0,
			abortedReasons: [],
			convId: assignedConvId,
		};
		this.activeHandle = controlled.handle;
		this.turns.push(controlled);
		if (this.autoBehavior) {
			queueMicrotask(() => this.autoBehavior?.(controlled));
		}
		return controlled.handle;
	}

	snapshot(): DriverSnapshot {
		const latest = this.turns[this.turns.length - 1];
		return {
			state: this.state,
			conversationId: latest?.convId,
			stats: { spawns: 1, turns: this.turns.length, reused: 0, reconnects: 0 },
			lifecycle: [],
		};
	}

	async close(mode: "recycle" | "shutdown", reason?: string): Promise<void> {
		this.closeCalls.push({ mode, reason });
		if (this.hangCloseMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, this.hangCloseMs));
		}
		const active = this.turns.find((t) => t.handle === this.activeHandle);
		if (active) {
			active.settle({ status: "ERROR", conversationId: active.convId, error: `closed:${reason ?? mode}` });
		}
		this.state = mode === "shutdown" ? "closed" : "idle";
	}
}

class FakeRoundTripBridge implements RoundTripBridge {
	readonly #pending = new Map<
		string,
		{
			readonly call: ParkedToolCall;
			readonly escalated: boolean;
			readonly resolve: (result: { text: string; isError: boolean; images: readonly PromptImageBlock[] }) => void;
		}
	>();
	readonly #listeners = new Set<(call: ParkedToolCall) => void>();
	readonly resolved: Array<{
		toolCallId: string;
		text: string;
		isError: boolean;
		images: readonly PromptImageBlock[];
	}> = [];
	readonly dead = new Map<string, { name: string; reason: string }>();

	get pendingIds(): readonly string[] {
		return [...this.#pending.keys()];
	}

	get deadIds(): readonly string[] {
		return [...this.dead.keys()];
	}

	subscribeParked(listener: (call: ParkedToolCall) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	isEscalated(callId: string): boolean {
		return this.#pending.get(callId)?.escalated ?? false;
	}

	park(call: ParkedToolCall, escalated = false): Promise<{ text: string; isError: boolean; images: readonly PromptImageBlock[] }> {
		return new Promise((resolve) => {
			this.#pending.set(call.callId, { call, escalated, resolve });
			for (const listener of this.#listeners) {
				listener(call);
			}
		});
	}

	resolve(toolCallId: string, text: string, isError: boolean, images: readonly PromptImageBlock[] = []): boolean {
		const entry = this.#pending.get(toolCallId);
		if (!entry) return false;
		this.#pending.delete(toolCallId);
		this.resolved.push({ toolCallId, text, isError, images });
		entry.resolve({ text, isError, images });
		return true;
	}

	consumeDead(toolCallId: string): { readonly name: string; readonly reason: string } | undefined {
		const entry = this.dead.get(toolCallId);
		if (!entry) return undefined;
		this.dead.delete(toolCallId);
		return entry;
	}
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		events.push(event);
	}
	return events;
}

describe("provider/models", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-models-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("parses agy models output, groups effort tiers, drops hidden families and banners", () => {
		const raw = [
			"Available models:",
			"-invalid-flag   Should Be Ignored",
			"gemini-4-hydrogen-high      Gemini 4 Hydrogen (High)",
			"gemini-4-hydrogen-low       Gemini 4 Hydrogen (Low)",
			"gemini-4-hydrogen-medium    Gemini 4 Hydrogen (Medium)",
			"gemini-4-hydrogen-xhigh     Gemini 4 Hydrogen (XHigh)",
			"gemini-3.1-pro-high         Gemini 3.1 Pro (High)",
			"gemini-3.1-pro-low          Gemini 3.1 Pro (Low)",
			"claude-sonnet-5-5-medium    Claude Sonnet 5.5 (Medium)",
			"claude-sonnet-5-5-high      Claude Sonnet 5.5 (High)",
			"gpt-oss-120b-high           GPT OSS 120B (High)",
			"custom-family-alpha-high    Custom Alpha",
			"custom-family-alpha-low     Custom Alpha Low",
		].join("\n");

		const entries = parseAgyModelsOutput(raw);
		expect(entries.map((e) => e.id)).toEqual([
			"gemini-4-hydrogen",
			"gemini-3.1-pro",
			"claude-sonnet-5-5",
			"custom-family-alpha-high",
			"custom-family-alpha-low",
		]);

		const hydrogen = entries[0]!;
		expect(hydrogen.name).toBe("Gemini 4 Hydrogen");
		expect(hydrogen.reasoning).toBe(true);
		expect(hydrogen.efforts).toEqual(["low", "medium", "high", "xhigh"]);
		expect(hydrogen.defaultEffort).toBe("medium");

		const pro = entries[1]!;
		expect(pro.efforts).toEqual(["low", "high"]);
		expect(pro.defaultEffort).toBe("high");

		const custom = entries[3]!;
		expect(custom.reasoning).toBe(false);
		expect(custom.efforts).toEqual([]);
	});

	it("projects AgyModelEntry to OMP ProviderModelConfig with effort thinking config", () => {
		const configs = toProviderModelConfigs(FALLBACK_MODELS);
		expect(configs.map((c) => c.id)).toEqual(["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]);
		for (const cfg of configs) {
			expect(cfg.api).toBe(ANTIGRAVITY_API);
			expect(cfg.reasoning).toBe(true);
			expect(cfg.input).toEqual(["text", "image"]);
			expect(cfg.thinking?.mode).toBe("effort");
			expect(cfg.thinking?.efforts.map(String)).toEqual(["low", "medium", "high", "xhigh"]);
			expect(String(cfg.thinking?.defaultLevel)).toBe("medium");
			expect(cfg.thinking?.requiresEffort).toBe(true);
		}

		const fixed = toProviderModelConfig({
			id: "fixed-model-v1",
			name: "Fixed Model",
			reasoning: false,
			efforts: [],
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		expect(fixed.reasoning).toBe(false);
		expect(fixed.thinking).toBeUndefined();
	});

	it("resolves models and clamps thinking efforts accurately", () => {
		const entries = parseAgyModelsOutput(
			[
				"gemini-4-hydrogen-low    Gemini 4 Hydrogen (Low)",
				"gemini-4-hydrogen-medium Gemini 4 Hydrogen (Medium)",
				"gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)",
				"gemini-4-hydrogen-xhigh  Gemini 4 Hydrogen (XHigh)",
				"gemini-3.1-pro-low       Gemini 3.1 Pro (Low)",
				"gemini-3.1-pro-high      Gemini 3.1 Pro (High)",
				"custom-fixed-v1          Custom Fixed",
			].join("\n"),
		);

		expect(resolveModelAndEffort("gemini-4-hydrogen", entries, "medium", undefined)).toEqual({
			model: "gemini-4-hydrogen",
			effort: "medium",
			entry: entries[0],
		});
		expect(resolveModelAndEffort("antigravity/gemini-4-hydrogen-xhigh", entries, "medium", undefined)).toEqual({
			model: "gemini-4-hydrogen",
			effort: "xhigh",
			entry: entries[0],
		});
		expect(resolveModelAndEffort("gemini-4-hydrogen-high", entries, "medium", "low")).toEqual({
			model: "gemini-4-hydrogen",
			effort: "low",
			entry: entries[0],
		});
		expect(resolveModelAndEffort("gemini-3-1-pro", entries, "medium", undefined)).toEqual({
			model: "gemini-3.1-pro",
			effort: "high",
			entry: entries[1],
		});
		expect(resolveModelAndEffort("gemini-3.1-pro", entries, "medium", "xhigh")).toEqual({
			model: "gemini-3.1-pro",
			effort: "high",
			entry: entries[1],
		});
		expect(resolveModelAndEffort("custom-fixed-v1", entries, "high", "xhigh")).toEqual({
			model: "custom-fixed-v1",
			entry: entries[2],
		});
		expect(resolveModelAndEffort(undefined, entries, "high", undefined).model).toBe("gemini-4-hydrogen");
		expect(clampThinkingTier("minimal", ["low", "high"])).toBe("low");
		expect(clampThinkingTier("max", ["low", "medium", "high"])).toBe("high");
	});

	it("caches discovered models with short TTL, refreshes stale cache, and falls back on empty output", async () => {
		const cachePath = path.join(tmpDir, "models-cache.json");
		let now = 1_000_000;
		let spawns = 0;

		const liveOutput = ["gemini-4-neon-low    Gemini 4 Neon (Low)", "gemini-4-neon-high   Gemini 4 Neon (High)"].join("\n");

		const first = await loadModelCatalog("agy", {
			cachePath,
			ttlMs: 60_000,
			now: () => now,
			spawnRaw: async () => {
				spawns += 1;
				return liveOutput;
			},
		});
		expect(spawns).toBe(1);
		expect(first.map((e) => e.id)).toEqual(["gemini-4-neon"]);
		expect(readModelsCache(cachePath)?.raw).toBe(liveOutput);

		now += 10_000;
		const cached = await loadModelCatalog("agy", {
			cachePath,
			ttlMs: 60_000,
			now: () => now,
			spawnRaw: async () => {
				spawns += 1;
				return "gemini-4-carbon-low\ngemini-4-carbon-high";
			},
		});
		expect(spawns).toBe(1);
		expect(cached.map((e) => e.id)).toEqual(["gemini-4-neon"]);

		now += 120_000;
		const staleServed = await loadModelCatalog("agy", {
			cachePath,
			ttlMs: 60_000,
			now: () => now,
			spawnRaw: async () => {
				spawns += 1;
				return "gemini-4-carbon-low\ngemini-4-carbon-high";
			},
		});
		expect(staleServed.map((e) => e.id)).toEqual(["gemini-4-neon"]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(spawns).toBe(2);
		expect(readModelsCache(cachePath)?.raw).toContain("gemini-4-carbon");

		const emptyCachePath = path.join(tmpDir, "empty-cache.json");
		const fallback = await loadModelCatalog("agy", {
			cachePath: emptyCachePath,
			spawnRaw: async () => "",
		});
		expect(fallback).toEqual(FALLBACK_MODELS);
		expect(fs.existsSync(emptyCachePath)).toBe(false);

		writeModelsCache("test", emptyCachePath, 123);
		expect(readModelsCache(emptyCachePath)?.savedAt).toBe(123);
	});
});

describe("provider/sessions", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sessions-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("builds scoped session keys by sessionId, cwd, and lean flag", () => {
		expect(makeSessionKey({ sessionId: "s1", cwd: "/repo" })).toBe("sid:s1@acp");
		expect(makeSessionKey({ sessionId: "s1", cwd: "/repo", lean: true })).toBe("sid:s1@acp@lean");
		expect(makeSessionKey({ cwd: "/repo" })).toBe("cwd:/repo@acp");
		expect(makeSessionKey({ cwd: "/repo", lean: true })).toBe("cwd:/repo@acp@lean");
	});

	it("persists atomically with debouncing, merges multi-process edits, and rotates on compaction", async () => {
		const filePath = path.join(tmpDir, "sessions.json");
		const storeA = new SessionStore({ filePath, debounceMs: 15 });
		const storeB = new SessionStore({ filePath, debounceMs: 0 });

		storeA.set("sid:a@acp", {
			conversationId: "conv-a",
			updatedAt: 100,
			watermark: 4,
			sysPromptHash: "abc",
			sysPromptUpdates: 1,
			compactionFingerprint: "10:ff",
			digestBoundary: "user:1000",
		});
		storeB.set("sid:b@acp", {
			conversationId: "conv-b",
			updatedAt: 200,
			watermark: 2,
		});

		await storeB.flush();
		await storeA.flush();

		const reloaded = new SessionStore({ filePath });
		expect(reloaded.size).toBe(2);
		expect(reloaded.get("sid:a@acp")).toEqual({
			conversationId: "conv-a",
			updatedAt: 100,
			watermark: 4,
			sysPromptHash: "abc",
			sysPromptUpdates: 1,
			compactionFingerprint: "10:ff",
			digestBoundary: "user:1000",
		});
		expect(reloaded.get("sid:b@acp")?.conversationId).toBe("conv-b");

		const rotated = reloaded.rotateOnCompaction("sid:a@acp");
		expect(rotated).toBe("conv-a");
		expect(reloaded.get("sid:a@acp")).toBeUndefined();
		expect(reloaded.hasPendingCompactionHandoff("sid:a@acp")).toBe(true);
		expect(reloaded.consumePendingCompactionHandoff("sid:a@acp")).toBe(true);
		expect(reloaded.hasPendingCompactionHandoff("sid:a@acp")).toBe(false);
		expect(reloaded.rotateOnCompaction("sid:missing@acp")).toBeUndefined();

		await reloaded.flush();
		const afterRotate = new SessionStore({ filePath });
		expect(afterRotate.get("sid:a@acp")).toBeUndefined();
		expect(afterRotate.get("sid:b@acp")?.conversationId).toBe("conv-b");

		afterRotate.clear();
		await afterRotate.flush();
		const afterClear = new SessionStore({ filePath });
		expect(afterClear.size).toBe(0);
	});

	it("recovers cleanly from corrupt JSON and narrows invalid entries", () => {
		const filePath = path.join(tmpDir, "sessions.json");
		fs.writeFileSync(filePath, "{not-json", "utf8");
		const corrupt = new SessionStore({ filePath });
		expect(corrupt.size).toBe(0);

		fs.writeFileSync(
			filePath,
			JSON.stringify({
				good: { conversationId: "c1", updatedAt: 50, watermark: 3 },
				bad: { conversationId: 42 },
				empty: { conversationId: "" },
			}),
			"utf8",
		);
		const narrowed = new SessionStore({ filePath });
		expect(narrowed.size).toBe(1);
		expect(narrowed.get("good")?.conversationId).toBe("c1");
	});
});

describe("provider/digest", () => {
	it("self-gates in steady state on bound turns and emits delta for other-provider turns", () => {
		const steadyMessages: Message[] = [
			userMsg("first question", 1),
			assistantMsg("first answer", "antigravity", 2),
			userMsg("second question", 3),
		];
		expect(buildContextDigest(steadyMessages, 1, { bound: true })).toBe("");

		const mixedMessages: Message[] = [
			userMsg("first question", 1),
			assistantMsg("agy answer", "antigravity", 2),
			userMsg("switch to claude", 3),
			assistantMsg("claude answer", "anthropic", 4, [{ id: "tc1", name: "read", arguments: { path: "a.ts" } }]),
			toolResultMsg("tc1", "read", "file contents here", false, 5),
			userMsg("back to agy", 6),
		];
		const delta = buildContextDigest(mixedMessages, 1, { bound: true });
		expect(delta).not.toContain("agy answer");
		expect(delta).toContain("[earlier user message]\nswitch to claude");
		expect(delta).toContain("[assistant turn from anthropic]\nclaude answer");
		expect(delta).toContain('[tool call: read({"path":"a.ts"})]');
		expect(delta).toContain("[tool result: read]\nfile contents here");

		const fresh = buildContextDigest(mixedMessages, 0, { bound: false });
		expect(fresh).toContain("agy answer");
		expect(fresh).toContain("claude answer");
	});

	it("dedupes compaction/handoff summaries by fingerprint and clamps stale watermarks", () => {
		const summary = userMsg("Context replaced. The <handoff>\nKey summary body\n</handoff>", 10);
		const messages: Message[] = [
			summary,
			userMsg("after compaction", 20),
			assistantMsg("other reply", "openai", 30),
			userMsg("current prompt", 40),
		];
		const idx = findLastCompactionIdx(messages);
		expect(idx).toBe(0);
		const fp = compactionFingerprint(summary);

		const first = buildContextDigestResult(messages, 50, { bound: true });
		expect(first.text).toContain("[OMP compaction summary]\nKey summary body");
		expect(first.text).toContain("other reply");
		expect(first.summaryFingerprint).toBe(fp);
		expect(first.windowStart).toBe(1);

		const second = buildContextDigestResult(messages, 1, { bound: true, seenSummaryId: fp });
		expect(second.text).not.toContain("[OMP compaction summary]");
		expect(second.text).toContain("other reply");
	});

	it("fits multibyte digests into the 96,000-byte ACP budget, supports uncapped /handoff, and warns on oversized prompts", () => {
		const cjkLine = "这是中文上下文内容用于测试字节预算限制。".repeat(250);
		const messages: Message[] = [
			userMsg(cjkLine, 1),
			assistantMsg(cjkLine, "anthropic", 2),
			userMsg(cjkLine, 3),
			assistantMsg(cjkLine, "anthropic", 4),
			userMsg("latest question", 5),
		];
		const prompt = "A".repeat(75_000);
		const promptBytes = acpMessageBytes(prompt);
		const fitted = acpDigest.buildFitted(messages, 0, promptBytes, ACP_DIGEST_UNCAPPED, { bound: false });
		expect(fitted).toBeDefined();
		expect(fitted!.text.length).toBeGreaterThan(0);
		expect(acpDigest.fits(fitted!.text, promptBytes)).toBe(true);
		const resource = buildEmbeddedContextResource(fitted!.text, 5);
		expect(acpMessageBytes(prompt, resource.text)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);

		const handoffContext: Context = {
			messages: [userMsg("X".repeat(15_000), 1), assistantMsg("Y".repeat(20_000), "anthropic", 2), userMsg("create handoff", 3)],
			tools: [makeTool("read")],
		};
		const handoffOpts: SimpleStreamOptions = { cacheRetention: "none", toolChoice: "none" };
		expect(isEphemeralCall(handoffContext, handoffOpts)).toBe(true);
		expect(isHandoffUncappedCall(handoffContext, handoffOpts)).toBe(true);
		const handoffPkg = planAcpPromptPackage({
			context: handoffContext,
			options: handoffOpts,
			prompt: "create handoff",
			runStart: 2,
			watermark: 0,
			bound: false,
			systemPromptEnabled: false,
			digestEnabled: false,
			compactionHandoff: false,
			compactionResume: false,
			isRetryResume: false,
			isLateBoundDelivery: false,
			isEphemeral: true,
			toolsDisabled: true,
		});
		expect(handoffPkg.digestShipped).toBe(true);
		expect(handoffPkg.resources.length).toBe(1);
		expect(handoffPkg.resources[0]!.text.length).toBeGreaterThan(24_000);
		expect(handoffPkg.prompt).toContain(TOOLS_DISABLED_NOTE);

		let warnedBytes: number | undefined;
		const hugePrompt = "Z".repeat(ACP_MESSAGE_BUDGET_BYTES + 100);
		const hugePkg = planAcpPromptPackage({
			context: { messages: [userMsg(hugePrompt, 1)], tools: [makeTool()] },
			prompt: hugePrompt,
			runStart: 0,
			watermark: 0,
			bound: false,
			systemPromptEnabled: false,
			digestEnabled: true,
			compactionHandoff: false,
			compactionResume: false,
			isRetryResume: false,
			isLateBoundDelivery: false,
			isEphemeral: false,
			toolsDisabled: false,
			onOverBudget: (bytes) => {
				warnedBytes = bytes;
			},
		});
		expect(warnedBytes).toBeGreaterThan(ACP_MESSAGE_BUDGET_BYTES);
		expect(hugePkg.overBudgetBytes).toBe(warnedBytes);
		expect(hugePkg.resources).toEqual([]);
	});

	it("plans system prompt delivery and enforces SHA-256 hash update cap", () => {
		const v1 = "System instructions v1";
		const v2 = "System instructions v2";
		const fresh = planSystemPrompt({
			enabled: true,
			current: v1,
			bound: false,
			storedHash: undefined,
			storedUpdates: undefined,
			plain: true,
		});
		expect(fresh).toEqual({ ship: "fresh", capped: false, claimHash: hashSysPrompt(v1), claimUpdates: 0 });

		const legacy = planSystemPrompt({
			enabled: true,
			current: v1,
			bound: true,
			storedHash: undefined,
			storedUpdates: undefined,
			plain: true,
		});
		expect(legacy).toEqual({ ship: null, capped: false, claimHash: hashSysPrompt(v1), claimUpdates: 0 });

		const same = planSystemPrompt({
			enabled: true,
			current: v1,
			bound: true,
			storedHash: hashSysPrompt(v1),
			storedUpdates: 0,
			plain: true,
		});
		expect(same.ship).toBeNull();

		const deferred = planSystemPrompt({
			enabled: true,
			current: v2,
			bound: true,
			storedHash: hashSysPrompt(v1),
			storedUpdates: 0,
			plain: false,
		});
		expect(deferred.ship).toBeNull();

		const updated = planSystemPrompt({
			enabled: true,
			current: v2,
			bound: true,
			storedHash: hashSysPrompt(v1),
			storedUpdates: 2,
			plain: true,
		});
		expect(updated).toEqual({ ship: "update", capped: false, claimHash: hashSysPrompt(v2), claimUpdates: 3 });

		const capped = planSystemPrompt({
			enabled: true,
			current: v2,
			bound: true,
			storedHash: hashSysPrompt(v1),
			storedUpdates: SYS_PROMPT_UPDATE_CAP,
			plain: true,
		});
		expect(capped).toEqual({
			ship: null,
			capped: true,
			claimHash: hashSysPrompt(v1),
			claimUpdates: SYS_PROMPT_UPDATE_CAP,
		});
	});

	it("handles trailing user runs and retry-resume / compaction-resume decisions", () => {
		const msgs: Message[] = [
			userMsg("Prior model work/tool state available.\n<summary>old</summary>", 1),
			userMsg("part 1", 2),
			{ role: "developer", content: "part 2", timestamp: 3 },
		];
		const run = extractTrailingUserRun(msgs, 0, true);
		expect(run.runStart).toBe(1);
		expect(run.prompt).toBe("part 1\n\npart 2");

		const tailToolResult: Message[] = [
			userMsg("run tool", 1),
			assistantMsg("", "antigravity", 2, [{ id: "c1", name: "bash", arguments: { command: "ls" } }]),
			toolResultMsg("c1", "bash", "ok", false, 3),
		];
		expect(
			resolveRetryResume({
				messages: tailToolResult,
				userPrompt: null,
				hasImages: false,
				hasLateResults: false,
				hasBoundConversation: true,
				isCompactionHandoff: false,
				isEphemeral: false,
			}),
		).toEqual({ kind: "retry-resume", prompt: RESUME_PROMPT });

		expect(
			resolveRetryResume({
				messages: tailToolResult,
				userPrompt: null,
				hasImages: false,
				hasLateResults: false,
				hasBoundConversation: false,
				isCompactionHandoff: true,
				isEphemeral: false,
			}),
		).toEqual({ kind: "compaction-resume", prompt: COMPACTION_RESUME_PROMPT });

		expect(boundaryFingerprint(tailToolResult[2])).toBe("toolResult:3");
		expect(DIGEST_PREAMBLE.length).toBeGreaterThan(0);
	});
});

describe("provider/stream", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stream-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("streams thinking, text (with StreamSanitizer), usage.contextTokens, and persists session binding", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		driver.autoBehavior = (turn) => {
			turn.emit({ kind: "thinking", delta: "Analyzing " });
			turn.emit({ kind: "thinking", delta: "request" });
			turn.emit({ kind: "text", delta: "Hello " });
			turn.emit({ kind: "text", delta: "The following is a <SYSTEM_M" });
			turn.emit({ kind: "text", delta: "ESSAGE>\n[Message] secret\n</SYSTEM_MESSAGE>\nworld!" });
			turn.emit({
				kind: "usage",
				usage: { input: 1_200, output: 300, cacheRead: 10_000, cacheWrite: 0 },
			});
			turn.settle({
				status: "OK",
				conversationId: "conv-live-1",
				usage: { input: 1_200, output: 300, cacheRead: 10_000, cacheWrite: 0 },
			});
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
		});

		const context: Context = {
			systemPrompt: ["Always verify tests."],
			messages: [userMsg("Say hello", 100)],
			tools: [makeTool("read")],
		};
		const stream = streamSimple(makeModel(), context, { sessionId: "sess-1", cwd: "/work" });
		const events = await collectEvents(stream);
		const result = await stream.result();

		expect(events.map((e) => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Analyzing request" },
			{ type: "text", text: "Hello world!" },
		]);
		expect(result.usage.totalTokens).toBe(11_500);
		expect(result.usage.contextTokens).toBe(11_500);

		const key = makeSessionKey({ sessionId: "sess-1", cwd: "/work" });
		const binding = store.get(key);
		expect(binding?.conversationId).toBe("conv-live-1");
		expect(binding?.watermark).toBe(1);
		expect(binding?.sysPromptHash).toBeDefined();
	});

	it("parks on MCP tool round-trip and resumes parked promise on continuation toolResult pass", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const roundTrips = new FakeRoundTripBridge();

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
			roundTrips,
		});

		const model = makeModel();
		const turn1Messages: Message[] = [userMsg("Read foo.ts", 100)];
		const stream1 = streamSimple(model, { messages: turn1Messages, tools: [makeTool("read")] }, { sessionId: "sess-rt", cwd: "/work" });

		await new Promise((resolve) => setTimeout(resolve, 10));
		const turn = driver.turns[0]!;
		turn.emit({ kind: "thinking", delta: "Need to read foo.ts" });

		const parkedPromise = roundTrips.park({
			callId: "bridge-call-1",
			name: "read",
			arguments: { path: "foo.ts" },
			kind: "bridge",
		});

		const events1 = await collectEvents(stream1);
		const msg1 = await stream1.result();
		expect(msg1.stopReason).toBe("toolUse");
		expect(turn.paused).toBe(1);
		expect(events1.some((e) => e.type === "toolcall_start")).toBe(true);
		expect(events1.some((e) => e.type === "toolcall_end")).toBe(true);
		const tcBlock = msg1.content.find((b) => b.type === "toolCall");
		expect(tcBlock).toEqual({
			type: "toolCall",
			id: "bridge-call-1",
			name: "read",
			arguments: { path: "foo.ts" },
		});

		const key = makeSessionKey({ sessionId: "sess-rt", cwd: "/work" });
		expect(store.get(key)?.conversationId).toBe("conv-1");

		turn.emit({ kind: "text", delta: "Buffered before reattach. " });

		const img: PromptImageBlock = { data: "AAAA", mimeType: "image/png" };
		const turn2Messages: Message[] = [
			...turn1Messages,
			msg1,
			toolResultMsg("bridge-call-1", "read", "export const x = 42;", false, 200, [img]),
		];
		const stream2 = streamSimple(model, { messages: turn2Messages, tools: [makeTool("read")] }, { sessionId: "sess-rt", cwd: "/work" });

		const resolvedPayload = await parkedPromise;
		expect(resolvedPayload).toEqual({
			text: "export const x = 42;",
			isError: false,
			images: [img],
		});
		expect(turn.resumed).toBe(1);
		expect(driver.turns.length).toBe(1);

		turn.emit({ kind: "text", delta: "The answer is 42." });
		turn.settle({ status: "OK", conversationId: "conv-1" });

		const msg2 = await stream2.result();
		expect(msg2.stopReason).toBe("stop");
		expect(msg2.content).toEqual([{ type: "text", text: "Buffered before reattach. The answer is 42." }]);
		expect(store.get(key)?.watermark).toBe(3);
	});

	it("handles approval round-trip park and deny/allow resolution", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const roundTrips = new FakeRoundTripBridge();

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
			roundTrips,
		});

		const model = makeModel();
		const messages: Message[] = [userMsg("Run build", 10)];
		const stream1 = streamSimple(
			model,
			{ messages, tools: [makeTool("antigravity_native_approval")] },
			{ sessionId: "sess-app", cwd: "/work" },
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const approvalPromise = roundTrips.park({
			callId: "ticket-9",
			name: "antigravity_native_approval",
			arguments: { ticket: "ticket-9", tool: "run_command", command: "rm -rf /tmp/foo" },
			kind: "approval",
		});

		const msg1 = await stream1.result();
		expect(msg1.stopReason).toBe("toolUse");

		const stream2 = streamSimple(
			model,
			{
				messages: [...messages, msg1, toolResultMsg("ticket-9", "antigravity_native_approval", "User denied", true, 20)],
				tools: [makeTool("antigravity_native_approval")],
			},
			{ sessionId: "sess-app", cwd: "/work" },
		);
		const decision = await approvalPromise;
		expect(decision.isError).toBe(true);
		expect(decision.text).toBe("User denied");

		driver.turns[0]!.emit({ kind: "text", delta: "Understood, skipping command." });
		driver.turns[0]!.settle({ status: "OK", conversationId: "conv-1" });
		const msg2 = await stream2.result();
		expect(msg2.stopReason).toBe("stop");
	});

	it("prevents multi-inference billing inflation via derived contextTokens and overflow clamping", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		driver.autoBehavior = (turn) => {
			for (let i = 0; i < 4; i++) {
				turn.emit({ kind: "thinking", delta: `step ${i}` });
				turn.emit({ kind: "tool_call", callId: `nat-${i}`, name: "read_file", status: "completed", path: `/p/${i}` });
			}
			turn.emit({ kind: "text", delta: "All done" });
			turn.settle({
				status: "OK",
				conversationId: "conv-usage",
				usage: { input: 20_000, output: 4_000, cacheRead: 1_200_000, cacheWrite: 0 },
			});
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings({ nativeSteps: "inline" }),
		});

		const stream = streamSimple(
			makeModel({ contextWindow: 1_000_000 }),
			{ messages: [userMsg("inspect 4 files", 1)], tools: [makeTool()] },
			{ sessionId: "sess-usage", cwd: "/work" },
		);
		const msg = await stream.result();
		expect(msg.usage.totalTokens).toBe(264_000);
		expect(msg.usage.contextTokens).toBe(264_000);
		expect(msg.usage.input + msg.usage.cacheRead).toBeLessThanOrEqual(1_000_000);

		const u = zeroUsage();
		applyUsageCounters(u, { input: 50_000, output: 5_000, cacheRead: 1_500_000, cacheWrite: 0 }, 5);
		expect(u.totalTokens).toBe(305_000);
		clampOverflowUsage(u, 1_000_000);
		stampContextTokens(u);
		expect(u.input + u.cacheRead).toBe(300_000);
		expect(u.contextTokens).toBe(305_000);
	});

	it("keeps ephemeral calls isolated and enforces toolChoice: none", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const roundTrips = new FakeRoundTripBridge();
		const key = makeSessionKey({ sessionId: "sess-iso", cwd: "/work" });
		store.set(key, { conversationId: "conv-main", updatedAt: 1, watermark: 2 });

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
			roundTrips,
		});

		const stream = streamSimple(
			makeModel(),
			{ messages: [userMsg("Summarize this", 10)], tools: [makeTool("read")] },
			{ sessionId: "sess-iso", cwd: "/work", cacheRetention: "none", toolChoice: "none" },
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const turn = driver.turns[0]!;
		expect(turn.request.conversationId).toBeUndefined();
		expect(turn.request.prompt).toContain(TOOLS_DISABLED_NOTE);

		const refused = await roundTrips.park({
			callId: "c-refuse",
			name: "read",
			arguments: { path: "x" },
			kind: "bridge",
		});
		expect(refused.isError).toBe(true);
		expect(refused.text).toBe(TOOLS_DISABLED_RESULT);

		turn.emit({ kind: "text", delta: "Summary text" });
		turn.settle({ status: "OK", conversationId: "conv-ephemeral" });

		const msg = await stream.result();
		expect(msg.stopReason).toBe("stop");
		expect(store.get(key)?.conversationId).toBe("conv-main");
	});

	it("recovers retry-resume turns and compaction-handoff turns cleanly", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const key = makeSessionKey({ sessionId: "sess-retry", cwd: "/work" });
		store.set(key, { conversationId: "conv-existing", updatedAt: 10, watermark: 1 });

		driver.autoBehavior = (turn) => {
			turn.emit({ kind: "text", delta: "Recovered" });
			turn.settle({ status: "OK", conversationId: turn.request.conversationId ?? "conv-new" });
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
		});

		const retryStream = streamSimple(
			makeModel(),
			{
				messages: [
					userMsg("task", 1),
					assistantMsg("", "antigravity", 2, [{ id: "t1", name: "bash", arguments: {} }]),
					toolResultMsg("t1", "bash", "done", false, 3),
				],
				tools: [makeTool("bash")],
			},
			{ sessionId: "sess-retry", cwd: "/work" },
		);
		const retryMsg = await retryStream.result();
		expect(retryMsg.stopReason).toBe("stop");
		expect(driver.requests[0]!.conversationId).toBe("conv-existing");
		expect(driver.requests[0]!.prompt).toContain(RESUME_PROMPT);

		store.rotateOnCompaction(key);
		const compactStream = streamSimple(
			makeModel(),
			{
				messages: [
					userMsg("Prior model work/tool state available.\n<summary>Work state</summary>", 10),
					assistantMsg("step", "antigravity", 11),
				],
				tools: [makeTool("bash")],
			},
			{ sessionId: "sess-retry", cwd: "/work" },
		);
		const compactMsg = await compactStream.result();
		expect(compactMsg.stopReason).toBe("stop");
		expect(driver.requests[1]!.conversationId).toBeUndefined();
		expect(driver.requests[1]!.prompt).toContain(COMPACTION_RESUME_PROMPT);
		expect(driver.requests[1]!.resources?.[0]?.text).toContain("Work state");
	});

	it("supports inline trace vs cards callback for native steps and path canonicalization", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		let nativeStepsMode: "inline" | "cards" = "inline";
		const cards: NativeDisplayEvent[] = [];

		driver.autoBehavior = (turn) => {
			turn.emit({
				kind: "tool_call",
				callId: "n1",
				name: "edit_file",
				status: "completed",
				path: "/staged/home/file.ts",
				diff: "-old\n+new",
			});
			turn.emit({ kind: "text", delta: "Edited" });
			turn.settle({ status: "OK", conversationId: "conv-steps" });
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: () => makeSettings({ nativeSteps: nativeStepsMode }),
			canonicalizePath: (p) => p.replace("/staged/home", "~/.gemini"),
			onNativeEvent: (ev) => cards.push(ev),
		});

		const inlineRes = await streamSimple(
			makeModel(),
			{ messages: [userMsg("edit 1", 1)], tools: [makeTool()] },
			{ sessionId: "sess-steps", cwd: "/work" },
		).result();
		const thinkingBlock = inlineRes.content.find((b) => b.type === "thinking");
		expect(thinkingBlock?.type).toBe("thinking");
		if (thinkingBlock?.type === "thinking") {
			expect(thinkingBlock.thinking).toContain("~/.gemini/file.ts");
			expect(thinkingBlock.thinking).toContain("```diff");
		}
		expect(cards.length).toBe(0);

		nativeStepsMode = "cards";
		const cardsRes = await streamSimple(
			makeModel(),
			{ messages: [userMsg("edit 2", 2)], tools: [makeTool()] },
			{ sessionId: "sess-steps", cwd: "/work" },
		).result();
		expect(cardsRes.content.some((b) => b.type === "thinking")).toBe(false);
		expect(cards.length).toBe(1);
		expect(cards[0]!.path).toBe("~/.gemini/file.ts");
	});

	it("handles pre-aborted signals, mid-stream abort, and compaction preemption", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const roundTrips = new FakeRoundTripBridge();

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings(),
			roundTrips,
		});

		const preAborted = new AbortController();
		preAborted.abort();
		const abortedEarly = await streamSimple(
			makeModel(),
			{ messages: [userMsg("nope", 1)], tools: [makeTool()] },
			{ sessionId: "sess-abort", cwd: "/work", signal: preAborted.signal },
		).result();
		expect(abortedEarly.stopReason).toBe("aborted");
		expect(driver.requests.length).toBe(0);

		const midAbort = new AbortController();
		const midStream = streamSimple(
			makeModel(),
			{ messages: [userMsg("wait", 2)], tools: [makeTool()] },
			{ sessionId: "sess-abort", cwd: "/work", signal: midAbort.signal },
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		midAbort.abort();
		const midResult = await midStream.result();
		expect(midResult.stopReason).toBe("aborted");
		expect(driver.turns[0]!.abortedReasons.length).toBe(1);
		driver.turns[0]!.settle({ status: "ABORTED", aborted: true });

		const preemptTurn = await driver.run({
			prompt: "long",
			cwd: "/work",
			model: "gemini-4-hydrogen",
			turnTimeoutMs: 60_000,
			inactivityTimeoutMs: 30_000,
			onActivity: () => {},
		});
		expect(await preemptParkedTurnForCompaction(driver, roundTrips)).toBe(false);

		void roundTrips.park({ callId: "esc-1", name: "bash", arguments: {}, kind: "bridge" }, true);
		expect(await preemptParkedTurnForCompaction(driver, roundTrips)).toBe(false);

		void roundTrips.park({ callId: "blk-1", name: "read", arguments: {}, kind: "bridge" }, false);
		expect(await preemptParkedTurnForCompaction(driver, roundTrips)).toBe(true);
		expect(driver.closeCalls[0]).toEqual({ mode: "recycle", reason: COMPACTION_PREEMPT_CAUSE });
		expect((await preemptTurn.outcome).status).toBe("ERROR");

		const sanitizer = new StreamSanitizer();
		const combined =
			sanitizer.push("Start\nThe following is a <SYSTEM_") +
			sanitizer.push("MESSAGE>\nhidden\n</SYSTEM_MESSAGE>\n\nEnd") +
			sanitizer.flush();
		expect(combined).toBe("Start\nEnd");
	});

	it("projects sync transcripts and packs prompt frames within the 3 MiB image budget", () => {
		const imgA: PromptImageBlock = { data: Buffer.from("image-a-bytes").toString("base64"), mimeType: "image/png" };
		const imgB: PromptImageBlock = { data: Buffer.from("image-b-bytes").toString("base64"), mimeType: "image/jpeg" };
		const messages: Message[] = [
			userMsg("first question", 1, [imgA]),
			assistantMsg("checking", "openai", 2, [{ id: "tc-1", name: "read", arguments: { b: 2, a: 1 } }]),
			toolResultMsg("tc-1", "read", "secret-token", false, 3, [imgB]),
		];

		const sync = buildSyncTranscript(messages, {
			redact: (text) => text.replace("secret-token", "[REDACTED]"),
		});
		expect(sync.entryCount).toBe(3);
		expect(sync.images).toHaveLength(2);
		expect(sync.images[0]!.mimeType).toBe("image/png");
		expect(sync.images[1]!.mimeType).toBe("image/jpeg");
		expect(sync.text).toContain("Previous OMP conversation");
		expect(sync.text).toContain("[REDACTED]");
		expect(sync.text).toContain(sync.images[0]!.sha256);

		const under = packPromptFrame([imgA, imgA, imgB], sync.textBytes);
		expect(under.overflow).toBe(false);
		expect(under.droppedCount).toBe(0);
		expect(under.images).toHaveLength(2);
		expect(under.budgetBytes).toBe(SYNC_IMAGE_BUDGET_BYTES);

		const bigImg1: PromptImageBlock = { data: "A".repeat(2 * 1024 * 1024), mimeType: "image/png" };
		const bigImg2: PromptImageBlock = { data: "B".repeat(2 * 1024 * 1024), mimeType: "image/png" };
		const over = packPromptFrame([bigImg1, bigImg2], 4_096);
		expect(over.overflow).toBe(true);
		expect(over.droppedCount).toBe(1);
		expect(over.images).toHaveLength(1);
		expect(over.images[0]!.data).toBe(bigImg2.data);
		expect(over.totalBytes).toBeLessThanOrEqual(SYNC_IMAGE_BUDGET_BYTES);
	});

	it("wires handoff sync, falls back to G1 digest on 3 MiB or 96 KB overflow, and resets on compaction", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		const logs: Array<{ event: string; level?: string; data?: Readonly<Record<string, unknown>> }> = [];

		driver.autoBehavior = (turn) => {
			turn.emit({ kind: "text", delta: "ok" });
			turn.settle({ status: "OK", conversationId: turn.request.conversationId ?? "conv-sync" });
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings({ handoff: "sync" }),
			log: (event, data, level) => logs.push({ event, level, data }),
		});

		const smallImg: PromptImageBlock = { data: Buffer.from("tiny").toString("base64"), mimeType: "image/png" };
		await streamSimple(
			makeModel(),
			{
				messages: [userMsg("earlier", 1, [smallImg]), assistantMsg("prior reply", "openai", 2), userMsg("now", 3)],
				tools: [makeTool()],
			},
			{ sessionId: "sess-sync", cwd: "/work" },
		).result();

		expect(driver.requests[0]!.resources?.[0]?.uri).toBe(SYNC_HISTORY_URI);
		expect(driver.requests[0]!.images).toHaveLength(1);
		expect(logs.some((entry) => entry.event === "sync-budget-fallback")).toBe(false);

		const hugeImg: PromptImageBlock = { data: "X".repeat(SYNC_IMAGE_BUDGET_BYTES + 1024), mimeType: "image/png" };
		await streamSimple(
			makeModel(),
			{
				messages: [
					userMsg("earlier", 1, [smallImg]),
					assistantMsg("prior reply", "openai", 2),
					userMsg("now", 3),
					assistantMsg("sync reply", "antigravity", 4),
					userMsg("huge", 5, [hugeImg]),
					assistantMsg("other provider", "openai", 6),
					userMsg("next", 7),
				],
				tools: [makeTool()],
			},
			{ sessionId: "sess-sync", cwd: "/work" },
		).result();

		const fallbackLog = logs.find((entry) => entry.event === "sync-budget-fallback");
		expect(fallbackLog?.level).toBe("warn");
		expect(fallbackLog?.data?.reason).toBe("image-budget");
		expect(driver.requests[1]!.resources?.[0]?.uri).toContain("context-digest");

		await streamSimple(
			makeModel(),
			{
				messages: [
					userMsg("earlier", 1, [smallImg]),
					assistantMsg("prior reply", "openai", 2),
					userMsg("now", 3),
					assistantMsg("sync reply", "antigravity", 4),
					userMsg("huge", 5, [hugeImg]),
					assistantMsg("other provider", "openai", 6),
					userMsg("next", 7),
					assistantMsg("fallback reply", "antigravity", 8),
					userMsg("after fallback", 9),
					assistantMsg("another foreign", "openai", 10),
					userMsg("still digest", 11),
				],
				tools: [makeTool()],
			},
			{ sessionId: "sess-sync", cwd: "/work" },
		).result();
		expect(driver.requests[2]!.resources?.[0]?.uri).toContain("context-digest");

		const key = makeSessionKey({ sessionId: "sess-sync", cwd: "/work", lean: false });
		store.rotateOnCompaction(key);
		await streamSimple(
			makeModel(),
			{
				messages: [
					userMsg("Prior model work/tool state available.\n<handoff>\nCompacted state.\n</handoff>", 20),
					userMsg("continue after compaction", 21),
				],
				tools: [makeTool()],
			},
			{ sessionId: "sess-sync", cwd: "/work" },
		).result();
		expect(driver.requests[3]!.resources?.[0]?.uri).toBe(SYNC_HISTORY_URI);
	});

	it("appends promptAppend to system prompt, detects native background launches, and forwards all activities to onSubagentActivity", async () => {
		const driver = new FakeTurnDriver();
		const store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		let appendTextValue: string | undefined = "Extra workspace rule A.";
		const bgEvents: NativeBackgroundInfo[] = [];
		const subagentActivities: DriverActivity[] = [];

		driver.autoBehavior = (turn) => {
			turn.emit({ kind: "thinking", delta: "planning" });
			turn.emit({
				kind: "tool_call",
				callId: "bg-1",
				name: "run_command",
				status: "completed",
				rawInput: { CommandLine: "sleep 10", WaitMsBeforeAsync: 500 },
				output: "Command is running as a background task",
			});
			turn.emit({ kind: "text", delta: "Started." });
			turn.emit({ kind: "usage", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } });
			turn.settle({ status: "OK", conversationId: "conv-bg" });
		};

		const streamSimple = createAntigravityStreamSimple({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings: makeSettings({ backgroundWatch: true }),
			promptAppend: () => appendTextValue,
			onNativeBackground: (info) => bgEvents.push(info),
			onSubagentActivity: (activity) => subagentActivities.push(activity),
		});

		await streamSimple(
			makeModel(),
			{
				systemPrompt: ["Base system prompt."],
				messages: [userMsg("run job", 1)],
				tools: [makeTool()],
			},
			{ sessionId: "sess-hooks", cwd: "/work" },
		).result();

		expect(driver.requests[0]!.prompt).toContain("Base system prompt.");
		expect(driver.requests[0]!.prompt).toContain("Extra workspace rule A.");
		expect(bgEvents).toHaveLength(1);
		expect(bgEvents[0]!.conversationId).toBe("conv-bg");
		expect(bgEvents[0]!.turnStartMs).toBeGreaterThan(0);
		expect(subagentActivities.map((a) => a.kind)).toEqual(["thinking", "tool_call", "text", "usage"]);

		appendTextValue = "Extra workspace rule B.";
		driver.autoBehavior = (turn) => {
			turn.emit({
				kind: "tool_call",
				callId: "daemon-1",
				name: "run_command",
				status: "completed",
				rawInput: { CommandLine: "vite", WaitMsBeforeAsync: 500, IsDaemon: true },
				output: "Command is running as a background task",
			});
			turn.emit({ kind: "text", delta: "Daemon started." });
			turn.settle({ status: "OK", conversationId: "conv-bg" });
		};

		await streamSimple(
			makeModel(),
			{
				systemPrompt: ["Base system prompt."],
				messages: [userMsg("run job", 1), assistantMsg("Started.", "antigravity", 2), userMsg("start dev server", 3)],
				tools: [makeTool()],
			},
			{ sessionId: "sess-hooks", cwd: "/work" },
		).result();

		expect(driver.requests[1]!.prompt).toContain("Extra workspace rule B.");
		expect(bgEvents).toHaveLength(1);
	});
});
