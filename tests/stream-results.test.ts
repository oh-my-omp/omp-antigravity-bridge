import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, AssistantMessage, Message, Model, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { BridgeSettings, TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../src/contracts.ts";
import { FALLBACK_MODELS } from "../src/provider/models.ts";
import { SessionStore } from "../src/provider/sessions.ts";
import { createAntigravityStream, type SubmittedResult, zeroUsage } from "../src/provider/stream.ts";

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

const yieldTool: Tool = { name: "yield", description: "Submit the result", parameters: { type: "object", properties: {} } };

interface Turn {
	emitText(delta: string): void;
	settle(): void;
}

class ScriptedDriver implements TurnDriver {
	readonly requests: TurnRequest[] = [];
	readonly script: Array<(turn: Turn) => void> = [];
	#pending: (() => void) | undefined;

	play(): void {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.();
	}

	async run(request: TurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const step = this.script.shift();
		if (!step) throw new Error("unscripted turn");
		const { promise: outcome, resolve } = Promise.withResolvers<TurnOutcome>();
		this.#pending = () =>
			step({
				emitText: (delta) => request.onActivity({ kind: "text", delta }),
				settle: () => resolve({ status: "OK", conversationId: "conv-1" }),
			});
		return {
			outcome,
			prompted: Promise.resolve(),
			conversationId: () => "conv-1",
			steer: () => false,
			abort: () => {},
		};
	}

	async close(): Promise<void> {}
}

function user(text: string, timestamp: number): Message {
	return { role: "user", content: text, timestamp };
}

function toolResult(toolCallId: string, toolName: string, text: string, isError: boolean): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 3_000 };
}

describe("provider/stream submitted results", () => {
	let tmpDir: string;
	let store: SessionStore;
	let driver: ScriptedDriver;
	let submitted: SubmittedResult[];

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-results-test-"));
		store = new SessionStore({ filePath: path.join(tmpDir, "sessions.json"), debounceMs: 0 });
		driver = new ScriptedDriver();
		submitted = [];
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function send(messages: Message[], signal?: AbortSignal): Promise<AssistantMessage> {
		const provider = createAntigravityStream({
			driver,
			store,
			entries: FALLBACK_MODELS,
			settings,
			takeSubmittedResults: () => submitted.splice(0),
		});
		const context = { systemPrompt: ["Be careful."], messages, tools: [yieldTool] };
		const stream = provider.streamSimple(model, context, {
			sessionId: "sess-results",
			cwd: "/work",
			...(signal ? { signal } : {}),
		});
		for await (const event of stream) {
			if (event.type === "start") driver.play();
		}
		return stream.result();
	}

	function submitYield(args: Record<string, unknown>): void {
		driver.script.push((turn) => {
			submitted.push({ callId: "call-yield-1", name: "yield", arguments: args });
			turn.settle();
		});
	}

	function answer(text: string): void {
		driver.script.push((turn) => {
			turn.emitText(text);
			turn.settle();
		});
	}

	it("returns submitted results as tool calls that end the message with toolUse", async () => {
		driver.script.push((turn) => {
			turn.emitText("Submitting.");
			submitted.push(
				{ callId: "call-1", name: "yield", arguments: { data: { verdict: "pass", findings: ["a"] } } },
				{ callId: "call-2", name: "yield", arguments: { error: "blocked" } },
			);
			turn.settle();
		});

		const message = await send([user("Do the task", 100)]);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "text", text: "Submitting." },
			{ type: "toolCall", id: "call-1", name: "yield", arguments: { data: { verdict: "pass", findings: ["a"] } } },
			{ type: "toolCall", id: "call-2", name: "yield", arguments: { error: "blocked" } },
		]);
	});

	for (const { isError, reply, text } of [
		{ isError: false, reply: "was recorded", text: "Result submitted." },
		{ isError: true, reply: "was not accepted", text: "data.verdict must be a string" },
	]) {
		it(`tells the bound conversation the submitted result ${reply}`, async () => {
			submitYield({ data: 1 });
			answer("Done.");
			const history = [user("Do the task", 100)];
			const first = await send(history);

			await send([...history, first, toolResult("call-yield-1", "yield", text, isError)]);

			expect(driver.requests[1]?.conversationId).toBe("conv-1");
			expect(driver.requests[1]?.prompt).toContain(`The result you submitted with yield ${reply}:\n${text}`);
		});
	}

	it("sends a rejected result together with the user message that follows it", async () => {
		submitYield({ data: 1 });
		answer("Fixing.");
		const history = [user("Do the task", 100)];
		const first = await send(history);

		await send([
			...history,
			first,
			toolResult("call-yield-1", "yield", "data.verdict is required", true),
			user("Add the verdict field please", 4_000),
		]);

		const prompt = driver.requests[1]?.prompt;
		expect(prompt).toContain("The result you submitted with yield was not accepted:\ndata.verdict is required");
		expect(prompt).toContain("Add the verdict field please");
	});

	it("does not report another provider's tool results as submitted", async () => {
		answer("Hello.");
		answer("Continuing.");
		const history = [user("Say hello", 100)];
		const first = await send(history);
		const foreign: AssistantMessage = {
			role: "assistant",
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude",
			content: [{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "false" } }],
			usage: zeroUsage(),
			stopReason: "toolUse",
			timestamp: 2_500,
		};

		await send([
			...history,
			first,
			user("Run it", 2_000),
			foreign,
			toolResult("call-bash", "bash", "exit code 1", true),
			user("Carry on from here", 4_000),
		]);

		expect(driver.requests[1]?.prompt).toContain("Carry on from here");
		expect(driver.requests[1]?.prompt).not.toContain("The result you submitted");
	});

	it("drops a result submitted late by an aborted turn", async () => {
		const abort = new AbortController();
		driver.script.push(() => abort.abort());
		answer("Fresh answer.");
		const aborted = await send([user("Slow task", 100)], abort.signal);
		expect(aborted.stopReason).toBe("aborted");
		submitted.push({ callId: "call-late", name: "yield", arguments: { data: "stale" } });

		const message = await send([user("Slow task", 100), aborted, user("New task", 5_000)]);

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "Fresh answer." }]);
	});
});
