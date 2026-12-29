import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	Api,
	AssistantMessage,
	Context,
	LiveSteerClaim,
	LiveSteering,
	Model,
	SimpleStreamOptions,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { type ExtensionAPI, type ExtensionContext, type ProviderConfig, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createAntigravityBridgeExtension } from "../index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { resetRealmForTests } from "../src/bridge/realm.ts";
import type { TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../src/contracts.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS } from "../src/provider/models.ts";

const SESSION_ID = "model-switch-session";
const CONVERSATION = "conv-switch";
const PROMPT: UserMessage = { role: "user", content: "do the work", timestamp: 1_000 };
const STEER: UserMessage = { role: "user", content: "also check the logs", timestamp: 3_000 };

const antigravity: Model<Api> = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: ANTIGRAVITY_API,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	identity: { class: "google", family: "gemini" },
	compat: undefined,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

class FakeTurn implements TurnHandle {
	aborted = false;
	readonly prompted = Promise.resolve();
	readonly outcome: Promise<TurnOutcome>;
	readonly #settle: (outcome: TurnOutcome) => void;

	constructor(readonly request: TurnRequest) {
		const { promise, resolve } = Promise.withResolvers<TurnOutcome>();
		this.outcome = promise;
		this.#settle = resolve;
	}

	conversationId(): string {
		return CONVERSATION;
	}

	steer(): boolean {
		return true;
	}

	abort(): void {
		this.aborted = true;
		this.#settle({ status: "ABORTED", aborted: true });
	}

	say(delta: string): void {
		this.request.onActivity({ kind: "text", delta });
	}

	finish(): void {
		this.#settle({ status: "OK", conversationId: CONVERSATION });
	}
}

class FakeDriver implements TurnDriver {
	onTurnEnd?: (outcome: TurnOutcome) => void;
	readonly turns: FakeTurn[] = [];

	async run(request: TurnRequest): Promise<TurnHandle> {
		const turn = new FakeTurn(request);
		this.turns.push(turn);
		return turn;
	}

	async close(): Promise<void> {
		for (const turn of this.turns) turn.finish();
	}
}

class OneSteer implements LiveSteering {
	#queued: readonly UserMessage[] = [STEER];

	wait(signal: AbortSignal): Promise<void> {
		if (this.#queued.length > 0 || signal.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	}

	async claim(): Promise<LiveSteerClaim | undefined> {
		const messages = this.#queued;
		if (messages.length === 0) return undefined;
		this.#queued = [];
		return { messages, accept: () => {}, reject: () => {} };
	}
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	await resetRealmForTests();
});

async function steeredSession() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-model-switch-"));
	cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

	const providers = new Map<string, ProviderConfig>();
	const { promise: baseApiPromise, resolve: captureBaseApi } = Promise.withResolvers<ExtensionAPI>();
	const loaded = await loadExtensionFromFactory(captureBaseApi, dir, new EventBus(), new ExtensionRuntime(), "model-switch");
	const baseApi = await baseApiPromise;
	const driver = new FakeDriver();
	await createAntigravityBridgeExtension({ agentDir: dir, driver, models: FALLBACK_MODELS, skipSetupCheck: true })(
		stubExtensionApi({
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
		}),
	);

	const sessionManager = SessionManager.inMemory(dir);
	sessionManager.getSessionId = () => SESSION_ID;
	const contextFor = (model: Model<Api>): ExtensionContext =>
		stubExtensionContext({
			hasUI: false,
			mode: "print",
			cwd: dir,
			model,
			sessionManager,
			agent: { kind: "main", id: SESSION_ID, name: "main", depth: 0 },
		});
	const emit = async (type: string, ctx: ExtensionContext): Promise<void> => {
		for (const handler of loaded.handlers.get(type) ?? []) await handler({ type }, ctx);
	};
	await emit("session_start", contextFor(antigravity));
	cleanups.push(() => emit("session_shutdown", contextFor(antigravity)));

	const streamSimple = providers.get("antigravity")?.streamSimple;
	if (!streamSimple) throw new Error("antigravity provider was not registered");
	const send = (messages: Context["messages"], liveSteering?: LiveSteering): Promise<AssistantMessage> => {
		const options: SimpleStreamOptions = { sessionId: SESSION_ID, cwd: dir, liveSteering };
		return streamSimple(
			antigravity,
			{ messages, tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] },
			options,
		).result();
	};

	const response = await send([PROMPT], new OneSteer());
	const turn = driver.turns[0];
	if (!turn) throw new Error("no agy turn was started");

	return {
		driver,
		turn,
		response,
		send,
		startTurn: (model: Model<Api>) => emit("turn_start", contextFor(model)),
	};
}

describe("model switch while an agy turn is steered", () => {
	test("aborts the unseen turn when the next model call goes to another provider", async () => {
		const session = await steeredSession();
		expect(session.turn.aborted).toBe(false);

		await session.startTurn({ ...antigravity, provider: "anthropic" });

		expect(session.turn.aborted).toBe(true);
	});

	test("keeps the turn running when the next model call stays on antigravity", async () => {
		const session = await steeredSession();

		await session.startTurn(antigravity);
		const next = session.send([PROMPT, session.response, STEER]);
		session.turn.say("steered answer");
		session.turn.finish();
		const final = await next;

		expect(session.turn.aborted).toBe(false);
		expect(session.driver.turns).toHaveLength(1);
		expect(final.content).toEqual([expect.objectContaining({ type: "text", text: "steered answer" })]);
	});
});
