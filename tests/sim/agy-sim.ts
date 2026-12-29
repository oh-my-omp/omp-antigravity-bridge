import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "@oh-my-pi/omptype/zod";

export const AGY_SIM_VERSION = "1.6.0";
export const AGY_SIM_SOURCE = "agy-sim";

const MCP_SERVER_NAME = "omp";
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
	z.object({ kind: z.literal("mcp"), tool: z.enum(["SendMessage", "SubmitResult"]), args: toolInputSchema }),
]);
export type AgySimStep = z.infer<typeof stepSchema>;

const turnSchema = z.object({ match: z.string(), steps: z.array(stepSchema) });
export type AgySimTurn = z.infer<typeof turnSchema>;

const planSchema = z.object({ turns: z.array(turnSchema) });
export type AgySimPlan = z.infer<typeof planSchema>;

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
		matched: z.string(),
	}),
	z.object({
		source: z.literal(AGY_SIM_SOURCE),
		event: z.literal("mcp"),
		tool: z.string(),
		isError: z.boolean(),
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
const mcpResultSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	isError: z.boolean().optional(),
});
const sessionLoadSchema = z.object({ sessionId: z.string(), mcpServers: z.array(mcpServerSchema).optional() });
const setConfigSchema = z.object({ sessionId: z.string(), configId: z.string(), value: z.string() });
const promptSchema = z.object({ sessionId: z.string(), prompt: z.array(z.unknown()) });
const sessionRefSchema = z.object({ sessionId: z.string() });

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

type ActiveTurn = { id: RpcId; readonly steps: AgySimStep[]; readonly abort: AbortController };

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

function readPlan(): AgySimPlan {
	const file = process.env.AGY_SIM_PLAN;
	if (!file) return { turns: [] };
	return planSchema.parse(JSON.parse(readFileSync(file, "utf8")));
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

async function runAcp(): Promise<number> {
	const plan = readPlan();
	const sessions = new Map<string, readonly McpServer[]>();
	const running = new Map<string, ActiveTurn>();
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

	const emitTool = async (sessionId: string, step: Extract<AgySimStep, { kind: "tool" }>, signal: AbortSignal): Promise<void> => {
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
		await sleep(step.holdMs, signal);
		if (signal.aborted) return;
		update(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: step.output } }],
		});
	};

	const callMcpTool = async (sessionId: string, step: Extract<AgySimStep, { kind: "mcp" }>, signal: AbortSignal): Promise<void> => {
		const server = sessions.get(sessionId)?.find((entry) => entry.name === MCP_SERVER_NAME);
		if (server?.url === undefined) throw new Error(`the session has no ${MCP_SERVER_NAME} MCP server`);
		const headers = Object.fromEntries((server.headers ?? []).map((header) => [header.name, header.value]));
		const client = new Client({ name: "agy-sim", version: AGY_SIM_VERSION });
		await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
		try {
			toolSeq += 1;
			const toolCallId = `sim-call-${toolSeq}`;
			const name = `mcp_${server.name}_${step.tool}`;
			update(sessionId, {
				sessionUpdate: "tool_call",
				toolCallId,
				name,
				title: `Running ${name}`,
				kind: "other",
				status: "in_progress",
				rawInput: step.args,
			});
			const result = mcpResultSchema.parse(
				await client.callTool({ name: step.tool, arguments: { ...step.args } }, undefined, { timeout: MCP_CALL_TIMEOUT_MS, signal }),
			);
			const text = result.content.flatMap((item) => (item.text === undefined ? [] : [item.text])).join("\n");
			const isError = result.isError === true;
			update(
				sessionId,
				isError
					? { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: text }
					: {
							sessionUpdate: "tool_call_update",
							toolCallId,
							status: "completed",
							content: [{ type: "content", content: { type: "text", text } }],
						},
			);
			await observe({ event: "mcp", tool: step.tool, isError, result: text });
		} finally {
			await client.close();
		}
	};

	const runStep = async (sessionId: string, step: AgySimStep, signal: AbortSignal): Promise<Usage | undefined> => {
		switch (step.kind) {
			case "thought":
				update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.text } });
				return;
			case "text":
				update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } });
				return;
			case "wait":
				await sleep(step.ms, signal);
				return;
			case "usage": {
				const usage = { inputTokens: step.input, outputTokens: step.output, cachedReadTokens: step.cacheRead };
				update(sessionId, { sessionUpdate: "usage_update", usage });
				return usage;
			}
			case "tool":
				await emitTool(sessionId, step, signal);
				return;
			case "mcp":
				await callMcpTool(sessionId, step, signal);
				return;
		}
	};

	const runPrompt = async (id: RpcId, sessionId: string, text: string): Promise<void> => {
		const turn = plan.turns.find((candidate) => text.includes(candidate.match));
		const observed = observe({ event: "prompt", sessionId, text, matched: turn?.match ?? "(unscripted)" });
		const current = running.get(sessionId);
		if (current) {
			respond(current.id, { stopReason: "end_turn" });
			current.id = id;
			current.steps.push(...(turn?.steps ?? []));
			return;
		}
		const active: ActiveTurn = {
			id,
			steps: [...(turn?.steps ?? [{ kind: "text", text: "agy-sim has no scripted turn for this prompt." }])],
			abort: new AbortController(),
		};
		running.set(sessionId, active);
		await observed;
		const signal = active.abort.signal;
		let usage: Usage | undefined;
		try {
			for (const step of active.steps) {
				if (signal.aborted) break;
				usage = (await runStep(sessionId, step, signal)) ?? usage;
			}
		} catch (err) {
			if (!signal.aborted) {
				running.delete(sessionId);
				fail(active.id, -32603, `agy-sim: ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
		}
		running.delete(sessionId);
		respond(active.id, { stopReason: signal.aborted ? "cancelled" : "end_turn", ...(usage ? { usage } : {}) });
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
			case "session/new": {
				const request = sessionNewSchema.parse(params);
				const sessionId = `sim-${randomUUID()}`;
				sessions.set(sessionId, request.mcpServers);
				await observe({ event: "session", sessionId, cwd: request.cwd, mcpServers: request.mcpServers.map((server) => server.name) });
				respond(id, { sessionId, configOptions: [] });
				return;
			}
			case "session/load": {
				const request = sessionLoadSchema.parse(params);
				sessions.set(request.sessionId, request.mcpServers ?? []);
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
				await runPrompt(id, request.sessionId, promptText(request.prompt));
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
		running.get(sessionId)?.abort.abort();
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
	await observe({ event: "cli", argv });
	if (argv[0] === "acp") return runAcp();
	if (argv[0] === "--version") {
		process.stdout.write(`agy ${AGY_SIM_VERSION}\n`);
		return 0;
	}
	if (argv[0] === "models") {
		process.stdout.write(`${MODEL_LINES.join("\n")}\n`);
		return 0;
	}
	process.stderr.write(`agy-sim does not implement agy ${argv.join(" ")}\n`);
	return 2;
}

if (import.meta.main) process.exit(await main());
