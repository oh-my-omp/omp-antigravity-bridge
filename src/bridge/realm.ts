import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
} from "@oh-my-pi/pi-ai";
import type { BridgeStreamSimple, RealmSession, SessionPort } from "../contracts.ts";

const REALM_KEY = Symbol.for("omp-antigravity-bridge.realm");
const REALM_BRAND = Symbol.for("omp-antigravity-bridge.realm.brand");

export interface BridgeRealm {
	readonly streamSimple: BridgeStreamSimple;
	join(port: SessionPort): RealmSession;
	memberCount(): number;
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
	readonly #members = new Set<SessionPort>();
	readonly #claims = new WeakMap<AbortSignal, SessionPort>();

	readonly streamSimple: BridgeStreamSimple = (model, context, options) => {
		const member = this.#memberFor(options?.sessionId, options?.signal);
		if (!member) return createRefusedStream(model, "Antigravity bridge: no live session in this process");
		return member.streamSimple(model, context, options);
	};

	memberCount(): number {
		return this.#members.size;
	}

	join(port: SessionPort): RealmSession {
		this.#members.add(port);
		return {
			claim: (signal) => {
				if (signal) this.#claims.set(signal, port);
			},
			leave: () => {
				this.#members.delete(port);
			},
		};
	}

	#memberFor(sessionId: string | undefined, signal: AbortSignal | undefined): SessionPort | undefined {
		const members = [...this.#members].reverse();
		if (sessionId) {
			const owner =
				members.find((member) => member.sessionId() === sessionId) ??
				members.find((member) => {
					const id = member.sessionId();
					return id !== undefined && sessionId.startsWith(`${id}:`);
				});
			if (owner) return owner;
		}
		const claimed = signal ? this.#claims.get(signal) : undefined;
		if (claimed && this.#members.has(claimed)) return claimed;
		return members.findLast((member) => member.kind === "main") ?? (members.length === 1 ? members[0] : undefined);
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

export function resetRealmForTests(): void {
	Reflect.deleteProperty(globalThis, REALM_KEY);
}
