import type {
	AcpMcpServerConfig,
	BridgeLogFn,
	DriverActivity,
	DriverSnapshot,
	DriverState,
	LeanAgentSpec,
	PermissionRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
	TurnRequest,
} from "../contracts.ts";
import { type AcpAgentInfo, AcpConnection, type AcpExitInfo, type AcpPermissionHandler } from "./connection.ts";
import { KNOWN_STOP_REASONS, mapSessionUpdate, mapStopReason, type TrackedToolCall } from "./events.ts";
import type { StageAgyHomeOptions } from "./home.ts";

const LIFECYCLE_LIMIT = 24;
const DEFAULT_PENDING_TOOL_STALL_CAP_MS = 30 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
const ASYNC_SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["invoke_subagent", "run_subagent", "browser_subagent", "send_message"]);

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trackAsyncWork(asyncWork: Set<string>, name: string, rawInput: unknown, output: string | undefined): void {
	if (ASYNC_SUBAGENT_TOOLS.has(name)) {
		asyncWork.add("subagent");
		return;
	}
	if (name === "schedule") {
		asyncWork.add(name);
		return;
	}
	const args = isRecord(rawInput) ? rawInput : {};
	const rawAction = typeof args.action === "string" ? args.action : typeof args.Action === "string" ? args.Action : undefined;
	const action = rawAction?.toLowerCase();
	if (name === "swarm" && (action === "add" || action === "model")) {
		asyncWork.add("swarm");
		return;
	}
	if (name === "manage_subagents") {
		if (action === "kill_all") {
			asyncWork.delete("subagent");
		} else if (action === "list" && output) {
			if (/\b(?:0|no)\s+active\b/i.test(output)) asyncWork.delete("subagent");
			else if (/\b(?:active subagent|working|running)\b/i.test(output)) asyncWork.add("subagent");
		}
		return;
	}
	if (args.IsDaemon === true || args.isDaemon === true) return;
	if ((name === "run_command" || name === "run_workflow" || name === "execute") && output && /running as a background task/i.test(output)) {
		asyncWork.add("background_task");
	}
}

export interface AcpDriverOptions {
	readonly bin: string | (() => string);
	readonly binArgs?: readonly string[] | (() => readonly string[]);
	readonly isolateHome?: boolean | StageAgyHomeOptions;
	readonly onHomeStaged?: (stagedHome: string) => void;
	readonly leanAgent?: () => LeanAgentSpec | undefined;
	readonly extraEnv?: Readonly<Record<string, string>>;
	readonly mcpServers?: () => readonly AcpMcpServerConfig[];
	readonly permissions?: () => "auto" | "deny";
	readonly onPermissionRequest?: AcpPermissionHandler;
	readonly permissionParkMs?: number;
	readonly pendingToolStallCapMs?: number;
	readonly cancelGraceMs?: number;
	readonly sessionOpTimeoutMs?: number | (() => number);
	readonly initTimeoutMs?: number;
	readonly maxFrameBytes?: number;
	readonly log?: BridgeLogFn;
}

interface ActiveTurn {
	readonly request: TurnRequest;
	sessionId: string | undefined;
	closed: boolean;
	readonly resolve: (outcome: TurnOutcome) => void;
	readonly outcome: Promise<TurnOutcome>;
	promptStarted: boolean;
	sawResult: boolean;
	aborted: boolean;
	abortReason: string | undefined;
	parks: number;
	overallDeadline: number | null;
	overallRemainingMs: number | null;
	overallTimer?: ReturnType<typeof setTimeout>;
	idleTimer?: ReturnType<typeof setTimeout>;
	cancelTimer?: ReturnType<typeof setTimeout>;
	idleShortened: boolean;
	lastActivityMs: number;
	readonly toolTracker: Map<string, TrackedToolCall>;
	readonly asyncWork: Set<string>;
	lastActivityKind: DriverActivity["kind"] | null;
	activityCount: number;
}

interface LifecycleEntry {
	readonly at: number;
	readonly event: string;
	readonly detail?: string;
}

export class AcpDriver implements TurnDriver {
	readonly #opts: AcpDriverOptions;
	#state: DriverState = "idle";
	#conn: AcpConnection | undefined;
	#active: ActiveTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	readonly #lifecycle: LifecycleEntry[] = [];
	#spawns = 0;
	#turns = 0;
	#reused = 0;
	#lastSessionId: string | undefined;
	#agentInfo: AcpAgentInfo | undefined;
	onTurnEnd?: (outcome: TurnOutcome) => void;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		this.#record("driver-created");
	}

	get state(): DriverState {
		return this.#state;
	}

	get activeHandle(): TurnHandle | null {
		const turn = this.#active;
		return turn && !turn.closed ? this.#makeHandle(turn) : null;
	}

	run(request: TurnRequest): Promise<TurnHandle> {
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		return prev
			.then(() => this.#runExclusive(request))
			.then((handle) => {
				void handle.outcome.catch(() => undefined).then(() => release());
				return handle;
			})
			.catch((err: unknown) => {
				release();
				throw err;
			});
	}

	snapshot(): DriverSnapshot {
		return {
			state: this.#state,
			conversationId: this.#active?.sessionId ?? this.#lastSessionId,
			...(this.#agentInfo ? { agentInfo: this.#agentInfo } : {}),
			...(this.#conn?.stagedHome ? { stagedHome: this.#conn.stagedHome } : {}),
			stats: {
				spawns: this.#spawns,
				turns: this.#turns,
				reused: this.#reused,
				reconnects: Math.max(0, this.#spawns - 1),
			},
			lifecycle: [...this.#lifecycle],
		};
	}

	async close(mode: "recycle" | "shutdown", reason?: string): Promise<void> {
		this.#record(`close:${mode}`, reason);
		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#settle(turn, {
				status: turn.aborted ? "ABORTED" : "ERROR",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				error: `ACP driver ${mode === "recycle" ? "recycled" : "shut down"} mid-turn${reason ? ` (${reason})` : ""}`,
				aborted: turn.aborted,
			});
		}
		const conn = this.#conn;
		this.#conn = undefined;
		this.#state = mode === "shutdown" ? "closed" : "idle";
		if (conn) {
			conn.abortAll(`driver ${mode}`);
			conn.kill();
		}
	}

	#runExclusive(request: TurnRequest): Promise<TurnHandle> {
		if (request.signal?.aborted) {
			return Promise.reject(new Error("aborted before start"));
		}
		const turn = this.#createTurn(request);
		this.#active = turn;
		this.#state = "running";
		this.#turns += 1;
		this.#record("turn-start", request.model);

		if (request.signal) {
			const onAbort = () => this.#abortTurn(turn, "signal");
			if (request.signal.aborted) {
				onAbort();
			} else {
				request.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		void this.#executeTurn(turn).catch((err: unknown) => {
			this.#failTurn(turn, `ACP turn failed: ${describeError(err)}`);
		});
		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveTurn): Promise<void> {
		const request = turn.request;
		const conn = await this.#ensureConnection(request);
		if (turn.closed) return;

		let reused = false;
		try {
			if (request.conversationId) {
				if (conn.reuseSession(request.conversationId)) {
					reused = true;
					this.#reused += 1;
					this.#record("session-reuse", request.conversationId);
				} else {
					this.#record("session-load", request.conversationId);
					await conn.loadSession(request.conversationId, request.cwd);
				}
				turn.sessionId = request.conversationId;
			} else {
				const created = await conn.newSession(request.cwd);
				turn.sessionId = created.sessionId;
				this.#record("session-new", created.sessionId);
			}
		} catch (err) {
			if (turn.aborted) {
				this.#settle(turn, {
					status: "ABORTED",
					...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
					aborted: true,
				});
				return;
			}
			if (request.conversationId) {
				this.#record("session-load-fallback", describeError(err));
				try {
					const created = await conn.newSession(request.cwd);
					turn.sessionId = created.sessionId;
				} catch (err2) {
					this.#failTurn(turn, `ACP session failed: ${describeError(err2)}`);
					return;
				}
			} else {
				this.#failTurn(turn, `ACP session failed: ${describeError(err)}`);
				return;
			}
		}
		if (turn.closed || !turn.sessionId) return;

		try {
			await this.#sessionStep(conn, turn, reused, () => this.#applyTurnConfig(conn, turn));
		} catch (err) {
			if (turn.aborted) {
				this.#settle(turn, { status: "ABORTED", conversationId: turn.sessionId, aborted: true });
				return;
			}
			this.#failTurn(turn, `ACP model selection failed: ${describeError(err)}`);
			return;
		}
		if (turn.closed) return;

		this.#armOverall(turn);
		this.#armIdle(turn);

		try {
			turn.promptStarted = true;
			const sessionId = turn.sessionId;
			const result = await this.#sessionStep(
				conn,
				turn,
				reused,
				() => conn.prompt(sessionId, request.prompt, request.images, request.resources),
				() => this.#applyTurnConfig(conn, turn),
			);
			if (turn.closed) return;
			turn.sawResult = true;
			if (result.usage) {
				this.#emitActivity(turn, { kind: "usage", usage: result.usage });
			}
			if (!KNOWN_STOP_REASONS.has(result.stopReason)) {
				this.#record("unknown-stop-reason", result.stopReason);
			}
			const mapped = mapStopReason(result.stopReason);
			this.#settle(turn, {
				status: mapped.status,
				conversationId: sessionId,
				...(mapped.error ? { error: mapped.error } : {}),
				aborted: mapped.aborted,
				...(result.usage ? { usage: result.usage } : {}),
			});
		} catch (err) {
			if (turn.closed) return;
			const aborted = turn.aborted;
			this.#settle(turn, {
				status: aborted ? "ABORTED" : "ERROR",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				...(aborted ? {} : { error: `ACP prompt failed: ${describeError(err)}` }),
				aborted,
			});
		}
	}

	async #applyTurnConfig(conn: AcpConnection, turn: ActiveTurn): Promise<void> {
		if (!turn.sessionId) return;
		await conn.setConfigOption(turn.sessionId, "model", turn.request.model);
		if (turn.request.thinking) {
			await conn.setConfigOption(turn.sessionId, "thought_level", turn.request.thinking);
		}
	}

	async #sessionStep<T>(
		conn: AcpConnection,
		turn: ActiveTurn,
		reused: boolean,
		step: () => Promise<T>,
		onReload?: () => Promise<void>,
	): Promise<T> {
		const retryable = (): boolean =>
			reused &&
			!turn.closed &&
			!turn.aborted &&
			turn.activityCount === 0 &&
			turn.toolTracker.size === 0 &&
			turn.parks === 0 &&
			Boolean(turn.sessionId);
		try {
			return await step();
		} catch (err) {
			if (!retryable() || !turn.sessionId) throw err;
			this.#record("session-reload-retry", turn.sessionId);
			conn.dropSession(turn.sessionId);
			await conn.loadSession(turn.sessionId, turn.request.cwd);
			if (!retryable()) throw err;
			this.#armIdle(turn);
			if (onReload) await onReload();
			return await step();
		}
	}

	#ensureConnection(request: TurnRequest): Promise<AcpConnection> {
		if (this.#conn?.alive) return Promise.resolve(this.#conn);
		this.#state = "starting";
		this.#spawns += 1;
		const lean = this.#opts.leanAgent?.();
		const rawArgs = typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs;
		const bin = typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin;
		const conn = new AcpConnection({
			bin,
			binArgs: rawArgs,
			isolateHome: this.#opts.isolateHome,
			onHomeStaged: this.#opts.onHomeStaged,
			leanAgent: lean,
			extraEnv: this.#opts.extraEnv,
			cwd: request.cwd,
			mcpServers: this.#opts.mcpServers,
			log: this.#opts.log,
			permissions: this.#opts.permissions,
			onPermissionRequest: this.#opts.onPermissionRequest ? (req) => this.#parkForPermission(req) : undefined,
			permissionParkMs: this.#opts.permissionParkMs,
			sessionOpTimeoutMs: this.#opts.sessionOpTimeoutMs,
			initTimeoutMs: this.#opts.initTimeoutMs,
			maxFrameBytes: this.#opts.maxFrameBytes,
			onUpdate: (sessionId, update) => this.#onConnectionUpdate(sessionId, update),
			onExit: (info) => this.#onConnectionExit(conn, info),
		});
		this.#conn = conn;
		this.#record("spawn", bin);
		return conn
			.start()
			.then(() => {
				this.#agentInfo = conn.agentInfo;
				if (this.#state === "starting") this.#state = "running";
				return conn;
			})
			.catch((err: unknown) => {
				if (this.#conn === conn) {
					this.#conn = undefined;
					this.#state = "idle";
				}
				conn.kill();
				this.#record("start-failed", describeError(err));
				throw err;
			});
	}

	async #parkForPermission(req: PermissionRequest): Promise<string | null | undefined> {
		const turn = this.#active;
		const parked = turn !== undefined && !turn.closed;
		if (parked) this.#pauseTurn(turn);
		try {
			return await this.#opts.onPermissionRequest!(req);
		} finally {
			if (parked && !turn.closed) this.#resumeTurn(turn);
		}
	}

	#onConnectionUpdate(sessionId: string | null, update: unknown): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (sessionId !== null && turn.sessionId !== undefined && sessionId !== turn.sessionId) return;
		turn.lastActivityMs = Date.now();
		if (turn.idleTimer) {
			if (turn.idleShortened) this.#armIdle(turn);
			else turn.idleTimer.refresh();
		}
		const activities = mapSessionUpdate(update, turn.toolTracker);
		for (const activity of activities) {
			turn.activityCount += 1;
			turn.lastActivityKind = activity.kind;
			if (activity.kind === "tool_call" && activity.status === "completed" && !activity.mcpServer) {
				trackAsyncWork(turn.asyncWork, activity.name, activity.rawInput, activity.output);
			}
			this.#emitActivity(turn, activity);
		}
	}

	#onConnectionExit(conn: AcpConnection, info: AcpExitInfo): void {
		if (this.#conn !== conn) {
			this.#record("stale-connection-exited");
			return;
		}
		const turn = this.#active;
		this.#conn = undefined;
		if (this.#state !== "closed") this.#state = "idle";
		this.#record("connection-exited", info.signal ?? (info.code !== null ? String(info.code) : "unknown"));
		if (!turn || turn.closed) return;
		if (turn.aborted) {
			this.#settle(turn, {
				status: "ABORTED",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				aborted: true,
			});
			return;
		}
		if (turn.sawResult) {
			this.#settle(turn, {
				status: "OK",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				aborted: false,
			});
			return;
		}
		const where = info.signal ? ` (signal ${info.signal})` : info.code !== null ? ` (code ${info.code})` : "";
		this.#failTurn(turn, `Antigravity session exited unexpectedly${where}; it restarts on the next turn`);
	}

	#emitActivity(turn: ActiveTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		turn.request.onActivity(activity);
	}

	#makeHandle(turn: ActiveTurn): TurnHandle {
		return {
			outcome: turn.outcome,
			conversationId: () => turn.sessionId,
			pauseTimeouts: () => this.#pauseTurn(turn),
			resumeTimeouts: () => this.#resumeTurn(turn),
			abort: (reason?: string) => this.#abortTurn(turn, reason),
		};
	}

	#pauseTurn(turn: ActiveTurn): void {
		if (turn.closed) return;
		turn.parks += 1;
		this.#clearIdle(turn);
		this.#pauseOverall(turn);
	}

	#resumeTurn(turn: ActiveTurn): void {
		if (turn.closed || turn.parks === 0) return;
		turn.parks -= 1;
		if (turn.parks === 0) {
			this.#armIdle(turn);
			this.#resumeOverall(turn);
		}
	}

	#abortTurn(turn: ActiveTurn, reason?: string): void {
		if (turn.closed || turn.aborted) return;
		turn.aborted = true;
		turn.abortReason = reason;
		const conn = this.#conn;
		if (!conn?.alive || !turn.sessionId || !turn.promptStarted) {
			this.#teardownAbort(turn);
			return;
		}
		try {
			conn.cancel(turn.sessionId);
			const graceMs = this.#opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
			turn.cancelTimer = setTimeout(() => {
				if (!turn.closed) this.#teardownAbort(turn);
			}, graceMs);
		} catch (err) {
			this.#record("cancel-failed", describeError(err));
			this.#teardownAbort(turn);
		}
	}

	#teardownAbort(turn: ActiveTurn): void {
		this.#record("teardown-abort", turn.abortReason);
		turn.aborted = true;
		const conn = this.#conn;
		if (conn) {
			conn.abortAll("abort: connection torn down");
			conn.kill();
		} else if (!turn.closed) {
			this.#settle(turn, {
				status: "ABORTED",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				aborted: true,
			});
		}
	}

	#createTurn(request: TurnRequest): ActiveTurn {
		let resolve!: (outcome: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => {
			resolve = r;
		});
		return {
			request,
			sessionId: request.conversationId,
			closed: false,
			resolve,
			outcome,
			promptStarted: false,
			sawResult: false,
			aborted: false,
			abortReason: undefined,
			parks: 0,
			overallDeadline: null,
			overallRemainingMs: null,
			idleShortened: false,
			lastActivityMs: Date.now(),
			toolTracker: new Map(),
			asyncWork: new Set(),
			lastActivityKind: null,
			activityCount: 0,
		};
	}

	#armOverall(turn: ActiveTurn): void {
		const budget = turn.request.turnTimeoutMs;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.parks > 0) {
			turn.overallDeadline = null;
			turn.overallRemainingMs = budget > 0 ? budget : null;
			return;
		}
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, budget);
	}

	#startOverallTimer(turn: ActiveTurn, ms: number): void {
		if (ms <= 0) return;
		turn.overallDeadline = Date.now() + ms;
		turn.overallTimer = setTimeout(() => {
			if (turn.closed) return;
			this.#record("timeout", turn.sessionId);
			this.#conn?.abortAll("turn deadline");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP turn exceeded the ${turn.request.turnTimeoutMs}ms deadline`);
		}, ms);
	}

	#pauseOverall(turn: ActiveTurn): void {
		if (turn.overallDeadline === null) return;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		turn.overallTimer = undefined;
		turn.overallRemainingMs = Math.max(1, turn.overallDeadline - Date.now());
		turn.overallDeadline = null;
	}

	#resumeOverall(turn: ActiveTurn): void {
		if (turn.overallRemainingMs === null) return;
		const remaining = turn.overallRemainingMs;
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, remaining);
	}

	#armIdle(turn: ActiveTurn, delayMs?: number): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
		turn.idleShortened = false;
		if (turn.parks > 0) return;
		const idleMs = turn.request.inactivityTimeoutMs;
		if (idleMs <= 0) return;
		if (delayMs === undefined) turn.lastActivityMs = Date.now();
		const armedMs = delayMs ?? idleMs;
		turn.idleShortened = armedMs < idleMs;
		turn.idleTimer = setTimeout(() => {
			if (turn.closed) return;
			const silentMs = Date.now() - turn.lastActivityMs;
			if (silentMs < idleMs) {
				turn.idleTimer = undefined;
				this.#armIdle(turn, idleMs - silentMs);
				return;
			}
			const capMs = Math.max(idleMs, this.#opts.pendingToolStallCapMs ?? DEFAULT_PENDING_TOOL_STALL_CAP_MS);
			const postThought = turn.lastActivityKind === "thinking";
			if ((turn.toolTracker.size > 0 || turn.asyncWork.size > 0 || postThought) && silentMs < capMs) {
				this.#record("stall-deferred", String(silentMs));
				turn.idleTimer = undefined;
				this.#armIdle(turn, Math.min(idleMs, capMs - silentMs));
				return;
			}
			this.#record("stall", String(silentMs));
			this.#conn?.abortAll("idle stall");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP stalled for ${silentMs}ms with no output`);
		}, armedMs);
	}

	#clearIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
		turn.idleShortened = false;
	}

	#settle(turn: ActiveTurn, outcome: TurnOutcome): void {
		if (turn.closed) return;
		turn.closed = true;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
		if (this.#active === turn) this.#active = undefined;
		if (this.#state !== "closed") this.#state = "idle";
		if (outcome.conversationId) this.#lastSessionId = outcome.conversationId;
		turn.resolve(outcome);
		try {
			this.onTurnEnd?.(outcome);
		} catch {
			return;
		}
	}

	#failTurn(turn: ActiveTurn, error: string): void {
		this.#settle(turn, {
			status: turn.aborted ? "ABORTED" : "ERROR",
			...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
			error,
			aborted: turn.aborted,
		});
	}

	#record(event: string, detail?: string): void {
		this.#lifecycle.push({ at: Date.now(), event, ...(detail ? { detail } : {}) });
		if (this.#lifecycle.length > LIFECYCLE_LIMIT) this.#lifecycle.shift();
		this.#opts.log?.(`acp.${event}`, detail ? { detail } : undefined, "debug");
	}
}
