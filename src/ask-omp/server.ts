import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ASK_PROMPT_DESCRIPTION } from "../ask-prompt.ts";

const WAIT_MS = 150_000;
const STDERR_TAIL_CHARS = 4_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface Run {
	readonly answer: Promise<string>;
	readonly child: ChildProcess;
}

const runs = new Map<string, Run>();

const TOOLS = [
	{
		name: "AskOmp",
		description:
			"Ask omp, a separate coding agent with its own models, for a decision, a second opinion or a self-contained task. It runs as its own omp process in this workspace, edits files and runs commands without asking, and sees nothing of this conversation. Returns the answer, or a conversation id to pass to AskOmpResult when omp needs longer.",
		inputSchema: {
			type: "object" as const,
			properties: {
				prompt: { type: "string", description: ASK_PROMPT_DESCRIPTION },
				model: { type: "string", description: "omp model to use, e.g. `anthropic/claude-haiku-5-5`. Omit for omp's default." },
				conversation: {
					type: "string",
					description: "Conversation id from an earlier AskOmp answer, to continue it. Omit to start a new one.",
				},
			},
			required: ["prompt"],
			additionalProperties: false,
		},
	},
	{
		name: "AskOmpResult",
		description: "Wait for the answer of an AskOmp call that is still running. Call it again while it reports that omp is still working.",
		inputSchema: {
			type: "object" as const,
			properties: { conversation: { type: "string", description: "The conversation id AskOmp returned." } },
			required: ["conversation"],
			additionalProperties: false,
		},
	},
];

function text(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`\`${name}\` must be a non-empty string`);
	return value;
}

function start(prompt: string, model: string | undefined, conversation: string): Run {
	const { BUN_BE_BUN: asRuntime, ...env } = process.env;
	const args = ["-p", "--session-id", conversation, "--approval-mode", "yolo"];
	if (model !== undefined) args.push("--model", model);
	const child = spawn(asRuntime ? process.execPath : "omp", args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
	});
	child.once("error", reject);
	child.once("close", (code, signal) => {
		if (code === 0) resolve(stdout.trim());
		else reject(new Error(`omp ended with ${signal ?? `exit code ${code}`}\n${stdout.trim()}\n${stderr.trim()}`.trim()));
	});
	child.stdin.on("error", () => {});
	child.stdin.end(prompt);
	promise.catch(() => {});
	return { answer: promise, child };
}

async function answerOf(conversation: string, run: Run): Promise<string> {
	const { promise: elapsed, resolve } = Promise.withResolvers<undefined>();
	const timer = setTimeout(resolve, WAIT_MS, undefined);
	let settled = true;
	try {
		const answer = await Promise.race([run.answer, elapsed]);
		if (answer === undefined) {
			settled = false;
			return `omp is still working. Call AskOmpResult with conversation "${conversation}".`;
		}
		return `${answer}\n\n[omp conversation: ${conversation}]`;
	} finally {
		clearTimeout(timer);
		if (settled) runs.delete(conversation);
	}
}

async function call(name: string, args: Readonly<Record<string, unknown>>): Promise<string> {
	switch (name) {
		case "AskOmp": {
			const prompt = text(args.prompt, "prompt");
			const model = args.model === undefined ? undefined : text(args.model, "model");
			const conversation = args.conversation === undefined ? randomUUID() : text(args.conversation, "conversation");
			if (!UUID.test(conversation)) throw new Error(`"${conversation}" is not a conversation id returned by AskOmp`);
			if (runs.has(conversation)) throw new Error("omp still owes an answer in this conversation; call AskOmpResult first");
			const run = start(prompt, model, conversation);
			runs.set(conversation, run);
			return answerOf(conversation, run);
		}
		case "AskOmpResult": {
			const conversation = text(args.conversation, "conversation");
			const run = runs.get(conversation);
			if (!run) throw new Error(`no omp run is pending for conversation "${conversation}"`);
			return answerOf(conversation, run);
		}
		default:
			throw new Error(`unknown tool ${name}`);
	}
}

const server = new Server({ name: "ask-omp", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
	try {
		return { content: [{ type: "text" as const, text: await call(params.name, params.arguments ?? {}) }] };
	} catch (error) {
		return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
	}
});

const stop = (): void => {
	for (const { child } of runs.values()) child.kill("SIGTERM");
	process.exit(0);
};
process.stdin.once("end", stop).once("close", stop);
process.once("SIGTERM", stop).once("SIGINT", stop);
await server.connect(new StdioServerTransport());
