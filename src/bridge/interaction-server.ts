import crypto from "node:crypto";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	LATEST_PROTOCOL_VERSION,
	ListToolsRequestSchema,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { AcpMcpServerConfig, BridgeLogFn } from "../contracts.ts";

export const INTERACTION_SERVER_NAME = "omp";
export const TOKEN_HEADER = "x-bridge-token";

const MAX_BODY_BYTES = 1_000_000;

export interface InteractionTool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
	call(args: Readonly<Record<string, unknown>>): Promise<string>;
}

export interface InteractionServer {
	readonly config: AcpMcpServerConfig;
	close(): Promise<void>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sameToken(received: string, expected: string): boolean {
	const a = Buffer.from(received);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clampProtocolVersionHeader(req: http.IncomingMessage): void {
	const sent = req.headers["mcp-protocol-version"];
	if (typeof sent !== "string" || SUPPORTED_PROTOCOL_VERSIONS.includes(sent)) return;
	req.headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION;
	const raw = req.rawHeaders;
	for (let i = 0; i < raw.length - 1; i += 2) {
		if (raw[i]?.toLowerCase() === "mcp-protocol-version") raw[i + 1] = LATEST_PROTOCOL_VERSION;
	}
}

async function readBoundedBody(req: http.IncomingMessage): Promise<string | undefined> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		const buf = Buffer.from(chunk);
		bytes += buf.length;
		if (bytes > MAX_BODY_BYTES) return undefined;
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function createServer(tools: () => readonly InteractionTool[], log: BridgeLogFn): Server {
	const server = new Server({ name: INTERACTION_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: tools().map(({ name, description, inputSchema }) => ({
			name,
			description,
			inputSchema: { ...inputSchema, type: "object" as const },
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const { name, arguments: args } = request.params;
		try {
			const tool = tools().find((candidate) => candidate.name === name);
			if (!tool) throw new Error(`unknown tool ${name}`);
			return { content: [{ type: "text" as const, text: await tool.call(args ?? {}) }] };
		} catch (error) {
			log("interaction-tool-failed", { name, error: errorText(error) }, "warn");
			return { content: [{ type: "text" as const, text: `Error: ${errorText(error)}` }], isError: true };
		}
	});
	return server;
}

export async function startInteractionServer(tools: () => readonly InteractionTool[], log: BridgeLogFn): Promise<InteractionServer> {
	const token = crypto.randomBytes(24).toString("hex");

	const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
		if (req.url?.split("?")[0] !== "/mcp") {
			res.writeHead(404).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const received = req.headers[TOKEN_HEADER];
		if (typeof received !== "string" || !sameToken(received, token)) {
			res.writeHead(403).end();
			return;
		}
		const body = await readBoundedBody(req);
		if (body === undefined) {
			res.writeHead(413, { connection: "close" }).end();
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			res.writeHead(400).end();
			return;
		}
		clampProtocolVersionHeader(req);
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		const server = createServer(tools, log);
		res.once("close", () => void server.close());
		await server.connect(transport);
		await transport.handleRequest(req, res, parsed);
	};

	const httpServer = http.createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			log("interaction-request-failed", { error: errorText(error) }, "warn");
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	const { promise: listening, resolve, reject } = Promise.withResolvers<void>();
	httpServer.once("error", reject);
	httpServer.listen(0, "127.0.0.1", resolve);
	await listening;
	const address = httpServer.address();
	if (typeof address !== "object" || address === null) throw new Error("the interaction MCP server has no port");

	return {
		config: {
			name: INTERACTION_SERVER_NAME,
			type: "http",
			url: `http://127.0.0.1:${address.port}/mcp`,
			headers: [{ name: TOKEN_HEADER, value: token }],
		},
		async close() {
			const { promise, resolve: closed } = Promise.withResolvers<void>();
			httpServer.close(() => closed());
			httpServer.closeAllConnections();
			await promise;
		},
	};
}
