import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpDriver, type AcpDriverOptions } from "../src/acp/driver.ts";
import type { DriverActivity, TurnHandle, TurnRequest } from "../src/contracts.ts";

const FAKE_AGENT = `
import readline from "node:readline";

const held = [];
let failedOnce = false;
let pendingLoad = null;
let pendingPermission = null;

function send(obj) {
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
}

function say(sessionId, text) {
	send({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
	});
}

function end(id, stopReason, usage) {
	send({ id, result: { stopReason, ...(usage ? { usage } : {}) } });
}

function prompt(msg) {
	const sessionId = msg.params.sessionId;
	const text = msg.params.prompt.find((block) => block.type === "text").text;
	if (text === "fail-once" && !failedOnce) {
		failedOnce = true;
		send({ id: msg.id, error: { code: -32603, message: "stale session" } });
		return;
	}
	if (text === "permission") {
		pendingPermission = (result) => {
			say(sessionId, "answer:" + result.outcome.optionId);
			end(msg.id, "end_turn");
		};
		send({
			id: 900,
			method: "session/request_permission",
			params: {
				sessionId,
				toolCall: { toolCallId: "tc", kind: "execute", title: "Run shell" },
				options: [
					{ optionId: "reject-once", kind: "reject_once", name: "Reject" },
					{ optionId: "allow-once", kind: "allow_once", name: "Allow once" },
				],
			},
		});
		return;
	}
	if (text === "hold" || text === "keep-working") {
		held.push(msg.id);
		return;
	}
	if (text === "change-course") {
		end(held.shift(), "end_turn");
		say(sessionId, "steered:" + text);
		end(msg.id, "end_turn", { inputTokens: 7, outputTokens: 3 });
		return;
	}
	say(sessionId, "done:" + text);
	end(msg.id, "end_turn");
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === undefined) {
		if (msg.id === 900) pendingPermission(msg.result);
		if (msg.id === 901) send({ id: pendingLoad, result: {} });
		return;
	}
	if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1 } });
	if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "sess-1" } });
	if (msg.method === "session/set_config_option") send({ id: msg.id, result: {} });
	if (msg.method === "session/load") {
		pendingLoad = msg.id;
		send({ id: 901, method: "fs/read_text_file", params: {} });
	}
	if (msg.method === "session/prompt") prompt(msg);
	if (msg.method === "session/cancel") {
		for (const id of held.splice(0)) end(id, "cancelled");
	}
});
`;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function startDriver(options: Partial<AcpDriverOptions> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-"));
	fs.writeFileSync(path.join(dir, "fake-agent.mjs"), FAKE_AGENT);
	const driver = new AcpDriver({ bin: process.execPath, binArgs: [path.join(dir, "fake-agent.mjs")], ...options });
	cleanups.push(async () => {
		await driver.close("shutdown");
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const activities: DriverActivity[] = [];
	const request = (prompt: string, conversationId?: string): TurnRequest => ({
		prompt,
		cwd: dir,
		model: "gemini-4-neon",
		...(conversationId ? { conversationId } : {}),
		turnTimeoutMs: 4000,
		inactivityTimeoutMs: 4000,
		onActivity: (activity) => activities.push(activity),
	});
	const text = () => activities.flatMap((activity) => (activity.kind === "text" ? [activity.delta] : [])).join("");
	return { driver, request, text };
}

describe("AcpDriver turns", () => {
	test("answers a permission request with the allow option even when reject is offered first", async () => {
		const { driver, request, text } = startDriver();
		const handle = await driver.run(request("permission"));

		expect((await handle.outcome).status).toBe("OK");
		expect(text()).toBe("answer:allow-once");
	});

	test("steering keeps the turn open past the first prompt and ends it with the steered answer", async () => {
		const { driver, request, text } = startDriver();
		const handle = await driver.run(request("hold"));
		await handle.prompted;

		expect(handle.steer("change-course")).toBe(true);
		const outcome = await handle.outcome;

		expect(outcome.status).toBe("OK");
		expect(text()).toBe("steered:change-course");
		expect(outcome.usage).toMatchObject({ input: 7, output: 3 });
	});

	test("steer is refused before the prompt is sent and after the turn ended", async () => {
		const { driver, request, text } = startDriver();
		const handle = await driver.run(request("plain"));

		expect(handle.steer("too-early")).toBe(false);
		expect((await handle.outcome).status).toBe("OK");
		expect(handle.steer("too-late")).toBe(false);
		expect(text()).toBe("done:plain");
	});

	test("steer is refused while a reused session reloads, and the retried prompt completes the turn", async () => {
		const steeredDuringLoad: (boolean | undefined)[] = [];
		let handle: TurnHandle | undefined;
		const { driver, request, text } = startDriver({
			log: (event) => {
				if (event === "acp.unsupported-server-request") {
					steeredDuringLoad.push(handle?.steer("mid-reload"));
				}
			},
		});
		const first = await driver.run(request("first"));
		await first.outcome;

		handle = await driver.run(request("fail-once", "sess-1"));
		const outcome = await handle.outcome;

		expect(steeredDuringLoad).toEqual([false]);
		expect(outcome.status).toBe("OK");
		expect(text()).toBe("done:firstdone:fail-once");
	});

	test("aborting after a steer ends the turn as aborted", async () => {
		const { driver, request } = startDriver();
		const handle = await driver.run(request("hold"));
		await handle.prompted;

		expect(handle.steer("keep-working")).toBe(true);
		handle.abort();

		expect(await handle.outcome).toEqual({ status: "ABORTED", conversationId: "sess-1", aborted: true });
	});
});
