import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const MIN_AGY_ACP_VERSION = "1.5.3";
export const TASK_TAIL_BYTES = 2 * 1024;

const VERSION_TIMEOUT_MS = 5_000;
const LSOF_TIMEOUT_MS = 5_000;
const PROC_SCAN_BUDGET_MS = 5_000;
const LSOF_CAP_BYTES = 1024 * 1024;
const MAX_TASKS = 128;
const AGY_SPAWN_DETACHED = process.platform !== "win32";
const TASK_LOG_RE = /^task-(\d+)\.log$/;

export type AgyVersionStatus = "ok" | "unsupported" | "development" | "invalid" | "unavailable";

export interface AgyVersionCheck {
	readonly status: AgyVersionStatus;
	readonly version?: string;
	readonly raw: string;
}

export interface AgyTask {
	readonly id: number;
	readonly logPath: string;
	readonly bytes: number;
	readonly modifiedMs: number;
	readonly active: boolean;
	readonly livenessKnown: boolean;
}

const versionCache = new Map<string, Promise<AgyVersionCheck>>();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
): Promise<{ readonly stdout: string; readonly errorCode?: string }> {
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		let proc: ChildProcess | undefined;
		let watchdog: ReturnType<typeof setTimeout> | undefined;

		const finish = (result: { stdout: string; errorCode?: string }): void => {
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
			finish({ stdout: "", errorCode });
			return;
		}

		watchdog = setTimeout(() => {
			if (proc) killProcessTree(proc);
			finish({ stdout, errorCode: "ETIMEDOUT" });
		}, timeoutMs);

		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			if (stdout.length + chunk.length > capBytes) {
				if (proc) killProcessTree(proc);
				finish({ stdout: stdout.slice(0, capBytes), errorCode: "EMSGSIZE" });
				return;
			}
			stdout += chunk;
		});
		proc.on("error", (err: NodeJS.ErrnoException) => {
			finish({ stdout, errorCode: err.code });
		});
		proc.on("close", () => {
			finish({ stdout });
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

export function agyBrainRoot(home: string = os.homedir()): string {
	return path.join(home, ".gemini", "antigravity-cli", "brain");
}

export function agyConversationDir(conversationId: string, home: string = os.homedir()): string {
	return path.join(agyBrainRoot(home), conversationId);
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
