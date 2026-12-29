import type { AcpMcpServerConfig, BridgeLogFn, DriverActivity, TurnDriver, TurnHandle, TurnOutcome, TurnRequest } from "../contracts.ts";
import { AcpConnection, type AcpExitInfo, type AcpPromptResult } from "./connection.ts";
import { KNOWN_STOP_REASONS, mapSessionUpdate, mapStopReason, type TrackedToolCall } from "./events.ts";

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
	readonly extraEnv?: Readonly<Record<string, string>>;
	readonly mcpServers?: () => readonly AcpMcpServerConfig[];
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
	readonly handle: TurnHandle;
	readonly markPrompted: () => void;
	promptStarted: boolean;
	promptSeq: number;
	sawResult: boolean;
	aborted: boolean;
	abortReason: string | undefined;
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

export class AcpDriver implements TurnDriver {
	readonly #opts: AcpDriverOptions;
	#conn: AcpConnection | undefined;
	#active: ActiveTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	onTurnEnd?: (outcome: TurnOutcome) => void;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		this.#record("driver-created");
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
		return Promise.resolve(turn.handle);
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

		const sessionId = turn.sessionId;
		const answered = this.#awaitPrompt(turn, sessionId, () =>
			this.#sessionStep(
				conn,
				turn,
				reused,
				() => {
					turn.promptStarted = true;
					return conn.prompt(sessionId, request.prompt, request.images, request.resources);
				},
				() => this.#applyTurnConfig(conn, turn),
			),
		);
		turn.markPrompted();
		await answered;
	}

	async #awaitPrompt(turn: ActiveTurn, sessionId: string, send: () => Promise<AcpPromptResult>): Promise<void> {
		turn.promptSeq += 1;
		const seq = turn.promptSeq;
		const superseded = (): boolean => turn.closed || seq !== turn.promptSeq;
		try {
			const result = await send();
			if (superseded()) return;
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
			if (superseded()) return;
			const aborted = turn.aborted;
			this.#settle(turn, {
				status: aborted ? "ABORTED" : "ERROR",
				...(turn.sessionId ? { conversationId: turn.sessionId } : {}),
				...(aborted ? {} : { error: `ACP prompt failed: ${describeError(err)}` }),
				aborted,
			});
		}
	}

	#steerTurn(turn: ActiveTurn, prompt: string): boolean {
		const conn = this.#conn;
		const sessionId = turn.sessionId;
		if (turn.closed || turn.aborted || !turn.promptStarted || !sessionId || !conn?.alive) return false;
		this.#record("steer", sessionId);
		this.#armIdle(turn);
		void this.#awaitPrompt(turn, sessionId, () => conn.prompt(sessionId, prompt));
		return true;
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
			turn.promptSeq <= 1 &&
			turn.activityCount === 0 &&
			turn.toolTracker.size === 0 &&
			Boolean(turn.sessionId);
		try {
			return await step();
		} catch (err) {
			if (!retryable() || !turn.sessionId) throw err;
			turn.promptStarted = false;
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
		const rawArgs = typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs;
		const bin = typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin;
		const conn = new AcpConnection({
			bin,
			binArgs: rawArgs,
			extraEnv: this.#opts.extraEnv,
			cwd: request.cwd,
			mcpServers: this.#opts.mcpServers,
			log: this.#opts.log,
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
			.then(() => conn)
			.catch((err: unknown) => {
				if (this.#conn === conn) this.#conn = undefined;
				conn.kill();
				this.#record("start-failed", describeError(err));
				throw err;
			});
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
		const { promise: outcome, resolve } = Promise.withResolvers<TurnOutcome>();
		const { promise: prompted, resolve: markPrompted } = Promise.withResolvers<void>();
		const turn: ActiveTurn = {
			request,
			sessionId: request.conversationId,
			closed: false,
			resolve,
			outcome,
			markPrompted,
			handle: {
				outcome,
				prompted,
				conversationId: () => turn.sessionId,
				steer: (prompt: string) => this.#steerTurn(turn, prompt),
				abort: (reason?: string) => this.#abortTurn(turn, reason),
			},
			promptStarted: false,
			promptSeq: 0,
			sawResult: false,
			aborted: false,
			abortReason: undefined,
			idleShortened: false,
			lastActivityMs: Date.now(),
			toolTracker: new Map(),
			asyncWork: new Set(),
			lastActivityKind: null,
			activityCount: 0,
		};
		return turn;
	}

	#armOverall(turn: ActiveTurn): void {
		const budgetMs = turn.request.turnTimeoutMs;
		if (budgetMs <= 0) return;
		turn.overallTimer = setTimeout(() => {
			if (turn.closed) return;
			this.#record("timeout", turn.sessionId);
			this.#conn?.abortAll("turn deadline");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP turn exceeded the ${budgetMs}ms deadline`);
		}, budgetMs);
	}

	#armIdle(turn: ActiveTurn, delayMs?: number): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
		turn.idleShortened = false;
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

	#settle(turn: ActiveTurn, outcome: TurnOutcome): void {
		if (turn.closed) return;
		turn.closed = true;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
		if (this.#active === turn) this.#active = undefined;
		turn.markPrompted();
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
		this.#opts.log?.(`acp.${event}`, detail ? { detail } : undefined, "debug");
	}
}
