import path from "node:path";
import { isMainThread, threadId } from "node:worker_threads";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
} from "@oh-my-pi/pi-ai";
import type {
	BridgeAttachResult,
	BridgeLogFn,
	BridgeStreamSimple,
	McpBridgeDeps,
	McpServerHandle,
	RealmSession,
	SessionPort,
} from "../contracts.ts";
import { type McpStartResult, startMcpServer } from "./mcp-server.ts";

const REALM_KEY = Symbol.for("omp-antigravity-bridge.realm");
const REALM_BRAND = Symbol.for("omp-antigravity-bridge.realm.brand");

const NO_TURN = "no active antigravity turn; the pi tool bridge only works while an antigravity model is streaming";
const SEVERAL_TURNS = "several antigravity sessions are streaming in this process and this request carries no session token";

export interface ThreadIdentity {
	readonly isMainThread: boolean;
	readonly threadId: number;
}

let threadOverride: ThreadIdentity | undefined;

export function pidTag(): string {
	const info = threadOverride ?? { isMainThread, threadId };
	return info.isMainThread ? String(process.pid) : `${process.pid}-t${info.threadId}`;
}

export function isWorkerRealm(): boolean {
	return !(threadOverride ?? { isMainThread, threadId }).isMainThread;
}

export function setThreadIdentityForTests(info: ThreadIdentity | undefined): void {
	threadOverride = info;
}

export function approvalHookScriptPath(logsDir: string): string {
	return path.join(logsDir, `approval-hook-${pidTag()}.js`);
}

export function liveSessionId(sessionManager: unknown): string | undefined {
	if (typeof sessionManager !== "object" || sessionManager === null || !("getSessionId" in sessionManager)) {
		return undefined;
	}
	const reader: unknown = Reflect.get(sessionManager, "getSessionId");
	if (typeof reader !== "function") return undefined;
	try {
		const id: unknown = reader.call(sessionManager);
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

export interface BridgeRealm {
	readonly streamSimple: BridgeStreamSimple;
	join(port: SessionPort): RealmSession;
	registerTeardownCleanup(cleanup: () => void | Promise<void>): void;
	memberCount(): number;
}

interface Member {
	readonly port: SessionPort;
	bridge?: McpBridgeDeps;
	log?: BridgeLogFn;
	route?: { readonly token: string; remove(): void };
}

function createRefusedStream(model: Model<Api>, message: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const error: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
	stream.push({ type: "error", reason: "error", error });
	stream.end();
	return stream;
}

class RealmImpl implements BridgeRealm {
	readonly [REALM_BRAND] = true;
	readonly #members = new Set<Member>();
	readonly #claims = new WeakMap<AbortSignal, Member>();
	readonly #teardownCleanups = new Set<() => void | Promise<void>>();
	#starting: Promise<McpStartResult> | null = null;
	#server: McpServerHandle | null = null;
	#closing: Promise<void> = Promise.resolve();

	readonly streamSimple: BridgeStreamSimple = (model, context, options) => {
		const member = this.#memberFor(options?.sessionId, options?.signal);
		if (!member) return createRefusedStream(model, "Antigravity bridge: no live session in this process");
		return member.port.streamSimple(model, context, options);
	};

	memberCount(): number {
		return this.#members.size;
	}

	registerTeardownCleanup(cleanup: () => void | Promise<void>): void {
		this.#teardownCleanups.add(cleanup);
	}

	join(port: SessionPort): RealmSession {
		const member: Member = { port };
		this.#members.add(member);
		let left = false;
		return {
			attachBridge: (deps, log) => this.#attach(member, deps, log),
			claim: (signal) => {
				if (signal) this.#claims.set(signal, member);
			},
			leave: async () => {
				if (left) return;
				left = true;
				member.route?.remove();
				member.route = undefined;
				this.#members.delete(member);
				if (this.#members.size === 0) await this.#teardown();
			},
		};
	}

	async dispose(): Promise<void> {
		for (const member of this.#members) {
			member.route?.remove();
			member.route = undefined;
		}
		this.#members.clear();
		await this.#teardown();
	}

	#memberFor(sessionId: string | undefined, signal?: AbortSignal): Member | undefined {
		const members = [...this.#members];
		if (sessionId) {
			for (let i = members.length - 1; i >= 0; i -= 1) {
				const candidate = members[i];
				if (candidate && candidate.port.sessionId() === sessionId) return candidate;
			}
			for (let i = members.length - 1; i >= 0; i -= 1) {
				const candidate = members[i];
				const id = candidate?.port.sessionId();
				if (candidate && id !== undefined && sessionId.startsWith(`${id}:`)) return candidate;
			}
		}
		if (signal) {
			const claimed = this.#claims.get(signal);
			if (claimed && this.#members.has(claimed)) return claimed;
		}
		const main = members.find((member) => member.port.kind === "main");
		if (main) return main;
		return members.length === 1 ? members[0] : undefined;
	}

	async #attach(member: Member, deps: McpBridgeDeps, log: BridgeLogFn): Promise<BridgeAttachResult> {
		member.bridge = deps;
		member.log = log;
		const first = this.#starting === null;
		if (this.#starting === null) {
			this.#starting = this.#closing.then(() =>
				startMcpServer(this.#router, {
					log: (event, data, level) => this.#log(event, data, level),
					addDirConfig: false,
				}),
			);
		}
		const starting = this.#starting;
		let started: McpStartResult;
		try {
			started = await starting;
		} catch (error) {
			if (this.#starting === starting) this.#starting = null;
			throw error;
		}
		if (!started.ok || !started.handle) {
			if (this.#starting === starting) this.#starting = null;
			return { ok: false, reason: started.reason, first };
		}
		if (!this.#members.has(member)) {
			return { ok: false, reason: "session ended before the bridge started", first };
		}
		const server = started.handle;
		this.#server = server;
		member.route?.remove();
		const route = server.addRoute(deps);
		member.route = route;
		return {
			ok: true,
			first,
			handle: {
				port: server.port,
				token: route.token,
				realmToken: server.token,
				approvals: server.approvals,
				close: async () => {
					route.remove();
				},
			},
		};
	}

	async #teardown(): Promise<void> {
		const starting = this.#starting;
		this.#starting = null;
		this.#server = null;
		const cleanups = [...this.#teardownCleanups];
		this.#teardownCleanups.clear();
		this.#closing = (async () => {
			if (starting) {
				const started = await starting;
				await started.handle?.close();
			}
			for (const cleanup of cleanups) {
				try {
					await cleanup();
				} catch {}
			}
		})().catch(() => {});
		await this.#closing;
	}

	readonly #router: McpBridgeDeps = {
		listTools: () => {
			const attached = [...this.#members].filter((member) => member.bridge !== undefined);
			const target = this.#streaming() ?? (attached.length === 1 ? attached[0] : undefined);
			if (target?.bridge) return target.bridge.listTools();
			this.#log("list-tools-refused", { reason: this.#unattributed(), sessions: attached.length }, "warn");
			return [];
		},
		onToolCall: (callId, name, args, signal) => {
			const target = this.#streaming();
			if (!target?.bridge) return Promise.reject(new Error(this.#unattributed()));
			return target.bridge.onToolCall(callId, name, args, signal);
		},
		onApproval: (ticket, payload) => {
			const conversationId =
				typeof payload.conversationId === "string" && payload.conversationId.length > 0 ? payload.conversationId : undefined;
			const target = this.#streaming(conversationId);
			const onApproval = target?.bridge?.onApproval;
			if (onApproval) {
				onApproval(ticket, payload);
				return;
			}
			this.#server?.approvals.resolve(ticket, { allow: false, reason: this.#unroutableApproval(conversationId) });
		},
	};

	#streaming(conversationId?: string): Member | undefined {
		const open = [...this.#members].filter((member) => member.bridge !== undefined && member.port.hasActiveTurn());
		if (open.length === 0) return undefined;
		if (open.length === 1) {
			const only = open[0];
			if (!only) return undefined;
			const onlyConv = only.port.conversationId();
			if (conversationId === undefined || onlyConv === undefined || onlyConv === conversationId) {
				return only;
			}
			return undefined;
		}
		if (conversationId === undefined) return undefined;
		const owners = open.filter((member) => member.port.conversationId() === conversationId);
		return owners.length === 1 ? owners[0] : undefined;
	}

	#unattributed(): string {
		const open = [...this.#members].filter((member) => member.bridge !== undefined && member.port.hasActiveTurn());
		return open.length > 1 ? SEVERAL_TURNS : NO_TURN;
	}

	#unroutableApproval(conversationId?: string): string {
		const open = [...this.#members].filter((member) => member.bridge !== undefined && member.port.hasActiveTurn());
		if (open.length > 1) return `approval gate: ${SEVERAL_TURNS}`;
		if (open.length === 1 && conversationId !== undefined) {
			return `approval gate: conversation ${conversationId} does not match the active antigravity session`;
		}
		return "approval gate: no antigravity turn is streaming, so this delegated run's mutating tool call cannot reach an OMP approval and is denied; run the mutating step inside an antigravity turn, or set approvalsGateMode off";
	}

	#log(event: string, data?: Readonly<Record<string, unknown>>, level?: "debug" | "info" | "warn" | "error"): void {
		const sink = [...this.#members].find((member) => member.log !== undefined)?.log;
		if (!sink) return;
		try {
			sink(event, data, level);
		} catch {}
	}
}

function isRealm(value: unknown): value is RealmImpl {
	return typeof value === "object" && value !== null && Reflect.get(value, REALM_BRAND) === true;
}

export function bridgeRealm(): BridgeRealm {
	const existing: unknown = Reflect.get(globalThis, REALM_KEY);
	if (isRealm(existing)) return existing;
	const realm = new RealmImpl();
	Reflect.set(globalThis, REALM_KEY, realm);
	return realm;
}

export async function resetRealmForTests(): Promise<void> {
	const existing: unknown = Reflect.get(globalThis, REALM_KEY);
	Reflect.deleteProperty(globalThis, REALM_KEY);
	threadOverride = undefined;
	if (isRealm(existing)) await existing.dispose();
}
