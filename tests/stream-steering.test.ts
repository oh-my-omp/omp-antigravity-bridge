import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	Api,
	AssistantMessage,
	Context,
	LiveSteerClaim,
	LiveSteering,
	Message,
	Model,
	SimpleStreamOptions,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import type { BridgeSettings, TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../src/contracts.ts";
import { ACP_MESSAGE_BUDGET_BYTES, boundaryFingerprint, DIGEST_PREAMBLE } from "../src/provider/digest.ts";
import { makeSessionKey, SessionStore } from "../src/provider/sessions.ts";
import { type AntigravityStream, createAntigravityStream } from "../src/provider/stream.ts";

const SESSION_ID = "steering-session";
const CONVERSATION = "conv-1";

const settings: BridgeSettings = {
	binary: "agy",
	nativeSteps: "inline",
	digest: true,
	handoff: "digest",
	systemPrompt: true,
	askTool: true,
	backgroundWatch: false,
	turnTimeoutMin: 15,
	inactivityTimeoutMin: 5,
	acpSessionTimeoutMs: 30_000,
	acpUsageEstimate: "estimate",
	defaultModel: "gemini-4-hydrogen",
	defaultThinking: "medium",
	debug: false,
};

const model: Model<Api> = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "omp-antigravity-bridge",
	provider: "antigravity",
	baseUrl: "agy-acp://antigravity",
	identity: { class: "google", family: "gemini" },
	compat: undefined,
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

class FakeTurn implements TurnHandle {
	readonly steers: string[] = [];
	readonly aborts: (string | undefined)[] = [];
	readonly prompted = Promise.resolve();
	readonly outcome: Promise<TurnOutcome>;
	readonly #settle: (outcome: TurnOutcome) => void;

	constructor(
		readonly request: TurnRequest,
		private readonly accepts: (prompt: string) => boolean,
	) {
		const { promise, resolve } = Promise.withResolvers<TurnOutcome>();
		this.outcome = promise;
		this.#settle = resolve;
	}

	conversationId(): string {
		return CONVERSATION;
	}

	steer(prompt: string): boolean {
		this.steers.push(prompt);
		return this.accepts(prompt);
	}

	abort(reason?: string): void {
		this.aborts.push(reason);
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
	readonly turns: FakeTurn[] = [];
	accepts: (prompt: string) => boolean = () => true;
	#waiting: ((turn: FakeTurn) => void)[] = [];

	async run(request: TurnRequest): Promise<TurnHandle> {
		const turn = new FakeTurn(request, (prompt) => this.accepts(prompt));
		this.turns.push(turn);
		this.#waiting.shift()?.(turn);
		return turn;
	}

	nextTurn(): Promise<FakeTurn> {
		const { promise, resolve } = Promise.withResolvers<FakeTurn>();
		this.#waiting.push(resolve);
		return promise;
	}

	async close(): Promise<void> {}
}

class FakeSteering implements LiveSteering {
	accepted = 0;
	rejected = 0;
	readonly settled: Promise<void>;
	#queued: readonly UserMessage[];
	readonly #settle: () => void;

	constructor(...messages: readonly UserMessage[]) {
		this.#queued = messages;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.settled = promise;
		this.#settle = resolve;
	}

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
		return {
			messages,
			accept: () => {
				this.accepted += 1;
				this.#settle();
			},
			reject: () => {
				this.rejected += 1;
				this.#settle();
			},
		};
	}
}

function user(content: string, timestamp: number): UserMessage {
	return { role: "user", content, timestamp };
}

function reply(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const PROMPT = user("do the work", 1_000);
const STEER = user("also check the logs", 3_000);

describe("steered antigravity turns", () => {
	let dir: string;
	let store: SessionStore;
	let driver: FakeDriver;
	let stream: AntigravityStream;
	const key = makeSessionKey({ sessionId: SESSION_ID, cwd: "" });

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steering-"));
		store = new SessionStore({ filePath: path.join(dir, "sessions.json") });
		driver = new FakeDriver();
		stream = createAntigravityStream({ driver, store, entries: [], settings });
	});

	afterEach(async () => {
		stream.abandonDetachedTurn();
		for (const turn of driver.turns) turn.finish();
		await store.flush();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function send(messages: Message[], liveSteering?: LiveSteering): Promise<AssistantMessage> {
		const context: Context = {
			messages,
			tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
		};
		const options: SimpleStreamOptions = { sessionId: SESSION_ID, cwd: dir, ...(liveSteering ? { liveSteering } : {}) };
		return stream.streamSimple(model, context, options).result();
	}

	async function steerFirstRequest(messages: Message[] = [PROMPT]) {
		const steering = new FakeSteering(STEER);
		const started = driver.nextTurn();
		const first = send(messages, steering);
		const turn = await started;
		const response = await first;
		return { turn, response, steering };
	}

	function followUp(response: AssistantMessage, ...trailing: Message[]): Message[] {
		return [PROMPT, response, ...trailing];
	}

	it("continues the same turn when the next request carries the accepted steer", async () => {
		const { turn, response, steering } = await steerFirstRequest();

		expect(steering.accepted).toBe(1);
		expect(turn.steers).toEqual(["also check the logs"]);
		expect(response.stopReason).toBe("stop");

		turn.say("between requests. ");
		const messages = followUp(response, STEER);
		const second = send(messages);
		turn.say("after reattach.");
		turn.finish();
		const final = await second;

		expect(driver.turns).toHaveLength(1);
		expect(turn.aborts).toEqual([]);
		expect(final.stopReason).toBe("stop");
		expect(reply(final)).toBe("between requests. after reattach.");
		expect(store.get(key)?.watermark).toBe(messages.length);
		expect(store.get(key)?.digestBoundary).toBe(boundaryFingerprint(STEER));
	});

	it("aborts the running turn and starts a new one when the next request lacks the steer", async () => {
		const { turn, response } = await steerFirstRequest();

		const started = driver.nextTurn();
		const second = send(followUp(response, user("something else", 4_000)));
		const replacement = await started;
		replacement.say("fresh answer");
		replacement.finish();
		const final = await second;

		expect(turn.aborts).toHaveLength(1);
		expect(replacement.request.prompt).toContain("something else");
		expect(reply(final)).toBe("fresh answer");
	});

	it("aborts a steered turn that nobody continued when it is abandoned", async () => {
		const { turn, response } = await steerFirstRequest();

		stream.abandonDetachedTurn();

		expect(turn.aborts).toHaveLength(1);
		expect((await turn.outcome).status).toBe("ABORTED");

		const started = driver.nextTurn();
		const second = send(followUp(response, STEER));
		(await started).finish();
		await second;
		expect(driver.turns).toHaveLength(2);
	});

	it("steers a user message sent beside the steer into the running turn", async () => {
		const { turn, response } = await steerFirstRequest();

		const second = send(followUp(response, STEER, user("and the metrics", 4_000)));
		turn.say("done with all");
		turn.finish();
		const final = await second;

		expect(turn.steers).toEqual(["also check the logs", "and the metrics"]);
		expect(driver.turns).toHaveLength(1);
		expect(reply(final)).toBe("done with all");
	});

	it("starts a new run when the message beside the steer is refused", async () => {
		driver.accepts = (prompt) => prompt !== "and the metrics";
		const { turn, response } = await steerFirstRequest();

		const started = driver.nextTurn();
		const second = send(followUp(response, STEER, user("and the metrics", 4_000)));
		const replacement = await started;
		replacement.say("new run");
		replacement.finish();
		const final = await second;

		expect(turn.aborts).toHaveLength(1);
		expect(replacement.request.prompt).toContain("and the metrics");
		expect(reply(final)).toBe("new run");
	});

	it("rejects the claim and lets the turn finish when the driver refuses the steer", async () => {
		driver.accepts = () => false;
		const steering = new FakeSteering(STEER);
		const started = driver.nextTurn();
		const first = send([PROMPT], steering);
		const turn = await started;
		await steering.settled;

		turn.say("finished anyway");
		turn.finish();
		const final = await first;

		expect(steering.rejected).toBe(1);
		expect(steering.accepted).toBe(0);
		expect(turn.aborts).toEqual([]);
		expect(final.stopReason).toBe("stop");
		expect(reply(final)).toBe("finished anyway");
	});

	it("does not mark a digest dropped for size as delivered after a reattach", async () => {
		const summary = user("compacted into the following summary\n<summary>earlier work</summary>", 100);
		const earlier: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "noted" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 200,
		};
		const framing = Buffer.byteLength(`${DIGEST_PREAMBLE}\n\n`);
		const huge = user("x".repeat(ACP_MESSAGE_BUDGET_BYTES - framing - 4), 300);
		store.set(key, {
			conversationId: CONVERSATION,
			updatedAt: 1,
			watermark: 2,
			digestBoundary: boundaryFingerprint(earlier),
		});

		const { turn, response } = await steerFirstRequest([summary, earlier, huge]);
		expect(turn.request.resources).toBeUndefined();

		const second = send([summary, earlier, huge, response, STEER]);
		turn.finish();
		await second;

		expect(driver.turns).toHaveLength(1);
		expect(store.get(key)?.watermark).toBe(2);
		expect(store.get(key)?.digestBoundary).toBe(boundaryFingerprint(earlier));
	});
});
