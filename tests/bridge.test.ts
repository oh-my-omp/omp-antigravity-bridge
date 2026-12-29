import { afterEach, describe, expect, test } from "bun:test";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@oh-my-pi/pi-ai";
import { armBackgroundWatch } from "../src/bridge/background-watch.ts";
import { withDialogLock } from "../src/bridge/dialog-lock.ts";
import { bridgeRealm, resetRealmForTests } from "../src/bridge/realm.ts";
import type { SessionKind, SessionPort } from "../src/contracts.ts";

afterEach(() => {
	resetRealmForTests();
});

const model: Model<Api> = {
	id: "gemini-4-hydrogen",
	name: "gemini-4-hydrogen",
	api: "omp-antigravity-bridge",
	provider: "antigravity",
	baseUrl: "http://127.0.0.1",
	identity: { class: "google" },
	compat: undefined,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
};

function makeTextStream(target: Model<Api>, text: string) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: target.api,
		provider: target.provider,
		model: target.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	stream.push({ type: "done", reason: "stop", message });
	stream.end();
	return stream;
}

function makePort(kind: SessionKind, id: string): SessionPort {
	return {
		kind,
		sessionId: () => id,
		streamSimple: (target) => makeTextStream(target, `from-${id}`),
	};
}

async function readReply(options?: { sessionId?: string; signal?: AbortSignal }): Promise<string> {
	for await (const event of bridgeRealm().streamSimple(model, { messages: [] }, options)) {
		if (event.type === "error") return `error: ${event.error.errorMessage}`;
		if (event.type === "done") {
			const block = event.message.content[0];
			return block?.type === "text" ? block.text : "";
		}
	}
	return "";
}

describe("realm routing", () => {
	test("errors when no session is live", async () => {
		expect(await readReply({ sessionId: "gone" })).toContain("no live session");

		const session = bridgeRealm().join(makePort("main", "main-1"));
		session.leave();

		expect(await readReply({ sessionId: "main-1" })).toContain("no live session");
	});

	test("routes by session id, then id:suffix owner, then claimed signal, then main", async () => {
		const realm = bridgeRealm();
		realm.join(makePort("main", "main-1"));
		const sub = realm.join(makePort("sub", "sub-1"));
		const other = realm.join(makePort("sub", "sub-2"));
		const claimed = new AbortController();
		sub.claim(claimed.signal);

		expect(await readReply({ sessionId: "sub-2", signal: claimed.signal })).toBe("from-sub-2");
		expect(await readReply({ sessionId: "sub-2:child-turn", signal: claimed.signal })).toBe("from-sub-2");
		expect(await readReply({ sessionId: "synthetic-summary-id", signal: claimed.signal })).toBe("from-sub-1");
		expect(await readReply({ sessionId: "unknown-advisor" })).toBe("from-main-1");

		sub.leave();
		other.leave();

		expect(await readReply({ sessionId: "synthetic-summary-id", signal: claimed.signal })).toBe("from-main-1");
	});
});

describe("background watch", () => {
	test("wakes once with the log tail after a task stays quiet", async () => {
		let clock = 1_000;
		let polls = 0;
		const wake = Promise.withResolvers<string>();
		const handle = armBackgroundWatch({
			conversationId: "conv-1",
			conversationDir: "/conv-1",
			turnStartMs: 1_000,
			listTasks: async () => [
				{ id: 4, logPath: "/conv-1/task-4.log", bytes: 10, modifiedMs: 1_000, active: polls++ === 0, livenessKnown: true },
			],
			tail: async () => "build finished",
			sendWake: wake.resolve,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
			pollMs: 50,
			quietMs: 100,
			capMs: 10_000,
		});

		const content = await wake.promise;
		handle.stop();

		expect(content).toContain("no writer observed on task-4");
		expect(content).toContain("build finished");
		expect(polls).toBe(3);
	});
});

describe("dialog lock", () => {
	test("runs dialogs one at a time, even after one fails", async () => {
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const first = withDialogLock(async () => {
			order.push("first open");
			await gate.promise;
			order.push("first close");
			throw new Error("dismissed");
		});
		const second = withDialogLock(async () => {
			order.push("second open");
			return "answered";
		});

		gate.resolve();

		await expect(first).rejects.toThrow("dismissed");
		expect(await second).toBe("answered");
		expect(order).toEqual(["first open", "first close", "second open"]);
	});
});
