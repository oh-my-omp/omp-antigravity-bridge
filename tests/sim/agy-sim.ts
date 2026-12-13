import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "@oh-my-pi/omptype/zod";

export const AGY_SIM_VERSION = "1.6.0";
export const AGY_SIM_ACCOUNT = "ui-e2e@example.com";
export const AGY_SIM_TIER = "Ultra";
export const AGY_SIM_QUOTA_GROUP = "Gemini 4 models";
export const AGY_SIM_QUOTA_BUCKET = "Daily requests";
export const AGY_SIM_QUOTA_REMAINING = 0.75;
export const AGY_SIM_SOURCE = "agy-sim";

const BRIDGE_SERVER_RE = /^pi-bridge(?:-\d+)?$/;
const POLL_TOOL = "bridge_poll_result";
const ESCALATED_RE = /Call bridge_poll_result with callId "([^"]+)"/;
const POLL_AGAIN = `Call ${POLL_TOOL} again now`;
const MCP_CALL_TIMEOUT_MS = 150_000;

const MODEL_LINES = [
	"gemini-4-hydrogen-low      Gemini 4 Hydrogen (low)",
	"gemini-4-hydrogen-medium   Gemini 4 Hydrogen (medium)",
	"gemini-4-hydrogen-high     Gemini 4 Hydrogen (high)",
	"gemini-4-neon-low          Gemini 4 Neon (low)",
	"gemini-4-neon-medium       Gemini 4 Neon (medium)",
	"gemini-4-neon-high         Gemini 4 Neon (high)",
];

const toolInputSchema = z.record(z.string(), z.unknown());

const stepSchema = z.union([
	z.object({ kind: z.literal("thought"), text: z.string() }),
	z.object({ kind: z.literal("text"), text: z.string() }),
	z.object({ kind: z.literal("wait"), ms: z.number() }),
	z.object({ kind: z.literal("usage"), input: z.number(), output: z.number(), cacheRead: z.number() }),
	z.object({
		kind: z.literal("tool"),
		name: z.string(),
		toolKind: z.string(),
		input: toolInputSchema,
		output: z.string(),
		holdMs: z.number(),
	}),
	z.object({ kind: z.literal("gated"), name: z.string(), toolKind: z.string(), input: toolInputSchema, output: z.string() }),
	z.object({ kind: z.literal("bridge"), tool: z.string(), args: toolInputSchema }),
]);
export type AgySimStep = z.infer<typeof stepSchema>;

const turnSchema = z.object({ match: z.string(), steps: z.array(stepSchema) });
export type AgySimTurn = z.infer<typeof turnSchema>;

const planSchema = z.object({ turns: z.array(turnSchema) });
export type AgySimPlan = z.infer<typeof planSchema>;

const hookDecisionSchema = z.enum(["allow", "deny", "unhooked"]);
export type AgySimHookDecision = z.infer<typeof hookDecisionSchema>;

export const agySimObservationSchema = z.union([
	z.object({ source: z.literal(AGY_SIM_SOURCE), event: z.literal("cli"), argv: z.array(z.string()) }),
	z.object({ source: z.literal(AGY_SIM_SOURCE), event: z.literal("rpc"), method: z.string() }),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("session"),
		sessionId: z.string(),
		cwd: z.string(),
		mcpServers: z.array(z.string()),
	}),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("config"),
		sessionId: z.string(),
		configId: z.string(),
		value: z.string(),
	}),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("prompt"),
		sessionId: z.string(),
		text: z.string(),
		geminiDir: z.string(),
		matched: z.string(),
	}),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("hook"),
		tool: z.string(),
		decision: hookDecisionSchema,
		reason: z.string(),
	}),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("bridge"),
		tool: z.string(),
		via: z.enum(["direct", "bridge_call_tool"]),
		callId: z.string(),
		polls: z.number(),
		result: z.string(),
	}),
]);
export type AgySimObservation = z.infer<typeof agySimObservationSchema>;
type ObservationBody = AgySimObservation extends infer O ? (O extends AgySimObservation ? Omit<O, "source"> : never) : never;

const rpcIdSchema = z.union([z.number(), z.string()]);
const rpcFrameSchema = z.object({ id: rpcIdSchema.optional(), method: z.string().optional(), params: z.unknown().optional() });
type RpcId = z.infer<typeof rpcIdSchema>;

const textBlockSchema = z.object({ type: z.literal("text"), text: z.string() });
const mcpServerSchema = z.object({
	name: z.string(),
	url: z.string().optional(),
	headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});
type McpServer = z.infer<typeof mcpServerSchema>;
const sessionNewSchema = z.object({ cwd: z.string(), mcpServers: z.array(mcpServerSchema) });
const mcpResultSchema = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
const sessionLoadSchema = z.object({ sessionId: z.string(), cwd: z.string(), mcpServers: z.array(mcpServerSchema).optional() });
const setConfigSchema = z.object({ sessionId: z.string(), configId: z.string(), value: z.string() });
const promptSchema = z.object({ sessionId: z.string(), prompt: z.array(z.unknown()) });
const sessionRefSchema = z.object({ sessionId: z.string() });

const hookEntrySchema = z.object({ type: z.string(), command: z.string() });
const hookGroupSchema = z.object({
	enabled: z.boolean().optional(),
	PreToolUse: z.array(z.object({ matcher: z.string(), hooks: z.array(hookEntrySchema) })).optional(),
});
const hooksFileSchema = z.record(z.string(), z.unknown());
const hookReplySchema = z.object({ decision: z.enum(["allow", "deny"]), reason: z.string().optional() });

type ToolUpdate =
	| {
			readonly sessionUpdate: "tool_call";
			readonly toolCallId: string;
			readonly name?: string;
			readonly title: string;
			readonly kind: string;
			readonly status: "in_progress";
			readonly rawInput: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly sessionUpdate: "tool_call_update";
			readonly toolCallId: string;
			readonly status: "completed";
			readonly content: readonly { readonly type: "content"; readonly content: { readonly type: "text"; readonly text: string } }[];
	  }
	| { readonly sessionUpdate: "tool_call_update"; readonly toolCallId: string; readonly status: "failed"; readonly rawOutput: string };

type SessionUpdate =
	| {
			readonly sessionUpdate: "agent_thought_chunk" | "agent_message_chunk";
			readonly content: { readonly type: "text"; readonly text: string };
	  }
	| {
			readonly sessionUpdate: "usage_update";
			readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedReadTokens: number };
	  }
	| ToolUpdate;

type Usage = { readonly inputTokens: number; readonly outputTokens: number; readonly cachedReadTokens: number };

type HookVerdict = { readonly decision: AgySimHookDecision; readonly reason: string };

type SimSession = { readonly cwd: string; readonly mcpServers: readonly McpServer[] };

type ActivePrompt = { readonly sessionId: string; readonly abort: AbortController };

function write(frame: unknown): void {
	process.stdout.write(`${JSON.stringify(frame)}\n`);
}

async function observe(body: ObservationBody): Promise<void> {
	const url = process.env.OMOMP_UI_E2E_OBSERVE_URL;
	if (!url) return;
	try {
		await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ source: AGY_SIM_SOURCE, ...body }),
		});
	} catch {}
}

function flagValue(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

function readPlan(): AgySimPlan {
	const file = process.env.AGY_SIM_PLAN;
	if (!file) return { turns: [] };
	return planSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

function usageReport(): string {
	const reset = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
	return JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: AGY_SIM_QUOTA_GROUP,
						buckets: [
							{ id: "daily", name: AGY_SIM_QUOTA_BUCKET, window: "1d", remaining_fraction: AGY_SIM_QUOTA_REMAINING, reset_time: reset },
						],
					},
				],
			},
		},
	});
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const done = (): void => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	const timer = setTimeout(done, ms);
	signal.addEventListener("abort", done, { once: true });
	return promise;
}

function promptText(blocks: readonly unknown[]): string {
	return blocks
		.flatMap((block) => {
			const parsed = textBlockSchema.safeParse(block);
			return parsed.success ? [parsed.data.text] : [];
		})
		.join("\n");
}

function matchingHookCommands(geminiDir: string | undefined, tool: string): string[] {
	if (geminiDir === undefined) return [];
	const file = path.join(geminiDir, "config", "hooks.json");
	if (!existsSync(file)) return [];
	const groups = hooksFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
	const commands: string[] = [];
	for (const raw of Object.values(groups)) {
		const group = hookGroupSchema.safeParse(raw);
		if (!group.success || group.data.enabled === false) continue;
		for (const entry of group.data.PreToolUse ?? []) {
			if (!new RegExp(`^(?:${entry.matcher})$`).test(tool)) continue;
			for (const hook of entry.hooks) if (hook.type === "command") commands.push(hook.command);
		}
	}
	return commands;
}

function parseHookReply(stdout: string): HookVerdict {
	const last = stdout.trim().split("\n").at(-1) ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(last);
	} catch {
		return { decision: "deny", reason: `hook printed no decision: ${last}` };
	}
	const reply = hookReplySchema.safeParse(parsed);
	return reply.success
		? { decision: reply.data.decision, reason: reply.data.reason ?? "" }
		: { decision: "deny", reason: `hook printed an unknown reply: ${last}` };
}

function runHookCommand(command: string, payload: string): Promise<HookVerdict> {
	const { promise, resolve } = Promise.withResolvers<HookVerdict>();
	const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "inherit"] });
	let stdout = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.on("error", (error) => resolve({ decision: "deny", reason: `hook failed to start: ${error.message}` }));
	child.on("close", () => resolve(parseHookReply(stdout)));
	child.stdin.end(payload);
	return promise;
}

async function runPreToolHooks(
	geminiDir: string | undefined,
	tool: string,
	input: Readonly<Record<string, unknown>>,
	sessionId: string,
	cwd: string,
): Promise<HookVerdict> {
	const commands = matchingHookCommands(geminiDir, tool);
	if (commands.length === 0) return { decision: "unhooked", reason: "no PreToolUse hook matched" };
	const payload = JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, cwd, toolCall: { name: tool, args: input } });
	for (const command of commands) {
		const verdict = await runHookCommand(command, payload);
		if (verdict.decision === "deny") return verdict;
	}
	return { decision: "allow", reason: "" };
}

async function runAcp(argv: readonly string[]): Promise<number> {
	const geminiDir = flagValue(argv, "--gemini-dir");
	const plan = readPlan();
	const sessions = new Map<string, SimSession>();
	let active: ActivePrompt | undefined;
	let toolSeq = 0;

	const update = (sessionId: string, body: SessionUpdate): void => {
		write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });
	};
	const respond = (id: RpcId, result: unknown): void => {
		write({ jsonrpc: "2.0", id, result });
	};
	const fail = (id: RpcId, code: number, message: string): void => {
		write({ jsonrpc: "2.0", id, error: { code, message } });
	};

	const emitTool = async (
		sessionId: string,
		step: { readonly name: string; readonly toolKind: string; readonly input: Readonly<Record<string, unknown>> },
		output: string,
		holdMs: number,
		signal: AbortSignal,
	): Promise<void> => {
		toolSeq += 1;
		const toolCallId = `sim-call-${toolSeq}`;
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId,
			title: `Running ${step.name}`,
			kind: step.toolKind,
			status: "in_progress",
			rawInput: step.input,
		});
		await sleep(holdMs, signal);
		if (signal.aborted) return;
		update(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: output } }],
		});
	};

	const callMcpTool = async (
		sessionId: string,
		client: Client,
		server: string,
		tool: string,
		args: Readonly<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<string> => {
		toolSeq += 1;
		const toolCallId = `sim-call-${toolSeq}`;
		const name = `mcp_${server}_${tool}`;
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId,
			name,
			title: `Running ${name}`,
			kind: "other",
			status: "in_progress",
			rawInput: args,
		});
		const result = await client.callTool({ name: tool, arguments: { ...args } }, undefined, { timeout: MCP_CALL_TIMEOUT_MS, signal });
		const text = mcpResultSchema
			.parse(result)
			.content.flatMap((item) => (item.text === undefined ? [] : [item.text]))
			.join("\n");
		update(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: "completed",
			content: [{ type: "content", content: { type: "text", text } }],
		});
		return text;
	};

	const runBridgeCall = async (
		sessionId: string,
		step: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> },
		signal: AbortSignal,
	): Promise<void> => {
		const server = sessions.get(sessionId)?.mcpServers.find((entry) => BRIDGE_SERVER_RE.test(entry.name) && entry.url !== undefined);
		if (server?.url === undefined) throw new Error("the session has no pi-bridge MCP server");
		const headers = Object.fromEntries((server.headers ?? []).map((header) => [header.name, header.value]));
		const client = new Client({ name: "agy-sim", version: AGY_SIM_VERSION });
		await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
		try {
			const listed = (await client.listTools()).tools.map((tool) => tool.name);
			const direct = listed.includes(step.tool);
			let text = direct
				? await callMcpTool(sessionId, client, server.name, step.tool, step.args, signal)
				: await callMcpTool(
						sessionId,
						client,
						server.name,
						"bridge_call_tool",
						{ name: step.tool, arguments_json: JSON.stringify(step.args) },
						signal,
					);
			const callId = ESCALATED_RE.exec(text)?.[1] ?? "";
			let polls = 0;
			if (callId !== "") {
				do {
					polls += 1;
					text = await callMcpTool(sessionId, client, server.name, POLL_TOOL, { callId }, signal);
				} while (!signal.aborted && text.includes(POLL_AGAIN));
			}
			await observe({ event: "bridge", tool: step.tool, via: direct ? "direct" : "bridge_call_tool", callId, polls, result: text });
		} finally {
			await client.close();
		}
	};

	const runTurn = async (id: RpcId, sessionId: string, text: string, prompt: ActivePrompt): Promise<void> => {
		const session = sessions.get(sessionId);
		const cwd = session?.cwd ?? process.cwd();
		const turn = plan.turns.find((candidate) => text.includes(candidate.match));
		await observe({ event: "prompt", sessionId, text, geminiDir: geminiDir ?? "", matched: turn?.match ?? "(unscripted)" });
		const signal = prompt.abort.signal;
		const steps: readonly AgySimStep[] = turn?.steps ?? [{ kind: "text", text: "agy-sim has no scripted turn for this prompt." }];
		let usage: Usage | undefined;
		try {
			usage = await runSteps(sessionId, cwd, steps, signal);
		} catch (err) {
			if (active === prompt) active = undefined;
			fail(id, -32603, `agy-sim: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		if (active === prompt) active = undefined;
		respond(id, { stopReason: signal.aborted ? "cancelled" : "end_turn", ...(usage ? { usage } : {}) });
	};

	const runSteps = async (
		sessionId: string,
		cwd: string,
		steps: readonly AgySimStep[],
		signal: AbortSignal,
	): Promise<Usage | undefined> => {
		let usage: Usage | undefined;
		for (const step of steps) {
			if (signal.aborted) break;
			switch (step.kind) {
				case "thought":
					update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.text } });
					break;
				case "text":
					update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } });
					break;
				case "wait":
					await sleep(step.ms, signal);
					break;
				case "usage":
					usage = { inputTokens: step.input, outputTokens: step.output, cachedReadTokens: step.cacheRead };
					update(sessionId, { sessionUpdate: "usage_update", usage });
					break;
				case "tool":
					await emitTool(sessionId, step, step.output, step.holdMs, signal);
					break;
				case "gated": {
					const verdict = await runPreToolHooks(geminiDir, step.name, step.input, sessionId, cwd);
					await observe({ event: "hook", tool: step.name, decision: verdict.decision, reason: verdict.reason });
					if (verdict.decision === "deny") {
						toolSeq += 1;
						const toolCallId = `sim-call-${toolSeq}`;
						update(sessionId, {
							sessionUpdate: "tool_call",
							toolCallId,
							title: `Running ${step.name}`,
							kind: step.toolKind,
							status: "in_progress",
							rawInput: step.input,
						});
						update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: `denied: ${verdict.reason}` });
						break;
					}
					await emitTool(sessionId, step, step.output, 0, signal);
					break;
				}
				case "bridge":
					await runBridgeCall(sessionId, step, signal);
					break;
			}
		}
		return usage;
	};

	const handleRequest = async (id: RpcId, method: string, params: unknown): Promise<void> => {
		void observe({ event: "rpc", method });
		switch (method) {
			case "initialize":
				respond(id, {
					protocolVersion: 1,
					agentInfo: { name: "agy", title: "Antigravity simulator", version: AGY_SIM_VERSION },
					agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
					authMethods: [{ id: "oauth-personal", name: "Google" }],
				});
				return;
			case "authenticate":
				respond(id, { _meta: { antigravity: { tier: { name: AGY_SIM_TIER } } } });
				return;
			case "session/new": {
				const request = sessionNewSchema.parse(params);
				const sessionId = `sim-${randomUUID()}`;
				sessions.set(sessionId, { cwd: request.cwd, mcpServers: request.mcpServers });
				await observe({ event: "session", sessionId, cwd: request.cwd, mcpServers: request.mcpServers.map((server) => server.name) });
				respond(id, { sessionId, configOptions: [] });
				return;
			}
			case "session/load": {
				const request = sessionLoadSchema.parse(params);
				sessions.set(request.sessionId, { cwd: request.cwd, mcpServers: request.mcpServers ?? [] });
				respond(id, { configOptions: [] });
				return;
			}
			case "session/set_config_option": {
				const request = setConfigSchema.parse(params);
				await observe({ event: "config", sessionId: request.sessionId, configId: request.configId, value: request.value });
				respond(id, { configOptions: [] });
				return;
			}
			case "session/prompt": {
				const request = promptSchema.parse(params);
				const prompt: ActivePrompt = { sessionId: request.sessionId, abort: new AbortController() };
				active = prompt;
				await runTurn(id, request.sessionId, promptText(request.prompt), prompt);
				return;
			}
			case "session/close": {
				sessions.delete(sessionRefSchema.parse(params).sessionId);
				respond(id, {});
				return;
			}
			default:
				fail(id, -32601, `agy-sim does not implement ${method}`);
		}
	};

	const handleNotification = (method: string, params: unknown): void => {
		void observe({ event: "rpc", method });
		if (method !== "session/cancel") return;
		const sessionId = sessionRefSchema.parse(params).sessionId;
		if (active?.sessionId === sessionId) active.abort.abort();
	};

	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of process.stdin) {
		buffer += decoder.decode(chunk, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.trim() === "") continue;
			const frame = rpcFrameSchema.parse(JSON.parse(line));
			if (frame.method === undefined) continue;
			if (frame.id === undefined) handleNotification(frame.method, frame.params);
			else void handleRequest(frame.id, frame.method, frame.params);
		}
	}
	return 0;
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	if (argv[0] === "acp") {
		await observe({ event: "cli", argv });
		return runAcp(argv.slice(1));
	}
	await observe({ event: "cli", argv });
	if (argv[0] === "--version") {
		process.stdout.write(`agy ${AGY_SIM_VERSION}\n`);
		return 0;
	}
	if (argv[0] === "models") {
		process.stdout.write(`${MODEL_LINES.join("\n")}\n`);
		return 0;
	}
	if (argv[0] === "login" && argv[1] === "--status") {
		process.stdout.write(`Signed in as ${AGY_SIM_ACCOUNT} (oauth-personal)\n`);
		return 0;
	}
	if (argv[0] === "--print" && argv[1] === "/usage") {
		process.stdout.write(`${usageReport()}\n`);
		return 0;
	}
	process.stderr.write(`agy-sim does not implement agy ${argv.join(" ")}\n`);
	return 2;
}

if (import.meta.main) process.exit(await main());
