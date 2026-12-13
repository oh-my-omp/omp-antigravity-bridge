import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAuthError, AcpConnection } from "../src/acp/connection.ts";
import { AcpDriver } from "../src/acp/driver.ts";
import {
	formatNativeDiff,
	frameCarriesUsage,
	mapSessionUpdate,
	mapStopReason,
	parseAcpTurnUsage,
	type TrackedToolCall,
} from "../src/acp/events.ts";
import { canonicalizeStagedHomePath, removeStagedAgyHome, stageAgyHome, sweepStagedAgyHomes } from "../src/acp/home.ts";
import {
	isKnownNoiseLine,
	JsonRpcResponseError,
	JsonRpcSession,
	JsonRpcTimeoutError,
	MAX_FRAME_BYTES,
	stripGluedNoise,
} from "../src/acp/jsonrpc.ts";
import { COMPACT_RETURN_SENTENCE, createLeanAgentSpec, LEAN_AGENT_NAME, leanAgentBody } from "../src/acp/lean-agent.ts";
import type { DriverActivity, TurnRequest } from "../src/contracts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

function writeFakeAcpServer(dir: string): string {
	const scriptPath = path.join(dir, "fake-acp.mjs");
	const source = `
import readline from "node:readline";

const mode = process.env.FAKE_ACP_MODE || "normal";
const argv = process.argv.slice(2);
let nextSession = 1;
let promptCount = 0;
const sessions = new Map();
const seenMethods = [];
const seenSessionParams = [];
const seenConfigCalls = [];
let pendingPrompt = null;

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method && msg.id !== undefined) {
		handleRequest(msg);
	} else if (msg.method) {
		handleNotification(msg);
	} else if (msg.id !== undefined) {
		handleResponse(msg);
	}
});

let permissionResolver = null;
function handleResponse(msg) {
	if (permissionResolver) {
		const r = permissionResolver;
		permissionResolver = null;
		r(msg.result);
	}
}

function handleNotification(msg) {
	if (msg.method === "session/cancel") {
		if (mode === "ignore-cancel") return;
		if (pendingPrompt) {
			const p = pendingPrompt;
			pendingPrompt = null;
			clearTimeout(p.timer);
			send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } });
		}
	}
}

function handleRequest(msg) {
	seenMethods.push(msg.method);
	if (msg.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-agy", version: "1.5.26", title: "Fake Agy" },
			},
		});
		return;
	}
	if (msg.method === "session/new") {
		if (mode === "auth-error") {
			send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "sign-in required" } });
			return;
		}
		const sessionId = "sess-" + String(nextSession++);
		sessions.set(sessionId, true);
		seenSessionParams.push({ method: "session/new", params: msg.params, argv });
		send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [] } });
		return;
	}
	if (msg.method === "session/load") {
		const sid = msg.params?.sessionId;
		seenSessionParams.push({ method: "session/load", params: msg.params });
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed user" } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed assistant" } },
			},
		});
		sessions.set(sid, true);
		send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
		return;
	}
	if (msg.method === "session/set_config_option") {
		seenConfigCalls.push({ configId: msg.params?.configId, value: msg.params?.value });
		send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: seenConfigCalls } });
		return;
	}
	if (msg.method === "session/prompt") {
		promptCount += 1;
		const sid = msg.params?.sessionId;
		if (mode === "crash-first" && promptCount === 1) {
			process.stderr.write("fatal crash\\n");
			process.exit(42);
			return;
		}
		if (mode === "permission") {
			const permId = 900 + promptCount;
			send({
				jsonrpc: "2.0",
				id: permId,
				method: "session/request_permission",
				params: {
					sessionId: sid,
					toolCall: { toolCallId: "tc-perm", kind: "execute", title: "Run shell" },
					options: [
						{ optionId: "allow-once", kind: "allow_once", name: "Allow once" },
						{ optionId: "allow-always", kind: "allow_always", name: "Allow always" },
						{ optionId: "reject-once", kind: "reject_once", name: "Reject" },
					],
				},
			});
			permissionResolver = (res) => {
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: sid,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: "perm:" + JSON.stringify(res?.outcome ?? null) },
						},
					},
				});
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			};
			return;
		}
		if (mode === "slow" || mode === "ignore-cancel") {
			const delayMs = Number(process.env.FAKE_ACP_DELAY_MS || "200");
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-start:" } },
				},
			});
			const timer = setTimeout(() => {
				pendingPrompt = null;
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: sid,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-done" } },
					},
				});
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			}, delayMs);
			pendingPrompt = { id: msg.id, timer };
			return;
		}
		if (mode === "tool-stall") {
			const delayMs = Number(process.env.FAKE_ACP_DELAY_MS || "120");
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-slow",
						name: "run_command",
						rawInput: { command: "sleep 1" },
					},
				},
			});
			const timer = setTimeout(() => {
				pendingPrompt = null;
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: sid,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-slow",
							status: "completed",
							rawOutput: "finished",
						},
					},
				});
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			}, delayMs);
			pendingPrompt = { id: msg.id, timer };
			return;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: JSON.stringify({
							promptCount,
							blocks: msg.params?.prompt,
							config: seenConfigCalls,
							sessionParams: seenSessionParams,
						}),
					},
				},
			},
		});
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 30, cachedWriteTokens: 10 },
			},
		});
		return;
	}
	send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
}
`;
	fs.writeFileSync(scriptPath, source, "utf8");
	return scriptPath;
}

describe("src/acp/jsonrpc.ts", () => {
	test("handles chunk-split framing, correlation, typed errors, and timeouts", async () => {
		const sent: string[] = [];
		const notifications: Array<{ method: string; params: unknown }> = [];
		const rpc = new JsonRpcSession({
			send: (frame) => sent.push(frame),
			onNotification: (method, params) => notifications.push({ method, params }),
			onRequest: async (method, params) => {
				if (method === "fail_me") throw new Error("boom");
				return { echoed: params };
			},
		});

		const p1 = rpc.request("initialize", { protocolVersion: 1 });
		const p2 = rpc.request("bad_method", {});
		const p3 = rpc.request("will_timeout", {}, 25);

		const res1 = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
		rpc.feed(res1.slice(0, 12));
		rpc.feed(`${res1.slice(12)}\n`);
		expect(await p1).toEqual({ ok: true });

		rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "invalid params", data: { loc: ["a"] } } })}\n`);
		let caught: unknown;
		try {
			await p2;
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(JsonRpcResponseError);
		expect((caught as JsonRpcResponseError).code).toBe(-32602);
		expect((caught as JsonRpcResponseError).data).toEqual({ loc: ["a"] });

		let timeoutErr: unknown;
		try {
			await p3;
		} catch (err) {
			timeoutErr = err;
		}
		expect(timeoutErr).toBeInstanceOf(JsonRpcTimeoutError);
		expect((timeoutErr as JsonRpcTimeoutError).method).toBe("will_timeout");

		rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { x: 1 } })}\n`);
		expect(notifications).toEqual([{ method: "session/update", params: { x: 1 } }]);

		rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "echo", params: { hi: true } })}\n`);
		rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 100, method: "fail_me", params: {} })}\n`);
		await new Promise((r) => setTimeout(r, 10));
		expect(sent.some((f) => f.includes('"id":99') && f.includes('"echoed":{"hi":true}'))).toBe(true);
		expect(sent.some((f) => f.includes('"id":100') && f.includes('"code":-32000') && f.includes("boom"))).toBe(true);
	});

	test("filters known noise lines, repairs glued noise, and counts malformed lines", () => {
		const notifications: Array<{ method: string; params: unknown }> = [];
		const parseErrors: string[] = [];
		const rpc = new JsonRpcSession({
			send: () => undefined,
			onNotification: (method, params) => notifications.push({ method, params }),
			onParseError: (line) => parseErrors.push(line),
		});

		expect(isKnownNoiseLine("Opening in existing browser session.")).toBe(true);
		expect(stripGluedNoise('Opening in existing browser session.{"jsonrpc":"2.0","method":"ok"}')).toBe('{"jsonrpc":"2.0","method":"ok"}');

		rpc.feed("Opening in existing browser session.\n");
		rpc.feed('Opening in existing browser session.{"jsonrpc":"2.0","method":"repaired","params":{"ok":1}}\n');
		rpc.feed("not-json-at-all\n");
		rpc.feed('{"jsonrpc":"2.0","method":"after_bad","params":{}}\n');

		expect(rpc.parseErrors).toBe(1);
		expect(parseErrors).toEqual(["not-json-at-all"]);
		expect(notifications).toEqual([
			{ method: "repaired", params: { ok: 1 } },
			{ method: "after_bad", params: {} },
		]);
	});

	test("enforces frame ceiling and aborts pending requests on overflow", async () => {
		expect(MAX_FRAME_BYTES).toBe(32 * 1024 * 1024);
		let overflowDetail = "";
		const rpc = new JsonRpcSession({
			send: () => undefined,
			maxFrameBytes: 64,
			onOverflow: (detail) => {
				overflowDetail = detail;
			},
		});

		const pending = rpc.request("session/prompt", {});
		rpc.feed("x".repeat(65));

		expect(overflowDetail).toContain("cap 64");
		expect(rpc.pendingCount).toBe(0);
		await expect(pending).rejects.toThrow("stdout frame overflow");
	});
});

describe("src/acp/home.ts", () => {
	test("stages isolated home, strips pi-bridge and disabled servers, symlinks app data, and stages lean agent", () => {
		const root = makeTempDir("acp-home-test-");
		const geminiHome = path.join(root, "gemini");
		const stagingParent = path.join(root, "staging");
		fs.mkdirSync(path.join(geminiHome, "config", "skills"), { recursive: true });
		fs.mkdirSync(path.join(geminiHome, "config", "agents", "user-agent"), { recursive: true });
		fs.mkdirSync(path.join(geminiHome, "antigravity-cli", "brain"), { recursive: true });
		fs.writeFileSync(path.join(geminiHome, "GEMINI.md"), "# User Instructions\n", "utf8");
		fs.writeFileSync(path.join(geminiHome, "config", "settings.json"), '{"theme":"dark"}', "utf8");
		fs.writeFileSync(
			path.join(geminiHome, "config", "mcp_config.json"),
			`\uFEFF${JSON.stringify({
				mcpServers: {
					"pi-bridge": { url: "http://127.0.0.1:1" },
					"pi-bridge-9999": { url: "http://127.0.0.1:2" },
					disabledServer: { url: "http://127.0.0.1:3", disabled: true },
					keepMe: { url: "http://127.0.0.1:4" },
				},
			})}`,
			"utf8",
		);

		const staged = stageAgyHome({
			geminiHome,
			parentDir: stagingParent,
			leanAgent: { name: "pi-bridge-lean", body: "Use pi-bridge only." },
		});

		const stagedMcp = JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(Object.keys(stagedMcp.mcpServers)).toEqual(["keepMe"]);
		expect(fs.lstatSync(path.join(staged, "antigravity-cli")).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(path.join(staged, "config", "skills")).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(path.join(staged, "GEMINI.md"), "utf8")).toBe("# User Instructions\n");
		expect(fs.readFileSync(path.join(staged, "config", "settings.json"), "utf8")).toBe('{"theme":"dark"}');

		const leanAgentMdPath = path.join(staged, "config", "agents", "pi-bridge-lean", "agent.md");
		expect(fs.existsSync(leanAgentMdPath)).toBe(true);
		expect(fs.readFileSync(leanAgentMdPath, "utf8")).toContain("excludeDefaultComponents: true");
		expect(fs.existsSync(path.join(geminiHome, "config", "agents", "pi-bridge-lean"))).toBe(false);
		expect(fs.lstatSync(path.join(staged, "config", "agents", "user-agent")).isSymbolicLink()).toBe(true);

		removeStagedAgyHome(staged);
		expect(fs.existsSync(staged)).toBe(false);
	});

	test("sweeps only dead pid homes and canonicalizes dead staged paths safely", () => {
		const root = makeTempDir("acp-sweep-test-");
		const geminiHome = path.join(root, "gemini");
		const stagingDir = path.join(root, "staging");
		fs.mkdirSync(path.join(geminiHome, "antigravity-cli", "brain"), { recursive: true });
		fs.mkdirSync(path.join(geminiHome, "config", "skills"), { recursive: true });
		fs.mkdirSync(path.join(stagingDir, "acp-home-111-dead"), { recursive: true });
		fs.mkdirSync(path.join(stagingDir, "agy-home-222-alive"), { recursive: true });
		fs.mkdirSync(path.join(stagingDir, `acp-home-${process.pid}-mine`), { recursive: true });
		fs.mkdirSync(path.join(stagingDir, "unrelated-dir"), { recursive: true });

		const swept = sweepStagedAgyHomes(stagingDir, (pid) => pid === 222);
		expect(swept).toBe(1);
		expect(fs.existsSync(path.join(stagingDir, "acp-home-111-dead"))).toBe(false);
		expect(fs.existsSync(path.join(stagingDir, "agy-home-222-alive"))).toBe(true);
		expect(fs.existsSync(path.join(stagingDir, `acp-home-${process.pid}-mine`))).toBe(true);
		expect(fs.existsSync(path.join(stagingDir, "unrelated-dir"))).toBe(true);

		const activeHomes = new Set<string>([path.join(stagingDir, "agy-home-222-alive")]);
		const deadBrainFile = path.join(stagingDir, "acp-home-111-dead", "antigravity-cli", "brain", "plan.md");
		const aliveBrainFile = path.join(stagingDir, "agy-home-222-alive", "antigravity-cli", "brain", "plan.md");
		const traversalPath = path.join(stagingDir, "acp-home-111-dead", "antigravity-cli", "..", "config", "mcp_config.json");
		const privateConfig = path.join(stagingDir, "acp-home-111-dead", "config", "mcp_config.json");

		expect(canonicalizeStagedHomePath(deadBrainFile, activeHomes, { geminiHome, stagingDir })).toBe(
			path.join(geminiHome, "antigravity-cli", "brain", "plan.md"),
		);
		expect(canonicalizeStagedHomePath(aliveBrainFile, activeHomes, { geminiHome, stagingDir })).toBe(aliveBrainFile);
		expect(canonicalizeStagedHomePath(traversalPath, activeHomes, { geminiHome, stagingDir })).toBe(traversalPath);
		expect(canonicalizeStagedHomePath(privateConfig, activeHomes, { geminiHome, stagingDir })).toBe(privateConfig);

		const toolArgs = {
			file_path: deadBrainFile,
			content: `do not touch ${deadBrainFile}`,
			command: `cat ${deadBrainFile}`,
		};
		const rewritten = canonicalizeStagedHomePath(toolArgs, activeHomes, { geminiHome, stagingDir });
		expect(rewritten.file_path).toBe(path.join(geminiHome, "antigravity-cli", "brain", "plan.md"));
		expect(rewritten.command).toBe(`cat ${path.join(geminiHome, "antigravity-cli", "brain", "plan.md")}`);
		expect(rewritten.content).toBe(toolArgs.content);
	});
});

describe("src/acp/events.ts", () => {
	test("maps chunks, tool calls with native diffs, lean MCP unwrapping, and exact usage", () => {
		const tracker = new Map<string, TrackedToolCall>();

		expect(mapSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual([
			{ kind: "text", delta: "hi" },
		]);
		expect(mapSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } })).toEqual([
			{ kind: "thinking", delta: "hmm" },
		]);
		expect(mapSessionUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replay" } })).toEqual([]);

		const diffText = formatNativeDiff({ path: "src/a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" });
		expect(diffText).toContain("--- src/a.ts");
		expect(diffText).toContain("-const a = 1;");
		expect(diffText).toContain("+const a = 2;");

		const started = mapSessionUpdate(
			{
				sessionUpdate: "tool_call",
				toolCallId: "tc-1",
				title: "Running edit_file",
				kind: "edit",
				rawInput: { file_path: "src/a.ts" },
				content: [{ type: "diff", path: "src/a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" }],
			},
			tracker,
		);
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({
			kind: "tool_call",
			callId: "tc-1",
			name: "edit_file",
			status: "started",
			path: "src/a.ts",
		});
		if (started[0]?.kind === "tool_call") {
			expect(started[0].diff).toContain("+const a = 2;");
		}

		const completed = mapSessionUpdate(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-1",
				status: "completed",
				content: [{ type: "content", content: { type: "text", text: "Edited src/a.ts" } }],
			},
			tracker,
		);
		expect(completed).toHaveLength(1);
		expect(completed[0]).toMatchObject({
			kind: "tool_call",
			callId: "tc-1",
			name: "edit_file",
			status: "completed",
			path: "src/a.ts",
			output: "Edited src/a.ts",
		});
		if (completed[0]?.kind === "tool_call") {
			expect(completed[0].diff).toContain("-const a = 1;");
		}

		const leanStart = mapSessionUpdate(
			{
				sessionUpdate: "tool_call",
				toolCallId: "tc-lean",
				name: "call_mcp_tool",
				rawInput: { ServerName: "pi-bridge", ToolName: "bash", Arguments: { command: "echo hi" } },
			},
			tracker,
		);
		expect(leanStart[0]).toMatchObject({
			kind: "tool_call",
			callId: "tc-lean",
			name: "bash",
			mcpServer: "pi-bridge",
			command: "echo hi",
			status: "started",
		});

		expect(
			mapSessionUpdate({
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-echo",
				status: "failed",
				rawOutput: "Tool was approved but never executed",
			}),
		).toEqual([]);

		expect(parseAcpTurnUsage({ inputTokens: 100, outputTokens: 25, cachedReadTokens: 10, cachedWriteTokens: 5 })).toEqual({
			input: 100,
			output: 25,
			cacheRead: 10,
			cacheWrite: 5,
		});
		expect(frameCarriesUsage({ update: { usage: { inputTokens: 5 } } })).toBe(true);
		expect(frameCarriesUsage({ update: { rawInput: { token: "secret-string" } } })).toBe(false);
		expect(mapStopReason("cancelled")).toEqual({ status: "ABORTED", aborted: true });
		expect(mapStopReason("refusal").status).toBe("ERROR");
	});

	test("a bridge_poll_result call carries the bridge callId it polls, from start through completion", () => {
		const tracker = new Map<string, TrackedToolCall>();
		const started = mapSessionUpdate(
			{
				sessionUpdate: "tool_call",
				toolCallId: "agy-call-7",
				name: "mcp_pi-bridge_bridge_poll_result",
				title: "Running mcp_pi-bridge_bridge_poll_result",
				kind: "other",
				rawInput: { callId: "bridge-call-uuid" },
			},
			tracker,
		);
		const completed = mapSessionUpdate(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "agy-call-7",
				status: "completed",
				content: [{ type: "content", content: { type: "text", text: "build finished" } }],
			},
			tracker,
		);
		for (const activities of [started, completed]) {
			expect(activities[0]).toMatchObject({
				kind: "tool_call",
				callId: "agy-call-7",
				name: "bridge_poll_result",
				mcpServer: "pi-bridge",
				callIdArgument: "bridge-call-uuid",
			});
		}
	});
});

describe("src/acp/connection.ts and src/acp/driver.ts", () => {
	test("runs full turn lifecycle with eagerMcpServers, reuse, load replay suppression, and lean mode", async () => {
		const dir = makeTempDir("acp-driver-life-");
		const server = writeFakeAcpServer(dir);
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			mcpServers: () => [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1234/mcp", headers: [] }],
		});

		const activities1: DriverActivity[] = [];
		const req1: TurnRequest = {
			prompt: "hello",
			cwd: dir,
			model: "gemini-4-neon",
			thinking: "high",
			images: [{ data: "QUJD", mimeType: "image/png" }],
			resources: [{ uri: "urn:test:ctx", text: "context body" }],
			turnTimeoutMs: 5000,
			inactivityTimeoutMs: 5000,
			onActivity: (a) => activities1.push(a),
		};
		const handle1 = await driver.run(req1);
		const outcome1 = await handle1.outcome;
		expect(outcome1.status).toBe("OK");
		expect(outcome1.conversationId).toBe("sess-1");
		expect(outcome1.usage).toEqual({ input: 120, output: 45, cacheRead: 30, cacheWrite: 10 });

		const textEvent = activities1.find((a) => a.kind === "text");
		expect(textEvent?.kind).toBe("text");
		const payload = JSON.parse(textEvent?.kind === "text" ? textEvent.delta : "{}") as {
			blocks: Array<Record<string, unknown>>;
			config: Array<{ configId: string; value: string }>;
			sessionParams: Array<{ method: string; params: Record<string, unknown> }>;
		};
		expect(payload.blocks).toHaveLength(3);
		expect(payload.config).toEqual([
			{ configId: "model", value: "gemini-4-neon" },
			{ configId: "thought_level", value: "high" },
		]);
		expect(payload.sessionParams[0]?.params._meta).toEqual({ antigravity: { eagerMcpServers: ["pi-bridge"] } });

		const activities2: DriverActivity[] = [];
		const handle2 = await driver.run({
			...req1,
			conversationId: "sess-1",
			onActivity: (a) => activities2.push(a),
		});
		const outcome2 = await handle2.outcome;
		expect(outcome2.status).toBe("OK");
		expect(driver.snapshot().stats.reused).toBe(1);
		expect(driver.snapshot().agentInfo?.version).toBe("1.5.26");

		const activities3: DriverActivity[] = [];
		const handle3 = await driver.run({
			...req1,
			conversationId: "sess-external",
			onActivity: (a) => activities3.push(a),
		});
		const outcome3 = await handle3.outcome;
		expect(outcome3.status).toBe("OK");
		const combinedText3 = activities3
			.filter((a) => a.kind === "text")
			.map((a) => a.delta)
			.join("");
		expect(combinedText3).not.toContain("replayed assistant");
		expect(combinedText3).not.toContain("replayed user");

		await driver.close("shutdown");
		expect(driver.state).toBe("closed");

		const geminiHome = path.join(dir, "gemini");
		fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
		const leanDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			isolateHome: { geminiHome, parentDir: path.join(dir, "staging") },
			leanAgent: () => ({ name: "pi-bridge-lean", body: "lean body" }),
			mcpServers: () => [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1234/mcp", headers: [] }],
		});
		const leanActivities: DriverActivity[] = [];
		const leanHandle = await leanDriver.run({
			...req1,
			conversationId: undefined,
			onActivity: (a) => leanActivities.push(a),
		});
		const leanOutcome = await leanHandle.outcome;
		expect(leanOutcome.status).toBe("OK");
		const leanText = leanActivities.find((a) => a.kind === "text");
		const leanPayload = JSON.parse(leanText?.kind === "text" ? leanText.delta : "{}") as {
			sessionParams: Array<{ params: Record<string, unknown>; argv?: string[] }>;
		};
		expect(leanPayload.sessionParams[0]?.params._meta).toBeUndefined();
		expect(leanPayload.sessionParams[0]?.argv).toContain("--agent");
		expect(leanPayload.sessionParams[0]?.argv).toContain("pi-bridge-lean");
		await leanDriver.close("shutdown");
	});

	test("activeHandle is the handle run() resolved for as long as the turn runs", async () => {
		const dir = makeTempDir("acp-handle-");
		const server = writeFakeAcpServer(dir);
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "slow", FAKE_ACP_DELAY_MS: "300" },
		});
		const handle = await driver.run({
			prompt: "hold",
			cwd: dir,
			model: "gemini-4-neon",
			turnTimeoutMs: 5000,
			inactivityTimeoutMs: 5000,
			onActivity: () => {},
		});
		expect(driver.activeHandle).toBe(handle);
		expect(driver.activeHandle).toBe(driver.activeHandle);
		expect((await handle.outcome).status).toBe("OK");
		expect(driver.activeHandle).toBeNull();
		await driver.close("shutdown");
	});

	test("handles session/request_permission fail-closed, auto, and parked human handler with always-memory", async () => {
		const dir = makeTempDir("acp-perm-");
		const server = writeFakeAcpServer(dir);

		const denyDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "permission" },
		});
		const denyActs: DriverActivity[] = [];
		const denyOut = await (
			await denyDriver.run({
				prompt: "go",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 5000,
				onActivity: (a) => denyActs.push(a),
			})
		).outcome;
		expect(denyOut.status).toBe("OK");
		expect(denyActs.find((a) => a.kind === "text")).toEqual({
			kind: "text",
			delta: 'perm:{"outcome":"selected","optionId":"reject-once"}',
		});
		await denyDriver.close("shutdown");

		let handlerCalls = 0;
		const humanDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "permission" },
			onPermissionRequest: async () => {
				handlerCalls += 1;
				return "allow-always";
			},
		});
		const humanActs1: DriverActivity[] = [];
		await (
			await humanDriver.run({
				prompt: "go 1",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 5000,
				onActivity: (a) => humanActs1.push(a),
			})
		).outcome;
		const humanActs2: DriverActivity[] = [];
		await (
			await humanDriver.run({
				prompt: "go 2",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 5000,
				onActivity: (a) => humanActs2.push(a),
			})
		).outcome;
		expect(handlerCalls).toBe(1);
		expect(humanActs2.find((a) => a.kind === "text")).toEqual({
			kind: "text",
			delta: 'perm:{"outcome":"selected","optionId":"allow-always"}',
		});
		await humanDriver.close("shutdown");
	});

	test("pauses and resumes overall and inactivity timeouts, defers stall on native tools, and supports cancel + teardown + reconnect", async () => {
		const dir = makeTempDir("acp-timers-");
		const server = writeFakeAcpServer(dir);

		const pauseDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "slow", FAKE_ACP_DELAY_MS: "160" },
		});
		let promptStartedResolve!: () => void;
		const promptStarted = new Promise<void>((r) => {
			promptStartedResolve = r;
		});
		const handle = await pauseDriver.run({
			prompt: "slow",
			cwd: dir,
			model: "gemini-4-neon",
			turnTimeoutMs: 110,
			inactivityTimeoutMs: 70,
			onActivity: (a) => {
				if (a.kind === "text" && a.delta === "slow-start:") promptStartedResolve();
			},
		});
		await promptStarted;
		handle.pauseTimeouts();
		await new Promise((r) => setTimeout(r, 120));
		handle.resumeTimeouts();
		const pausedOutcome = await handle.outcome;
		expect(pausedOutcome.status).toBe("OK");
		await pauseDriver.close("shutdown");

		const stallDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "tool-stall", FAKE_ACP_DELAY_MS: "120" },
			pendingToolStallCapMs: 500,
		});
		const stallOutcome = await (
			await stallDriver.run({
				prompt: "tool",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 40,
				onActivity: () => undefined,
			})
		).outcome;
		expect(stallOutcome.status).toBe("OK");
		await stallDriver.close("shutdown");

		const abortDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "slow", FAKE_ACP_DELAY_MS: "2000" },
		});
		const abortHandle = await abortDriver.run({
			prompt: "cancel me",
			cwd: dir,
			model: "gemini-4-neon",
			turnTimeoutMs: 5000,
			inactivityTimeoutMs: 5000,
			onActivity: () => undefined,
		});
		await new Promise((r) => setTimeout(r, 40));
		abortHandle.abort("user-cancel");
		const abortedOutcome = await abortHandle.outcome;
		expect(abortedOutcome.status).toBe("ABORTED");
		expect(abortedOutcome.aborted).toBe(true);
		await abortDriver.close("shutdown");

		const fallbackDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "ignore-cancel", FAKE_ACP_DELAY_MS: "2000" },
			cancelGraceMs: 40,
		});
		const fallbackHandle = await fallbackDriver.run({
			prompt: "stubborn",
			cwd: dir,
			model: "gemini-4-neon",
			turnTimeoutMs: 5000,
			inactivityTimeoutMs: 5000,
			onActivity: () => undefined,
		});
		await new Promise((r) => setTimeout(r, 40));
		fallbackHandle.abort("force");
		const fallbackOutcome = await fallbackHandle.outcome;
		expect(fallbackOutcome.status).toBe("ABORTED");
		await fallbackDriver.close("shutdown");

		const crashDriver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { FAKE_ACP_MODE: "crash-first" },
		});
		const crash1 = await (
			await crashDriver.run({
				prompt: "boom",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 5000,
				onActivity: () => undefined,
			})
		).outcome;
		expect(crash1.status).toBe("ERROR");
		expect(crash1.error).toContain("exited unexpectedly");

		const recover = await (
			await crashDriver.run({
				prompt: "recover",
				cwd: dir,
				model: "gemini-4-neon",
				turnTimeoutMs: 5000,
				inactivityTimeoutMs: 5000,
				onActivity: () => undefined,
			})
		).outcome;
		expect(recover.status).toBe("ERROR");
		expect(crashDriver.snapshot().stats.reconnects).toBe(1);
		await crashDriver.close("shutdown");

		const authConn = new AcpConnection({
			bin: process.execPath,
			binArgs: [server],
			cwd: dir,
			extraEnv: { FAKE_ACP_MODE: "auth-error" },
			onUpdate: () => undefined,
			onExit: () => undefined,
		});
		await authConn.start();
		await expect(authConn.newSession(dir)).rejects.toBeInstanceOf(AcpAuthError);
		authConn.kill();
	});

	test("leanAgentBody generates accurate prompts for direct, codemode-direct, codemode-mixed, and pair-only catalogs", () => {
		expect(LEAN_AGENT_NAME).toBe("omp-bridge-lean");

		const allMode = leanAgentBody({
			tools: [
				{ name: "read", description: "Read file" },
				{ name: "bash", description: "Run bash" },
				{ name: "codemode", description: "Custom codemode surface." },
				{ name: "custom_ext", description: "Ext" },
			],
			codemodeDirect: false,
		});
		expect(allMode).toContain('ServerName "pi-bridge"');
		expect(allMode).toContain("Direct OMP tools, call by ToolName with their arguments: read, bash.");
		expect(allMode).toContain('ToolName "bridge_call_tool" with Arguments {"name":"codemode"');
		expect(allMode).toContain("Custom codemode surface.");
		expect(allMode).toContain(COMPACT_RETURN_SENTENCE);

		const codemodeOnly = leanAgentBody({
			tools: [{ name: "codemode" }],
			codemodeDirect: true,
		});
		expect(codemodeOnly).not.toContain("Direct OMP tools");
		expect(codemodeOnly).toContain('All OMP tool work runs through ToolName "codemode"');
		expect(codemodeOnly).toContain("ALL_TOOLS lists every callable tool");
		expect(codemodeOnly).toContain(COMPACT_RETURN_SENTENCE);

		const pairOnly = leanAgentBody({ tools: [{ name: "custom_ext" }] });
		expect(pairOnly).not.toContain("Direct OMP tools");
		expect(pairOnly).not.toContain("codemode");
		expect(pairOnly).toContain('ToolName "bridge_tool_info"');
		expect(pairOnly).toContain('ToolName "bridge_poll_result"');
	});

	test("onHomeStaged and leanAgent plumb cleanly from AcpDriver through AcpConnection to stageAgyHome", async () => {
		const dir = makeTempDir("acp-home-hook-");
		const fakeHome = path.join(dir, "gemini-home");
		const parentDir = path.join(dir, "staged-parent");
		fs.mkdirSync(path.join(fakeHome, "config"), { recursive: true });
		fs.writeFileSync(path.join(fakeHome, "config", "mcp_config.json"), JSON.stringify({ mcpServers: {} }));

		const stagedOrder: string[] = [];
		const staged = stageAgyHome({
			geminiHome: fakeHome,
			parentDir,
			leanAgent: createLeanAgentSpec({ tools: [{ name: "read" }] }),
			onHomeStaged: (homeDir) => {
				stagedOrder.push(homeDir);
				const agentMd = path.join(homeDir, "config", "agents", LEAN_AGENT_NAME, "agent.md");
				expect(fs.existsSync(agentMd)).toBe(true);
				fs.writeFileSync(path.join(homeDir, "config", "hooks.json"), JSON.stringify({ staged: true }));
			},
		});
		expect(stagedOrder).toEqual([staged]);
		expect(fs.existsSync(path.join(staged, "config", "hooks.json"))).toBe(true);
		removeStagedAgyHome(staged);

		expect(() =>
			stageAgyHome({
				geminiHome: fakeHome,
				parentDir,
				onHomeStaged: () => {
					throw new Error("hook failed");
				},
			}),
		).toThrow("hook failed");
		expect(fs.readdirSync(parentDir)).toHaveLength(0);

		const server = writeFakeAcpServer(dir);
		const driverStagedHomes: string[] = [];
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			isolateHome: { geminiHome: fakeHome, parentDir },
			leanAgent: () => createLeanAgentSpec({ tools: [{ name: "read" }, { name: "bash" }] }),
			onHomeStaged: (homeDir) => {
				driverStagedHomes.push(homeDir);
				fs.writeFileSync(path.join(homeDir, "config", "gate-marker.json"), "{}");
			},
		});

		const handle = await driver.run({
			prompt: "ping",
			cwd: dir,
			model: "gemini-4-neon",
			turnTimeoutMs: 5000,
			inactivityTimeoutMs: 5000,
			onActivity: () => undefined,
		});
		const outcome = await handle.outcome;
		expect(outcome.status).toBe("OK");
		expect(driverStagedHomes).toHaveLength(1);
		const liveHome = driverStagedHomes[0]!;
		expect(driver.snapshot().stagedHome).toBe(liveHome);
		expect(fs.existsSync(path.join(liveHome, "config", "gate-marker.json"))).toBe(true);
		expect(fs.existsSync(path.join(liveHome, "config", "agents", LEAN_AGENT_NAME, "agent.md"))).toBe(true);
		await driver.close("shutdown");
	});
});
