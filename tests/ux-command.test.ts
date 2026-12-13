import { afterEach, describe, expect, test } from "bun:test";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import type { BridgeSettings, DriverSnapshot } from "../src/contracts.ts";
import {
	AGY_SUBCOMMANDS,
	type AgyCommandContext,
	type AgyCommandDeps,
	createAgyCommand,
	getAgyArgumentCompletions,
} from "../src/view/command.ts";
import { formatHandoffToast, isAntigravityModel, ModelChangeTracker, type ModelIdentity } from "../src/view/handoff-toast.ts";

const originalLang = process.env[LANGUAGE_ENV];

afterEach(() => {
	if (originalLang === undefined) {
		delete process.env[LANGUAGE_ENV];
	} else {
		process.env[LANGUAGE_ENV] = originalLang;
	}
});

function defaultSettings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
	return {
		binary: "",
		bridgeTools: "all",
		nativeSteps: "inline",
		approvalsGateMode: "auto",
		approvalsMode: "inherit",
		digest: true,
		handoff: "digest",
		systemPrompt: true,
		askTool: true,
		webTools: false,
		backgroundWatch: true,
		leanAgent: false,
		readOnly: false,
		turnTimeoutMin: 15,
		inactivityTimeoutMin: 5,
		acpSessionTimeoutMs: 30_000,
		acpUsageEstimate: "estimate",
		defaultModel: "gemini-4-hydrogen",
		defaultThinking: "medium",
		debug: false,
		...overrides,
	};
}

function defaultSnapshot(): DriverSnapshot {
	return {
		state: "idle",
		conversationId: "conv-abcdef12-3456",
		stats: { spawns: 1, turns: 2, reused: 1, reconnects: 0 },
		lifecycle: [],
	};
}

function makePrintCtx(): AgyCommandContext {
	return {
		hasUI: false,
		mode: "print",
	};
}

function makeTuiCtx(selectFn: (title: string, options: { label: string; description?: string }[]) => string | undefined): {
	ctx: AgyCommandContext;
	notifications: { message: string; type?: string }[];
	selectCalls: { title: string; options: { label: string; description?: string }[] }[];
} {
	const notifications: { message: string; type?: string }[] = [];
	const selectCalls: { title: string; options: { label: string; description?: string }[] }[] = [];
	const ctx: AgyCommandContext = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify(message: string, type?: "info" | "warning" | "error") {
				notifications.push({ message, type });
			},
			async select(title: string, options: { label: string; description?: string }[]) {
				selectCalls.push({ title, options });
				return selectFn(title, options);
			},
		},
	};
	return { ctx, notifications, selectCalls };
}

function makeDeps(overrides: Partial<AgyCommandDeps> = {}): {
	deps: AgyCommandDeps;
	stdout: string[];
	getSettings: () => BridgeSettings;
	hidden: Set<string>;
} {
	let settings = defaultSettings();
	const stdout: string[] = [];
	const allTools = ["read", "edit", "bash", "grep"];
	const hidden = new Set<string>(["bash"]);

	const deps: AgyCommandDeps = {
		getSettings: () => settings,
		updateSettings: (patch) => {
			settings = { ...settings, ...patch };
			return settings;
		},
		getSnapshot: () => defaultSnapshot(),
		getBoundSessionCount: () => 1,
		getMcpPort: () => 44321,
		getModels: () => [],
		clearSessions: () => 1,
		runDoctor: () => "Doctor OK",
		getAuthInfo: () => "Auth OK",
		getAccountInfo: () => "user@example.com",
		getQuotaInfo: () => "Quota 100%",
		listArtifacts: () => [],
		listTasks: () => [],
		getSubagentReport: () => "antigravity subagents: 2 tracked, 1 running",
		getLogsInfo: () => "Logs dir: /tmp/logs\nRecent errors: 0",
		getToolVisibility: () => ({
			visible: allTools.filter((name) => !hidden.has(name)),
			hidden: [...hidden],
		}),
		hideTool: (name) => {
			if (!allTools.includes(name) || hidden.has(name)) return false;
			hidden.add(name);
			return true;
		},
		showTool: (name) => hidden.delete(name),
		resetHiddenTools: () => {
			const count = hidden.size;
			hidden.clear();
			return count;
		},
		writeStdout: (chunk) => {
			stdout.push(chunk);
		},
		...overrides,
	};

	return { deps, stdout, getSettings: () => settings, hidden };
}

describe("src/view/handoff-toast.ts", () => {
	const claude: ModelIdentity = { provider: "anthropic", id: "claude-sonnet-4" };
	const agy: ModelIdentity = { provider: "antigravity", id: "gemini-4-hydrogen", api: "omp-antigravity-bridge" };
	const agyNeon: ModelIdentity = { provider: "antigravity", id: "gemini-4-neon", api: "omp-antigravity-bridge" };

	test("ModelChangeTracker baselines session model and reports switches once", () => {
		const tracker = new ModelChangeTracker();
		tracker.baseline(claude);
		expect(tracker.observe(claude)).toBeUndefined();
		expect(tracker.observe(agy)).toEqual(agy);
		expect(tracker.observe(agy)).toBeUndefined();
		expect(tracker.observe(agyNeon)).toEqual(agyNeon);
		expect(tracker.observe(undefined)).toBeUndefined();
		expect(tracker.observe(claude)).toEqual(claude);
	});

	test("ModelChangeTracker.baselineOnSessionSwitch re-baselines on session_switch events", () => {
		const tracker = new ModelChangeTracker();
		const listeners = new Map<string, (event: unknown, ctx: { model?: ModelIdentity }) => void>();
		const fakePi = {
			on(event: string, handler: (event: unknown, ctx: { model?: ModelIdentity }) => void) {
				listeners.set(event, handler);
			},
		};
		tracker.baselineOnSessionSwitch(fakePi);
		expect(listeners.has("session_switch")).toBe(true);

		tracker.baseline(claude);
		listeners.get("session_switch")?.({}, { model: agy });
		expect(tracker.observe(agy)).toBeUndefined();
		expect(tracker.observe(claude)).toEqual(claude);

		tracker.baselineOnSessionSwitch({});
	});

	test("isAntigravityModel detects provider and bridge api", () => {
		expect(isAntigravityModel(undefined)).toBe(false);
		expect(isAntigravityModel(claude)).toBe(false);
		expect(isAntigravityModel(agy)).toBe(true);
		expect(isAntigravityModel({ provider: "agy", id: "m1" })).toBe(true);
		expect(isAntigravityModel({ provider: "custom", id: "m2", api: "agy-bridge" })).toBe(true);
	});

	test("formatHandoffToast returns bilingual toast for unbound mid-session switch in digest and sync modes", () => {
		process.env[LANGUAGE_ENV] = "en";
		const digestEn = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "digest",
		});
		expect(digestEn).toContain("digest");

		const syncEn = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "sync",
		});
		expect(syncEn).toContain("sync");

		process.env[LANGUAGE_ENV] = "zh";
		const digestZh = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "digest",
		});
		expect(digestZh).toContain("digest");
		expect(digestZh).toContain("Antigravity");

		const syncZh = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "sync",
		});
		expect(syncZh).toContain("sync");
		expect(syncZh).toContain("Antigravity");
	});

	test("formatHandoffToast stays silent when bound, empty session, non-Antigravity, restore, or digest disabled", () => {
		expect(
			formatHandoffToast({
				model: agy,
				bound: true,
				hasPriorMessages: true,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: false,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: claude,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
				source: "restore",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
				digestEnabled: false,
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "sync",
				digestEnabled: false,
			}),
		).toBeDefined();
	});
});

describe("src/view/command.ts new subcommands and settings", () => {
	test("AGY_SUBCOMMANDS and argument completions cover new subcommands and tools actions", () => {
		expect(AGY_SUBCOMMANDS).toContain("subagents");
		expect(AGY_SUBCOMMANDS).toContain("handoff");
		expect(AGY_SUBCOMMANDS).toContain("web");
		expect(AGY_SUBCOMMANDS).toContain("background");
		expect(AGY_SUBCOMMANDS).toContain("logs");

		expect(getAgyArgumentCompletions("handoff ")?.map((item) => item.value)).toEqual(["handoff digest", "handoff sync"]);
		expect(getAgyArgumentCompletions("web ")?.map((item) => item.value)).toEqual(["web on", "web off"]);
		expect(getAgyArgumentCompletions("background ")?.map((item) => item.value)).toEqual(["background on", "background off"]);
		expect(getAgyArgumentCompletions("tools h")?.map((item) => item.value)).toEqual(["tools hide"]);
		expect(getAgyArgumentCompletions("tools s")?.map((item) => item.value)).toEqual(["tools show"]);
		expect(getAgyArgumentCompletions("tools r")?.map((item) => item.value)).toEqual(["tools reset"]);
		expect(getAgyArgumentCompletions("tools l")?.map((item) => item.value)).toEqual(["tools list"]);
	});

	test("subagents and logs subcommands report deps output or fallback cleanly", async () => {
		process.env[LANGUAGE_ENV] = "en";
		const { deps, stdout } = makeDeps();
		const cmd = createAgyCommand(deps);
		const ctx = makePrintCtx();

		await cmd.handler("subagents", ctx);
		expect(stdout.join("")).toBe("antigravity subagents: 2 tracked, 1 running\n");

		stdout.length = 0;
		await cmd.handler("logs", ctx);
		expect(stdout.join("")).toContain("Logs dir: /tmp/logs");

		const fallback = makeDeps({ getSubagentReport: undefined, getLogsInfo: undefined });
		const fallbackCmd = createAgyCommand(fallback.deps);
		await fallbackCmd.handler("subagents", ctx);
		expect(fallback.stdout.join("")).toContain("unavailable");
		fallback.stdout.length = 0;
		await fallbackCmd.handler("logs", ctx);
		expect(fallback.stdout.join("")).toContain("unavailable");
	});

	test("handoff, web, and background subcommands view, update, reject invalid values, and support TUI select", async () => {
		process.env[LANGUAGE_ENV] = "en";
		const { deps, stdout, getSettings } = makeDeps();
		const cmd = createAgyCommand(deps);
		const printCtx = makePrintCtx();

		await cmd.handler("handoff", printCtx);
		expect(stdout.join("")).toContain("Current handoff mode: digest");

		stdout.length = 0;
		await cmd.handler("handoff sync", printCtx);
		expect(getSettings().handoff).toBe("sync");
		expect(stdout.join("")).toContain("Handoff mode set to sync");

		stdout.length = 0;
		await cmd.handler("handoff bogus", printCtx);
		expect(stdout.join("")).toContain("Invalid handoff mode");

		stdout.length = 0;
		await cmd.handler("web", printCtx);
		expect(stdout.join("")).toContain("Current web tools: off");

		stdout.length = 0;
		await cmd.handler("web on", printCtx);
		expect(getSettings().webTools).toBe(true);

		stdout.length = 0;
		await cmd.handler("web maybe", printCtx);
		expect(stdout.join("")).toContain("Invalid web tools value");

		stdout.length = 0;
		await cmd.handler("background", printCtx);
		expect(stdout.join("")).toContain("Current background watch: on");

		stdout.length = 0;
		await cmd.handler("background off", printCtx);
		expect(getSettings().backgroundWatch).toBe(false);

		const tuiHandoff = makeTuiCtx(() => "digest");
		await cmd.handler("handoff", tuiHandoff.ctx);
		expect(getSettings().handoff).toBe("digest");

		const tuiWeb = makeTuiCtx(() => "off");
		await cmd.handler("web", tuiWeb.ctx);
		expect(getSettings().webTools).toBe(false);

		const tuiBg = makeTuiCtx(() => "on");
		await cmd.handler("background", tuiBg.ctx);
		expect(getSettings().backgroundWatch).toBe(true);
	});

	test("tools subcommand supports list, hide, show, reset alongside mode switching", async () => {
		process.env[LANGUAGE_ENV] = "en";
		const { deps, stdout, hidden, getSettings } = makeDeps();
		const cmd = createAgyCommand(deps);
		const ctx = makePrintCtx();

		await cmd.handler("tools list", ctx);
		expect(stdout.join("")).toContain("visible (3): read, edit, grep");
		expect(stdout.join("")).toContain("hidden (1): bash");

		stdout.length = 0;
		await cmd.handler("tools hide grep", ctx);
		expect(hidden.has("grep")).toBe(true);
		expect(stdout.join("")).toContain('Hidden bridged tool "grep"');

		stdout.length = 0;
		await cmd.handler("tools hide", ctx);
		expect(stdout.join("")).toContain("Usage: /agy tools hide <name>");

		stdout.length = 0;
		await cmd.handler("tools show bash", ctx);
		expect(hidden.has("bash")).toBe(false);
		expect(stdout.join("")).toContain('Restored bridged tool "bash"');

		stdout.length = 0;
		await cmd.handler("tools show bash", ctx);
		expect(stdout.join("")).toContain("was not hidden");

		stdout.length = 0;
		await cmd.handler("tools reset", ctx);
		expect(hidden.size).toBe(0);
		expect(stdout.join("")).toContain("Reset 1 hidden bridged tool(s)");

		stdout.length = 0;
		await cmd.handler("tools mcp", ctx);
		expect(getSettings().bridgeTools).toBe("mcp");
	});

	test("settings summary and TUI selector include handoff, webTools, backgroundWatch, leanAgent, and readOnly toggles", async () => {
		process.env[LANGUAGE_ENV] = "en";
		const { deps, stdout, getSettings } = makeDeps();
		const cmd = createAgyCommand(deps);

		await cmd.handler("settings", makePrintCtx());
		const printed = stdout.join("");
		expect(printed).toContain("handoff:             digest");
		expect(printed).toContain("webTools:            off");
		expect(printed).toContain("backgroundWatch:     on");
		expect(printed).toContain("leanAgent:           off");
		expect(printed).toContain("readOnly:            off");

		for (const choice of ["handoff", "webTools", "backgroundWatch", "leanAgent", "readOnly"] as const) {
			const tui = makeTuiCtx(() => choice);
			await cmd.handler("settings", tui.ctx);
			const labels = tui.selectCalls[0]?.options.map((opt) => opt.label) ?? [];
			expect(labels).toContain("handoff");
			expect(labels).toContain("webTools");
			expect(labels).toContain("backgroundWatch");
			expect(labels).toContain("leanAgent");
			expect(labels).toContain("readOnly");
			expect(tui.notifications).toHaveLength(1);
		}

		expect(getSettings().handoff).toBe("sync");
		expect(getSettings().webTools).toBe(true);
		expect(getSettings().backgroundWatch).toBe(false);
		expect(getSettings().leanAgent).toBe(true);
		expect(getSettings().readOnly).toBe(true);
	});
});
