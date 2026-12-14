import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import manifest from "../../package.json";
import type {
	ApprovalGateMode,
	ApprovalModeChoice,
	BridgeSettings,
	BridgeToolsMode,
	HandoffMode,
	NativeStepsMode,
	ThinkingTier,
	UsageEstimateMode,
} from "../contracts.ts";

export const PLUGIN_ID = manifest.name;

type SettingKey = keyof BridgeSettings;
type DeclaredSetting = { readonly env: string; readonly default: unknown };
type Parser<T> = (value: unknown) => T | undefined;
type PickSetting = <K extends SettingKey>(key: K, parse: Parser<BridgeSettings[K]>) => BridgeSettings[K];
type Env = Readonly<Record<string, string | undefined>>;
type RawSettings = Readonly<Record<string, unknown>>;
type SettingsReader = (pluginName: string, cwd: string) => Promise<RawSettings>;
type SettingsLogger = Pick<ExtensionAPI["logger"], "warn">;

const DECLARED: Readonly<Record<SettingKey, DeclaredSetting>> = manifest.omp.settings;

function parseText(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() : undefined;
}

function parseNonEmptyText(value: unknown): string | undefined {
	const text = parseText(value);
	return text ? text : undefined;
}

function parseBool(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	if (lowered === "1" || lowered === "true" || lowered === "yes" || lowered === "on") return true;
	if (lowered === "0" || lowered === "false" || lowered === "no" || lowered === "off") return false;
	return undefined;
}

function parsePositiveNumber(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) && value > 0 ? value : undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
	}
	return undefined;
}

function enumOf<T extends string>(allowed: readonly T[]): Parser<T> {
	return (value) => {
		if (typeof value !== "string") return undefined;
		const lowered = value.trim().toLowerCase();
		return allowed.find((item) => item === lowered);
	};
}

const BRIDGE_TOOLS_MODES: readonly BridgeToolsMode[] = ["all", "codemode", "mcp", "none"];
const NATIVE_STEPS_MODES: readonly NativeStepsMode[] = ["inline", "cards"];
const APPROVAL_GATE_MODES: readonly ApprovalGateMode[] = ["auto", "dedicated", "off"];
const APPROVAL_MODE_CHOICES: readonly ApprovalModeChoice[] = ["inherit", "ask", "allow", "deny"];
const USAGE_ESTIMATE_MODES: readonly UsageEstimateMode[] = ["estimate", "off"];
const HANDOFF_MODES: readonly HandoffMode[] = ["digest", "sync"];
const THINKING_TIERS: readonly ThinkingTier[] = ["minimal", "low", "medium", "high", "xhigh"];

function settingsFrom(pick: PickSetting): BridgeSettings {
	return {
		binary: pick("binary", parseText),
		bridgeTools: pick("bridgeTools", enumOf(BRIDGE_TOOLS_MODES)),
		nativeSteps: pick("nativeSteps", enumOf(NATIVE_STEPS_MODES)),
		approvalsGateMode: pick("approvalsGateMode", enumOf(APPROVAL_GATE_MODES)),
		approvalsMode: pick("approvalsMode", enumOf(APPROVAL_MODE_CHOICES)),
		digest: pick("digest", parseBool),
		handoff: pick("handoff", enumOf(HANDOFF_MODES)),
		systemPrompt: pick("systemPrompt", parseBool),
		askTool: pick("askTool", parseBool),
		webTools: pick("webTools", parseBool),
		backgroundWatch: pick("backgroundWatch", parseBool),
		leanAgent: pick("leanAgent", parseBool),
		readOnly: pick("readOnly", parseBool),
		turnTimeoutMin: pick("turnTimeoutMin", parsePositiveNumber),
		inactivityTimeoutMin: pick("inactivityTimeoutMin", parsePositiveNumber),
		acpSessionTimeoutMs: pick("acpSessionTimeoutMs", parsePositiveNumber),
		acpUsageEstimate: pick("acpUsageEstimate", enumOf(USAGE_ESTIMATE_MODES)),
		defaultModel: pick("defaultModel", parseNonEmptyText),
		defaultThinking: pick("defaultThinking", enumOf(THINKING_TIERS)),
		debug: pick("debug", parseBool),
	};
}

export const DEFAULT_BRIDGE_SETTINGS: BridgeSettings = settingsFrom((key, parse) => {
	const value = parse(DECLARED[key].default);
	if (value === undefined) throw new Error(`${PLUGIN_ID}: package.json declares an invalid default for ${key}`);
	return value;
});

export type ResolvedBridgeSettings = {
	readonly settings: BridgeSettings;
	readonly invalid: readonly string[];
};

export function resolveBridgeSettings(raw: RawSettings, env: Env): ResolvedBridgeSettings {
	const invalid: string[] = [];
	const settings = settingsFrom((key, parse) => {
		const variable = DECLARED[key].env;
		const fromEnv = env[variable];
		if (fromEnv !== undefined && fromEnv.trim() !== "") {
			const parsed = parse(fromEnv);
			if (parsed !== undefined) return parsed;
			invalid.push(variable);
		}
		const fromSettings = raw[key];
		if (fromSettings !== undefined) {
			const parsed = parse(fromSettings);
			if (parsed !== undefined) return parsed;
			invalid.push(key);
		}
		return DEFAULT_BRIDGE_SETTINGS[key];
	});
	return { settings, invalid };
}

export async function loadBridgeSettings(
	cwd: string,
	env: Env,
	logger: SettingsLogger,
	read: SettingsReader = getPluginSettings,
): Promise<BridgeSettings> {
	let raw: RawSettings = {};
	try {
		raw = await read(PLUGIN_ID, cwd);
	} catch (error) {
		logger.warn("antigravity-bridge could not read its plugin settings", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	const { settings, invalid } = resolveBridgeSettings(raw, env);
	if (invalid.length > 0) logger.warn("antigravity-bridge ignored invalid plugin settings", { keys: invalid });
	return settings;
}

export async function saveBridgeSettings(cwd: string, patch: Partial<BridgeSettings>): Promise<void> {
	const manager = new PluginManager(cwd);
	for (const [key, value] of Object.entries(patch)) {
		if (value !== undefined) await manager.setPluginSetting(PLUGIN_ID, key, value);
	}
}

export function settingEnvVar(key: SettingKey): string {
	return DECLARED[key].env;
}
