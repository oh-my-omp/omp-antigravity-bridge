import type { ExtensionAPI, RegisteredCommand } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../../omomp-shared/i18n.ts";
import type {
	AgyModelEntry,
	BridgeLogFn,
	BridgeSettings,
	BridgeToolsMode,
	DriverSnapshot,
	HandoffMode,
	NativeStepsMode,
} from "../contracts.ts";
import { settingEnvVar } from "../host/plugin-settings.ts";

export const AGY_SUBCOMMANDS = [
	"status",
	"doctor",
	"clear",
	"tools",
	"steps",
	"handoff",
	"web",
	"background",
	"subagents",
	"logs",
	"auth",
	"account",
	"quota",
	"artifacts",
	"tasks",
	"settings",
] as const;

export type AgySubcommand = (typeof AGY_SUBCOMMANDS)[number];

const BRIDGE_TOOL_MODES: readonly BridgeToolsMode[] = ["all", "codemode", "mcp", "none"];
const TOOL_VISIBILITY_ACTIONS = ["hide", "show", "reset", "list"] as const;
const NATIVE_STEP_MODES: readonly NativeStepsMode[] = ["inline", "cards"];
const HANDOFF_MODES: readonly HandoffMode[] = ["digest", "sync"];
const ON_OFF_VALUES = ["on", "off"] as const;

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

export interface AgyToolVisibility {
	readonly visible: readonly string[];
	readonly hidden: readonly string[];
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
	readonly getSubagentReport?: () => Promise<string> | string;
	readonly getLogsInfo?: () => Promise<string> | string;
	readonly getToolVisibility?: () => Promise<AgyToolVisibility> | AgyToolVisibility;
	readonly hideTool?: (name: string) => Promise<boolean> | boolean;
	readonly showTool?: (name: string) => Promise<boolean> | boolean;
	readonly resetHiddenTools?: () => Promise<number> | number;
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

function isHandoffMode(value: string): value is HandoffMode {
	return value === "digest" || value === "sync";
}

function parseOnOff(value: string | undefined): boolean | undefined {
	if (value === "on") return true;
	if (value === "off") return false;
	return undefined;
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
			return tr("Configure bridged OMP tools mode or hide/show tools", "配置桥接工具模式或隐藏/显示工具");
		case "steps":
			return tr("Configure native ACP step rendering (inline|cards)", "配置原生步骤展示方式 (inline|cards)");
		case "handoff":
			return tr("Configure mid-session handoff mode (digest|sync)", "配置会话中途交接模式 (digest|sync)");
		case "web":
			return tr("Toggle Antigravity web search and URL tools (on|off)", "开关 Antigravity 联网工具 (on|off)");
		case "background":
			return tr("Toggle background completion watcher (on|off)", "开关后台完成监听 (on|off)");
		case "subagents":
			return tr("Show tracked Antigravity subagent roster", "查看已追踪的 Antigravity 子代理列表");
		case "logs":
			return tr("Show daily log directory and recent events", "查看每日日志目录与近期事件");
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
		const modeItems = BRIDGE_TOOL_MODES.filter((mode) => mode.startsWith(argPrefix)).map((mode) => ({
			value: `tools ${mode}`,
			label: mode,
			description: tr(`Bridge tools mode: ${mode}`, `桥接工具模式：${mode}`),
		}));
		if (argPrefix.length === 0) {
			return modeItems;
		}
		const actionItems = TOOL_VISIBILITY_ACTIONS.filter((action) => action.startsWith(argPrefix)).map((action) => ({
			value: `tools ${action}`,
			label: action,
			description: tr(`Tool visibility action: ${action}`, `工具可见性操作：${action}`),
		}));
		const items = [...modeItems, ...actionItems];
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

	if (sub === "handoff") {
		const items = HANDOFF_MODES.filter((mode) => mode.startsWith(argPrefix)).map((mode) => ({
			value: `handoff ${mode}`,
			label: mode,
			description: tr(`Handoff mode: ${mode}`, `交接模式：${mode}`),
		}));
		return items.length > 0 ? items : null;
	}

	if (sub === "web" || sub === "background") {
		const items = ON_OFF_VALUES.filter((val) => val.startsWith(argPrefix)).map((val) => ({
			value: `${sub} ${val}`,
			label: val,
			description: sub === "web" ? tr(`Web tools: ${val}`, `联网工具：${val}`) : tr(`Background watch: ${val}`, `后台监听：${val}`),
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
		`  handoff:    ${settings.handoff}`,
		`  webTools:   ${settings.webTools ? "on" : "off"}`,
		`  background: ${settings.backgroundWatch ? "on" : "off"}`,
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
		`  handoff:             ${settings.handoff}`,
		`  systemPrompt:        ${settings.systemPrompt ? "on" : "off"}`,
		`  askTool:             ${settings.askTool ? "on" : "off"}`,
		`  webTools:            ${settings.webTools ? "on" : "off"}`,
		`  backgroundWatch:     ${settings.backgroundWatch ? "on" : "off"}`,
		`  leanAgent:           ${settings.leanAgent ? "on" : "off"}`,
		`  readOnly:            ${settings.readOnly ? "on" : "off"}`,
		`  turnTimeoutMin:      ${settings.turnTimeoutMin}m`,
		`  inactivityTimeoutMin:${settings.inactivityTimeoutMin}m`,
		`  defaultModel:        ${settings.defaultModel}`,
		`  defaultThinking:     ${settings.defaultThinking}`,
	].join("\n");
}

async function handleToolVisibilityAction(
	action: (typeof TOOL_VISIBILITY_ACTIONS)[number],
	target: string | undefined,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	if (action === "list") {
		if (!deps.getToolVisibility) {
			showReport(
				ctx,
				tr("Tool visibility listing is unavailable in this context.", "当前上下文不支持查看工具可见性列表。"),
				"warning",
				write,
			);
			return;
		}
		const visibility = await deps.getToolVisibility();
		const mode = deps.getSettings().bridgeTools;
		const visibleList = visibility.visible.length > 0 ? visibility.visible.join(", ") : tr("(none)", "（无）");
		const hiddenList = visibility.hidden.length > 0 ? visibility.hidden.join(", ") : tr("(none)", "（无）");
		const lines = [
			tr(`Bridged Tools (mode: ${mode})`, `桥接工具（模式：${mode}）`),
			`  ${tr("visible", "可见")} (${visibility.visible.length}): ${visibleList}`,
			`  ${tr("hidden", "隐藏")} (${visibility.hidden.length}): ${hiddenList}`,
		];
		showReport(ctx, lines.join("\n"), "info", write);
		return;
	}

	if (action === "reset") {
		if (!deps.resetHiddenTools) {
			showReport(ctx, tr("Tool visibility updates are unavailable in this context.", "当前上下文不支持修改工具可见性。"), "warning", write);
			return;
		}
		const count = await deps.resetHiddenTools();
		showReport(ctx, tr(`Reset ${count} hidden bridged tool(s).`, `已重置 ${count} 个隐藏的桥接工具。`), "info", write);
		return;
	}

	if (!target) {
		showReport(ctx, tr(`Usage: /agy tools ${action} <name>`, `用法：/agy tools ${action} <name>`), "error", write);
		return;
	}

	if (action === "hide") {
		if (!deps.hideTool) {
			showReport(ctx, tr("Tool visibility updates are unavailable in this context.", "当前上下文不支持修改工具可见性。"), "warning", write);
			return;
		}
		const changed = await deps.hideTool(target);
		showReport(
			ctx,
			changed
				? tr(`Hidden bridged tool "${target}".`, `已隐藏桥接工具 "${target}"。`)
				: tr(`Bridged tool "${target}" is already hidden or unknown.`, `桥接工具 "${target}" 已隐藏或不存在。`),
			"info",
			write,
		);
		return;
	}

	if (!deps.showTool) {
		showReport(ctx, tr("Tool visibility updates are unavailable in this context.", "当前上下文不支持修改工具可见性。"), "warning", write);
		return;
	}
	const changed = await deps.showTool(target);
	showReport(
		ctx,
		changed
			? tr(`Restored bridged tool "${target}".`, `已恢复显示桥接工具 "${target}"。`)
			: tr(`Bridged tool "${target}" was not hidden.`, `桥接工具 "${target}" 未被隐藏。`),
		"info",
		write,
	);
}

function isToolVisibilityAction(value: string): value is (typeof TOOL_VISIBILITY_ACTIONS)[number] {
	return value === "hide" || value === "show" || value === "reset" || value === "list";
}

async function handleToolsCommand(
	rest: readonly string[],
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	const arg = rest[0]?.toLowerCase();
	if (arg && isToolVisibilityAction(arg)) {
		await handleToolVisibilityAction(arg, rest[1]?.trim(), ctx, deps, write);
		return;
	}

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
				`Invalid bridge tools mode "${arg}". Expected: all | codemode | mcp | none | hide | show | reset | list.`,
				`无效的桥接工具参数 "${arg}"。可选值：all | codemode | mcp | none | hide | show | reset | list。`,
			),
			"error",
			write,
		);
		return;
	} else {
		showReport(
			ctx,
			tr(
				`Current bridge tools mode: ${current}. Usage: /agy tools <all|codemode|mcp|none|hide|show|reset|list>`,
				`当前桥接工具模式：${current}。用法：/agy tools <all|codemode|mcp|none|hide|show|reset|list>`,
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
	reportSaved(
		ctx,
		write,
		"bridgeTools",
		nextMode,
		updated,
		tr(`Bridge tools mode set to ${nextMode}.`, `桥接工具模式已设为 ${nextMode}。`),
	);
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
	reportSaved(
		ctx,
		write,
		"nativeSteps",
		nextMode,
		updated,
		tr(`Native steps mode set to ${nextMode}.`, `原生步骤模式已设为 ${nextMode}。`),
	);
}

async function handleHandoffCommand(
	arg: string | undefined,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	const current = deps.getSettings().handoff;
	let nextMode: HandoffMode | undefined;

	if (arg && isHandoffMode(arg)) {
		nextMode = arg;
	} else if (!arg && ctx.hasUI && ctx.ui && deps.updateSettings) {
		const choice = await ctx.ui.select(
			tr(`Handoff mode (current: ${current})`, `交接模式（当前：${current}）`),
			HANDOFF_MODES.map((mode) => ({
				label: mode,
				description: mode === current ? tr("current", "当前") : undefined,
			})),
		);
		if (choice && isHandoffMode(choice)) {
			nextMode = choice;
		} else {
			return;
		}
	} else if (arg) {
		showReport(
			ctx,
			tr(`Invalid handoff mode "${arg}". Expected: digest | sync.`, `无效的交接模式 "${arg}"。可选值：digest | sync。`),
			"error",
			write,
		);
		return;
	} else {
		showReport(
			ctx,
			tr(
				`Current handoff mode: ${current}. Usage: /agy handoff <digest|sync>`,
				`当前交接模式：${current}。用法：/agy handoff <digest|sync>`,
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
	const updated = await deps.updateSettings({ handoff: nextMode });
	reportSaved(ctx, write, "handoff", nextMode, updated, tr(`Handoff mode set to ${nextMode}.`, `交接模式已设为 ${nextMode}。`));
}

async function handleBooleanSettingCommand(
	key: "webTools" | "backgroundWatch",
	commandName: "web" | "background",
	enLabel: string,
	zhLabel: string,
	arg: string | undefined,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<void> {
	const current = deps.getSettings()[key];
	const currentLabel = current ? "on" : "off";
	const parsed = parseOnOff(arg);
	let nextValue: boolean | undefined;

	if (parsed !== undefined) {
		nextValue = parsed;
	} else if (!arg && ctx.hasUI && ctx.ui && deps.updateSettings) {
		const choice = await ctx.ui.select(
			tr(`${enLabel} (current: ${currentLabel})`, `${zhLabel}（当前：${currentLabel}）`),
			ON_OFF_VALUES.map((val) => ({
				label: val,
				description: val === currentLabel ? tr("current", "当前") : undefined,
			})),
		);
		const selected = parseOnOff(choice);
		if (selected !== undefined) {
			nextValue = selected;
		} else {
			return;
		}
	} else if (arg) {
		showReport(
			ctx,
			tr(`Invalid ${enLabel.toLowerCase()} value "${arg}". Expected: on | off.`, `无效的${zhLabel}设置 "${arg}"。可选值：on | off。`),
			"error",
			write,
		);
		return;
	} else {
		showReport(
			ctx,
			tr(
				`Current ${enLabel.toLowerCase()}: ${currentLabel}. Usage: /agy ${commandName} <on|off>`,
				`当前${zhLabel}：${currentLabel}。用法：/agy ${commandName} <on|off>`,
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
	const updated = await deps.updateSettings(key === "webTools" ? { webTools: nextValue } : { backgroundWatch: nextValue });
	reportSaved(ctx, write, key, nextValue, updated, tr(`${enLabel} set to ${onOff(nextValue)}.`, `${zhLabel}已设为 ${onOff(nextValue)}。`));
}

function onOff(value: boolean): "on" | "off" {
	return value ? "on" : "off";
}

function settingLabel(value: BridgeSettings[keyof BridgeSettings]): string {
	return typeof value === "boolean" ? onOff(value) : String(value);
}

function reportSaved<K extends keyof BridgeSettings>(
	ctx: AgyCommandContext,
	write: (chunk: string) => void,
	key: K,
	requested: BridgeSettings[K],
	updated: BridgeSettings,
	applied: string,
): void {
	if (updated[key] !== requested) {
		const variable = settingEnvVar(key);
		const wanted = settingLabel(requested);
		const effective = settingLabel(updated[key]);
		showReport(
			ctx,
			tr(
				`Saved ${key} = ${wanted}, but ${variable} or this project's .omp/plugin-overrides.json overrides it: ${key} stays ${effective}.`,
				`已保存 ${key} = ${wanted}，但 ${variable} 或本项目的 .omp/plugin-overrides.json 覆盖了它：${key} 仍为 ${effective}。`,
			),
			"warning",
			write,
		);
		return;
	}
	const restart =
		key === "webTools"
			? tr(
					" agy_web_search and agy_read_url follow it when omp next starts.",
					"agy_web_search 与 agy_read_url 在 omp 下次启动时随之注册或移除。",
				)
			: "";
	showReport(ctx, `${applied}${restart}`, "info", write);
}

async function handleSettingsToggle(
	selected: string,
	ctx: AgyCommandContext,
	deps: AgyCommandDeps,
	write: (chunk: string) => void,
): Promise<boolean> {
	const settings = deps.getSettings();
	if (
		selected !== "handoff" &&
		selected !== "webTools" &&
		selected !== "backgroundWatch" &&
		selected !== "leanAgent" &&
		selected !== "readOnly"
	) {
		return false;
	}
	if (!deps.updateSettings) {
		showReport(ctx, tr("Settings updates are unavailable in this context.", "当前上下文不支持修改设置。"), "warning", write);
		return true;
	}
	if (selected === "handoff") {
		const nextMode: HandoffMode = settings.handoff === "digest" ? "sync" : "digest";
		const updated = await deps.updateSettings({ handoff: nextMode });
		reportSaved(ctx, write, "handoff", nextMode, updated, tr(`Handoff mode set to ${nextMode}.`, `交接模式已设为 ${nextMode}。`));
		return true;
	}
	const nextBool = !settings[selected];
	const updated = await deps.updateSettings({ [selected]: nextBool });
	reportSaved(
		ctx,
		write,
		selected,
		nextBool,
		updated,
		tr(`${selected} set to ${onOff(nextBool)}.`, `${selected} 已设为 ${onOff(nextBool)}。`),
	);
	return true;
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
				await handleToolsCommand(rest, ctx, deps, write);
				return;
			}
			case "steps": {
				await handleStepsCommand(rest[0]?.toLowerCase(), ctx, deps, write);
				return;
			}
			case "handoff": {
				await handleHandoffCommand(rest[0]?.toLowerCase(), ctx, deps, write);
				return;
			}
			case "web": {
				await handleBooleanSettingCommand("webTools", "web", "Web tools", "联网工具", rest[0]?.toLowerCase(), ctx, deps, write);
				return;
			}
			case "background": {
				await handleBooleanSettingCommand(
					"backgroundWatch",
					"background",
					"Background watch",
					"后台监听",
					rest[0]?.toLowerCase(),
					ctx,
					deps,
					write,
				);
				return;
			}
			case "subagents": {
				if (!deps.getSubagentReport) {
					showReport(ctx, tr("Subagent tracking is unavailable in this context.", "当前上下文未启用子代理追踪。"), "info", write);
					return;
				}
				const report = await deps.getSubagentReport();
				showReport(ctx, report, "info", write);
				return;
			}
			case "logs": {
				if (!deps.getLogsInfo) {
					showReport(ctx, tr("Daily logs are unavailable in this context.", "当前上下文未启用每日日志。"), "info", write);
					return;
				}
				const report = await deps.getLogsInfo();
				showReport(ctx, report, "info", write);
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
				const settings = deps.getSettings();
				if (!ctx.hasUI || !ctx.ui) {
					showReport(ctx, formatSettingsSummary(settings), "info", write);
					return;
				}
				const commandOptions = AGY_SUBCOMMANDS.filter(
					(cmd) => cmd !== "settings" && cmd !== "handoff" && cmd !== "web" && cmd !== "background",
				).map((cmd) => ({
					label: cmd,
					description: subcommandDescription(cmd),
				}));
				const toggleOptions: { label: string; description: string }[] = [
					{
						label: "handoff",
						description: tr(`Toggle handoff mode (current: ${settings.handoff})`, `切换交接模式（当前：${settings.handoff}）`),
					},
					{
						label: "webTools",
						description: tr(
							`Toggle web tools (current: ${settings.webTools ? "on" : "off"})`,
							`切换联网工具（当前：${settings.webTools ? "on" : "off"}）`,
						),
					},
					{
						label: "backgroundWatch",
						description: tr(
							`Toggle background watch (current: ${settings.backgroundWatch ? "on" : "off"})`,
							`切换后台监听（当前：${settings.backgroundWatch ? "on" : "off"}）`,
						),
					},
					{
						label: "leanAgent",
						description: tr(
							`Toggle leanAgent (current: ${settings.leanAgent ? "on" : "off"})`,
							`切换 leanAgent（当前：${settings.leanAgent ? "on" : "off"}）`,
						),
					},
					{
						label: "readOnly",
						description: tr(
							`Toggle readOnly (current: ${settings.readOnly ? "on" : "off"})`,
							`切换 readOnly（当前：${settings.readOnly ? "on" : "off"}）`,
						),
					},
				];
				const selected = await ctx.ui.select(tr("Antigravity Bridge", "Antigravity 桥接"), [...commandOptions, ...toggleOptions]);
				if (!selected) return;
				if (await handleSettingsToggle(selected, ctx, deps, write)) {
					return;
				}
				await dispatch(selected.toLowerCase(), [], ctx);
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
		description: tr(`Antigravity bridge control: ${AGY_SUBCOMMANDS.join(", ")}`, `Antigravity 桥接控制：${AGY_SUBCOMMANDS.join(", ")}`),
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
