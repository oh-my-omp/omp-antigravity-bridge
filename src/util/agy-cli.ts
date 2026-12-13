import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const MIN_AGY_ACP_VERSION = "1.5.3";
export const USAGE_TIMEOUT_MS = 30_000;
export const TASK_TAIL_BYTES = 2 * 1024;

const VERSION_TIMEOUT_MS = 5_000;
const STATUS_TIMEOUT_MS = 5_000;
const ACP_TIER_TIMEOUT_MS = 15_000;
const LSOF_TIMEOUT_MS = 5_000;
const PROC_SCAN_BUDGET_MS = 5_000;
const STATUS_CAP_BYTES = 16 * 1024;
const USAGE_CAP_BYTES = 1024 * 1024;
const LSOF_CAP_BYTES = 1024 * 1024;
const MAX_TASKS = 128;
const AGY_SPAWN_DETACHED = process.platform !== "win32";
const SIGNED_IN_RE = /Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i;
const TASK_LOG_RE = /^task-(\d+)\.log$/;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export type AgyVersionStatus = "ok" | "unsupported" | "development" | "invalid" | "unavailable";

export interface AgyVersionCheck {
	readonly status: AgyVersionStatus;
	readonly version?: string;
	readonly raw: string;
}

export type AgyLoginStatus =
	| { readonly status: "signed_in"; readonly email: string; readonly method?: string }
	| { readonly status: "signed_out" }
	| { readonly status: "unavailable" }
	| { readonly status: "unknown" };

export type AgyAccountInfo =
	| { readonly status: "signed_in"; readonly email: string; readonly method?: string; readonly plan?: string }
	| { readonly status: "signed_out" }
	| { readonly status: "unavailable" }
	| { readonly status: "unknown" };

export interface FetchAgyAccountOptions {
	readonly statusTimeoutMs?: number;
	readonly acpTimeoutMs?: number;
}

export interface AgyQuotaBucket {
	readonly id?: string;
	readonly name: string;
	readonly window: string;
	readonly remainingFraction: number;
	readonly resetTime?: string;
}

export interface AgyQuotaGroup {
	readonly name: string;
	readonly description?: string;
	readonly buckets: readonly AgyQuotaBucket[];
}

export interface AgyQuotaReport {
	readonly groups: readonly AgyQuotaGroup[];
}

export type AgyArtifactKind = "conversation" | "generated" | "uploaded";
export type AgyArtifactMediaType = "image" | "audio" | "video" | "pdf" | "markdown" | "text" | "other";

export interface AgyArtifact {
	readonly name: string;
	readonly absolutePath: string;
	readonly kind: AgyArtifactKind;
	readonly mediaType: AgyArtifactMediaType;
	readonly bytes: number;
	readonly modifiedMs: number;
}

export interface AgyTask {
	readonly id: number;
	readonly logPath: string;
	readonly bytes: number;
	readonly modifiedMs: number;
	readonly active: boolean;
	readonly livenessKnown: boolean;
}

const EXT_TO_MEDIA: Readonly<Record<string, AgyArtifactMediaType>> = {
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	svg: "image",
	bmp: "image",
	mp3: "audio",
	wav: "audio",
	ogg: "audio",
	m4a: "audio",
	flac: "audio",
	mp4: "video",
	mov: "video",
	webm: "video",
	mkv: "video",
	pdf: "pdf",
	md: "markdown",
	markdown: "markdown",
	txt: "text",
	csv: "text",
	json: "text",
};

const ARTIFACT_SCAN_ROOTS: readonly { readonly sub: string | null; readonly kind: AgyArtifactKind }[] = [
	{ sub: null, kind: "conversation" },
	{ sub: ".tempmediaStorage", kind: "generated" },
	{ sub: ".user_uploaded", kind: "uploaded" },
];

const versionCache = new Map<string, Promise<AgyVersionCheck>>();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = asString(obj[key]);
		if (value !== undefined) return value;
	}
	return undefined;
}

function killProcessTree(proc: ChildProcess): void {
	const pid = proc.pid;
	if (pid !== undefined && AGY_SPAWN_DETACHED) {
		try {
			process.kill(-pid, "SIGKILL");
			return;
		} catch {}
	}
	try {
		proc.kill("SIGKILL");
	} catch {}
}

function spawnCapture(
	binary: string,
	args: readonly string[],
	timeoutMs: number,
	capBytes: number,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly code: number | null; readonly errorCode?: string }> {
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		let proc: ChildProcess | undefined;
		let watchdog: ReturnType<typeof setTimeout> | undefined;

		const finish = (result: { ok: boolean; stdout: string; code: number | null; errorCode?: string }): void => {
			if (settled) return;
			settled = true;
			if (watchdog) clearTimeout(watchdog);
			resolve(result);
		};

		try {
			proc = spawn(binary, [...args], {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				detached: AGY_SPAWN_DETACHED,
				windowsHide: true,
			});
		} catch (err) {
			const errorCode = isRecord(err) && typeof err.code === "string" ? err.code : undefined;
			finish({ ok: false, stdout: "", code: null, errorCode });
			return;
		}

		watchdog = setTimeout(() => {
			if (proc) killProcessTree(proc);
			finish({ ok: false, stdout, code: null, errorCode: "ETIMEDOUT" });
		}, timeoutMs);

		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			if (stdout.length + chunk.length > capBytes) {
				if (proc) killProcessTree(proc);
				finish({ ok: false, stdout: stdout.slice(0, capBytes), code: null, errorCode: "EMSGSIZE" });
				return;
			}
			stdout += chunk;
		});
		proc.on("error", (err: NodeJS.ErrnoException) => {
			finish({ ok: false, stdout, code: null, errorCode: err.code });
		});
		proc.on("close", (code) => {
			finish({ ok: code === 0, stdout, code });
		});
	});
}

export function resolveAgyBinary(configured?: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
	const direct = configured?.trim();
	if (direct) return direct;
	const fromEnv = env.AGY_BIN?.trim();
	if (fromEnv) return fromEnv;
	return "agy";
}

export function parseAgyVersionTriple(text: string): string | undefined {
	return /\d+\.\d+\.\d+/.exec(text)?.[0];
}

export function compareVersionTuples(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

export function agyVersionVerdict(raw: string, floor: string = MIN_AGY_ACP_VERSION): AgyVersionCheck {
	if (/\b(dev|head|development)\b/i.test(raw)) {
		return { status: "development", version: "dev", raw };
	}
	const triple = parseAgyVersionTriple(raw);
	if (!triple) return { status: "invalid", raw };
	if (compareVersionTuples(triple, floor) < 0) {
		return { status: "unsupported", version: triple, raw };
	}
	return { status: "ok", version: triple, raw };
}

export function checkAgyVersion(binary = "agy", floor: string = MIN_AGY_ACP_VERSION): Promise<AgyVersionCheck> {
	const cacheKey = `${binary}\0${floor}`;
	const cached = versionCache.get(cacheKey);
	if (cached) return cached;
	const task = spawnCapture(binary, ["--version"], VERSION_TIMEOUT_MS, 4096).then((res) => {
		if (res.errorCode !== undefined) {
			return { status: "unavailable" as const, raw: res.stdout };
		}
		return agyVersionVerdict(res.stdout, floor);
	});
	versionCache.set(cacheKey, task);
	return task;
}

export function resetAgyVersionCache(): void {
	versionCache.clear();
}

export async function isAgyInstalled(binary = "agy"): Promise<boolean> {
	if (path.isAbsolute(binary) || binary.includes(path.sep)) {
		try {
			fs.accessSync(binary, fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	}
	const check = await checkAgyVersion(binary);
	return check.status !== "unavailable";
}

export function parseAgyLoginStatus(stdout: string, exitCode: number | null): AgyLoginStatus {
	const match = SIGNED_IN_RE.exec(stdout);
	if (match?.[1]) {
		const method = match[2]?.trim();
		return {
			status: "signed_in",
			email: match[1],
			method: method && method.length > 0 ? method : undefined,
		};
	}
	if (exitCode !== null && exitCode !== 0) return { status: "signed_out" };
	return { status: "unknown" };
}

export function parseAcpAuthenticateTier(result: unknown): string | undefined {
	if (!isRecord(result)) return undefined;
	const meta = result._meta;
	if (!isRecord(meta)) return undefined;
	const agy = meta.antigravity;
	if (!isRecord(agy)) return undefined;
	const tier = agy.tier;
	if (!isRecord(tier)) return undefined;
	const name = asString(tier.name)?.trim();
	return name && name.length > 0 ? name : undefined;
}

export function formatAgyAccountLine(account: AgyAccountInfo): string {
	if (account.status === "signed_in") {
		const qualifier = account.plan ?? account.method;
		return qualifier ? `${account.email} (${qualifier})` : account.email;
	}
	if (account.status === "signed_out") {
		return "not signed in (run `agy login` or `agy acp --login`)";
	}
	return account.status;
}

function probeAcpTier(binary: string, timeoutMs: number): { readonly promise: Promise<string | undefined>; cancel: () => void } {
	let settled = false;
	let proc: ChildProcess | undefined;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	let resolveFn: (tier: string | undefined) => void = () => {};

	const finish = (tier: string | undefined): void => {
		if (settled) return;
		settled = true;
		if (watchdog) clearTimeout(watchdog);
		if (proc) killProcessTree(proc);
		resolveFn(tier);
	};

	const promise = new Promise<string | undefined>((resolve) => {
		resolveFn = resolve;
		try {
			proc = spawn(binary, ["acp", "--stdio"], {
				stdio: ["pipe", "pipe", "ignore"],
				shell: false,
				detached: AGY_SPAWN_DETACHED,
				windowsHide: true,
			});
		} catch {
			finish(undefined);
			return;
		}

		watchdog = setTimeout(() => finish(undefined), timeoutMs);

		let buffer = "";
		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				let message: unknown;
				try {
					message = JSON.parse(trimmed);
				} catch {
					continue;
				}
				if (!isRecord(message)) continue;
				if (message.id === 1 && "result" in message) {
					proc?.stdin?.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: "oauth-personal" } })}\n`,
					);
				} else if (message.id === 2) {
					finish("result" in message ? parseAcpAuthenticateTier(message.result) : undefined);
					return;
				}
			}
		});
		proc.on("error", () => finish(undefined));
		proc.on("close", () => finish(undefined));
		proc.stdin?.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: 1, clientCapabilities: {} },
			})}\n`,
		);
	});

	return { promise, cancel: () => finish(undefined) };
}

export async function fetchAgyAccount(binary = "agy", opts: FetchAgyAccountOptions = {}): Promise<AgyAccountInfo> {
	const statusTimeoutMs = opts.statusTimeoutMs ?? STATUS_TIMEOUT_MS;
	const acpTimeoutMs = opts.acpTimeoutMs ?? ACP_TIER_TIMEOUT_MS;
	const res = await spawnCapture(binary, ["login", "--status"], statusTimeoutMs, STATUS_CAP_BYTES);
	if (res.errorCode === "ENOENT") return { status: "unavailable" };
	if (res.errorCode !== undefined) return { status: "unknown" };
	const login = parseAgyLoginStatus(res.stdout, res.code);
	if (login.status !== "signed_in") return login;
	const tierProbe = probeAcpTier(binary, acpTimeoutMs);
	const plan = await tierProbe.promise;
	return { ...login, plan };
}

function parseBucket(value: unknown): AgyQuotaBucket | undefined {
	if (!isRecord(value)) return undefined;
	const remaining = asNumber(value.remaining_fraction) ?? asNumber(value.remainingFraction) ?? asNumber(value.remaining);
	const name = firstString(value, ["name", "id"]);
	if (remaining === undefined || name === undefined) return undefined;
	return {
		id: asString(value.id),
		name,
		window: firstString(value, ["window"]) ?? "unknown",
		remainingFraction: Math.max(0, Math.min(1, remaining)),
		resetTime: firstString(value, ["reset_time", "resetTime"]),
	};
}

function parseGroup(value: unknown): AgyQuotaGroup | undefined {
	if (!isRecord(value)) return undefined;
	const name = asString(value.name);
	if (name === undefined) return undefined;
	const buckets = Array.isArray(value.buckets)
		? value.buckets.map(parseBucket).filter((bucket): bucket is AgyQuotaBucket => bucket !== undefined)
		: [];
	return { name, description: asString(value.description), buckets };
}

export function parseAgyUsageJson(text: string): AgyQuotaReport {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("response was not JSON");
	}
	if (!isRecord(parsed)) throw new Error("response was not an object");
	const inner = parsed.event !== undefined ? (isRecord(parsed.result) ? parsed.result : undefined) : parsed;
	if (!inner) throw new Error("result envelope carried no result object");
	const status = (firstString(inner, ["status"]) ?? "").toUpperCase();
	if (status !== "" && status !== "SUCCESS" && status !== "OK") {
		throw new Error(`agy reported status ${status}`);
	}
	const command = isRecord(inner.command) ? inner.command : undefined;
	if (command === undefined || command.name !== "usage") {
		throw new Error("payload is not a /usage command result");
	}
	const data = (isRecord(command.data) ? command.data : undefined) ?? (isRecord(inner.data) ? inner.data : undefined);
	const rawGroups = data !== undefined && Array.isArray(data.groups) ? data.groups : undefined;
	if (rawGroups === undefined) throw new Error("no quota groups in payload");
	const groups = rawGroups.map(parseGroup).filter((group): group is AgyQuotaGroup => group !== undefined);
	if (groups.length === 0) throw new Error("no quota groups returned");
	return { groups };
}

export async function fetchAgyQuota(binary = "agy"): Promise<AgyQuotaReport | undefined> {
	const res = await spawnCapture(
		binary,
		["--print", "/usage", "--output-format", "json", "--print-timeout", `${Math.ceil(USAGE_TIMEOUT_MS / 1000)}s`],
		USAGE_TIMEOUT_MS + 5_000,
		USAGE_CAP_BYTES,
	);
	if (!res.ok || !res.stdout.trim()) return undefined;
	try {
		return parseAgyUsageJson(res.stdout);
	} catch {
		return undefined;
	}
}

export function quotaBar(fraction: number): string {
	const filled = Math.round(Math.max(0, Math.min(1, fraction)) * 20);
	return `${"█".repeat(filled)}${"░".repeat(20 - filled)}`;
}

export function resetLabel(resetTime: string, now: Date = new Date()): string {
	const at = new Date(resetTime);
	if (Number.isNaN(at.getTime())) return "";
	const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
	if (sameDay) return `resets ${hhmm}`;
	const month = MONTH_NAMES[at.getMonth()] ?? "";
	return `resets ${hhmm} on ${at.getDate()} ${month}`;
}

export function agyBrainRoot(home: string = os.homedir()): string {
	return path.join(home, ".gemini", "antigravity-cli", "brain");
}

export function agyConversationDir(conversationId: string, home: string = os.homedir()): string {
	return path.join(agyBrainRoot(home), conversationId);
}

function containedIn(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function mediaTypeFor(name: string): AgyArtifactMediaType {
	return EXT_TO_MEDIA[path.extname(name).slice(1).toLowerCase()] ?? "other";
}

function isSkippedArtifactName(name: string): boolean {
	return name.startsWith(".") || name.endsWith(".metadata.json");
}

export async function listAgyArtifacts(conversationDir: string): Promise<AgyArtifact[]> {
	let root: string;
	try {
		root = await realpath(conversationDir);
	} catch {
		return [];
	}
	const byPath = new Map<string, AgyArtifact>();
	for (const { sub, kind } of ARTIFACT_SCAN_ROOTS) {
		const dir = sub === null ? root : path.join(root, sub);
		let entries: fs.Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile() || isSkippedArtifactName(entry.name)) continue;
			let canonical: string;
			let stats: fs.Stats;
			try {
				canonical = await realpath(path.join(dir, entry.name));
				if (!containedIn(root, canonical)) continue;
				stats = await stat(canonical);
			} catch {
				continue;
			}
			if (!stats.isFile() || byPath.has(canonical)) continue;
			byPath.set(canonical, {
				name: entry.name,
				absolutePath: canonical,
				kind,
				mediaType: mediaTypeFor(entry.name),
				bytes: stats.size,
				modifiedMs: stats.mtimeMs,
			});
		}
	}
	return [...byPath.values()].sort((a, b) => b.modifiedMs - a.modifiedMs);
}

export function parseLsofOwners(output: string): Map<string, Set<number>> {
	const owners = new Map<string, Set<number>>();
	let pid: number | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			const parsed = Number(line.slice(1));
			pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
			continue;
		}
		if (!line.startsWith("n") || pid === undefined) continue;
		const filePath = line.slice(1);
		if (!filePath) continue;
		let set = owners.get(filePath);
		if (!set) {
			set = new Set();
			owners.set(filePath, set);
		}
		set.add(pid);
	}
	return owners;
}

async function scanProcOwners(targets: ReadonlySet<string>): Promise<Set<string> | undefined> {
	const deadline = Date.now() + PROC_SCAN_BUDGET_MS;
	let pids: string[];
	try {
		pids = await readdir("/proc");
	} catch {
		return undefined;
	}
	const openPaths = new Set<string>();
	for (const entry of pids) {
		if (Date.now() > deadline) return undefined;
		if (!/^\d+$/.test(entry)) continue;
		const fdDir = path.join("/proc", entry, "fd");
		let fds: string[];
		try {
			fds = await readdir(fdDir);
		} catch {
			continue;
		}
		for (const fd of fds) {
			try {
				const target = await readlink(path.join(fdDir, fd));
				if (targets.has(target)) openPaths.add(target);
			} catch {}
		}
	}
	return openPaths;
}

export async function listAgyTasks(conversationDir: string): Promise<AgyTask[]> {
	const dir = path.join(conversationDir, ".system_generated", "tasks");
	let entries: fs.Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const scanned: { id: number; logPath: string; canonicalPath: string; bytes: number; modifiedMs: number }[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const match = TASK_LOG_RE.exec(entry.name);
		if (!match?.[1]) continue;
		const logPath = path.join(dir, entry.name);
		try {
			const canonicalPath = await realpath(logPath);
			const stats = await stat(canonicalPath);
			scanned.push({
				id: Number(match[1]),
				logPath,
				canonicalPath,
				bytes: stats.size,
				modifiedMs: stats.mtimeMs,
			});
		} catch {}
	}
	scanned.sort((a, b) => b.modifiedMs - a.modifiedMs || b.id - a.id);
	const capped = scanned.slice(0, MAX_TASKS);
	if (capped.length === 0) return [];

	let activeSet: Set<string> | undefined;
	let livenessKnown = false;
	if (process.platform === "linux") {
		const targetSet = new Set(capped.map((task) => task.canonicalPath));
		activeSet = await scanProcOwners(targetSet);
		livenessKnown = activeSet !== undefined;
	} else if (process.platform !== "win32") {
		const res = await spawnCapture("lsof", ["-nP", "-Fpn", ...capped.map((task) => task.canonicalPath)], LSOF_TIMEOUT_MS, LSOF_CAP_BYTES);
		if (res.errorCode === undefined) {
			const owners = parseLsofOwners(res.stdout);
			activeSet = new Set(owners.keys());
			livenessKnown = true;
		}
	}

	return capped.map((task) => ({
		id: task.id,
		logPath: task.logPath,
		bytes: task.bytes,
		modifiedMs: task.modifiedMs,
		active: activeSet ? activeSet.has(task.canonicalPath) || activeSet.has(task.logPath) : false,
		livenessKnown,
	}));
}

export async function tailAgyTaskLog(logPath: string, maxBytes: number = TASK_TAIL_BYTES): Promise<string> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(logPath, "r");
		const stats = await handle.stat();
		const size = stats.size;
		if (size <= 0) return "";
		const toRead = Math.min(size, Math.max(0, maxBytes));
		const start = size - toRead;
		const buffer = Buffer.alloc(toRead);
		const { bytesRead } = await handle.read(buffer, 0, toRead, start);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return "";
	} finally {
		await handle?.close().catch(() => {});
	}
}

export function agyAuthInstructions(binary = "agy"): string {
	return [
		`Run \`${binary} login\` (or \`${binary} acp --login\`) in your terminal to sign in with your Google account.`,
		`Verify your session with \`${binary} login --status\`.`,
	].join("\n");
}
