import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	armBackgroundWatch,
	BACKGROUND_WATCH_ENTRY_TYPE,
	type BackgroundWatchEntry,
	type BackgroundWatchEntryView,
	buildTaskWakeContent,
	looksBackgroundNativeCall,
	rearmPlansFromEntries,
	UNTRUSTED_TASK_BANNER,
	WATCH_CAP_MS,
	type WatchedTask,
} from "../src/bridge/background-watch.ts";
import { withDialogLock } from "../src/bridge/dialog-lock.ts";
import { formatSubagentRoster, SubagentRoster } from "../src/bridge/subagent-roster.ts";
import type { DriverActivity } from "../src/contracts.ts";

async function scanTempTasks(conversationDir: string, activeIds: ReadonlySet<number> = new Set()): Promise<WatchedTask[]> {
	const dir = path.join(conversationDir, ".system_generated", "tasks");
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const tasks: WatchedTask[] = [];
	for (const name of names) {
		const match = /^task-(\d+)\.log$/.exec(name);
		if (!match) continue;
		const id = Number(match[1]);
		const logPath = path.join(dir, name);
		const info = await stat(logPath);
		tasks.push({
			id,
			logPath,
			bytes: info.size,
			modifiedMs: info.mtimeMs,
			active: activeIds.has(id),
			livenessKnown: true,
		});
	}
	return tasks.sort((a, b) => a.id - b.id);
}

describe("rearmPlansFromEntries", () => {
	it("pairs armed and settled entries, splits expired orphans, and deduplicates", () => {
		const now = 10_000_000;
		const entries: BackgroundWatchEntryView[] = [
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: { kind: "armed", conversationId: "c1", turnStartMs: now - 1000, armedAt: now - 500 },
			},
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: { kind: "settled", conversationId: "c1", armedAt: now - 500, settledAt: now - 100, taskIds: [1] },
			},
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: { kind: "armed", conversationId: "c2", turnStartMs: now - 5000, armedAt: now - 4000 },
			},
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: { kind: "armed", conversationId: "c2", turnStartMs: now - 5000, armedAt: now - 4000 },
			},
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: { kind: "armed", conversationId: "c3", turnStartMs: now - WATCH_CAP_MS - 5000, armedAt: now - WATCH_CAP_MS - 1000 },
			},
			{
				customType: "other-entry",
				data: { kind: "armed", conversationId: "ignored", turnStartMs: 0, armedAt: now - 100 },
			},
			{
				customType: BACKGROUND_WATCH_ENTRY_TYPE,
				data: null,
			},
		];

		const result = rearmPlansFromEntries(entries, now);
		expect(result.plans).toEqual([{ conversationId: "c2", turnStartMs: now - 5000, armedAt: now - 4000 }]);
		expect(result.expired).toEqual([{ conversationId: "c3", turnStartMs: now - WATCH_CAP_MS - 5000, armedAt: now - WATCH_CAP_MS - 1000 }]);
	});

	it("accepts raw BackgroundWatchEntry records and custom capMs", () => {
		const now = 50_000;
		const raw: BackgroundWatchEntry[] = [
			{ kind: "armed", conversationId: "c1", turnStartMs: 40_000, armedAt: 45_000 },
			{ kind: "armed", conversationId: "c2", turnStartMs: 10_000, armedAt: 20_000 },
		];
		const result = rearmPlansFromEntries(raw, { now, capMs: 10_000 });
		expect(result.plans).toEqual([{ conversationId: "c1", turnStartMs: 40_000, armedAt: 45_000 }]);
		expect(result.expired).toEqual([{ conversationId: "c2", turnStartMs: 10_000, armedAt: 20_000 }]);
	});
});

describe("buildTaskWakeContent and looksBackgroundNativeCall", () => {
	it("includes untrusted banner, liveness-only wording, and redacts log tails", () => {
		const content = buildTaskWakeContent({
			tasks: [
				{ id: 7, logPath: "/tmp/task-7.log", tailText: "token=sk-secret-123\nok" },
				{ id: 8, logPath: "/tmp/task-8.log", tailText: "   " },
			],
			outcome: "settled",
			elapsedS: 12,
			redact: (text) => text.replace(/sk-[a-z0-9-]+/g, "[REDACTED]"),
		});
		expect(content).toContain("no writer observed on task-7, task-8");
		expect(content).toContain("liveness reading, not a completion fact");
		expect(content).not.toContain("finished");
		expect(content).toContain(UNTRUSTED_TASK_BANNER);
		expect(content).toContain("token=[REDACTED]");
		expect(content).not.toContain("sk-secret-123");
		expect(content).toContain("(empty log)");
	});

	it("formats gaveup wording when cap is hit", () => {
		const content = buildTaskWakeContent({
			tasks: [{ id: 3, logPath: "/tmp/task-3.log", tailText: "still running" }],
			outcome: "gaveup",
			elapsedS: 1800,
		});
		expect(content).toContain("stopped watching after 1800s");
		expect(content).toContain("still showed activity");
	});

	it("detects background native calls by WaitMsBeforeAsync", () => {
		expect(looksBackgroundNativeCall({ WaitMsBeforeAsync: 500 })).toBe(true);
		expect(looksBackgroundNativeCall({ WaitMsBeforeAsync: 0 })).toBe(false);
		expect(looksBackgroundNativeCall({ WaitMsBeforeAsync: -1 })).toBe(false);
		expect(looksBackgroundNativeCall({ WaitMsBeforeAsync: Number.NaN })).toBe(false);
		expect(looksBackgroundNativeCall({ CommandLine: "echo hi" })).toBe(false);
	});
});

describe("armBackgroundWatch", () => {
	it("watches a live temp dir, settles once after quiet period, and redacts wake output", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "bg-watch-live-"));
		const tasksDir = path.join(dir, ".system_generated", "tasks");
		await mkdir(tasksDir, { recursive: true });
		const logPath = path.join(tasksDir, "task-1.log");
		const turnStartMs = Date.now() - 500;
		const activeIds = new Set<number>([1]);
		await writeFile(logPath, "building...\nsecret=API_KEY_999\n");

		const settles: { outcome: string; taskIds: readonly number[] }[] = [];
		const wakes: string[] = [];
		let resolveWake!: () => void;
		const wakeDone = new Promise<void>((resolve) => {
			resolveWake = resolve;
		});

		const handle = armBackgroundWatch({
			conversationId: "conv-live",
			conversationDir: dir,
			turnStartMs,
			pollMs: 15,
			quietMs: 40,
			capMs: 5_000,
			listTasks: (convDir) => scanTempTasks(convDir, activeIds),
			tail: (p) => readFile(p, "utf8"),
			redact: (t) => t.replace(/API_KEY_\d+/g, "[REDACTED]"),
			onSettle: (res) => settles.push(res),
			sendWake: (content) => {
				wakes.push(content);
				resolveWake();
			},
		});

		setTimeout(() => {
			activeIds.delete(1);
		}, 30);

		await wakeDone;
		expect(handle.stopped).toBe(true);
		expect(settles).toEqual([{ outcome: "settled", taskIds: [1] }]);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toContain("task-1");
		expect(wakes[0]).toContain("secret=[REDACTED]");
		expect(wakes[0]).not.toContain("API_KEY_999");

		await rm(dir, { recursive: true, force: true });
	});

	it("ignores already-settled baseline tasks at arm time and settles silently", async () => {
		let clock = 10_000;
		const settles: { outcome: string; taskIds: readonly number[] }[] = [];
		const wakes: string[] = [];
		let resolveSettle!: () => void;
		const done = new Promise<void>((resolve) => {
			resolveSettle = resolve;
		});

		const idleTask: WatchedTask = {
			id: 5,
			logPath: "/tmp/task-5.log",
			bytes: 120,
			modifiedMs: 9_900,
			active: false,
			livenessKnown: true,
		};

		const handle = armBackgroundWatch({
			conversationId: "conv-baseline",
			conversationDir: "/tmp/unused",
			turnStartMs: 9_000,
			pollMs: 100,
			quietMs: 300,
			capMs: 5_000,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
			listTasks: async () => [idleTask],
			tail: async () => "old output",
			onSettle: (res) => {
				settles.push(res);
				resolveSettle();
			},
			sendWake: (content) => wakes.push(content),
		});

		await done;
		expect(handle.stopped).toBe(true);
		expect(settles).toEqual([{ outcome: "settled", taskIds: [] }]);
		expect(wakes).toHaveLength(0);
	});

	it("stops cleanly on handle.stop() without waking or settling", async () => {
		const settles: unknown[] = [];
		const wakes: string[] = [];

		const handle = armBackgroundWatch({
			conversationId: "conv-stop",
			conversationDir: "/tmp/unused",
			turnStartMs: 0,
			pollMs: 10_000,
			quietMs: 30_000,
			capMs: 60_000,
			listTasks: async () => [
				{
					id: 2,
					logPath: "/tmp/task-2.log",
					bytes: 50,
					modifiedMs: Date.now(),
					active: true,
					livenessKnown: true,
				},
			],
			tail: async () => "active",
			onSettle: (res) => settles.push(res),
			sendWake: (content) => wakes.push(content),
		});

		await new Promise((r) => setTimeout(r, 15));
		expect(handle.stopped).toBe(false);
		handle.stop();
		expect(handle.stopped).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		expect(settles).toHaveLength(0);
		expect(wakes).toHaveLength(0);
	});
});

describe("SubagentRoster and formatSubagentRoster", () => {
	it("folds spawns, batch subagents, messages, completions, errors, and kills", () => {
		let clock = 1_000_000;
		const roster = new SubagentRoster(() => clock);

		const activities: DriverActivity[] = [
			{ kind: "text", delta: "ignored" },
			{ kind: "thinking", delta: "ignored" },
			{
				kind: "tool_call",
				callId: "c-1",
				name: "invoke_subagent",
				status: "started",
				rawInput: { name: "researcher", role: "analyst", prompt: "Inspect logs" },
			},
			{
				kind: "tool_call",
				callId: "c-msg",
				name: "send_message",
				status: "started",
				rawInput: { recipient: "researcher", message: "focus on errors" },
			},
			{
				kind: "tool_call",
				callId: "c-2",
				name: "run_subagent",
				status: "started",
				rawInput: {
					Subagents: [
						{ Role: "lint-worker", Prompt: "Run biome" },
						{ Role: "test-worker", Prompt: "Run bun test" },
					],
				},
			},
			{
				kind: "tool_call",
				callId: "c-3",
				name: "swarm",
				status: "started",
				rawInput: { action: "status" },
			},
			{
				kind: "tool_call",
				callId: "c-4",
				name: "swarm",
				status: "started",
				rawInput: { action: "add", name: "helper", brief: "Check types" },
			},
		];

		for (const activity of activities) {
			roster.fold(activity);
		}
		expect(roster.runningCount()).toBe(4);

		clock += 15_000;
		roster.fold({
			kind: "tool_call",
			callId: "c-1",
			name: "invoke_subagent",
			status: "completed",
			output: "Found 2 warnings",
		});
		roster.fold({
			kind: "tool_call",
			callId: "c-2",
			name: "run_subagent",
			status: "failed",
			output: "Exit code 1",
		});
		expect(roster.runningCount()).toBe(1);

		clock += 50_000;
		roster.fold({
			kind: "tool_call",
			callId: "c-kill",
			name: "manage_subagents",
			status: "started",
			rawInput: { action: "kill" },
		});
		expect(roster.runningCount()).toBe(0);

		const snap = roster.snapshot();
		expect(snap).toHaveLength(4);
		expect(snap[0]).toMatchObject({
			name: "researcher",
			role: "analyst",
			status: "done",
			messages: 1,
			detail: "Inspect logs",
			summary: "Found 2 warnings",
		});
		expect(snap[0]?.endedAt).toBe(1_015_000);
		expect(snap[1]).toMatchObject({ name: "lint-worker", status: "error", error: "Exit code 1" });
		expect(snap[2]).toMatchObject({ name: "test-worker", status: "error", error: "Exit code 1" });
		expect(snap[3]).toMatchObject({ name: "helper", status: "killed", detail: "Check types" });

		const formatted = formatSubagentRoster(roster, clock);
		expect(formatted).toContain("antigravity subagents: 4 tracked, 0 running");
		expect(formatted).toContain("researcher · done · 15s · 1 msg · Inspect logs · summary: Found 2 warnings");
		expect(formatted).toContain("helper · killed · 1m05s · Check types");
		expect(formatted).toContain("error: Exit code 1");

		roster.clear();
		expect(roster.snapshot()).toHaveLength(0);
	});
});

describe("withDialogLock", () => {
	it("serializes concurrent callers in FIFO order without overlap", async () => {
		const events: string[] = [];
		let active = 0;
		let maxActive = 0;

		const run = (id: string, delayMs: number): Promise<string> =>
			withDialogLock(async () => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				events.push(`start:${id}`);
				await new Promise((r) => setTimeout(r, delayMs));
				events.push(`end:${id}`);
				active -= 1;
				return id;
			});

		const results = await Promise.all([run("first", 30), run("second", 15), run("third", 5)]);
		expect(results).toEqual(["first", "second", "third"]);
		expect(maxActive).toBe(1);
		expect(events).toEqual(["start:first", "end:first", "start:second", "end:second", "start:third", "end:third"]);
	});

	it("recovers cleanly when a locked task throws", async () => {
		const first = withDialogLock(async () => {
			await new Promise((r) => setTimeout(r, 10));
			throw new Error("dialog cancelled");
		});
		const second = withDialogLock(async () => "recovered");

		await expect(first).rejects.toThrow("dialog cancelled");
		await expect(second).resolves.toBe("recovered");
	});
});
