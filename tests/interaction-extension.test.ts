import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Context, Model, Tool } from "@oh-my-pi/pi-ai";
import { type ExtensionAPI, type ExtensionContext, type ProviderConfig, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createAntigravityBridgeExtension } from "../index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { resetRealmForTests } from "../src/bridge/realm.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS } from "../src/provider/models.ts";

const tempDirs: string[] = [];
const shutdowns: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const shutdown of shutdowns.splice(0)) await shutdown();
	await resetRealmForTests();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ACP_CHILD = `
import fs from "node:fs";
import path from "node:path";

const record = (entry) => fs.appendFileSync(path.join(import.meta.dir, "record.ndjson"), JSON.stringify(entry) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let omp;
let prompts = 0;

async function answer({ id, method, params }) {
	if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
	if (method === "session/new") {
		omp = params.mcpServers.find((server) => server.name === "omp");
		record({ kind: "server", url: omp.url });
		return send({ id, result: { sessionId: "acp-session-1" } });
	}
	if (method !== "session/prompt") return send({ id, result: {} });
	prompts += 1;
	const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\\n");
	record({ kind: "prompt", sessionId: params.sessionId, text });
	let reply = "acknowledged";
	if (prompts === 1) {
		const response = await fetch(omp.url, {
			method: "POST",
			headers: {
				...Object.fromEntries(omp.headers.map((header) => [header.name, header.value])),
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "SubmitResult", arguments: { result: { data: "forty-two" } } },
			}),
		});
		await response.text();
		reply = "submitted";
	}
	send({
		method: "session/update",
		params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
	});
	send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of console) {
	const message = JSON.parse(line);
	if (message.method && message.id !== undefined) await answer(message);
}
`;

type AcpRecord =
	{ readonly kind: "server"; readonly url: string } | { readonly kind: "prompt"; readonly sessionId: string; readonly text: string };

const model: Model<typeof ANTIGRAVITY_API> = {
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

const yieldTool: Tool = {
	name: "yield",
	description: "Hand in the result.",
	parameters: {
		type: "object",
		properties: { result: { type: "object", properties: { data: { type: "string" } } } },
		required: ["result"],
	},
};

describe("antigravity bridge interaction server through the extension", () => {
	test("delivers a subagent's SubmitResult as a yield call, replies into the same ACP session, and closes on shutdown", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-interaction-ext-"));
		tempDirs.push(dir);
		const binary = path.join(dir, "agent.mjs");
		fs.writeFileSync(binary, `#!${process.execPath}\n${ACP_CHILD}`, { mode: 0o755 });

		const providers = new Map<string, ProviderConfig>();
		const { promise: baseApiPromise, resolve: captureBaseApi } = Promise.withResolvers<ExtensionAPI>();
		const loaded = await loadExtensionFromFactory(captureBaseApi, dir, new EventBus(), new ExtensionRuntime(), "interaction-harness");
		const baseApi = await baseApiPromise;
		await createAntigravityBridgeExtension({
			agentDir: path.join(dir, "agent"),
			models: FALLBACK_MODELS,
			skipSetupCheck: true,
			initialSettings: { binary },
		})(
			stubExtensionApi({
				logger: { ...logger, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				pi: { ...baseApi.pi, settings: Settings.isolated() },
				on: baseApi.on,
				registerProvider: (name, config) => {
					providers.set(name, config);
				},
				registerCommand: () => {},
				registerTool: baseApi.registerTool,
				registerMessageRenderer: baseApi.registerMessageRenderer,
				sendMessage: () => {},
				appendEntry: () => {},
				getActiveTools: () => [],
				getAllTools: () => [],
				getCommands: () => [],
			}),
		);

		const sessionManager = SessionManager.inMemory(dir);
		const ctx: ExtensionContext = stubExtensionContext({
			hasUI: false,
			cwd: dir,
			model: undefined,
			sessionManager,
			agent: { kind: "sub", id: "Worker", name: "subagent", depth: 1 },
		});
		const shutdown = async (): Promise<void> => {
			for (const handler of loaded.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" }, ctx);
		};
		shutdowns.push(shutdown);
		for (const handler of loaded.handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);

		const streamSimple = providers.get("antigravity")?.streamSimple;
		if (!streamSimple) throw new Error("the antigravity provider was not registered");
		const run = async (context: Context): Promise<AssistantMessage> =>
			await streamSimple(model, context, { sessionId: sessionManager.getSessionId(), cwd: dir }).result();

		const request: Context = {
			systemPrompt: ["You are a subagent."],
			tools: [yieldTool],
			messages: [{ role: "user", content: "Work out the answer.", timestamp: Date.now() }],
		};
		const first = await run(request);
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("the stream carried no tool call");
		expect(call.name).toBe("yield");
		expect(call.arguments).toEqual({ result: { data: "forty-two" } });

		const second = await run({
			...request,
			messages: [
				...request.messages,
				first,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "Result accepted by the parent." }],
					isError: false,
					timestamp: Date.now(),
				},
			],
		});
		expect(second.stopReason).toBe("stop");
		expect(second.content).toMatchObject([{ type: "text", text: "acknowledged" }]);

		const records: AcpRecord[] = fs
			.readFileSync(path.join(dir, "record.ndjson"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const servers = records.filter((entry) => entry.kind === "server");
		const prompts = records.filter((entry) => entry.kind === "prompt");
		expect(servers).toHaveLength(1);
		expect(prompts.map((entry) => entry.sessionId)).toEqual(["acp-session-1", "acp-session-1"]);
		expect(prompts[1]?.text).toContain("The result you submitted with yield was recorded:\nResult accepted by the parent.");

		const url = servers[0]?.url ?? "";
		expect((await fetch(url)).status).toBe(405);
		await shutdown();
		await expect(fetch(url)).rejects.toThrow("ECONNREFUSED");
	});
});
