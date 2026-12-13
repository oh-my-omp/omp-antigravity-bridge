import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionBinding } from "../contracts.ts";

export interface StoredSessionBinding extends SessionBinding {
	readonly digestBoundary?: string;
}

export interface SessionKeyInput {
	readonly sessionId?: string;
	readonly cwd: string;
	readonly lean?: boolean;
}

export interface SessionStoreOptions {
	readonly filePath?: string;
	readonly agentDir?: string;
	readonly debounceMs?: number;
}

type StoreMap = Record<string, StoredSessionBinding>;

const DEFAULT_DEBOUNCE_MS = 50;

function defaultAgentDir(): string {
	return process.env.OMP_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent");
}

export function defaultSessionStorePath(agentDir?: string): string {
	return path.join(agentDir ?? defaultAgentDir(), "antigravity-bridge", "sessions.json");
}

export function makeSessionKey(input: SessionKeyInput): string {
	const base = input.sessionId && input.sessionId.length > 0 ? `sid:${input.sessionId}` : `cwd:${input.cwd}`;
	return `${base}@acp${input.lean ? "@lean" : ""}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function narrowBinding(value: unknown): StoredSessionBinding | undefined {
	if (!isPlainRecord(value)) return undefined;
	const conversationId = value.conversationId;
	if (typeof conversationId !== "string" || conversationId.length === 0) return undefined;
	const updatedAt = finiteNumber(value.updatedAt) ?? 0;
	const watermark = finiteNumber(value.watermark);
	const sysPromptHash = typeof value.sysPromptHash === "string" ? value.sysPromptHash : undefined;
	const sysPromptUpdates = finiteNumber(value.sysPromptUpdates);
	const compactionFingerprint = typeof value.compactionFingerprint === "string" ? value.compactionFingerprint : undefined;
	const digestBoundary = typeof value.digestBoundary === "string" ? value.digestBoundary : undefined;
	return {
		conversationId,
		updatedAt,
		...(watermark !== undefined ? { watermark } : {}),
		...(sysPromptHash !== undefined ? { sysPromptHash } : {}),
		...(sysPromptUpdates !== undefined ? { sysPromptUpdates } : {}),
		...(compactionFingerprint !== undefined ? { compactionFingerprint } : {}),
		...(digestBoundary !== undefined ? { digestBoundary } : {}),
	};
}

function narrowStoreMap(parsed: unknown): StoreMap {
	if (!isPlainRecord(parsed)) return {};
	const clean: StoreMap = {};
	for (const [key, value] of Object.entries(parsed)) {
		const binding = narrowBinding(value);
		if (binding) clean[key] = binding;
	}
	return clean;
}

export class SessionStore {
	readonly #filePath: string;
	readonly #debounceMs: number;
	#cache: StoreMap = {};
	readonly #dirty = new Set<string>();
	readonly #removed = new Set<string>();
	readonly #pendingCompactionHandoff = new Set<string>();
	#clearPending = false;
	#debounceTimer: ReturnType<typeof setTimeout> | undefined;
	#writeChain: Promise<void> = Promise.resolve();
	#tmpSeq = 0;

	constructor(options: SessionStoreOptions = {}) {
		this.#filePath = options.filePath ?? defaultSessionStorePath(options.agentDir);
		this.#debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
		this.#load();
	}

	get filePath(): string {
		return this.#filePath;
	}

	get size(): number {
		return Object.keys(this.#cache).length;
	}

	keys(): readonly string[] {
		return Object.keys(this.#cache);
	}

	#load(): void {
		try {
			const raw = fs.readFileSync(this.#filePath, "utf8");
			this.#cache = narrowStoreMap(JSON.parse(raw));
		} catch {
			this.#cache = {};
		}
	}

	get(key: string): StoredSessionBinding | undefined {
		const binding = this.#cache[key];
		if (!binding) return undefined;
		return { ...binding };
	}

	set(key: string, binding: StoredSessionBinding): void {
		this.#cache[key] = { ...binding };
		this.#dirty.add(key);
		this.#removed.delete(key);
		this.#schedulePersist();
	}

	delete(key: string): boolean {
		const existed = Object.hasOwn(this.#cache, key);
		delete this.#cache[key];
		this.#dirty.delete(key);
		this.#removed.add(key);
		this.#schedulePersist();
		return existed;
	}

	clear(): void {
		this.#cache = {};
		this.#dirty.clear();
		this.#removed.clear();
		this.#pendingCompactionHandoff.clear();
		this.#clearPending = true;
		if (this.#debounceTimer !== undefined) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = undefined;
		}
		this.#enqueuePersist();
	}

	rotateOnCompaction(key: string): string | undefined {
		const existing = this.#cache[key];
		if (!existing) return undefined;
		this.delete(key);
		this.#pendingCompactionHandoff.add(key);
		return existing.conversationId;
	}

	hasPendingCompactionHandoff(key: string): boolean {
		return this.#pendingCompactionHandoff.has(key);
	}

	consumePendingCompactionHandoff(key: string): boolean {
		return this.#pendingCompactionHandoff.delete(key);
	}

	markCompactionHandoff(key: string): void {
		this.#pendingCompactionHandoff.add(key);
	}

	#schedulePersist(): void {
		if (this.#debounceMs === 0) {
			this.#enqueuePersist();
			return;
		}
		if (this.#debounceTimer !== undefined) {
			clearTimeout(this.#debounceTimer);
		}
		this.#debounceTimer = setTimeout(() => {
			this.#debounceTimer = undefined;
			this.#enqueuePersist();
		}, this.#debounceMs);
	}

	#enqueuePersist(): void {
		this.#writeChain = this.#writeChain.then(() => this.#persist()).catch(() => {});
	}

	async #persist(): Promise<void> {
		const dir = path.dirname(this.#filePath);
		await fs.promises.mkdir(dir, { recursive: true });

		if (this.#clearPending) {
			this.#clearPending = false;
			const dirty = [...this.#dirty];
			const removed = [...this.#removed];
			this.#dirty.clear();
			this.#removed.clear();
			const snapshot: StoreMap = {};
			for (const key of dirty) {
				const binding = this.#cache[key];
				if (binding) snapshot[key] = binding;
			}
			for (const key of removed) {
				delete snapshot[key];
			}
			await this.#atomicWrite(snapshot, dirty, removed, true);
			return;
		}

		if (this.#dirty.size === 0 && this.#removed.size === 0) return;

		let disk: StoreMap = {};
		try {
			const raw = await fs.promises.readFile(this.#filePath, "utf8");
			disk = narrowStoreMap(JSON.parse(raw));
		} catch {}

		const dirty = [...this.#dirty];
		const removed = [...this.#removed];
		this.#dirty.clear();
		this.#removed.clear();

		const merged: StoreMap = { ...disk };
		for (const key of dirty) {
			const binding = this.#cache[key];
			if (binding) merged[key] = binding;
		}
		for (const key of removed) {
			delete merged[key];
		}

		await this.#atomicWrite(merged, dirty, removed, false);
	}

	async #atomicWrite(payload: StoreMap, dirty: readonly string[], removed: readonly string[], wasClear: boolean): Promise<void> {
		this.#tmpSeq += 1;
		const tmp = `${this.#filePath}.${process.pid}.${this.#tmpSeq}.tmp`;
		try {
			await fs.promises.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
			await fs.promises.rename(tmp, this.#filePath);
		} catch (err) {
			if (wasClear) this.#clearPending = true;
			for (const key of dirty) {
				if (!this.#removed.has(key)) this.#dirty.add(key);
			}
			for (const key of removed) {
				if (!this.#dirty.has(key)) this.#removed.add(key);
			}
			try {
				await fs.promises.unlink(tmp);
			} catch {}
			throw err;
		}
	}

	async flush(): Promise<void> {
		if (this.#debounceTimer !== undefined) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = undefined;
			this.#enqueuePersist();
		} else if (this.#clearPending || this.#dirty.size > 0 || this.#removed.size > 0) {
			this.#enqueuePersist();
		}
		let pending: Promise<void>;
		do {
			pending = this.#writeChain;
			await pending;
		} while (pending !== this.#writeChain);
	}
}
