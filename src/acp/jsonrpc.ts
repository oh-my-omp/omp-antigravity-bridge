export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

const NOISE_MARKERS: readonly string[] = ["Opening in existing browser session."];

export function isKnownNoiseLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	return NOISE_MARKERS.some((marker) => trimmed === marker);
}

export function stripGluedNoise(line: string): string | null {
	for (const marker of NOISE_MARKERS) {
		const idx = line.indexOf(marker);
		if (idx >= 0) return line.slice(idx + marker.length).trim();
	}
	return null;
}

export interface JsonRpcErrorShape {
	readonly code: number;
	readonly message: string;
	readonly data?: unknown;
}

export interface JsonRpcIncoming {
	readonly id?: number | string | null;
	readonly method?: string;
	readonly params?: unknown;
	readonly result?: unknown;
	readonly error?: JsonRpcErrorShape;
}

export type SendFn = (frame: string) => void;

export interface JsonRpcSessionOptions {
	readonly send: SendFn;
	readonly onRequest?: (method: string, params: unknown) => Promise<unknown>;
	readonly onNotification?: (method: string, params: unknown) => void;
	readonly onParseError?: (line: string) => void;
	readonly onOverflow?: (detail: string) => void;
	readonly defaultTimeoutMs?: number;
	readonly maxFrameBytes?: number;
}

interface PendingRequest {
	readonly resolve: (value: unknown) => void;
	readonly reject: (err: Error) => void;
	readonly method: string;
	timer?: ReturnType<typeof setTimeout>;
}

export class JsonRpcTimeoutError extends Error {
	readonly method: string;
	readonly timeoutMs: number;

	constructor(method: string, timeoutMs: number, message?: string) {
		super(message ?? `ACP request timed out after ${timeoutMs}ms: ${method}`);
		this.name = "JsonRpcTimeoutError";
		this.method = method;
		this.timeoutMs = timeoutMs;
	}
}

export class JsonRpcResponseError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(error: JsonRpcErrorShape) {
		super(error.message);
		this.name = "JsonRpcResponseError";
		this.code = error.code;
		this.data = error.data;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseErrorShape(value: unknown): JsonRpcErrorShape | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.code !== "number" || typeof value.message !== "string") return undefined;
	return {
		code: value.code,
		message: value.message,
		...(value.data !== undefined ? { data: value.data } : {}),
	};
}

function parseIncoming(value: unknown): JsonRpcIncoming | null {
	if (!isRecord(value)) return null;
	const rawId = value.id;
	const id = typeof rawId === "number" || typeof rawId === "string" || rawId === null ? rawId : undefined;
	const method = typeof value.method === "string" ? value.method : undefined;
	const error = parseErrorShape(value.error);
	return {
		...(id !== undefined ? { id } : {}),
		...(method !== undefined ? { method } : {}),
		...(value.params !== undefined ? { params: value.params } : {}),
		...(value.result !== undefined ? { result: value.result } : {}),
		...(error !== undefined ? { error } : {}),
	};
}

export class JsonRpcSession {
	readonly #send: SendFn;
	readonly #opts: JsonRpcSessionOptions;
	readonly #maxFrameBytes: number;
	readonly #pending = new Map<number, PendingRequest>();
	#nextId = 1;
	#aborted = false;
	#overflowed = false;
	#lineBuf = "";
	parseErrors = 0;

	constructor(opts: JsonRpcSessionOptions) {
		this.#opts = opts;
		this.#send = opts.send;
		this.#maxFrameBytes = opts.maxFrameBytes ?? MAX_FRAME_BYTES;
	}

	feed(chunk: string): void {
		if (this.#overflowed) return;
		this.#lineBuf += chunk;
		if (this.#lineBuf.length > this.#maxFrameBytes) {
			const detail = `${this.#lineBuf.length} bytes buffered with no newline (cap ${this.#maxFrameBytes})`;
			this.#overflow(detail);
			return;
		}
		const lines = this.#lineBuf.split("\n");
		this.#lineBuf = lines.pop() ?? "";
		for (const raw of lines) {
			const line = raw.trim();
			if (!line) continue;
			if (isKnownNoiseLine(line)) continue;
			const msg = this.#parseLine(line);
			if (!msg) continue;
			this.#handleMessage(msg);
		}
	}

	#parseLine(line: string): JsonRpcIncoming | null {
		try {
			const parsed: unknown = JSON.parse(line);
			const incoming = parseIncoming(parsed);
			if (incoming) return incoming;
		} catch {
			const repaired = stripGluedNoise(line);
			if (repaired) {
				try {
					const parsed: unknown = JSON.parse(repaired);
					const incoming = parseIncoming(parsed);
					if (incoming) return incoming;
				} catch {
					this.parseErrors += 1;
					this.#opts.onParseError?.(line.slice(0, 200));
					return null;
				}
			}
		}
		this.parseErrors += 1;
		this.#opts.onParseError?.(line.slice(0, 200));
		return null;
	}

	#overflow(detail: string): void {
		this.#overflowed = true;
		this.#lineBuf = "";
		this.abortAll(`stdout frame overflow: ${detail}`);
		this.#opts.onOverflow?.(detail);
	}

	#handleMessage(msg: JsonRpcIncoming): void {
		if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
			const id = Number(msg.id);
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (msg.error) {
				pending.reject(new JsonRpcResponseError(msg.error));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}
		if (msg.method === undefined) return;
		if (msg.id !== undefined && msg.id !== null) {
			const id = msg.id;
			const method = msg.method;
			const handler = this.#opts.onRequest;
			if (!handler) {
				this.#sendError(id, -32601, `client does not support method: ${method}`);
				return;
			}
			void Promise.resolve()
				.then(() => handler(method, msg.params))
				.then((result) => {
					if (this.#aborted) return;
					this.#send(JSON.stringify({ jsonrpc: "2.0", id, result: result ?? {} }));
				})
				.catch((err: unknown) => {
					if (this.#aborted) return;
					const message = err instanceof Error ? err.message : String(err);
					this.#sendError(id, -32000, message);
				});
			return;
		}
		this.#opts.onNotification?.(msg.method, msg.params);
	}

	#sendError(id: number | string, code: number, message: string): void {
		if (this.#aborted) return;
		this.#send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
	}

	request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (this.#aborted) return Promise.reject(new Error("connection aborted"));
		const id = this.#nextId++;
		const effective = timeoutMs ?? this.#opts.defaultTimeoutMs ?? 0;
		return new Promise<unknown>((resolve, reject) => {
			const pending: PendingRequest = { resolve, reject, method };
			if (effective > 0) {
				pending.timer = setTimeout(() => {
					this.#pending.delete(id);
					reject(new JsonRpcTimeoutError(method, effective));
				}, effective);
			}
			this.#pending.set(id, pending);
			this.#send(JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }));
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.#aborted) return;
		this.#send(JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} }));
	}

	abortAll(reason: string): void {
		this.#aborted = true;
		for (const [id, pending] of this.#pending) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(new Error(`${reason} (request: ${pending.method})`));
			this.#pending.delete(id);
		}
	}

	get pendingCount(): number {
		return this.#pending.size;
	}
}
