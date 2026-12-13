import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	LATEST_PROTOCOL_VERSION,
	ListToolsRequestSchema,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { ApprovalDecision, ApprovalPark, ApprovalRequestPayload, BridgeLogFn, McpBridgeDeps, McpServerHandle } from "../contracts.ts";
import { GATED_AGY_TOOL_SET, parseApprovalRequestBody } from "./approval-hook.ts";

const BRIDGE_MCP_KEY = "pi-antigravity-bridge";
const MAX_BODY_BYTES = 1_000_000;
const DELIVERED_RETENTION_MS = 60_000;

export const TOKEN_HEADER = "x-bridge-token";
export const APPROVAL_PARK_TIMEOUT_MS = 480_000;
export const APPROVAL_POLL_WAIT_MS = 25_000;

export interface McpStartResult {
	readonly ok: boolean;
	readonly port?: number;
	readonly handle?: McpServerHandle;
	readonly reason?: string;
}

export interface ExitCleanupOptions {
	readonly signals?: readonly NodeJS.Signals[];
	readonly hasHostListener?: (sig: NodeJS.Signals) => boolean;
}

export interface McpServerOptions {
	readonly preferredPort?: number;
	readonly log?: BridgeLogFn;
	readonly approvalTimeoutMs?: number;
	readonly approvalPollWaitMs?: number;
	readonly configDir?: string;
	readonly baseDirForSweep?: string;
	readonly addDirConfig?: boolean;
}

interface ParkedApprovalEntry {
	readonly payload: ApprovalRequestPayload;
	readonly since: number;
	readonly decision: Promise<ApprovalDecision>;
	readonly settle: (decision: ApprovalDecision) => void;
	readonly timer: ReturnType<typeof setTimeout>;
	cleanupTimer?: ReturnType<typeof setTimeout>;
	terminal?: ApprovalDecision;
}

export interface ManagedApprovalPark extends ApprovalPark {
	peek(ticket: string): { readonly exists: boolean; readonly terminal?: ApprovalDecision; readonly tool?: string };
	waitForDecision(
		ticket: string,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<
		{ readonly status: "missing" } | { readonly status: "pending" } | { readonly status: "resolved"; readonly decision: ApprovalDecision }
	>;
	consume(ticket: string): ApprovalDecision | undefined;
}

export function createApprovalPark(onTimeout?: (ticket: string, payload: ApprovalRequestPayload) => void): ManagedApprovalPark {
	const entries = new Map<string, ParkedApprovalEntry>();

	const resolveEntry = (ticket: string, decision: ApprovalDecision): boolean => {
		const entry = entries.get(ticket);
		if (!entry || entry.terminal !== undefined) return false;
		entry.terminal = decision;
		clearTimeout(entry.timer);
		entry.settle(decision);
		entry.cleanupTimer = setTimeout(() => {
			entries.delete(ticket);
		}, DELIVERED_RETENTION_MS);
		entry.cleanupTimer.unref?.();
		return true;
	};

	const consume = (ticket: string): ApprovalDecision | undefined => {
		const entry = entries.get(ticket);
		if (!entry || entry.terminal === undefined) return undefined;
		if (entry.cleanupTimer !== undefined) clearTimeout(entry.cleanupTimer);
		entries.delete(ticket);
		return entry.terminal;
	};

	return {
		has(ticket) {
			const entry = entries.get(ticket);
			return entry !== undefined && entry.terminal === undefined;
		},
		park(payload, timeoutMs) {
			const ticket = crypto.randomUUID();
			let settle!: (decision: ApprovalDecision) => void;
			const decision = new Promise<ApprovalDecision>((resolve) => {
				settle = resolve;
			});
			const timer = setTimeout(() => {
				const reason = `approval gate timed out after ${Math.round(timeoutMs / 1000)}s`;
				if (resolveEntry(ticket, { allow: false, reason })) {
					onTimeout?.(ticket, payload);
				}
			}, timeoutMs);
			timer.unref?.();
			entries.set(ticket, { payload, since: Date.now(), decision, settle, timer });
			return { ticket, decision };
		},
		resolve(ticket, decision) {
			return resolveEntry(ticket, decision);
		},
		failAll(reason) {
			for (const [ticket, entry] of [...entries]) {
				if (entry.terminal !== undefined) continue;
				resolveEntry(ticket, { allow: false, reason });
			}
		},
		peek(ticket) {
			const entry = entries.get(ticket);
			if (!entry) return { exists: false };
			return { exists: true, terminal: entry.terminal, tool: entry.payload.tool };
		},
		consume,
		async waitForDecision(ticket, waitMs, signal) {
			const entry = entries.get(ticket);
			if (!entry) return { status: "missing" };
			if (entry.terminal !== undefined) {
				const decision = consume(ticket);
				return decision ? { status: "resolved", decision } : { status: "missing" };
			}
			if (waitMs <= 0 || signal?.aborted) {
				return { status: "pending" };
			}
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", finish);
					resolve();
				};
				const timer = setTimeout(finish, waitMs);
				timer.unref?.();
				signal?.addEventListener("abort", finish, { once: true });
				void entry.decision.then(finish);
			});
			if (signal?.aborted) return { status: "pending" };
			const after = entries.get(ticket);
			if (!after) return { status: "missing" };
			if (after.terminal !== undefined) {
				const decision = consume(ticket);
				return decision ? { status: "resolved", decision } : { status: "missing" };
			}
			return { status: "pending" };
		},
	};
}

function isErrnoWithCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isErrnoWithCode(error, "EPERM");
	}
}

export function sweepStaleBridgeDirs(baseDir: string, alive: (pid: number) => boolean = isPidAlive): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(baseDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const match = /^agy-mcp-(\d+)(?:-t\d+)?$/.exec(name);
		if (!match?.[1]) continue;
		const pid = Number(match[1]);
		if (pid === process.pid) continue;
		if (alive(pid)) continue;
		try {
			fs.rmSync(path.join(baseDir, name), { recursive: true, force: true });
		} catch {}
	}
}

export function bridgeMcpConfigPath(configDir: string): string {
	return path.join(configDir, ".agents", "mcp_config.json");
}

export function writeBridgeMcpConfig(configDir: string, port: number, token: string): string {
	const cfgPath = bridgeMcpConfigPath(configDir);
	fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
	const cfg = {
		mcpServers: {
			[BRIDGE_MCP_KEY]: {
				serverUrl: `http://127.0.0.1:${port}/mcp`,
				headers: { [TOKEN_HEADER]: token },
			},
		},
	};
	const tmp = `${cfgPath}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, cfgPath);
	} catch (error) {
		try {
			fs.unlinkSync(tmp);
		} catch {}
		throw error;
	}
	return cfgPath;
}

export function removeBridgeMcpConfig(configDir: string): void {
	try {
		fs.rmSync(configDir, { recursive: true, force: true });
	} catch {}
}

export function registerExitCleanup(cleanup: () => void, opts: ExitCleanupOptions = {}): () => void {
	const signals = opts.signals ?? ["SIGINT", "SIGTERM"];
	const hasHostListener = opts.hasHostListener ?? ((sig) => process.listenerCount(sig) > 0);
	const onExit = (): void => cleanup();
	process.once("exit", onExit);

	const installed: Array<{ readonly sig: NodeJS.Signals; readonly handler: () => void }> = [];
	for (const sig of signals) {
		if (hasHostListener(sig)) continue;
		const handler = (): void => {
			cleanup();
			process.removeListener(sig, handler);
			if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
		};
		process.once(sig, handler);
		installed.push({ sig, handler });
	}

	return (): void => {
		process.removeListener("exit", onExit);
		for (const { sig, handler } of installed) process.removeListener(sig, handler);
	};
}

function clampProtocolVersionHeader(req: http.IncomingMessage): void {
	const sent = req.headers["mcp-protocol-version"];
	if (typeof sent !== "string" || SUPPORTED_PROTOCOL_VERSIONS.includes(sent)) return;
	req.headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION;
	const raw = req.rawHeaders;
	for (let i = 0; i < raw.length - 1; i += 2) {
		if (raw[i]?.toLowerCase() === "mcp-protocol-version") {
			raw[i + 1] = LATEST_PROTOCOL_VERSION;
		}
	}
}

function sameToken(received: string, expected: string): boolean {
	const a = Buffer.from(received);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function formatDecisionJson(decision: ApprovalDecision): string {
	return decision.allow ? JSON.stringify({ decision: "allow" }) : JSON.stringify({ decision: "deny", reason: decision.reason });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBoundedBody(req: http.IncomingMessage): Promise<string | null> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of req) {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
		bytes += buf.length;
		if (bytes > MAX_BODY_BYTES) return null;
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parsePollWaitMs(rawUrl: string | undefined, defaultWaitMs: number): number {
	if (!rawUrl) return defaultWaitMs;
	const qIndex = rawUrl.indexOf("?");
	if (qIndex < 0) return defaultWaitMs;
	const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
	const raw = params.get("waitMs");
	if (raw === null) return defaultWaitMs;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return defaultWaitMs;
	return Math.min(defaultWaitMs, Math.floor(parsed));
}

export async function startMcpServer(deps: McpBridgeDeps, opts: McpServerOptions = {}): Promise<McpStartResult> {
	const log: BridgeLogFn = opts.log ?? (() => {});
	const approvalTimeoutMs = opts.approvalTimeoutMs ?? APPROVAL_PARK_TIMEOUT_MS;
	const approvalPollWaitMs = opts.approvalPollWaitMs ?? APPROVAL_POLL_WAIT_MS;
	const token = crypto.randomUUID();
	const routes = new Map<string, McpBridgeDeps>();
	const activePolls = new Set<Promise<void>>();

	if (opts.baseDirForSweep) {
		sweepStaleBridgeDirs(opts.baseDirForSweep);
	}

	const approvals = createApprovalPark((ticket, payload) => {
		log("approval-timeout", { ticket, tool: payload.tool }, "warn");
	});

	const surfaceFor = (req: http.IncomingMessage): McpBridgeDeps | null => {
		const received = req.headers[TOKEN_HEADER];
		if (typeof received !== "string" || received.length === 0) return null;
		if (sameToken(received, token)) return deps;
		for (const [routeToken, routeDeps] of routes) {
			if (sameToken(received, routeToken)) return routeDeps;
		}
		return null;
	};

	const makeServer = (surface: McpBridgeDeps, signal: AbortSignal): Server => {
		const server = new Server({ name: BRIDGE_MCP_KEY, version: "0.1.0" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => {
			const tools = surface.listTools().map((tool) => ({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
			}));
			log("list-tools", { count: tools.length }, "debug");
			return { tools };
		});
		server.setRequestHandler(CallToolRequestSchema, async (request) => {
			const { name, arguments: rawArgs } = request.params;
			const callId = crypto.randomUUID();
			const args: Readonly<Record<string, unknown>> = isPlainRecord(rawArgs) ? rawArgs : {};
			log("call-tool", { name, callId }, "debug");
			try {
				const result = await surface.onToolCall(callId, name, args, signal);
				const content =
					result.content.length > 0
						? result.content.map((item) =>
								item.type === "text"
									? { type: "text" as const, text: item.text }
									: { type: "image" as const, data: item.data, mimeType: item.mimeType },
							)
						: [{ type: "text" as const, text: "(no output)" }];
				log("call-tool-ok", { name, callId }, "debug");
				return { content, isError: result.isError ?? false };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log("call-tool-fail", { name, callId, message }, "warn");
				return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
			}
		});
		return server;
	};

	const denyDirect = (res: http.ServerResponse, reason: string): void => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(formatDecisionJson({ allow: false, reason }));
	};

	const handleApprovalRoute = async (req: http.IncomingMessage, res: http.ServerResponse, route: string): Promise<void> => {
		const surface = surfaceFor(req);
		if (!surface) {
			log("unauthorized", { url: req.url }, "warn");
			res.writeHead(403, { "content-type": "application/json" }).end('{"error":"forbidden"}');
			return;
		}
		if (req.method === "POST" && route === "/approval") {
			const body = await readBoundedBody(req);
			if (body === null) {
				res.writeHead(413, { "content-type": "application/json", connection: "close" }).end('{"error":"payload too large"}');
				return;
			}
			let parsedBody: unknown;
			try {
				parsedBody = JSON.parse(body);
			} catch {
				res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid payload"}');
				return;
			}
			const payload = parseApprovalRequestBody(parsedBody);
			if (!payload) {
				res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid payload"}');
				return;
			}
			if (!GATED_AGY_TOOL_SET.has(payload.tool)) {
				log("approval-ungated", { tool: payload.tool }, "warn");
				denyDirect(res, `tool ${payload.tool} is not in the approval matcher set`);
				return;
			}
			if (typeof surface.onApproval !== "function") {
				log("approval-unwired", { tool: payload.tool }, "warn");
				denyDirect(res, "approval gate is not wired; denying");
				return;
			}
			const { ticket } = approvals.park(payload, approvalTimeoutMs);
			log("approval-parked", { ticket, tool: payload.tool }, "debug");
			try {
				surface.onApproval(ticket, payload);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log("approval-onapproval-fail", { ticket, message }, "error");
				approvals.resolve(ticket, { allow: false, reason: "approval gate internal error" });
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ticket }));
			return;
		}
		if (req.method === "GET" && route.startsWith("/approval/")) {
			let ticket: string;
			try {
				ticket = decodeURIComponent(route.slice("/approval/".length));
			} catch {
				res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid ticket"}');
				return;
			}
			const ac = new AbortController();
			const onClose = () => {
				if (!res.writableEnded) ac.abort();
			};
			req.on("aborted", onClose);
			res.on("close", onClose);
			const waitMs = parsePollWaitMs(req.url, approvalPollWaitMs);
			let releasePoll!: () => void;
			const pollDone = new Promise<void>((resolve) => {
				releasePoll = resolve;
			});
			activePolls.add(pollDone);
			try {
				const result = await approvals.waitForDecision(ticket, waitMs, ac.signal);
				req.removeListener("aborted", onClose);
				res.removeListener("close", onClose);
				if (res.writableEnded || ac.signal.aborted) return;
				if (result.status === "missing") {
					res.writeHead(404, { "content-type": "application/json" }).end('{"error":"unknown ticket"}');
					return;
				}
				if (result.status === "resolved") {
					log("approval-delivered", { ticket, allow: result.decision.allow }, "debug");
					res.writeHead(200, { "content-type": "application/json", connection: "close" });
					await new Promise<void>((done) => res.end(formatDecisionJson(result.decision), () => done()));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				await new Promise<void>((done) => res.end(JSON.stringify({ status: "pending" }), () => done()));
				return;
			} finally {
				activePolls.delete(pollDone);
				releasePoll();
			}
		}
		res.writeHead(405).end();
	};

	return new Promise<McpStartResult>((resolve) => {
		let settled = false;
		const finish = (result: McpStartResult): void => {
			if (settled) return;
			settled = true;
			resolve(result);
		};

		const httpServer = http.createServer(async (req, res) => {
			req.on("error", (error) => {
				log("request-error", { message: error instanceof Error ? error.message : String(error) }, "warn");
				try {
					if (!res.headersSent) res.writeHead(400).end();
					else res.end();
				} catch {}
			});
			try {
				if (req.url?.includes("/.well-known/")) {
					res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
					return;
				}
				const route = (req.url ?? "").split("?")[0] ?? "";
				if (route === "/approval" || route.startsWith("/approval/")) {
					await handleApprovalRoute(req, res, route);
					return;
				}
				if (req.method !== "POST") {
					res.writeHead(405).end();
					return;
				}
				const surface = surfaceFor(req);
				if (!surface) {
					log("unauthorized", { url: req.url }, "warn");
					res.writeHead(403, { "content-type": "application/json" }).end('{"error":"forbidden"}');
					return;
				}
				const body = await readBoundedBody(req);
				if (body === null) {
					res.writeHead(413, { "content-type": "application/json", connection: "close" }).end('{"error":"payload too large"}');
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(body);
				} catch {
					res.writeHead(400).end("invalid json");
					return;
				}
				clampProtocolVersionHeader(req);
				const ac = new AbortController();
				req.on("aborted", () => ac.abort());
				res.on("close", () => {
					if (!res.writableEnded) ac.abort();
				});
				try {
					const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
					transport.onerror = (error: Error) => log("transport-error", { message: error.message }, "warn");
					const server = makeServer(surface, ac.signal);
					await server.connect(transport);
					await transport.handleRequest(req, res, parsed);
				} catch (error) {
					log("handle-request-error", { message: error instanceof Error ? error.message : String(error) }, "error");
					if (!res.headersSent) res.writeHead(500).end();
				}
			} catch (error) {
				log("request-handler-error", { message: error instanceof Error ? error.message : String(error) }, "error");
				try {
					if (!res.headersSent) res.writeHead(500).end();
				} catch {}
			}
		});

		httpServer.on("error", (error) => {
			const message = error instanceof Error ? error.message : String(error);
			log("http-error", { message }, "error");
			finish({ ok: false, reason: `http server error: ${message}` });
		});

		httpServer.listen(opts.preferredPort ?? 0, "127.0.0.1", () => {
			const addr = httpServer.address();
			const port = typeof addr === "object" && addr !== null ? addr.port : 0;
			if (!port) {
				finish({ ok: false, reason: "failed to bind" });
				return;
			}
			const configDir = opts.configDir;
			let disposeExitCleanup: (() => void) | undefined;
			if (configDir && opts.addDirConfig !== false) {
				try {
					const cfgPath = writeBridgeMcpConfig(configDir, port, token);
					log("bridge-config-written", { port, path: cfgPath }, "debug");
					disposeExitCleanup = registerExitCleanup(() => removeBridgeMcpConfig(configDir));
				} catch (error) {
					log("bridge-config-write-failed", { message: error instanceof Error ? error.message : String(error) }, "warn");
				}
			}
			log("listening", { port }, "info");
			const handle: McpServerHandle = {
				port,
				token,
				approvals,
				addRoute(routeDeps) {
					const routeToken = crypto.randomBytes(24).toString("hex");
					routes.set(routeToken, routeDeps);
					return {
						token: routeToken,
						remove() {
							routes.delete(routeToken);
						},
					};
				},
				async close() {
					approvals.failAll("approval gate bridge shut down");
					routes.clear();
					if (activePolls.size > 0) {
						let flushTimer: ReturnType<typeof setTimeout> | undefined;
						await Promise.race([
							Promise.allSettled([...activePolls]),
							new Promise<void>((done) => {
								flushTimer = setTimeout(done, 200);
								flushTimer.unref?.();
							}),
						]);
						if (flushTimer !== undefined) clearTimeout(flushTimer);
					}
					const closed = new Promise<void>((done) => httpServer.close(() => done()));
					httpServer.closeAllConnections?.();
					await closed;
					if (configDir && opts.addDirConfig !== false) {
						removeBridgeMcpConfig(configDir);
						disposeExitCleanup?.();
						log("bridge-config-removed", { port }, "debug");
					}
					log("closed", { port }, "info");
				},
			};
			finish({ ok: true, port, handle });
		});
	});
}
