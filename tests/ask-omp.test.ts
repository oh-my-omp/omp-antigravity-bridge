import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const SERVER = join(import.meta.dir, "..", "src", "ask-omp", "server.ts");

const FAKE_OMP = `#!/usr/bin/env bun
import { appendFileSync, existsSync } from "node:fs";
const prompt = await Bun.stdin.text();
const log = process.env.FAKE_OMP_LOG;
const record = { argv: process.argv.slice(2), stdin: prompt, bunBeBun: process.env.BUN_BE_BUN !== undefined, pid: process.pid };
appendFileSync(log, JSON.stringify(record) + "\\n");
const [command, ...rest] = prompt.split(" ");
if (command === "fail") {
	process.stderr.write("model quota exhausted\\n");
	process.exit(3);
}
if (command === "hang") {
	while (existsSync(log)) await Bun.sleep(20);
	process.exit(1);
}
if (command === "wait") {
	const release = rest.join(" ");
	while (!existsSync(release)) {
		if (!existsSync(log)) process.exit(1);
		await Bun.sleep(10);
	}
}
process.stdout.write("answer to " + command + "\\n");
`;

interface Invocation {
	readonly argv: readonly string[];
	readonly stdin: string;
	readonly bunBeBun: boolean;
	readonly pid: number;
}

interface Reply {
	readonly text: string;
	readonly isError: boolean;
}

let dir: string;
let log: string;
let client: Client;

function isInvocation(value: unknown): value is Invocation {
	return (
		typeof value === "object" &&
		value !== null &&
		"argv" in value &&
		Array.isArray(value.argv) &&
		"stdin" in value &&
		typeof value.stdin === "string" &&
		"bunBeBun" in value &&
		typeof value.bunBeBun === "boolean" &&
		"pid" in value &&
		typeof value.pid === "number"
	);
}

function invocations(): Invocation[] {
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const value: unknown = JSON.parse(line);
			if (!isInvocation(value)) throw new Error(`unexpected fake omp record: ${line}`);
			return value;
		});
}

function flag(invocation: Invocation | undefined, name: string): string | undefined {
	const at = invocation?.argv.indexOf(name) ?? -1;
	return at < 0 ? undefined : invocation?.argv[at + 1];
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 4_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

async function call(name: string, args: Record<string, string>): Promise<Reply> {
	const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	return { text, isError: result.isError === true };
}

function conversationOf(reply: Reply): string {
	const id = /\[omp conversation: ([0-9a-f-]{36})\]/.exec(reply.text)?.[1];
	if (id === undefined) throw new Error(`no conversation id in: ${reply.text}`);
	return id;
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "ask-omp-"));
	log = join(dir, "invocations.jsonl");
	const fake = join(dir, "omp");
	writeFileSync(fake, FAKE_OMP);
	chmodSync(fake, 0o755);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "BUN_BE_BUN") env[key] = value;
	}
	env.PATH = `${dir}${delimiter}${env.PATH ?? ""}`;
	env.FAKE_OMP_LOG = log;
	client = new Client({ name: "ask-omp-test", version: "1.0.0" });
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], cwd: dir, env }));
});

afterEach(async () => {
	await client.close();
	for (const { pid } of invocations()) {
		if (alive(pid)) process.kill(pid, "SIGKILL");
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("AskOmp MCP server", () => {
	test("returns omp's answer with a conversation id", async () => {
		const reply = await call("AskOmp", { prompt: "review this plan", model: "anthropic/claude-haiku-5-5" });

		expect(reply.isError).toBe(false);
		expect(reply.text).toContain("answer to review");
		const [run] = invocations();
		expect(run?.stdin).toBe("review this plan");
		expect(run?.bunBeBun).toBe(false);
		expect(run?.argv).toContain("-p");
		expect(flag(run, "--model")).toBe("anthropic/claude-haiku-5-5");
		expect(flag(run, "--approval-mode")).toBe("yolo");
		expect(flag(run, "--session-id")).toBe(conversationOf(reply));
	});

	test("reports a failing omp with its exit code and stderr", async () => {
		const reply = await call("AskOmp", { prompt: "fail now" });

		expect(reply.isError).toBe(true);
		expect(reply.text).toContain("exit code 3");
		expect(reply.text).toContain("model quota exhausted");
	});

	test("continues a conversation in the same omp session", async () => {
		const first = conversationOf(await call("AskOmp", { prompt: "first question" }));
		const second = await call("AskOmp", { prompt: "second question", conversation: first });

		expect(second.isError).toBe(false);
		expect(conversationOf(second)).toBe(first);
		expect(invocations().map((run) => flag(run, "--session-id"))).toEqual([first, first]);
	});

	test("refuses a conversation id that is not a UUID", async () => {
		const reply = await call("AskOmp", { prompt: "hello", conversation: "../../other-session" });

		expect(reply.isError).toBe(true);
		expect(reply.text).toContain("not a conversation id");
		expect(invocations()).toEqual([]);
	});

	test("refuses a second question while the conversation is running, and delivers its answer later", async () => {
		const conversation = randomUUID();
		const release = join(dir, "release");
		const first = call("AskOmp", { prompt: `wait ${release}`, conversation });
		await until(() => invocations().length === 1);

		const second = await call("AskOmp", { prompt: "another", conversation });
		expect(second.isError).toBe(true);
		expect(second.text).toContain("AskOmpResult");

		const result = call("AskOmpResult", { conversation });
		writeFileSync(release, "");
		for (const reply of await Promise.all([first, result])) {
			expect(reply.isError).toBe(false);
			expect(reply.text).toContain("answer to wait");
			expect(conversationOf(reply)).toBe(conversation);
		}
		expect(invocations()).toHaveLength(1);
	});

	test("starts only one omp for two questions sent to a conversation at the same moment", async () => {
		const conversation = randomUUID();
		const release = join(dir, "release");
		const calls = [
			call("AskOmp", { prompt: `wait ${release}`, conversation }),
			call("AskOmp", { prompt: `wait ${release}`, conversation }),
		];

		const refused = await Promise.race(calls);
		writeFileSync(release, "");
		const replies = await Promise.all(calls);

		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("AskOmpResult");
		expect(replies.filter((reply) => !reply.isError)).toHaveLength(1);
		expect(invocations()).toHaveLength(1);
	});

	test("ends a running omp when the client closes", async () => {
		const pending = call("AskOmp", { prompt: "hang forever" }).catch(() => undefined);
		await until(() => invocations().length === 1);
		const [run] = invocations();
		if (run === undefined) throw new Error("fake omp did not start");

		await client.close();
		await pending;

		await until(() => !alive(run.pid));
	});
});
