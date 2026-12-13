import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { LogLevel } from "../contracts.ts";
import { redactText } from "./redact.ts";

export interface DailyLoggerOptions {
	readonly dir: string;
	readonly retentionDays?: number;
	readonly debug?: boolean;
	readonly now?: () => Date;
}

export interface DailyLogger {
	readonly dir: string;
	log(event: string, data?: unknown, level?: LogLevel): void;
	flush(): Promise<void>;
	todayPath(): string;
}

const MAX_STRING = 2000;
const MAX_DEPTH = 6;
const MAX_RECORD = 4000;
const DEFAULT_RETENTION_DAYS = 14;
const SECRET_KEY = /token|secret|password|passphrase|authorization|api[-_]?key|cookie|headers/i;
const IMPORTANT_WARN_RE = /stall|timeout/i;
const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.ndjson$/;

export function defaultLogsDir(agentDir: string): string {
	return path.join(agentDir, "antigravity-bridge", "logs");
}

function dayKey(date: Date): string {
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isEnvTruthy(value: string | undefined): boolean {
	if (value === undefined) return false;
	const lowered = value.trim().toLowerCase();
	return lowered === "1" || lowered === "true" || lowered === "yes" || lowered === "on";
}

function scrub(value: unknown, depth: number): unknown {
	if (value === null || value === undefined) return value;
	if (value instanceof Error) {
		return {
			name: value.name,
			message: scrub(value.message, depth),
			stack: scrub(value.stack, depth),
		};
	}
	if (typeof value === "string") {
		const clean = redactText(value);
		return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}…(truncated)` : clean;
	}
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= MAX_DEPTH) return "(depth limit)";
	if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrub(item, depth + 1));
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			out[key] = SECRET_KEY.test(key) ? "[redacted]" : scrub(entry, depth + 1);
		}
		return out;
	}
	return String(value);
}

function hasImportantWarnData(data: unknown): boolean {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
	for (const [key, entry] of Object.entries(data)) {
		if ((key === "reason" || key === "kind" || key === "error") && typeof entry === "string" && IMPORTANT_WARN_RE.test(entry)) {
			return true;
		}
	}
	return false;
}

function shouldPersist(verbose: boolean, level: LogLevel, event: string, data: unknown): boolean {
	if (verbose) return true;
	if (level === "error") return true;
	if (level === "warn" && (IMPORTANT_WARN_RE.test(event) || hasImportantWarnData(data))) return true;
	return false;
}

export function createDailyLogger(opts: DailyLoggerOptions): DailyLogger {
	const dir = opts.dir;
	const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
	const verbose = opts.debug ?? isEnvTruthy(process.env.AGY_DEBUG);
	const now = opts.now ?? (() => new Date());
	let chain: Promise<void> = Promise.resolve();
	let ensuredDay = "";
	let pruned = false;

	async function prune(): Promise<void> {
		if (pruned) return;
		pruned = true;
		const cutoff = dayKey(new Date(now().getTime() - retentionDays * 86_400_000));
		const names = await readdir(dir).catch(() => [] as string[]);
		for (const name of names) {
			if (!DATE_FILE_RE.test(name)) continue;
			if (name.slice(0, 10) >= cutoff) continue;
			await unlink(path.join(dir, name)).catch(() => {});
		}
	}

	function write(level: LogLevel, event: string, data: unknown): void {
		const date = now();
		const day = dayKey(date);
		let line: string;
		try {
			const record: Record<string, unknown> = {
				ts: date.toISOString(),
				level,
				event,
			};
			if (data !== undefined) {
				record.data = scrub(data, 0);
			}
			line = JSON.stringify(record);
			if (line.length > MAX_RECORD) {
				record.data = `(record exceeded ${MAX_RECORD} bytes; payload dropped)`;
				line = JSON.stringify(record);
			}
			line += "\n";
		} catch {
			line = `${JSON.stringify({ ts: date.toISOString(), level, event, data: "(unserializable)" })}\n`;
		}

		chain = chain.then(async () => {
			try {
				if (ensuredDay !== day) {
					await mkdir(dir, { recursive: true });
					ensuredDay = day;
					await prune();
				}
				await appendFile(path.join(dir, `${day}.ndjson`), line, "utf8");
			} catch {
				try {
					ensuredDay = "";
					await mkdir(dir, { recursive: true });
					ensuredDay = day;
					await appendFile(path.join(dir, `${day}.ndjson`), line, "utf8");
				} catch {}
			}
		});
	}

	return {
		dir,
		log(event: string, data?: unknown, level: LogLevel = "debug"): void {
			if (!shouldPersist(verbose, level, event, data)) return;
			write(level, event, data);
		},
		flush(): Promise<void> {
			return chain.catch(() => {});
		},
		todayPath(): string {
			return path.join(dir, `${dayKey(now())}.ndjson`);
		},
	};
}
