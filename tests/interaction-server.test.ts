import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as host from "@oh-my-pi/pi-coding-agent";
import { IrcBus, type IrcReceiver } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type InteractionServer, type InteractionTool, startInteractionServer, TOKEN_HEADER } from "../src/bridge/interaction-server.ts";
import { ResultInbox, sendMessageTool } from "../src/bridge/interaction-tools.ts";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

async function serve(tools: () => readonly InteractionTool[]): Promise<InteractionServer> {
	const server = await startInteractionServer(tools, () => {});
	closers.push(() => server.close());
	return server;
}

function endpoint(server: InteractionServer): { url: string; headers: Record<string, string> } {
	const { config } = server;
	if (config.type !== "http") throw new Error("expected an HTTP MCP server");
	return { url: config.url, headers: Object.fromEntries(config.headers.map(({ name, value }) => [name, value])) };
}

async function connect(server: InteractionServer): Promise<Client> {
	const { url, headers } = endpoint(server);
	const client = new Client({ name: "test", version: "1.0.0" });
	await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
	closers.push(() => client.close());
	return client;
}

function tool(name: string, call: InteractionTool["call"]): InteractionTool {
	return {
		name,
		description: `${name} description`,
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		call,
	};
}

describe("MCP tools over HTTP", () => {
	test("lists the provider's current tools with their schema", async () => {
		let tools = [tool("first", async () => "")];
		const client = await connect(await serve(() => tools));
		expect((await client.listTools()).tools).toEqual([
			{
				name: "first",
				description: "first description",
				inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
			},
		]);
		tools = [tool("second", async () => "")];
		expect((await client.listTools()).tools.map((listed) => listed.name)).toEqual(["second"]);
	});

	test("passes arguments to the tool and returns its text", async () => {
		const client = await connect(await serve(() => [tool("echo", async (args) => JSON.stringify(args))]));
		const result = await client.callTool({ name: "echo", arguments: { text: "hi", n: 2 } });
		expect(result.content).toEqual([{ type: "text", text: '{"text":"hi","n":2}' }]);
		expect(result.isError).toBeFalsy();
	});

	test("reports a throwing tool and an unknown tool as errors with the message", async () => {
		const failing = tool("fail", async () => {
			throw new Error("disk is full");
		});
		const client = await connect(await serve(() => [failing]));
		expect(await client.callTool({ name: "fail", arguments: {} })).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "Error: disk is full" }],
		});
		expect(await client.callTool({ name: "nope", arguments: {} })).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "Error: unknown tool nope" }],
		});
	});
});

describe("raw HTTP requests", () => {
	const listRequest = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
	const accept: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };

	async function setup() {
		const server = await serve(() => [tool("only", async () => "")]);
		const { url, headers } = endpoint(server);
		return { server, url, headers: { ...accept, ...headers } };
	}

	test("rejects a missing or wrong token", async () => {
		const { url, headers } = await setup();
		const token = headers[TOKEN_HEADER] ?? "";
		const wrong = `${token.startsWith("0") ? "1" : "0"}${token.slice(1)}`;
		expect((await fetch(url, { method: "POST", headers: accept, body: listRequest })).status).toBe(403);
		for (const bad of [wrong, "short"]) {
			const response = await fetch(url, { method: "POST", headers: { ...headers, [TOKEN_HEADER]: bad }, body: listRequest });
			expect(response.status).toBe(403);
		}
	});

	test("rejects other methods, paths, bad JSON and oversized bodies", async () => {
		const { url, headers } = await setup();
		expect((await fetch(url, { headers })).status).toBe(405);
		expect((await fetch(new URL("/other", url), { method: "POST", headers, body: listRequest })).status).toBe(404);
		expect((await fetch(url, { method: "POST", headers, body: "{nope" })).status).toBe(400);
		const oversized = JSON.stringify({ padding: "x".repeat(1_000_001) });
		expect((await fetch(url, { method: "POST", headers, body: oversized })).status).toBe(413);
	});

	test("serves a client that sends an unknown protocol version", async () => {
		const { url, headers } = await setup();
		const response = await fetch(url, {
			method: "POST",
			headers: { ...headers, "mcp-protocol-version": "1999-01-01" },
			body: listRequest,
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('"name":"only"');
	});

	test("refuses connections after close", async () => {
		const server = await startInteractionServer(
			() => [],
			() => {},
		);
		const { url } = endpoint(server);
		await server.close();
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		http
			.request(url, { method: "POST", agent: false }, () => resolve(undefined))
			.on("error", (error: NodeJS.ErrnoException) => resolve(error.code))
			.end();
		expect(await promise).toBe("ECONNREFUSED");
	});
});

describe("ResultInbox", () => {
	const parameters = {
		type: "object",
		properties: { summary: { type: "string", description: "What was done" } },
		required: ["summary"],
		additionalProperties: false,
	};
	const yieldTool = { name: "yield", description: "Hand in", parameters };

	function served(inbox: ResultInbox) {
		return serve(() => {
			const submit = inbox.tool();
			return submit ? [submit] : [];
		});
	}

	test("SubmitResult takes the declared yield schema and records each call once", async () => {
		const inbox = new ResultInbox();
		inbox.observe([yieldTool], () => []);
		const client = await connect(await served(inbox));
		const [listed] = (await client.listTools()).tools;
		expect(listed?.name).toBe("SubmitResult");
		expect(listed?.inputSchema).toEqual({ ...parameters, type: "object" });
		await client.callTool({ name: "SubmitResult", arguments: { summary: "done" } });
		expect(inbox.take()).toMatchObject([{ name: "yield", arguments: { summary: "done" } }]);
		expect(inbox.take()).toEqual([]);
	});

	test("uses the registered yield tool when the request declares none", async () => {
		const inbox = new ResultInbox();
		inbox.observe([{ name: "read", description: "Read", parameters: { type: "object" } }], () => [yieldTool]);
		const client = await connect(await served(inbox));
		const [listed] = (await client.listTools()).tools;
		expect(listed?.name).toBe("SubmitResult");
		expect(listed?.inputSchema).toEqual({ ...parameters, type: "object" });
	});
});

describe("sendMessageTool", () => {
	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function messenger(): InteractionTool {
		return sendMessageTool(
			stubExtensionApi({ pi: { ...host, settings: host.Settings.isolated() } }),
			stubExtensionContext({
				cwd: os.tmpdir(),
				agent: { id: "Worker", name: "Worker", kind: "sub", depth: 1, parentId: "Main" },
				sessionManager: host.SessionManager.inMemory(os.tmpdir()),
			}),
		);
	}

	test("refuses an empty recipient or message", async () => {
		const send = messenger();
		await expect(send.call({ to: "  ", message: "hi" })).rejects.toThrow("`to` must name an OMP agent id");
		await expect(send.call({ message: "hi" })).rejects.toThrow("`to` must name an OMP agent id");
		await expect(send.call({ to: "Main", message: " " })).rejects.toThrow("`message` must not be empty");
	});

	test("reports an undeliverable message as an error over HTTP", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
		registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Main", session: null });
		const client = await connect(await serve(() => [messenger()]));
		expect(await client.callTool({ name: "SendMessage", arguments: { to: "Main", message: "report ready" } })).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("Failed: Main is not running") }],
		});
	});

	test("delivers to a registered agent under the sender's id", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
		registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Main", session: null });
		const received: Parameters<IrcReceiver>[0][] = [];
		const detach = IrcBus.global().attachReceiver("Main", (message) => void received.push(message));
		try {
			await messenger().call({ to: " Main ", message: "report ready" });
		} finally {
			detach();
		}
		expect(received).toMatchObject([{ from: "Worker", to: "Main", body: "report ready" }]);
	});
});
