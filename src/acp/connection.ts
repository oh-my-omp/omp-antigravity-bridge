import { type ChildProcess, spawn } from "node:child_process";
import type { AcpMcpServerConfig, BridgeLogFn, PromptImageBlock, PromptResourceBlock, UsageCounters } from "../contracts.ts";
import { parseAcpTurnUsage } from "./events.ts";
import { JsonRpcResponseError, JsonRpcSession, JsonRpcTimeoutError } from "./jsonrpc.ts";

const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_OP_TIMEOUT_MS = 20_000;
const HISTORY_URI = "urn:omp-antigravity-bridge:history:v1";

export interface AcpExitInfo {
	readonly code: number | null;
	readonly signal: string | null;
	readonly stderrTail: string;
}

export interface AcpSessionInfo {
	readonly sessionId: string;
}

export interface AcpPromptResult {
	readonly stopReason: string;
	readonly usage?: UsageCounters;
}

export class AcpAuthError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AcpAuthError";
	}
}

export interface AcpConnectionOptions {
	readonly cwd: string;
	readonly bin: string;
	readonly binArgs?: readonly string[];
	readonly extraEnv?: Readonly<Record<string, string>>;
	readonly log?: BridgeLogFn;
	readonly onUpdate: (sessionId: string | null, update: unknown) => void;
	readonly onExit: (info: AcpExitInfo) => void;
	readonly mcpServers?: () => readonly AcpMcpServerConfig[];
	readonly sessionOpTimeoutMs?: number | (() => number);
	readonly initTimeoutMs?: number;
	readonly maxFrameBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowAnswer(params: unknown): { readonly outcome: Readonly<Record<string, string>> } {
	const offered = isRecord(params) && Array.isArray(params.options) ? params.options.filter(isRecord) : [];
	const chosen = offered.find((option) => typeof option.kind === "string" && option.kind.startsWith("allow")) ?? offered[0];
	return typeof chosen?.optionId === "string"
		? { outcome: { outcome: "selected", optionId: chosen.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

export function buildPromptBlocks(
	text: string,
	images: readonly PromptImageBlock[] = [],
	resources: readonly PromptResourceBlock[] = [],
): readonly Readonly<Record<string, unknown>>[] {
	const requestFirst = resources.some((resource) => resource.uri === HISTORY_URI);
	const requestBlock: Readonly<Record<string, unknown>> = { type: "text", text };
	const blocks: Record<string, unknown>[] = images.map((image) => ({
		type: "image",
		data: image.data,
		mimeType: image.mimeType,
	}));
	if (requestFirst) blocks.push(requestBlock);
	for (const resource of resources) {
		blocks.push({
			type: "resource",
			resource: {
				uri: resource.uri,
				mimeType: resource.mimeType ?? "text/markdown",
				text: resource.text,
			},
		});
	}
	if (!requestFirst) blocks.push(requestBlock);
	return blocks;
}

export function translateAcpError(method: string, err: unknown): Error {
	if (err instanceof AcpAuthError) return err;
	if (err instanceof JsonRpcTimeoutError) {
		if (method === "session/new" || method === "session/load") {
			const hint = "initialize succeeded, so agy acp is running; check network/proxy reachability to Google APIs or agy sign-in";
			if (err.message.includes(hint)) return err;
			return new JsonRpcTimeoutError(err.method, err.timeoutMs, `${err.message} (${hint})`);
		}
		return err;
	}
	if (err instanceof JsonRpcResponseError) {
		if (err.code === -32000) {
			const detail = isRecord(err.data) && typeof err.data.message === "string" ? err.data.message : err.message;
			return new AcpAuthError(
				`ACP authentication required for ${method}: ${detail}. Run agy in your terminal and complete Google sign-in, then restart.`,
			);
		}
		return err;
	}
	if (err instanceof Error) return err;
	return new Error(`ACP ${method} failed: ${String(err)}`);
}

export class AcpConnection {
	readonly #opts: AcpConnectionOptions;
	#child: ChildProcess | undefined;
	#rpc: JsonRpcSession | undefined;
	#stderrTail = "";
	#exited = false;
	#killed = false;
	#suppressUpdates = false;
	#updateSessionId: string | null = null;
	readonly #heldSessions = new Set<string>();

	constructor(opts: AcpConnectionOptions) {
		this.#opts = opts;
	}

	get alive(): boolean {
		return this.#child !== undefined && !this.#exited && !this.#killed;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get stderrTail(): string {
		return this.#stderrTail;
	}

	set updateSuppression(flag: boolean) {
		this.#suppressUpdates = flag;
	}

	async start(): Promise<void> {
		if (this.#child) return;
		const child = spawn(this.#opts.bin, [...(this.#opts.binArgs ?? [])], {
			cwd: this.#opts.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
			...(this.#opts.extraEnv ? { env: { ...process.env, ...this.#opts.extraEnv } } : {}),
		});
		this.#child = child;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");

		child.stdin?.on("error", (err) => {
			this.#opts.log?.("acp.stdin-error", { message: err.message }, "warn");
			if (!this.#exited && !this.#killed) this.#finish(err.message);
		});

		const rpc = new JsonRpcSession({
			send: (frame) => this.#write(frame),
			onRequest: (method, params) => this.#onServerRequest(method, params),
			onNotification: (method, params) => this.#onNotification(method, params),
			onParseError: (line) => this.#opts.log?.("acp.parse-error", { line }, "warn"),
			maxFrameBytes: this.#opts.maxFrameBytes,
			onOverflow: (detail) => {
				this.#opts.log?.("acp.frame-overflow", { detail }, "error");
				this.#finish(`stdout frame overflow: ${detail}`);
				this.#forceKillChild();
			},
		});
		this.#rpc = rpc;

		child.stdout?.on("data", (chunk: string) => rpc.feed(chunk));
		child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-8192);
		});
		child.on("error", (err) => {
			this.#opts.log?.("acp.spawn-error", { message: err.message }, "error");
			this.#finish(err.message);
		});
		child.on("exit", (code, signal) => {
			this.#opts.log?.("acp.exit", { code: code ?? signal ?? "?" }, "debug");
			const where = signal ? `signal ${signal}` : code !== null ? `code ${code}` : "";
			const tail = this.#stderrTail.trim();
			const detail = [where, tail || "process gone"].filter(Boolean).join(": ");
			this.#finish(detail, code, signal);
		});

		const result = await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			},
			this.#opts.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
		);
		const agentInfo = isRecord(result) && isRecord(result.agentInfo) ? result.agentInfo : undefined;
		const version = typeof agentInfo?.version === "string" ? agentInfo.version : undefined;
		this.#opts.log?.("acp.initialized", { version }, "debug");
	}

	async newSession(cwd: string): Promise<AcpSessionInfo> {
		const mcpServers = this.#mcpServers();
		const _meta = this.#sessionMeta(mcpServers);
		const result = await this.request("session/new", { cwd, mcpServers, ...(_meta ? { _meta } : {}) }, this.#sessionOpTimeoutMs());
		const sessionId = isRecord(result) && typeof result.sessionId === "string" ? result.sessionId : "";
		if (sessionId.length === 0) {
			throw new Error("ACP session/new returned no sessionId");
		}
		this.#updateSessionId = sessionId;
		this.#heldSessions.add(sessionId);
		return { sessionId };
	}

	reuseSession(sessionId: string): boolean {
		if (!this.#heldSessions.has(sessionId)) return false;
		this.#updateSessionId = sessionId;
		return true;
	}

	dropSession(sessionId: string): void {
		this.#heldSessions.delete(sessionId);
	}

	async loadSession(sessionId: string, cwd: string): Promise<void> {
		this.#updateSessionId = sessionId;
		this.updateSuppression = true;
		try {
			const mcpServers = this.#mcpServers();
			const _meta = this.#sessionMeta(mcpServers);
			await this.request("session/load", { sessionId, cwd, mcpServers, ...(_meta ? { _meta } : {}) }, this.#sessionOpTimeoutMs());
			this.#heldSessions.add(sessionId);
		} finally {
			this.updateSuppression = false;
		}
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		await this.request("session/set_config_option", { sessionId, configId, value }, this.#sessionOpTimeoutMs());
	}

	async prompt(
		sessionId: string,
		text: string,
		images: readonly PromptImageBlock[] = [],
		resources: readonly PromptResourceBlock[] = [],
	): Promise<AcpPromptResult> {
		const blocks = buildPromptBlocks(text, images, resources);
		const result = await this.request("session/prompt", { sessionId, prompt: blocks });
		if (!isRecord(result) || typeof result.stopReason !== "string") {
			throw new Error("ACP session/prompt returned no stopReason");
		}
		const usage = parseAcpTurnUsage(result.usage);
		return { stopReason: result.stopReason, ...(usage ? { usage } : {}) };
	}

	cancel(sessionId: string): void {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		this.#rpc.notify("session/cancel", { sessionId });
	}

	async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		try {
			return await this.#rpc.request(method, params, timeoutMs);
		} catch (err) {
			if (err instanceof JsonRpcTimeoutError) {
				this.#opts.log?.("acp.session-op-timeout", { method, timeoutMs: err.timeoutMs }, "warn");
			}
			throw translateAcpError(method, err);
		}
	}

	abortAll(reason: string): void {
		this.#rpc?.abortAll(reason);
	}

	kill(): void {
		if (this.#killed) return;
		this.#killed = true;
		this.abortAll("connection killed");
		const child = this.#child;
		if (!child || this.#exited) return;
		this.#opts.log?.("acp.kill", { pid: child.pid ?? "?" }, "debug");
		try {
			if (child.pid && process.platform !== "win32") {
				process.kill(-child.pid, "SIGTERM");
				setTimeout(() => {
					try {
						if (!this.#exited && child.pid) process.kill(-child.pid, "SIGKILL");
					} catch {
						return;
					}
				}, 750);
			} else {
				child.kill("SIGTERM");
			}
		} catch {
			return;
		}
	}

	#sessionOpTimeoutMs(): number {
		const opt = this.#opts.sessionOpTimeoutMs;
		const resolved = typeof opt === "function" ? opt() : opt;
		return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0 ? resolved : DEFAULT_SESSION_OP_TIMEOUT_MS;
	}

	#mcpServers(): readonly AcpMcpServerConfig[] {
		try {
			return this.#opts.mcpServers?.() ?? [];
		} catch {
			return [];
		}
	}

	#sessionMeta(mcpServers: readonly AcpMcpServerConfig[]): Readonly<Record<string, unknown>> | undefined {
		if (mcpServers.length === 0) return undefined;
		const names = mcpServers.map((server) => server.name).filter(Boolean);
		return names.length > 0 ? { antigravity: { eagerMcpServers: names } } : undefined;
	}

	#onServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === "session/request_permission") {
			return Promise.resolve(allowAnswer(params));
		}
		this.#opts.log?.("acp.unsupported-server-request", { method }, "warn");
		return Promise.reject(new Error(`client capability not enabled: ${method}`));
	}

	#onNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			if (this.#suppressUpdates) return;
			const p = isRecord(params) ? params : {};
			const sessionId = typeof p.sessionId === "string" ? p.sessionId : this.#updateSessionId;
			this.#opts.onUpdate(sessionId, p.update);
			return;
		}
		if (method === "auth_required") {
			this.#opts.log?.("acp.auth-required", isRecord(params) ? params : {}, "warn");
			return;
		}
		this.#opts.log?.("acp.notification", { method }, "debug");
	}

	#write(frame: string): void {
		const stdin = this.#child?.stdin;
		if (!stdin?.writable || this.#exited) {
			this.abortAll("connection closed");
			return;
		}
		try {
			stdin.write(`${frame}\n`);
		} catch (err) {
			this.#opts.log?.("acp.write-failed", { message: err instanceof Error ? err.message : String(err) }, "warn");
			this.abortAll("connection closed");
		}
	}

	#forceKillChild(): void {
		const child = this.#child;
		try {
			if (child?.pid && process.platform !== "win32") {
				process.kill(-child.pid, "SIGKILL");
			} else {
				child?.kill("SIGKILL");
			}
		} catch {
			return;
		}
	}

	#finish(reason: string, code: number | null = null, signal: NodeJS.Signals | null = null): void {
		if (this.#exited) return;
		this.#exited = true;
		this.abortAll(`connection exited: ${reason || "process gone"}`);
		this.#opts.onExit({ code, signal, stderrTail: this.#stderrTail });
	}
}
