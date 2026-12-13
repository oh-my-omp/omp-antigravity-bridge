import { type ChildProcess, spawn } from "node:child_process";
import type {
	AcpMcpServerConfig,
	BridgeLogFn,
	LeanAgentSpec,
	PermissionOption,
	PermissionRequest,
	PromptImageBlock,
	PromptResourceBlock,
	UsageCounters,
} from "../contracts.ts";
import { frameCarriesUsage, parseAcpTurnUsage } from "./events.ts";
import { removeStagedAgyHome, type StageAgyHomeOptions, stageAgyHome } from "./home.ts";
import { JsonRpcResponseError, JsonRpcSession, JsonRpcTimeoutError } from "./jsonrpc.ts";

const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_OP_TIMEOUT_MS = 20_000;
const DEFAULT_PERMISSION_PARK_MS = 480_000;
const HISTORY_URI = "urn:pi-bridge:history:v1";

export type AcpPermissionHandler = (req: PermissionRequest) => Promise<string | null | undefined>;

export interface AcpAgentInfo {
	readonly name?: string;
	readonly version?: string;
	readonly title?: string;
}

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
	readonly isolateHome?: boolean | StageAgyHomeOptions;
	readonly onHomeStaged?: (stagedHome: string) => void;
	readonly leanAgent?: LeanAgentSpec | (() => LeanAgentSpec | undefined);
	readonly extraEnv?: Readonly<Record<string, string>>;
	readonly log?: BridgeLogFn;
	readonly onUpdate: (sessionId: string | null, update: unknown) => void;
	readonly onExit: (info: AcpExitInfo) => void;
	readonly mcpServers?: () => readonly AcpMcpServerConfig[];
	readonly permissions?: () => "auto" | "deny";
	readonly onPermissionRequest?: AcpPermissionHandler;
	readonly permissionParkMs?: number;
	readonly sessionOpTimeoutMs?: number | (() => number);
	readonly initTimeoutMs?: number;
	readonly maxFrameBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePermissionOption(value: unknown): PermissionOption | null {
	if (!isRecord(value) || typeof value.optionId !== "string" || value.optionId.length === 0) return null;
	return {
		optionId: value.optionId,
		...(typeof value.name === "string" ? { name: value.name } : {}),
		...(typeof value.kind === "string" ? { kind: value.kind } : {}),
	};
}

function parsePermissionRequest(params: unknown): PermissionRequest {
	const rec = isRecord(params) ? params : {};
	const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : "";
	const rawOptions = Array.isArray(rec.options) ? rec.options : [];
	const options: PermissionOption[] = [];
	for (const entry of rawOptions) {
		const parsed = parsePermissionOption(entry);
		if (parsed) options.push(parsed);
	}
	const tc = isRecord(rec.toolCall) ? rec.toolCall : undefined;
	const toolCall = tc
		? {
				...(typeof tc.toolCallId === "string" ? { toolCallId: tc.toolCallId } : {}),
				...(typeof tc.title === "string" ? { title: tc.title } : {}),
				...(typeof tc.kind === "string" ? { kind: tc.kind } : {}),
				...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
			}
		: undefined;
	return { sessionId, options, ...(toolCall ? { toolCall } : {}) };
}

function parseAgentInfo(value: unknown): AcpAgentInfo | undefined {
	if (!isRecord(value)) return undefined;
	const name = typeof value.name === "string" ? value.name : undefined;
	const version = typeof value.version === "string" ? value.version : undefined;
	const title = typeof value.title === "string" ? value.title : undefined;
	if (!name && !version && !title) return undefined;
	return {
		...(name ? { name } : {}),
		...(version ? { version } : {}),
		...(title ? { title } : {}),
	};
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
	#stagedHome: string | undefined;
	#leanAgent: LeanAgentSpec | undefined;
	#usageSeen = false;
	#exactUsageSeen = false;
	#exited = false;
	#killed = false;
	#suppressUpdates = false;
	#updateSessionId: string | null = null;
	readonly #heldSessions = new Set<string>();
	readonly #permissionPending = new Set<() => void>();
	readonly #permissionMemory = new Map<string, string>();
	#agentInfo: AcpAgentInfo | undefined;
	lastConfigOptions: unknown = undefined;

	constructor(opts: AcpConnectionOptions) {
		this.#opts = opts;
	}

	get alive(): boolean {
		return this.#child !== undefined && !this.#exited && !this.#killed;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get stagedHome(): string | undefined {
		return this.#stagedHome;
	}

	get agentInfo(): AcpAgentInfo | undefined {
		return this.#agentInfo;
	}

	get stderrTail(): string {
		return this.#stderrTail;
	}

	get usageSeen(): boolean {
		return this.#usageSeen;
	}

	get exactUsageSeen(): boolean {
		return this.#exactUsageSeen;
	}

	set updateSuppression(flag: boolean) {
		this.#suppressUpdates = flag;
	}

	async start(): Promise<void> {
		if (this.#child) return;
		const args = [...(this.#opts.binArgs ?? [])];
		const leanAgent = typeof this.#opts.leanAgent === "function" ? this.#opts.leanAgent() : this.#opts.leanAgent;
		this.#leanAgent = leanAgent;
		if (leanAgent && !this.#opts.isolateHome) {
			throw new Error("lean agent mode requires an isolated home (isolateHome)");
		}
		if (this.#opts.isolateHome) {
			const baseStageOpts: StageAgyHomeOptions = typeof this.#opts.isolateHome === "object" ? this.#opts.isolateHome : {};
			const baseOnHomeStaged = baseStageOpts.onHomeStaged;
			const connOnHomeStaged = this.#opts.onHomeStaged;
			const onHomeStaged =
				baseOnHomeStaged || connOnHomeStaged
					? (staged: string) => {
							baseOnHomeStaged?.(staged);
							connOnHomeStaged?.(staged);
						}
					: undefined;
			const stageOpts: StageAgyHomeOptions = {
				...baseStageOpts,
				...(leanAgent ? { leanAgent } : {}),
				...(onHomeStaged ? { onHomeStaged } : {}),
			};
			this.#stagedHome = stageAgyHome(stageOpts);
			args.push("--gemini-dir", this.#stagedHome);
			if (leanAgent && !args.includes("--agent")) {
				args.push("--agent", leanAgent.name);
			}
		}

		let child: ChildProcess;
		try {
			child = spawn(this.#opts.bin, args, {
				cwd: this.#opts.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
				...(this.#opts.extraEnv ? { env: { ...process.env, ...this.#opts.extraEnv } } : {}),
			});
		} catch (err) {
			this.#releaseHome();
			throw err;
		}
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
		if (isRecord(result)) {
			this.#agentInfo = parseAgentInfo(result.agentInfo);
		}
		this.#opts.log?.("acp.initialized", { version: this.#agentInfo?.version }, "debug");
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
		if (isRecord(result)) this.lastConfigOptions = result.configOptions;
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
			const result = await this.request(
				"session/load",
				{ sessionId, cwd, mcpServers, ...(_meta ? { _meta } : {}) },
				this.#sessionOpTimeoutMs(),
			);
			if (isRecord(result)) this.lastConfigOptions = result.configOptions;
			this.#heldSessions.add(sessionId);
		} finally {
			this.updateSuppression = false;
		}
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		const result = await this.request("session/set_config_option", { sessionId, configId, value }, this.#sessionOpTimeoutMs());
		if (isRecord(result)) this.lastConfigOptions = result.configOptions;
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
		if (usage) {
			this.#usageSeen = true;
			this.#exactUsageSeen = true;
		}
		return { stopReason: result.stopReason, ...(usage ? { usage } : {}) };
	}

	cancel(sessionId: string): void {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		this.#rpc.notify("session/cancel", { sessionId });
		for (const cancel of [...this.#permissionPending]) cancel();
	}

	async closeSession(sessionId: string): Promise<void> {
		await this.request("session/close", { sessionId }, this.#sessionOpTimeoutMs());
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
		if (this.#leanAgent || mcpServers.length === 0) return undefined;
		const names = mcpServers.map((server) => server.name).filter(Boolean);
		return names.length > 0 ? { antigravity: { eagerMcpServers: names } } : undefined;
	}

	#onServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === "session/request_permission") {
			return this.#answerPermission(parsePermissionRequest(params));
		}
		this.#opts.log?.("acp.unsupported-server-request", { method }, "warn");
		return Promise.reject(new Error(`client capability not enabled: ${method}`));
	}

	#answerPermission(req: PermissionRequest): Promise<unknown> {
		const options = req.options;
		const allow = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
		const denyId = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("reject"))?.optionId;
		const policy = this.#opts.permissions?.() ?? "deny";

		if (policy === "auto") {
			const chosen = (allow ?? options[0])?.optionId;
			this.#opts.log?.("acp.permission", { optionId: chosen, policy }, "debug");
			return Promise.resolve(
				chosen !== undefined ? { outcome: { outcome: "selected", optionId: chosen } } : { outcome: { outcome: "cancelled" } },
			);
		}

		const handler = this.#opts.onPermissionRequest;
		if (!handler) {
			this.#opts.log?.("acp.permission", { optionId: denyId, policy }, "debug");
			return Promise.resolve(
				denyId !== undefined ? { outcome: { outcome: "selected", optionId: denyId } } : { outcome: { outcome: "cancelled" } },
			);
		}

		const memKey = req.toolCall?.title ? `${req.toolCall.kind ?? ""}|${req.toolCall.title}` : undefined;
		const remembered = memKey !== undefined ? this.#permissionMemory.get(memKey) : undefined;
		if (remembered !== undefined && options.some((o) => o.optionId === remembered)) {
			this.#opts.log?.("acp.permission", { optionId: remembered, policy: "memory" }, "debug");
			return Promise.resolve({ outcome: { outcome: "selected", optionId: remembered } });
		}

		const parkMs = this.#opts.permissionParkMs ?? DEFAULT_PERMISSION_PARK_MS;
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let settled = false;
			const settle = (optionId: string | undefined, why: string): void => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this.#permissionPending.delete(settleCancel);
				this.#opts.log?.("acp.permission", { optionId, policy: why }, "debug");
				resolve(optionId !== undefined ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
			};
			const settleDeny = (): void => settle(denyId, "dialog-deny");
			const settleCancel = (): void => settle(undefined, "cancel");
			timer = setTimeout(() => {
				this.#opts.log?.("acp.permission-timeout", { parkMs }, "warn");
				settleDeny();
			}, parkMs);
			this.#permissionPending.add(settleCancel);
			void Promise.resolve()
				.then(() => handler(req))
				.then((picked) => {
					if (settled) return;
					const chosen = picked != null ? options.find((o) => o.optionId === picked) : undefined;
					if (!chosen) {
						settle(denyId, "dialog-deny");
						return;
					}
					if ((chosen.kind === "allow_always" || chosen.kind === "reject_always") && memKey !== undefined) {
						this.#permissionMemory.set(memKey, chosen.optionId);
					}
					settle(chosen.optionId, "dialog");
				})
				.catch((err: unknown) => {
					this.#opts.log?.("acp.permission-error", { message: err instanceof Error ? err.message : String(err) }, "warn");
					settle(denyId, "dialog-error");
				});
		});
	}

	#onNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			if (!this.#usageSeen && frameCarriesUsage(params)) this.#usageSeen = true;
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
		const pending = [...this.#permissionPending];
		this.#permissionPending.clear();
		for (const cancel of pending) cancel();
		this.abortAll(`connection exited: ${reason || "process gone"}`);
		this.#releaseHome();
		this.#opts.onExit({ code, signal, stderrTail: this.#stderrTail });
	}

	#releaseHome(): void {
		if (this.#stagedHome) removeStagedAgyHome(this.#stagedHome);
		this.#stagedHome = undefined;
	}
}
