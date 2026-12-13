import type { ExtensionAPI, RegisteredCommand } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../../omomp-shared/i18n.ts";
import type { AgyModelEntry, BridgeLogFn, BridgeSettings, BridgeToolsMode, DriverSnapshot, NativeStepsMode } from "../contracts.ts";

export const AGY_SUBCOMMANDS = [
	"status",
	"doctor",
	"clear",
	"tools",
	"steps",
	"auth",
	"account",
	"quota",
	"artifacts",
	"tasks",
	"settings",
] as const;

export type AgySubcommand = (typeof AGY_SUBCOMMANDS)[number];

const BRIDGE_TOOL_MODES: readonly BridgeToolsMode[] = ["all", "codemode", "mcp", "none"];
const NATIVE_STEP_MODES: readonly NativeStepsMode[] = ["inline", "cards"];

export interface AgyArtifactItem {
	readonly id: string;
	readonly name: string;
	readonly path?: string;
	readonly updatedAt?: string;
}

export interface AgyTaskItem {
	readonly id: string;
	readonly title: string;
	readonly status: string;
}

export interface AgyCommandDeps {
	readonly getSettings: () => BridgeSettings;
	readonly updateSettings?: (patch: Partial<BridgeSettings>) => Promise<BridgeSettings> | BridgeSettings;
	readonly getSnapshot: () => DriverSnapshot;
	readonly getBoundSessionCount: () => number;
	readonly getMcpPort: () => number | undefined;
	readonly getModels: () => readonly AgyModelEntry[];
	readonly clearSessions: () => Promise<number> | number;
	readonly runDoctor: () => Promise<string> | string;
	readonly getAuthInfo: () => Promise<string> | string;
	readonly getAccountInfo: () => Promise<string> | string;
	readonly getQuotaInfo: () => Promise<string> | string;
	readonly listArtifacts: () => Promise<readonly AgyArtifactItem[]> | readonly AgyArtifactItem[];
	readonly openArtifact?: (idOrName: string) => Promise<string> | string;
	readonly listTasks: () => Promise<readonly AgyTaskItem[]> | readonly AgyTaskItem[];
	readonly tailTask?: (id: string) => Promise<string> | string;
	readonly log?: BridgeLogFn;
	readonly writeStdout?: (chunk: string) => void;
}

export type AgyAutocompleteItem = NonNullable<ReturnType<NonNullable<RegisteredCommand["getArgumentCompletions"]>>>[number];

export interface AgyCommandContext {
	readonly hasUI: boolean;
	readonly mode: string;
	readonly ui?: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		select(title: string, options: { label: string; description?: string }[]): Promise<string | undefined>;
	};
}

export interface ReportContext {
	readonly hasUI: boolean;
	readonly mode: string;
	readonly ui?: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
}

export function showReport(
	ctx: ReportContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
	writeStdout: (chunk: string) => void = (chunk) => {
		process.stdout.write(chunk);
	},
): void {
	if (!ctx.hasUI && ctx.mode === "print") {
		writeStdout(`${text}\n`);
		return;
	}
	ctx.ui?.notify(text, level);
}

function isBridgeToolsMode(value: string): value is BridgeToolsMode {
	return value === "all" || value === "codemode" || value === "mcp" || value === "none";
}

function isNativeStepsMode(value: string): value is NativeStepsMode {
	return value === "inline" || value === "cards";
}

function subcommandDescription(cmd: AgySubcommand): string {
	switch (cmd) {
		case "status":
			return tr("Show driver, session, and bridge status", "查看驱动、会话与桥接状态");
		case "doctor":
			return tr("Run Antigravity health and environment diagnostics", "运行 Antigravity 健康与环境诊断");
		case "clear":
			return tr("Clear bound Antigravity sessions", "清除已绑定的 Antigravity 会话");
		case "tools":
			return tr("Configure bridged OMP tools mode (all|codemode|mcp|none)", "配置桥接工具模式 (all|codemode|mcp|none)");
		case "steps":
			return tr("Configure native ACP step rendering (inline|cards)", "配置原生步骤展示方式 (inline|cards)");
		case "auth":
			return tr("Show Antigravity authentication guidance", "查看 Antigravity 认证指引");
		case "account":
			return tr("Show active Antigravity account info", "查看当前 Antigravity 账号信息");
		case "quota":
			return tr("Show Antigravity quota status", "查看 Antigravity 配额状态");
		case "artifacts":
			return tr("List or open Antigravity artifacts", "列出或打开 Antigravity 产物");
		case "tasks":
			return tr("List or tail Antigravity tasks", "列出或跟踪 Antigravity 任务");
		case "settings":
			return tr("Inspect or edit bridge settings", "查看或修改桥接设置");
	}
}

export function getAgyArgumentCompletions(argumentPrefix: string): AgyAutocompleteItem[] | null {
	const trimmedStart = argumentPrefix.trimStart();
	const hasTrailingSpace = /\s$/.test(argumentPrefix);
	const parts = trimmedStart.length === 0 ? [] : trimmedStart.split(/\s+/);

	if (parts.length === 0 || (parts.length === 1 && !hasTrailingSpace)) {
		const prefix = (parts[0] ?? "").toLowerCase();
		const items = AGY_SUBCOMMANDS.filter((cmd) => cmd.startsWith(prefix)).map((cmd) => ({
			value: cmd,
			label: cmd,
			description: subcommandDescription(cmd),
		}));
		return items.length > 0 ? items : null;
	}

	const sub = parts[0]?.toLowerCase() ?? "";
	const argPrefix = (hasTrailingSpace ? "" : (parts[1] ?? "")).toLowerCase();

	if (sub === "tools") {
		const items = BRIDGE_TOOL_MODES.filter((mode) => mode.startsWith(argPrefix)).map((mode) => ({
			value: `tools ${mode}`,
			label: mode,
			description: tr(`Bridge tools mode: ${mode}`, `桥接工具模式：${mode}`),
		}));
		return items.length > 0 ? items : null;
	}

	if (sub === "steps") {
		const items = NATIVE_STEP_MODES.filter((mode) => mode.startsWith(argPrefix)).map((mode) => ({
			value: `steps ${mode}`,
			label: mode,
			description: tr(`Native steps mode: ${mode}`, `原生步骤模式：${mode}`),
		}));
		return items.length > 0 ? items : null;
	}

	return null;
}

function formatStatusReport(deps: AgyCommandDeps): string {
	const settings = deps.getSettings();
	const snap = deps.getSnapshot();
	const port = deps.getMcpPort();
	const models = deps.getModels();
	const sessions = deps.getBoundSessionCount();
	const lines = [
		tr("Antigravity Bridge Status", "Antigravity 桥接状态"),
		`  driver:     ${snap.state}${snap.conversationId ? ` (session ${snap.conversationId.slice(0, 8)})` : ""}`,
		`  stats:      spawns=${snap.stats.spawns} turns=${snap.stats.turns} reused=${snap.stats.reused} reconnects=${snap.stats.reconnects}`,
		`  bridge:     ${settings.bridgeTools}${port !== undefined ? ` (port ${port})` : " (inactive)"}`,
		`  steps:      ${settings.nativeSteps}`,
		`  sessions:   ${sessions}`,
		`  models:     ${models.length}`,
		`  readOnly:   ${settings.readOnly ? "on" : "off"}`,
	];
	return lines.join("\n");
}

function formatSettingsSummary(settings: BridgeSettings): string {
	return [
		tr("Antigravity Bridge Settings", "Antigravity 桥接设置"),
		`  binary:              ${settings.binary || "(auto)"}`,
		`  bridgeTools:         ${settings.bridgeTools}`,
		`  nativeSteps:         ${settings.nativeSteps}`,
		`  approvalsGateMode:   ${settings.approvalsGateMode}`,
		`  approvalsMode:       ${settings.approvalsMode}`,
		`  digest:              ${settings.digest ? "on" : "off"}`,
		`  systemPrompt:        ${settings.systemPrompt ? "on" : "off"}`,
		`  askTool:             ${settings.askTool ? "on" : "off"}`,
		`  leanAgent:           ${settings.leanAgent ? "on" : "off"}`,
		`  readOnly:            ${settings.readOnly ? "on" : "off"}`,
		`  turnTimeoutMin:      ${settings.turnTimeoutMin}m`,
		`  inactivityTimeoutMin:${settings.inactivityTimeoutMin}m`,
		`  defaultModel:        ${settings.defaultModel}`,
		`  defaultThinking:     ${settings.defaultThinking}`,
	].join("\n");
}

async function handleToolsCommand(
	arg: string | undefined,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	const current = deps.getSettings().bridgeTools;
	let nextMode: BridgeToolsMode | undefined;

	if (arg && isBridgeToolsMode(arg)) {
		nextMode = arg;
	} else if (!arg && ctx.hasUI && ctx.ui && deps.updateSettings) {
		const choice = await ctx.ui.select(
			tr(`Bridge tools mode (current: ${current})`, `桥接工具模式（当前：${current}）`),
			BRIDGE_TOOL_MODES.map((mode) => ({
				label: mode,
				description: mode === current ? tr("current", "当前") : undefined,
			})),
		);
		if (choice && isBridgeToolsMode(choice)) {
			nextMode = choice;
		} else {
			return;
		}
	} else if (arg) {
		showReport(
			ctx,
			tr(
				`Invalid bridge tools mode "${arg}". Expected: all | codemode | mcp | none.`,
				`无效的桥接工具模式 "${arg}"。可选值：all | codemode | mcp | none。`,
			),
			"error",
			write,
		);
		return;
	} else {
		showReport(
			ctx,
			tr(
				`Current bridge tools mode: ${current}. Usage: /agy tools <all|codemode|mcp|none>`,
				`当前桥接工具模式：${current}。用法：/agy tools <all|codemode|mcp|none>`,
			),
			"info",
			write,
		);
		return;
	}

	if (!deps.updateSettings) {
		showReport(ctx, tr("Settings updates are unavailable in this context.", "当前上下文不支持修改设置。"), "warning", write);
		return;
	}
	const updated = await deps.updateSettings({ bridgeTools: nextMode });
	showReport(ctx, tr(`Bridge tools mode set to ${updated.bridgeTools}.`, `桥接工具模式已设为 ${updated.bridgeTools}。`), "info", write);
}

async function handleStepsCommand(
	arg: string | undefined,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	const current = deps.getSettings().nativeSteps;
	let nextMode: NativeStepsMode | undefined;

	if (arg && isNativeStepsMode(arg)) {
		nextMode = arg;
	} else if (!arg && ctx.hasUI && ctx.ui && deps.updateSettings) {
		const choice = await ctx.ui.select(
			tr(`Native steps mode (current: ${current})`, `原生步骤模式（当前：${current}）`),
			NATIVE_STEP_MODES.map((mode) => ({
				label: mode,
				description: mode === current ? tr("current", "当前") : undefined,
			})),
		);
		if (choice && isNativeStepsMode(choice)) {
			nextMode = choice;
		} else {
			return;
		}
	} else if (arg) {
		showReport(
			ctx,
			tr(`Invalid native steps mode "${arg}". Expected: inline | cards.`, `无效的原生步骤模式 "${arg}"。可选值：inline | cards。`),
			"error",
			write,
		);
		return;
	} else {
		showReport(
			ctx,
			tr(
				`Current native steps mode: ${current}. Usage: /agy steps <inline|cards>`,
				`当前原生步骤模式：${current}。用法：/agy steps <inline|cards>`,
			),
			"info",
			write,
		);
		return;
	}

	if (!deps.updateSettings) {
		showReport(ctx, tr("Settings updates are unavailable in this context.", "当前上下文不支持修改设置。"), "warning", write);
		return;
	}
	const updated = await deps.updateSettings({ nativeSteps: nextMode });
	showReport(ctx, tr(`Native steps mode set to ${updated.nativeSteps}.`, `原生步骤模式已设为 ${updated.nativeSteps}。`), "info", write);
}

async function handleArtifactsCommand(
	rest: readonly string[],
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	if (rest[0]?.toLowerCase() === "open" && rest[1] && deps.openArtifact) {
		const result = await deps.openArtifact(rest[1]);
		showReport(ctx, result, "info", write);
		return;
	}
	const items = await deps.listArtifacts();
	if (items.length === 0) {
		showReport(ctx, tr("No Antigravity artifacts found.", "未找到 Antigravity 产物。"), "info", write);
		return;
	}
	const lines = [
		tr(`Antigravity Artifacts (${items.length})`, `Antigravity 产物（${items.length}）`),
		...items.map((item, idx) => `  ${idx + 1}. ${item.name}${item.path ? ` (${item.path})` : ""}`),
	];
	showReport(ctx, lines.join("\n"), "info", write);
}

async function handleTasksCommand(
	rest: readonly string[],
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	if (rest[0]?.toLowerCase() === "tail" && rest[1] && deps.tailTask) {
		const result = await deps.tailTask(rest[1]);
		showReport(ctx, result, "info", write);
		return;
	}
	const items = await deps.listTasks();
	if (items.length === 0) {
		showReport(ctx, tr("No Antigravity tasks found.", "未找到 Antigravity 任务。"), "info", write);
		return;
	}
	const lines = [
		tr(`Antigravity Tasks (${items.length})`, `Antigravity 任务（${items.length}）`),
		...items.map((task) => `  - [${task.status}] ${task.id}: ${task.title}`),
	];
	showReport(ctx, lines.join("\n"), "info", write);
}

export function createAgyCommand(deps: AgyCommandDeps): {
	readonly description: string;
	readonly getArgumentCompletions: (argumentPrefix: string) => AgyAutocompleteItem[] | null;
	readonly handler: (args: string, ctx: AgyCommandContext) => Promise<void>;
} {
	const write =
		deps.writeStdout ??
		((chunk: string) => {
			process.stdout.write(chunk);
		});

	const dispatch = async (sub: string, rest: readonly string[], ctx: AgyCommandContext): Promise<void> => {
		switch (sub) {
			case "status": {
				showReport(ctx, formatStatusReport(deps), "info", write);
				return;
			}
			case "doctor": {
				const report = await deps.runDoctor();
				showReport(ctx, report, "info", write);
				return;
			}
			case "clear": {
				const cleared = await deps.clearSessions();
				showReport(
					ctx,
					tr(`Cleared ${cleared} Antigravity session binding(s).`, `已清除 ${cleared} 个 Antigravity 会话绑定。`),
					"info",
					write,
				);
				return;
			}
			case "tools": {
				await handleToolsCommand(rest[0]?.toLowerCase(), ctx, deps, write);
				return;
			}
			case "steps": {
				await handleStepsCommand(rest[0]?.toLowerCase(), ctx, deps, write);
				return;
			}
			case "auth": {
				const report = await deps.getAuthInfo();
				showReport(ctx, report, "info", write);
				return;
			}
			case "account": {
				const report = await deps.getAccountInfo();
				showReport(ctx, report, "info", write);
				return;
			}
			case "quota": {
				const report = await deps.getQuotaInfo();
				showReport(ctx, report, "info", write);
				return;
			}
			case "artifacts": {
				await handleArtifactsCommand(rest, ctx, deps, write);
				return;
			}
			case "tasks": {
				await handleTasksCommand(rest, ctx, deps, write);
				return;
			}
			case "settings": {
				if (!ctx.hasUI || !ctx.ui) {
					showReport(ctx, formatSettingsSummary(deps.getSettings()), "info", write);
					return;
				}
				const selected = await ctx.ui.select(
					tr("Antigravity Bridge", "Antigravity 桥接"),
					AGY_SUBCOMMANDS.filter((cmd) => cmd !== "settings").map((cmd) => ({
						label: cmd,
						description: subcommandDescription(cmd),
					})),
				);
				if (selected) {
					await dispatch(selected.toLowerCase(), [], ctx);
				}
				return;
			}
			default: {
				showReport(
					ctx,
					tr(
						`Unknown /agy subcommand "${sub}". Available: ${AGY_SUBCOMMANDS.join(", ")}`,
						`未知的 /agy 子命令 "${sub}"。可用子命令：${AGY_SUBCOMMANDS.join(", ")}`,
					),
					"error",
					write,
				);
			}
		}
	};

	return {
		description: tr(
			"Antigravity bridge control: status, doctor, clear, tools, steps, auth, account, quota, artifacts, tasks, settings",
			"Antigravity 桥接控制：status, doctor, clear, tools, steps, auth, account, quota, artifacts, tasks, settings",
		),
		getArgumentCompletions: getAgyArgumentCompletions,
		handler: async (args: string, ctx: AgyCommandContext): Promise<void> => {
			deps.log?.("agy-command", { args }, "info");
			const tokens = args.trim().length === 0 ? [] : args.trim().split(/\s+/);
			const sub = tokens[0]?.toLowerCase() ?? "settings";
			const rest = tokens.slice(1);
			await dispatch(sub, rest, ctx);
		},
	};
}

export function registerAgyCommand(pi: Pick<ExtensionAPI, "registerCommand">, deps: AgyCommandDeps): void {
	pi.registerCommand("agy", createAgyCommand(deps));
}
