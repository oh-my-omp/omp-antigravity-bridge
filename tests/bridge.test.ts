import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@oh-my-pi/pi-ai";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import {
	GATED_AGY_TOOL_SET,
	gateGroupKey,
	gateHooksStaged,
	hookScriptSource,
	mapNativeToolToApproval,
	mergeGateGroupIntoAcpHome,
	parseApprovalRequestBody,
	removeGateHooks,
	stagedTimeoutSeconds,
	stageGateHooks,
	sweepWorkspaceGateGroups,
	writeApprovalHookScript,
} from "../src/bridge/approval-hook.ts";
import { createApprovalTool, createApprovalToolCall, formatApprovalDetails, OMP_APPROVAL_TOOL_NAME } from "../src/bridge/approval-tool.ts";
import { createApprovalPark, registerExitCleanup, startMcpServer, sweepStaleBridgeDirs, TOKEN_HEADER } from "../src/bridge/mcp-server.ts";
import {
	approvalHookScriptPath,
	bridgeRealm,
	isWorkerRealm,
	liveSessionId,
	pidTag,
	resetRealmForTests,
	setThreadIdentityForTests,
} from "../src/bridge/realm.ts";
import {
	ACTIVATE_SKILL_TOOL_NAME,
	answerPoll,
	buildLateResultPrompt,
	CALL_TOOL_NAME,
	createBridgeMcpDeps,
	DELEGATION_ESCALATE_MS,
	defaultEscalateAfterMs,
	ESCALATE_AFTER_MS,
	foldPollEvent,
	formatEscalatedAck,
	formatPollAnswer,
	type ParkedBridgeCall,
	POLL_HANDOFF_AFTER,
	POLL_TOOL_NAME,
	PollRunFolder,
	TOOL_INFO_TOOL_NAME,
	ToolRoundTrips,
} from "../src/bridge/round-trip.ts";
import type {
	ApprovalModeChoice,
	ApprovalRequestPayload,
	BridgedToolSpec,
	McpBridgeDeps,
	McpServerHandle,
	McpToolCallResult,
	SessionPort,
	SkillEntry,
} from "../src/contracts.ts";

const tempDirs: string[] = [];
const activeServers: McpServerHandle[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeServers.length > 0) {
		const server = activeServers.pop();
		await server?.close();
	}
	await resetRealmForTests();
	setThreadIdentityForTests(undefined);
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeTestModel(id = "gemini-4-hydrogen"): Model<Api> {
	return {
		id,
		name: id,
		api: "omp-antigravity-bridge" as Api,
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
}

function makeTextStream(model: Model<Api>, text: string) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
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

async function runNodeScript(scriptPath: string, stdinJson: string): Promise<{ code: number | null; stdout: string }> {
	return await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
		child.stdin.end(stdinJson);
	});
}

async function mcpPost(
	port: number,
	token: string | undefined,
	body: unknown,
	extraHeaders: Readonly<Record<string, string>> = {},
): Promise<{ status: number; json: unknown; text: string }> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		...extraHeaders,
	};
	if (token !== undefined) headers[TOKEN_HEADER] = token;
	const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers,
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	let json: unknown;
	const dataLine = text
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.find((line) => line.length > 0);
	try {
		json = JSON.parse(dataLine ?? text);
	} catch {
		json = undefined;
	}
	return { status: res.status, json, text };
}

describe("mcp-server & ApprovalPark", () => {
	test("auth, per-session routes, protocol version clamping, tools/list & tools/call", async () => {
		const mainTools: BridgedToolSpec[] = [
			{
				name: "read",
				description: "Read file",
				inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				direct: true,
			},
		];
		const routeTools: BridgedToolSpec[] = [
			{
				name: "grep",
				description: "Search files",
				inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
				direct: true,
			},
		];
		const started = await startMcpServer({
			listTools: () => mainTools,
			onToolCall: async (_callId, name, args) => ({
				content: [{ type: "text", text: `main:${name}:${String(args.path ?? "")}` }],
				isError: false,
			}),
		});
		expect(started.ok).toBe(true);
		const handle = started.handle!;
		activeServers.push(handle);

		const unauth = await mcpPost(handle.port, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(unauth.status).toBe(403);

		const badToken = await mcpPost(handle.port, "wrong-token", { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(badToken.status).toBe(403);

		const wellKnown = await fetch(`http://127.0.0.1:${handle.port}/.well-known/oauth`);
		expect(wellKnown.status).toBe(404);

		const getMcp = await fetch(`http://127.0.0.1:${handle.port}/mcp`, { headers: { [TOKEN_HEADER]: handle.token } });
		expect(getMcp.status).toBe(405);

		const badJson = await mcpPost(handle.port, handle.token, "{not-json");
		expect(badJson.status).toBe(400);

		const listRes = await mcpPost(
			handle.port,
			handle.token,
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			{ "mcp-protocol-version": "2026-07-28" },
		);
		expect(listRes.status).toBe(200);
		expect(JSON.stringify(listRes.json)).toContain('"read"');

		const callRes = await mcpPost(handle.port, handle.token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "read", arguments: { path: "README.md" } },
		});
		expect(callRes.status).toBe(200);
		expect(JSON.stringify(callRes.json)).toContain("main:read:README.md");

		const route = handle.addRoute({
			listTools: () => routeTools,
			onToolCall: async (_callId, name, args) => ({
				content: [{ type: "text", text: `sub:${name}:${String(args.pattern ?? "")}` }],
				isError: false,
			}),
		});
		const subList = await mcpPost(handle.port, route.token, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
		expect(subList.status).toBe(200);
		expect(JSON.stringify(subList.json)).toContain('"grep"');
		expect(JSON.stringify(subList.json)).not.toContain('"read"');

		route.remove();
		const revoked = await mcpPost(handle.port, route.token, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
		expect(revoked.status).toBe(403);
	});

	test("POST /approval and GET /approval/:ticket long-poll, single-delivery, ungated/unwired/timeout/close fail-closed", async () => {
		const parkedCalls: Array<{ ticket: string; payload: ApprovalRequestPayload }> = [];
		const started = await startMcpServer(
			{
				listTools: () => [],
				onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
				onApproval: (ticket, payload) => {
					parkedCalls.push({ ticket, payload });
				},
			},
			{ approvalTimeoutMs: 5_000, approvalPollWaitMs: 5_000 },
		);
		const handle = started.handle!;
		activeServers.push(handle);

		const badPayload = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
			body: JSON.stringify({}),
		});
		expect(badPayload.status).toBe(400);

		const ungatedRes = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
			body: JSON.stringify({ toolCall: { name: "read_file", args: { Path: "a.ts" } } }),
		});
		expect(ungatedRes.status).toBe(200);
		const ungatedJson = (await ungatedRes.json()) as { decision?: string; reason?: string };
		expect(ungatedJson.decision).toBe("deny");

		const unwiredRoute = handle.addRoute({
			listTools: () => [],
			onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const unwiredRes = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: unwiredRoute.token },
			body: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } } }),
		});
		const unwiredJson = (await unwiredRes.json()) as { decision?: string };
		expect(unwiredJson.decision).toBe("deny");

		const postRes = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
			body: JSON.stringify({
				toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
				conversationId: "conv-1",
			}),
		});
		expect(postRes.status).toBe(200);
		const { ticket } = (await postRes.json()) as { ticket: string };
		expect(ticket).toBeTruthy();
		expect(handle.approvals.has(ticket)).toBe(true);
		expect(parkedCalls[0]?.payload.tool).toBe("run_command");
		expect(parkedCalls[0]?.payload.conversationId).toBe("conv-1");

		const immediatePoll = await fetch(`http://127.0.0.1:${handle.port}/approval/${encodeURIComponent(ticket)}?waitMs=0`, {
			headers: { [TOKEN_HEADER]: handle.token },
		});
		expect(immediatePoll.status).toBe(200);
		expect(await immediatePoll.json()).toEqual({ status: "pending" });

		const longPollPromise = fetch(`http://127.0.0.1:${handle.port}/approval/${encodeURIComponent(ticket)}`, {
			headers: { [TOKEN_HEADER]: handle.token },
		});
		setTimeout(() => {
			handle.approvals.resolve(ticket, { allow: true });
		}, 30);
		const longPollRes = await longPollPromise;
		expect(longPollRes.status).toBe(200);
		expect(await longPollRes.json()).toEqual({ decision: "allow" });
		expect(handle.approvals.has(ticket)).toBe(false);

		const repeatPoll = await fetch(`http://127.0.0.1:${handle.port}/approval/${encodeURIComponent(ticket)}`, {
			headers: { [TOKEN_HEADER]: handle.token },
		});
		expect(repeatPoll.status).toBe(404);

		const closePost = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
			body: JSON.stringify({ toolCall: { name: "write_file", args: { Path: "x.ts", Content: "1" } } }),
		});
		const { ticket: closeTicket } = (await closePost.json()) as { ticket: string };
		const closePollPromise = fetch(`http://127.0.0.1:${handle.port}/approval/${encodeURIComponent(closeTicket)}`, {
			headers: { [TOKEN_HEADER]: handle.token },
		});
		await new Promise((r) => setTimeout(r, 20));
		await handle.close();
		const closePollRes = await closePollPromise;
		expect(closePollRes.status).toBe(200);
		const closeDecision = (await closePollRes.json()) as { decision?: string; reason?: string };
		expect(closeDecision.decision).toBe("deny");
		expect(closeDecision.reason).toContain("shut down");
	});

	test("ApprovalPark times out fail-closed and sweepStaleBridgeDirs / registerExitCleanup work", async () => {
		const park = createApprovalPark();
		const { ticket, decision } = park.park({ tool: "run_command", input: { CommandLine: "sleep 10" } }, 40);
		expect(park.has(ticket)).toBe(true);
		const resolved = await decision;
		expect(resolved.allow).toBe(false);
		expect(park.has(ticket)).toBe(false);

		const baseDir = makeTempDir("bridge-sweep-");
		fs.mkdirSync(path.join(baseDir, "agy-mcp-999991"));
		fs.mkdirSync(path.join(baseDir, "agy-mcp-999992-t2"));
		fs.mkdirSync(path.join(baseDir, `agy-mcp-${process.pid}`));
		fs.mkdirSync(path.join(baseDir, "unrelated"));
		sweepStaleBridgeDirs(baseDir, (pid) => pid === 999992);
		expect(fs.existsSync(path.join(baseDir, "agy-mcp-999991"))).toBe(false);
		expect(fs.existsSync(path.join(baseDir, "agy-mcp-999992-t2"))).toBe(true);
		expect(fs.existsSync(path.join(baseDir, `agy-mcp-${process.pid}`))).toBe(true);
		expect(fs.existsSync(path.join(baseDir, "unrelated"))).toBe(true);

		const dispose = registerExitCleanup(() => {}, {
			signals: ["SIGUSR2"],
			hasHostListener: () => true,
		});
		dispose();
	});
});

describe("round-trip execution store & poll folding", () => {
	test("defaultEscalateAfterMs uses 20s default and 120s for task and delegation tools", () => {
		expect(defaultEscalateAfterMs("bash")).toBe(ESCALATE_AFTER_MS);
		expect(defaultEscalateAfterMs("ask_user_question")).toBe(ESCALATE_AFTER_MS);
		expect(defaultEscalateAfterMs("task")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("subagent_run")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("Agent")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("agent_spawn")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("delegate_work")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("custom_slow", ["custom_slow"])).toBe(DELEGATION_ESCALATE_MS);
	});

	test("parks MCP tool calls, strips internal markers, resolves with images and steer carry", async () => {
		const emitted: ParkedBridgeCall[] = [];
		const rt = new ToolRoundTrips({ escalateAfterMs: 0 });

		await expect(rt.onToolCall("c0", "read", { path: "a.ts" }, new AbortController().signal)).rejects.toThrow(/no active antigravity turn/);

		const detach = rt.attachTurn((call) => emitted.push(call));
		const ac = new AbortController();
		const callPromise = rt.onToolCall(
			"c1",
			"read",
			{ path: "a.ts", __agyGate: true, __agyTicket: "fake", __agyTool: "run_command" },
			ac.signal,
		);
		expect(emitted).toHaveLength(1);
		expect(emitted[0]?.args).toEqual({ path: "a.ts" });
		expect(rt.canCarry("c1")).toBe(true);

		const ok = rt.resolve("c1", "file-body", false, [{ data: "AA==", mimeType: "image/png" }], {
			text: "stop and explain",
		});
		expect(ok).toBe(true);
		const result = await callPromise;
		expect("escalated" in result).toBe(false);
		const mcpResult = result as McpToolCallResult;
		expect(mcpResult.isError).toBe(false);
		expect(mcpResult.content.some((c) => c.type === "image" && c.data === "AA==")).toBe(true);
		expect(mcpResult.content.some((c) => c.type === "text" && c.text === "file-body")).toBe(true);
		expect(mcpResult.content.some((c) => c.type === "text" && c.text.includes("stop and explain"))).toBe(true);
		detach();
	});

	test("slow-call escalation, bridge_poll_result wait/wake, handoff threshold, and failAll preservation", async () => {
		const rt = new ToolRoundTrips({ escalateAfterMs: 25 });
		rt.attachTurn(() => {});
		const callPromise = rt.onToolCall("slow-1", "bash", { command: "make" }, new AbortController().signal);
		const ack = await callPromise;
		expect("escalated" in ack && ack.escalated).toBe(true);
		expect(rt.canCarry("slow-1")).toBe(false);
		if ("escalated" in ack) {
			const formatted = formatEscalatedAck(ack);
			expect(formatted.content[0]?.type === "text" && formatted.content[0].text).toContain("STILL RUNNING");
			expect(formatted.content[0]?.type === "text" && formatted.content[0].text).toContain("slow-1");
		}

		for (let i = 0; i < POLL_HANDOFF_AFTER; i += 1) {
			const pendingPoll = await answerPoll(rt, "slow-1", new AbortController().signal, { waitMs: 5 });
			expect(pendingPoll.isError).toBe(false);
			expect(pendingPoll.content[0]?.type === "text" && pendingPoll.content[0].text).toContain("Call bridge_poll_result");
		}
		const handoffPoll = await answerPoll(rt, "slow-1", new AbortController().signal, { waitMs: 5 });
		expect(handoffPoll.content[0]?.type === "text" && handoffPoll.content[0].text).toContain("Stop polling");

		rt.stampConversation("conv-a");
		rt.stampConversation("conv-b");
		expect(rt.poll("slow-1")?.conversationId).toBe("conv-a");

		rt.failAll("turn ended");
		expect(rt.poll("slow-1")?.state).toBe("pending");

		const waitingPoll = answerPoll(rt, "slow-1", new AbortController().signal, { waitMs: 5_000 });
		setTimeout(() => {
			rt.resolve("slow-1", "build succeeded", false);
		}, 20);
		const settled = await waitingPoll;
		expect(settled.isError).toBe(false);
		expect(settled.content[0]?.type === "text" && settled.content[0].text).toBe("build succeeded");
		expect(rt.claimUndelivered("slow-1")).toBeUndefined();

		rt.unclaim("slow-1");
		const claimed = rt.claimAllUndelivered();
		expect(claimed).toHaveLength(1);
		expect(claimed[0]?.callId).toBe("slow-1");
		const latePrompt = buildLateResultPrompt(
			[{ callId: "slow-1", name: "bash", reason: "settled after turn end", text: "build succeeded", isError: false }],
			"continue",
		);
		expect(latePrompt).toContain("Late tool delivery");
		expect(latePrompt).toContain("build succeeded");
		expect(formatPollAnswer("missing-id", undefined).isError).toBe(true);
	});

	test("parks and resolves approval round-trips and fails closed on malformed native calls", async () => {
		const park = createApprovalPark();
		const emitted: ParkedBridgeCall[] = [];
		const rt = new ToolRoundTrips();
		rt.approvalPark = park;
		rt.attachTurn((call) => emitted.push(call));

		const { ticket, decision } = park.park({ tool: "run_command", input: { CommandLine: "git status" } }, 5_000);
		rt.onApproval(ticket, { tool: "run_command", input: { CommandLine: "git status" } });
		expect(emitted).toHaveLength(1);
		expect(emitted[0]?.name).toBe(OMP_APPROVAL_TOOL_NAME);
		expect(emitted[0]?.kind).toBe("approval");
		expect(emitted[0]?.args.__agyTicket).toBe(ticket);

		expect(rt.resolve(ticket, "Approved", false)).toBe(true);
		expect(await decision).toEqual({ allow: true });

		const bad = park.park({ tool: "edit_file", input: { Path: "a.ts", Edits: [] } }, 5_000);
		rt.onApproval(bad.ticket, { tool: "edit_file", input: { Path: "a.ts", Edits: [] } });
		const badDecision = await bad.decision;
		expect(badDecision.allow).toBe(false);
	});

	test("createBridgeMcpDeps dispatches bridge_tool_info, bridge_call_tool, activate_skill, and bridge_poll_result", async () => {
		const emitted: ParkedBridgeCall[] = [];
		const rt = new ToolRoundTrips({ escalateAfterMs: 0 });
		rt.attachTurn((call) => {
			emitted.push(call);
			queueMicrotask(() => rt.resolve(call.callId, `ran:${call.name}:${JSON.stringify(call.args)}`, false));
		});
		const authorized: BridgedToolSpec[] = [
			{ name: "read", description: "Read file", inputSchema: { type: "object" }, direct: true },
			{
				name: "git_commit",
				description: "Create a git commit",
				inputSchema: { type: "object", properties: { msg: { type: "string" } } },
				direct: false,
			},
		];
		const skills: SkillEntry[] = [{ name: "my-skill", description: "Helpful skill", filePath: "/tmp/SKILL.md", dir: "/tmp" }];
		const deps = createBridgeMcpDeps({
			roundTrips: rt,
			listAuthorizedTools: () => authorized,
			listSkills: () => skills,
			readSkillBody: () => "# Skill instructions",
			canonicalizeArgs: (_name, args) => ({ ...args, canonical: true }),
		});

		const listedNames = deps.listTools().map((t) => t.name);
		expect(listedNames).toEqual(["read", TOOL_INFO_TOOL_NAME, CALL_TOOL_NAME, ACTIVATE_SKILL_TOOL_NAME, POLL_TOOL_NAME]);

		const starInfo = await deps.onToolCall("i1", TOOL_INFO_TOOL_NAME, { names: ["*"] }, new AbortController().signal);
		expect(starInfo.isError).toBe(false);
		expect(starInfo.content[0]?.type === "text" && starInfo.content[0].text).toContain("git_commit");

		const detailInfo = await deps.onToolCall("i2", TOOL_INFO_TOOL_NAME, { names: ["git_commit"] }, new AbortController().signal);
		expect(detailInfo.isError).toBe(false);
		expect(detailInfo.content[0]?.type === "text" && detailInfo.content[0].text).toContain("Create a git commit");

		const callOk = await deps.onToolCall(
			"i3",
			CALL_TOOL_NAME,
			{ name: "git_commit", arguments_json: '{"msg":"feat"}' },
			new AbortController().signal,
		);
		expect(callOk.isError).toBe(false);
		expect(callOk.content[0]?.type === "text" && callOk.content[0].text).toContain('"msg":"feat"');
		expect(callOk.content[0]?.type === "text" && callOk.content[0].text).toContain('"canonical":true');

		const callBad = await deps.onToolCall(
			"i4",
			CALL_TOOL_NAME,
			{ name: OMP_APPROVAL_TOOL_NAME, arguments_json: "{}" },
			new AbortController().signal,
		);
		expect(callBad.isError).toBe(true);

		const skillOk = await deps.onToolCall("i5", ACTIVATE_SKILL_TOOL_NAME, { name: "my-skill" }, new AbortController().signal);
		expect(skillOk.isError).toBe(false);
		expect(skillOk.content[0]?.type === "text" && skillOk.content[0].text).toContain("# Skill instructions");

		const skillMissing = await deps.onToolCall("i6", ACTIVATE_SKILL_TOOL_NAME, { name: "nope" }, new AbortController().signal);
		expect(skillMissing.isError).toBe(true);
	});

	test("PollRunFolder and foldPollEvent collapse bursts and preserve sticky state", () => {
		const folder = new PollRunFolder();
		const t0 = new Date("2026-12-13T10:00:00Z");
		const t1 = new Date("2026-12-13T10:00:01Z");
		const t2 = new Date("2026-12-13T10:00:02Z");
		const t3 = new Date("2026-12-13T10:00:03Z");

		const preview = foldPollEvent(folder, { status: "started", callId: "c1" }, { callId: "c1", target: "bash", state: "pending" }, t0);
		expect(preview.live).toEqual({ target: "bash", count: 1 });
		expect(folder.open).toBeUndefined();

		const first = foldPollEvent(folder, { status: "completed", callId: "c1" }, { callId: "c1", target: "bash", state: "pending" }, t1);
		expect(first.switched).toBeUndefined();
		expect(first.live).toEqual({ target: "bash", count: 1 });

		const second = foldPollEvent(folder, { status: "completed", callId: "c1" }, { callId: "c1", target: "bash", state: "settled" }, t2);
		expect(second.live).toEqual({ target: "bash", count: 2 });
		expect(folder.open?.state).toBe("settled");

		const switched = foldPollEvent(folder, { status: "completed", callId: "c2" }, { callId: "c2", target: "task", state: "pending" }, t3);
		expect(switched.switched).toEqual({
			target: "bash",
			count: 2,
			state: "settled",
			firstAt: t1.toISOString(),
			lastAt: t2.toISOString(),
		});
		const flushed = folder.flush();
		expect(flushed?.target).toBe("task");
		expect(flushed?.count).toBe(1);
		expect(folder.flush()).toBeUndefined();
	});
});

describe("approval-hook", () => {
	test("maps gated native tools and fails closed on malformed payloads", () => {
		expect(GATED_AGY_TOOL_SET.has("run_command")).toBe(true);
		expect(GATED_AGY_TOOL_SET.has("edit_file")).toBe(true);

		expect(mapNativeToolToApproval("run_command", { CommandLine: "bun test", Cwd: "/repo" })).toEqual({
			kind: "exec",
			tool: "run_command",
			input: { command: "bun test", cwd: "/repo" },
		});
		expect(mapNativeToolToApproval("run_command", { CommandLine: "   " })).toBeNull();

		expect(mapNativeToolToApproval("write_file", { Path: "a.ts", Content: "export const x = 1;" })).toEqual({
			kind: "write",
			tool: "write_file",
			input: { path: "a.ts", content: "export const x = 1;" },
		});
		expect(mapNativeToolToApproval("write_file", { Content: "no path" })).toBeNull();

		expect(
			mapNativeToolToApproval("edit_file", {
				Path: "a.ts",
				Target: "old",
				Replacement: "new",
			}),
		).toEqual({
			kind: "edit",
			tool: "edit_file",
			input: { path: "a.ts", edits: [{ oldText: "old", newText: "new" }] },
		});

		expect(
			mapNativeToolToApproval("edit_file", {
				Path: "a.ts",
				Edits: [{ Target: "a", Replacement: "b" }],
			}),
		).toEqual({
			kind: "edit",
			tool: "edit_file",
			input: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
		});

		expect(mapNativeToolToApproval("edit_file", { Path: "a.ts", Edits: [] })).toBeNull();
		expect(mapNativeToolToApproval("edit_file", { Path: "a.ts", Edits: ["bad"] })).toBeNull();
		expect(mapNativeToolToApproval("edit_file", { Path: "a.ts", Target: "", Replacement: "" })).toBeNull();
		expect(mapNativeToolToApproval("multi_replace_file_content", { TargetFile: "a.ts", ReplacementChunks: [] })).toBeNull();
		expect(mapNativeToolToApproval("read_file", { Path: "a.ts" })).toBeNull();

		expect(parseApprovalRequestBody({ toolCall: { name: "run_command", args: { CommandLine: "ls" } } })).toEqual({
			tool: "run_command",
			input: { CommandLine: "ls" },
		});
		expect(parseApprovalRequestBody({ tool: "write_file", input: { Path: "x" } })).toEqual({
			tool: "write_file",
			input: { Path: "x" },
		});
		expect(parseApprovalRequestBody({ toolCall: {} })).toBeNull();
	});

	test("stages 0600 hook script and private hooks.json, merges into ACP home, and executes fail-closed", async () => {
		const dir = makeTempDir("approval-hook-");
		const scriptPath = path.join(dir, "approval-hook-test.js");
		const started = await startMcpServer(
			{
				listTools: () => [],
				onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
				onApproval: (ticket, payload) => {
					const cmd = String(payload.input.CommandLine ?? "");
					setTimeout(() => {
						if (cmd.includes("allow")) {
							handle.approvals.resolve(ticket, { allow: true });
						} else {
							handle.approvals.resolve(ticket, { allow: false, reason: "denied by policy" });
						}
					}, 20);
				},
			},
			{ approvalTimeoutMs: 5_000, approvalPollWaitMs: 5_000 },
		);
		const handle = started.handle!;
		activeServers.push(handle);

		writeApprovalHookScript(scriptPath, { port: handle.port, token: handle.token, deadlineMs: 5_000, pollIntervalMs: 50 });
		const mode = fs.statSync(scriptPath).mode & 0o777;
		expect(mode).toBe(0o600);

		const allowOut = await runNodeScript(
			scriptPath,
			JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "echo allow" } } }),
		);
		expect(allowOut.code).toBe(0);
		expect(JSON.parse(allowOut.stdout)).toEqual({ decision: "allow" });

		const denyOut = await runNodeScript(
			scriptPath,
			JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } } }),
		);
		expect(denyOut.code).toBe(0);
		expect(JSON.parse(denyOut.stdout)).toEqual({ decision: "deny", reason: "denied by policy" });

		const bogusServer = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ decision: "maybe" }));
		});
		await new Promise<void>((resolve) => bogusServer.listen(0, "127.0.0.1", () => resolve()));
		const bogusAddr = bogusServer.address();
		const bogusPort = typeof bogusAddr === "object" && bogusAddr ? bogusAddr.port : 0;
		const bogusScript = path.join(dir, "bogus-hook.js");
		fs.writeFileSync(bogusScript, hookScriptSource({ port: bogusPort, token: "t", deadlineMs: 2_000 }), { mode: 0o600 });
		const bogusOut = await runNodeScript(bogusScript, JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } } }));
		bogusServer.close();
		expect(bogusOut.code).toBe(0);
		expect((JSON.parse(bogusOut.stdout) as { decision: string }).decision).toBe("deny");

		const stageRes = stageGateHooks(dir, {
			port: handle.port,
			token: handle.token,
			scriptPath,
			parkBudgetMs: 120_000,
			tag: "test-tag",
		});
		expect(stageRes.wrote).toBe(true);
		expect(gateHooksStaged(dir)).toBe(true);
		expect(stagedTimeoutSeconds(120_000)).toBe(180);

		const stagedAgain = stageGateHooks(dir, {
			port: handle.port,
			token: handle.token,
			scriptPath,
			parkBudgetMs: 120_000,
			tag: "test-tag",
		});
		expect(stagedAgain.wrote).toBe(false);

		const acpHome = makeTempDir("acp-home-");
		fs.mkdirSync(path.join(acpHome, "config"), { recursive: true });
		fs.writeFileSync(path.join(acpHome, "config", "hooks.json"), JSON.stringify({ userGroup: { enabled: true } }));
		const merged = mergeGateGroupIntoAcpHome(acpHome, dir, "test-tag");
		expect(merged.wrote).toBe(true);
		const mergedJson = JSON.parse(fs.readFileSync(path.join(acpHome, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
		expect(mergedJson.userGroup).toEqual({ enabled: true });
		expect(mergedJson[gateGroupKey("test-tag")]).toBeDefined();

		expect(() => mergeGateGroupIntoAcpHome(acpHome, dir, "wrong-tag")).toThrow(/failing closed/);

		expect(removeGateHooks(dir).wrote).toBe(true);
		expect(gateHooksStaged(dir)).toBe(false);

		const workspaceDir = makeTempDir("ws-sweep-");
		fs.mkdirSync(path.join(workspaceDir, ".agents"), { recursive: true });
		fs.writeFileSync(
			path.join(workspaceDir, ".agents", "hooks.json"),
			JSON.stringify({
				"pi-bridge-gate-999991": { PreToolUse: [{ hooks: [{ command: 'node "/tmp/approval-hook-999991.js"' }] }] },
				"pi-bridge-gate-999992": { PreToolUse: [{ hooks: [{ command: 'node "/tmp/approval-hook-999992.js"' }] }] },
				userCustom: { enabled: true },
			}),
		);
		expect(sweepWorkspaceGateGroups(workspaceDir, (pid) => pid === 999992)).toBe(1);
		const afterSweep = JSON.parse(fs.readFileSync(path.join(workspaceDir, ".agents", "hooks.json"), "utf8")) as Record<string, unknown>;
		expect(afterSweep["pi-bridge-gate-999991"]).toBeUndefined();
		expect(afterSweep["pi-bridge-gate-999992"]).toBeDefined();
		expect(afterSweep.userCustom).toEqual({ enabled: true });
	});
});

describe("approval-tool (omompTool + zod + dynamic cwd + native JSX)", () => {
	test("validates schema via omompTool, enforces verifyTicket, resolves dynamic cwd targets, and renders JSXNode", async () => {
		const dirA = makeTempDir("worktree-a-");
		const dirB = makeTempDir("worktree-b-");
		let currentCwd = dirA;
		let mode: ApprovalModeChoice = "inherit";
		const policies: Record<string, "allow" | "deny" | "prompt"> = { bash: "prompt", edit: "deny" };
		const liveTickets = new Set(["ticket-live"]);

		const tool = createApprovalTool({
			getCwd: () => currentCwd,
			askMode: () => mode,
			hostPolicies: () => policies,
			verifyTicket: (ticket) => liveTickets.has(ticket),
		});

		expect(tool.name).toBe(OMP_APPROVAL_TOOL_NAME);
		expect(Reflect.get(tool, "lenientArgValidation")).toBe(true);

		const approvalFn = tool.approval;
		expect(typeof approvalFn).toBe("function");
		if (typeof approvalFn === "function") {
			expect(approvalFn({ tool: "run_command", command: "ls" })).toEqual({
				tier: "exec",
				policy: "prompt",
				reason: "tools.approval.bash",
			});
			expect(approvalFn({ tool: "edit_file", path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] })).toEqual({
				tier: "write",
				policy: "deny",
				reason: "tools.approval.edit",
			});
			expect(approvalFn({ tool: "write_file", path: "src/a.ts", content: "x" })).toBe("write");
			mode = "deny";
			expect(approvalFn({ tool: "write_file", path: "src/a.ts" })).toEqual({
				tier: "write",
				policy: "deny",
				reason: "approvals.mode is deny",
			});
			mode = "allow";
			expect(approvalFn({ tool: "run_command", command: "ls" })).toEqual({ tier: "exec", policy: "allow" });
			mode = "ask";
			expect(approvalFn({ tool: "run_command", command: "ls" })).toEqual({ tier: "exec", policy: "prompt" });
		}

		expect(tool.approvalCacheTargets?.({ tool: "run_command", command: "ls" })).toBeUndefined();
		expect(tool.approvalCacheTargets?.({ tool: "write_file", path: "src/x.ts" })).toEqual([approvalTargetKey(dirA, "src/x.ts")!]);
		currentCwd = dirB;
		expect(tool.approvalCacheTargets?.({ tool: "write_file", path: "src/x.ts" })).toEqual([approvalTargetKey(dirB, "src/x.ts")!]);

		const details = formatApprovalDetails({
			tool: "edit_file",
			path: "src/x.ts",
			edits: [{ oldText: "", newText: "added line" }],
		});
		expect(details).toContain("Antigravity native tool: edit_file");
		expect(details).toContain("File: src/x.ts");
		expect(details).toContain("+added line");

		const rendered = tool.renderCall?.(
			{ tool: "run_command", command: "bun test\nsecond line", __agyTicket: "ticket-live" },
			{ expanded: false, isPartial: false },
			{} as Parameters<NonNullable<typeof tool.renderCall>>[2],
		);
		expect(rendered).toBeDefined();
		expect(typeof rendered).toBe("object");
		expect(rendered !== null && typeof rendered === "object" && "render" in rendered).toBe(false);
		expect(rendered !== null && typeof rendered === "object" && Reflect.get(rendered, "kind")).toBe("text");

		const call = createApprovalToolCall("edit_file", { path: "a.ts", edits: [{ oldText: "", newText: "inserted" }] }, "ticket-live");
		const ok = await tool.execute(
			"tc-1",
			call.args as Parameters<typeof tool.execute>[1],
			undefined,
			undefined,
			{} as Parameters<typeof tool.execute>[4],
		);
		expect(ok.details).toEqual({ gate: "allow", native: "edit_file" });

		await expect(
			tool.execute(
				"tc-2",
				{ tool: "run_command", command: "ls", __agyTicket: "forged" },
				undefined,
				undefined,
				{} as Parameters<typeof tool.execute>[4],
			),
		).rejects.toThrow(/unrecognized or stale approval ticket/);

		const abortedAc = new AbortController();
		abortedAc.abort();
		await expect(
			tool.execute(
				"tc-3",
				{ tool: "run_command", command: "ls", __agyTicket: "ticket-live" },
				abortedAc.signal,
				undefined,
				{} as Parameters<typeof tool.execute>[4],
			),
		).rejects.toThrow(/aborted/);
	});
});

describe("realm multi-session & worker-thread coordinator", () => {
	test("pidTag, isWorkerRealm, approvalHookScriptPath, and liveSessionId", () => {
		expect(isWorkerRealm()).toBe(false);
		expect(pidTag()).toBe(String(process.pid));
		expect(approvalHookScriptPath("/tmp/logs")).toBe(`/tmp/logs/approval-hook-${process.pid}.js`);

		setThreadIdentityForTests({ isMainThread: false, threadId: 7 });
		expect(isWorkerRealm()).toBe(true);
		expect(pidTag()).toBe(`${process.pid}-t7`);
		expect(approvalHookScriptPath("/tmp/logs")).toBe(`/tmp/logs/approval-hook-${process.pid}-t7.js`);

		expect(liveSessionId({ getSessionId: () => "sess-1" })).toBe("sess-1");
		expect(liveSessionId({ getSessionId: () => "" })).toBeUndefined();
		expect(liveSessionId(null)).toBeUndefined();
	});

	test("streamSimple routes by exact sessionId -> prefix -> claimed signal -> main fallback -> error", async () => {
		const realm = bridgeRealm();
		const model = makeTestModel();
		const emptyEvents: string[] = [];
		for await (const ev of realm.streamSimple(model, { messages: [] })) {
			if (ev.type === "error") emptyEvents.push(ev.error.errorMessage ?? "");
		}
		expect(emptyEvents[0]).toContain("no live session");

		const mainPort: SessionPort = {
			kind: "main",
			sessionId: () => "main-1",
			cwd: () => "/main",
			streamSimple: (m) => makeTextStream(m, "from-main"),
			hasActiveTurn: () => false,
			conversationId: () => undefined,
		};
		const subPort: SessionPort = {
			kind: "sub",
			sessionId: () => "sub-1",
			cwd: () => "/sub",
			streamSimple: (m) => makeTextStream(m, "from-sub"),
			hasActiveTurn: () => false,
			conversationId: () => undefined,
		};

		const mainSession = realm.join(mainPort);
		const subSession = realm.join(subPort);

		const readReply = async (opts?: { sessionId?: string; signal?: AbortSignal }): Promise<string> => {
			for await (const ev of realm.streamSimple(model, { messages: [] }, opts)) {
				if (ev.type === "done") {
					const block = ev.message.content[0];
					return block && block.type === "text" ? block.text : "";
				}
			}
			return "";
		};

		expect(await readReply({ sessionId: "sub-1" })).toBe("from-sub");
		expect(await readReply({ sessionId: "sub-1:child-turn" })).toBe("from-sub");

		const claimedAc = new AbortController();
		subSession.claim(claimedAc.signal);
		expect(await readReply({ sessionId: "synthetic-summary-id", signal: claimedAc.signal })).toBe("from-sub");

		expect(await readReply({ sessionId: "unknown-advisor" })).toBe("from-main");

		await subSession.leave();
		await mainSession.leave();
	});

	test("shared MCP listener per-session tokens, onApproval conversationId disambiguation, and refcounted teardown", async () => {
		const realm = bridgeRealm();
		const dir = makeTempDir("realm-cleanup-");
		const cleanupFile = path.join(dir, "hook.js");
		fs.writeFileSync(cleanupFile, "test");
		realm.registerTeardownCleanup(() => fs.rmSync(cleanupFile, { force: true }));

		let activeA = false;
		let activeB = false;
		let convA: string | undefined = "conv-a";
		const convB: string | undefined = "conv-b";
		const approvalsA: string[] = [];
		const approvalsB: string[] = [];

		const portA: SessionPort = {
			kind: "main",
			sessionId: () => "sess-a",
			cwd: () => "/a",
			streamSimple: (m) => makeTextStream(m, "a"),
			hasActiveTurn: () => activeA,
			conversationId: () => convA,
		};
		const portB: SessionPort = {
			kind: "sub",
			sessionId: () => "sess-b",
			cwd: () => "/b",
			streamSimple: (m) => makeTextStream(m, "b"),
			hasActiveTurn: () => activeB,
			conversationId: () => convB,
		};

		const sessA = realm.join(portA);
		const sessB = realm.join(portB);

		const depsA: McpBridgeDeps = {
			listTools: () => [{ name: "toolA", description: "A", inputSchema: { type: "object" }, direct: true }],
			onToolCall: async () => ({ content: [{ type: "text", text: "A" }] }),
			onApproval: (ticket) => {
				approvalsA.push(ticket);
				attachA.handle!.approvals.resolve(ticket, { allow: true });
			},
		};
		const depsB: McpBridgeDeps = {
			listTools: () => [{ name: "toolB", description: "B", inputSchema: { type: "object" }, direct: true }],
			onToolCall: async () => ({ content: [{ type: "text", text: "B" }] }),
			onApproval: (ticket) => {
				approvalsB.push(ticket);
				attachB.handle!.approvals.resolve(ticket, { allow: true });
			},
		};

		const attachA = await sessA.attachBridge(depsA, () => {});
		const attachB = await sessB.attachBridge(depsB, () => {});
		expect(attachA.ok).toBe(true);
		expect(attachA.first).toBe(true);
		expect(attachB.ok).toBe(true);
		expect(attachB.first).toBe(false);
		expect(attachA.handle!.port).toBe(attachB.handle!.port);
		expect(attachA.handle!.token).not.toBe(attachB.handle!.token);
		expect(attachA.handle!.realmToken).toBe(attachB.handle!.realmToken);

		const port = attachA.handle!.port;
		const realmToken = attachA.handle!.realmToken;

		const listA = await mcpPost(port, attachA.handle!.token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		const listB = await mcpPost(port, attachB.handle!.token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		expect(JSON.stringify(listA.json)).toContain("toolA");
		expect(JSON.stringify(listB.json)).toContain("toolB");

		const postRealmApproval = async (conversationId?: string) => {
			const res = await fetch(`http://127.0.0.1:${port}/approval`, {
				method: "POST",
				headers: { "content-type": "application/json", [TOKEN_HEADER]: realmToken },
				body: JSON.stringify({
					toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
					...(conversationId ? { conversationId } : {}),
				}),
			});
			const { ticket } = (await res.json()) as { ticket: string };
			const decisionRes = await fetch(`http://127.0.0.1:${port}/approval/${encodeURIComponent(ticket)}`, {
				headers: { [TOKEN_HEADER]: realmToken },
			});
			return (await decisionRes.json()) as { decision: string; reason?: string };
		};

		const noTurnDecision = await postRealmApproval();
		expect(noTurnDecision.decision).toBe("deny");

		activeA = true;
		activeB = true;
		const ambiguousDecision = await postRealmApproval();
		expect(ambiguousDecision.decision).toBe("deny");
		expect(ambiguousDecision.reason).toContain("several antigravity sessions");

		const routedB = await postRealmApproval("conv-b");
		expect(routedB.decision).toBe("allow");
		expect(approvalsB).toHaveLength(1);
		expect(approvalsA).toHaveLength(0);

		activeB = false;
		const mismatchedConv = await postRealmApproval("conv-other");
		expect(mismatchedConv.decision).toBe("deny");
		convA = undefined;
		const firstTurnA = await postRealmApproval("conv-new");
		expect(firstTurnA.decision).toBe("allow");
		expect(approvalsA).toHaveLength(1);

		await sessA.leave();
		expect(fs.existsSync(cleanupFile)).toBe(true);
		const stillUp = await mcpPost(port, attachB.handle!.token, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
		expect(stillUp.status).toBe(200);
		const revokedA = await mcpPost(port, attachA.handle!.token, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
		expect(revokedA.status).toBe(403);

		await sessB.leave();
		expect(fs.existsSync(cleanupFile)).toBe(false);
		expect(realm.memberCount()).toBe(0);
	});
});
