import type { DriverActivity } from "../contracts.ts";

const SPAWN_TOOLS = new Set(["invoke_subagent", "run_subagent", "browser_subagent", "task", "swarm"]);
const MESSAGE_TOOLS = new Set(["send_message"]);
const MANAGE_TOOLS = new Set(["manage_subagents"]);

const NAME_ARG_KEYS = /^(name|subagent|subagent_name|agent|agent_name|type|recipient|role|to)$/i;
const ACTION_ARG_KEYS = /^(action|command|operation|op)$/i;
const DETAIL_MAX = 120;

export type SubagentStatus = "running" | "done" | "error" | "killed";

export interface SubagentEntry {
	readonly key: string;
	readonly id: string;
	readonly name: string;
	readonly role: string;
	status: SubagentStatus;
	readonly startedAt: number;
	readonly spawnedAtMs: number;
	lastActivityMs: number;
	endedAt?: number;
	messages: number;
	readonly detail: string;
	summary?: string;
	error?: string;
}

interface ExtractedSpawn {
	readonly name: string;
	readonly role: string;
	readonly detail: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(value: string): string {
	return value.length > DETAIL_MAX ? `${value.slice(0, DETAIL_MAX)}…` : value;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed.length > 0) return trimmed;
		}
	}
	return undefined;
}

function subagentNameFromArgs(args: Readonly<Record<string, unknown>>): string {
	for (const [k, v] of Object.entries(args)) {
		if (NAME_ARG_KEYS.test(k) && typeof v === "string" && v.trim().length > 0) {
			return truncate(v.trim());
		}
	}
	return "subagent";
}

function detailFromArgs(args: Readonly<Record<string, unknown>>): string {
	const preferred = firstNonEmptyString([args.prompt, args.Prompt, args.brief, args.task, args.description, args.message]);
	if (preferred) return truncate(preferred);
	for (const [k, v] of Object.entries(args)) {
		if (!NAME_ARG_KEYS.test(k) && !ACTION_ARG_KEYS.test(k) && typeof v === "string" && v.trim().length > 0) {
			return truncate(v.trim());
		}
	}
	return "";
}

function extractSpawnsFromArgs(args: Readonly<Record<string, unknown>>): readonly ExtractedSpawn[] {
	const raw = args.Subagents ?? args.subagents;
	if (Array.isArray(raw) && raw.length > 0) {
		const out: ExtractedSpawn[] = [];
		for (const item of raw) {
			if (!isRecord(item)) continue;
			const name = firstNonEmptyString([item.Role, item.role, item.TypeName, item.type_name, item.name, item.agent]) ?? "subagent";
			const role = firstNonEmptyString([item.Role, item.role, item.TypeName, item.type_name]) ?? name;
			const detail = firstNonEmptyString([item.Prompt, item.prompt, item.brief, item.task, item.description]) ?? "";
			out.push({ name: truncate(name), role: truncate(role), detail: truncate(detail) });
		}
		if (out.length > 0) return out;
	}
	const name = subagentNameFromArgs(args);
	const role = firstNonEmptyString([args.role, args.Role, args.type, args.TypeName, args.type_name]) ?? name;
	return [{ name, role: truncate(role), detail: detailFromArgs(args) }];
}

function manageActionIsKill(args: Readonly<Record<string, unknown>>): boolean {
	for (const [k, v] of Object.entries(args)) {
		if (ACTION_ARG_KEYS.test(k) && typeof v === "string" && /kill|stop|terminate|cancel/i.test(v)) {
			return true;
		}
	}
	return false;
}

type ToolCallActivity = Extract<DriverActivity, { readonly kind: "tool_call" }>;

export class SubagentRoster {
	readonly #entries = new Map<string, SubagentEntry>();
	readonly #now: () => number;
	#seq = 0;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	#keyFor(activity: ToolCallActivity): string {
		if (activity.callId.length > 0) return `t:${activity.callId}`;
		return `n:${this.#seq++}`;
	}

	#entriesFor(activity: ToolCallActivity): SubagentEntry[] {
		if (activity.callId.length > 0) {
			const baseKey = `t:${activity.callId}`;
			const matched: SubagentEntry[] = [];
			for (const [k, v] of this.#entries) {
				if (k === baseKey || k.startsWith(`${baseKey}:`)) matched.push(v);
			}
			return matched;
		}
		for (const entry of this.#entries.values()) {
			if (entry.status === "running") return [entry];
		}
		return [];
	}

	fold(activity: DriverActivity): void {
		try {
			this.#fold(activity);
		} catch {}
	}

	#fold(activity: DriverActivity): void {
		if (activity.kind !== "tool_call") return;
		const args: Readonly<Record<string, unknown>> = isRecord(activity.rawInput) ? activity.rawInput : {};

		if (activity.status === "started") {
			if (activity.name === "swarm" && typeof args.action === "string") {
				const action = args.action.toLowerCase();
				if (action === "kill") {
					this.#killByNameOrAll(typeof args.name === "string" ? args.name.trim() : undefined);
					return;
				}
				if (action !== "add") return;
			}
			if (SPAWN_TOOLS.has(activity.name)) {
				const baseKey = this.#keyFor(activity);
				const spawns = extractSpawnsFromArgs(args);
				const now = this.#now();
				for (let i = 0; i < spawns.length; i++) {
					const spawn = spawns[i];
					if (!spawn) continue;
					const key = spawns.length === 1 ? baseKey : `${baseKey}:${i}`;
					this.#entries.set(key, {
						key,
						id: key,
						name: spawn.name,
						role: spawn.role,
						status: "running",
						startedAt: now,
						spawnedAtMs: now,
						lastActivityMs: now,
						messages: 0,
						detail: spawn.detail,
					});
				}
				return;
			}
			if (MESSAGE_TOOLS.has(activity.name)) {
				const entry = this.#entryByName(subagentNameFromArgs(args));
				if (entry) {
					entry.messages += 1;
					entry.lastActivityMs = this.#now();
				}
				return;
			}
			if (MANAGE_TOOLS.has(activity.name) && manageActionIsKill(args)) {
				this.#killByNameOrAll(undefined);
			}
			return;
		}

		const entries = this.#entriesFor(activity);
		if (entries.length === 0) return;
		const now = this.#now();
		for (const entry of entries) {
			entry.lastActivityMs = now;
			if (activity.status === "failed") {
				entry.status = "error";
				entry.endedAt = now;
				entry.error = truncate(activity.output?.trim() || "subagent failed");
			} else {
				if (entry.status === "running") {
					entry.status = "done";
					entry.endedAt = now;
				}
				const output = activity.output?.trim();
				if (output) entry.summary = truncate(output);
			}
		}
	}

	#killByNameOrAll(name: string | undefined): void {
		const now = this.#now();
		for (const entry of this.#entries.values()) {
			if (entry.status !== "running") continue;
			if (name && name.length > 0 && entry.name !== name) continue;
			entry.status = "killed";
			entry.endedAt = now;
			entry.lastActivityMs = now;
		}
	}

	#entryByName(name: string, ...statuses: SubagentStatus[]): SubagentEntry | undefined {
		for (const entry of this.#entries.values()) {
			if (entry.name === name && (statuses.length === 0 || statuses.includes(entry.status))) {
				return entry;
			}
		}
		return undefined;
	}

	snapshot(): readonly SubagentEntry[] {
		return [...this.#entries.values()].map((entry) => ({ ...entry }));
	}

	runningCount(): number {
		let count = 0;
		for (const entry of this.#entries.values()) {
			if (entry.status === "running") count += 1;
		}
		return count;
	}

	clear(): void {
		this.#entries.clear();
	}
}

export function formatSubagentRoster(source: SubagentRoster | readonly SubagentEntry[], now: number = Date.now()): string {
	const entries = source instanceof SubagentRoster ? source.snapshot() : source;
	const running = entries.filter((e) => e.status === "running").length;
	const lines = [`antigravity subagents: ${entries.length} tracked, ${running} running`];
	for (const entry of entries) {
		const endMs = entry.endedAt ?? now;
		const secs = Math.max(0, Math.round((endMs - entry.startedAt) / 1000));
		const dur = secs >= 60 ? `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
		const parts = [
			`${entry.name} · ${entry.status} · ${dur}`,
			entry.messages > 0 ? `${entry.messages} msg` : undefined,
			entry.detail || undefined,
			entry.summary ? `summary: ${entry.summary}` : undefined,
			entry.error ? `error: ${entry.error}` : undefined,
		].filter((p): p is string => p !== undefined);
		lines.push(`- ${parts.join(" · ")}`);
	}
	return lines.join("\n");
}
