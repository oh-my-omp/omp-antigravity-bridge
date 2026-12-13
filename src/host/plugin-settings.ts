import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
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

export const PLUGIN_ID = "omp-antigravity-bridge";

export const DEFAULT_BRIDGE_SETTINGS: BridgeSettings = {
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
};

function parseString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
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

function parseEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	return allowed.find((item) => item === lowered);
}

const BRIDGE_TOOLS_MODES: readonly BridgeToolsMode[] = ["all", "codemode", "mcp", "none"];
const NATIVE_STEPS_MODES: readonly NativeStepsMode[] = ["inline", "cards"];
const APPROVAL_GATE_MODES: readonly ApprovalGateMode[] = ["auto", "dedicated", "off"];
const APPROVAL_MODE_CHOICES: readonly ApprovalModeChoice[] = ["inherit", "ask", "allow", "deny"];
const USAGE_ESTIMATE_MODES: readonly UsageEstimateMode[] = ["estimate", "off"];
const HANDOFF_MODES: readonly HandoffMode[] = ["digest", "sync"];
const THINKING_TIERS: readonly ThinkingTier[] = ["minimal", "low", "medium", "high", "xhigh"];

export function resolveBridgeSettings(
	rawPluginSettings: Readonly<Record<string, unknown>> = {},
	env: Readonly<Record<string, string | undefined>> = process.env,
): BridgeSettings {
	const raw = rawPluginSettings;
	return {
		binary: parseString(env.AGY_BIN) ?? parseString(raw.binary) ?? DEFAULT_BRIDGE_SETTINGS.binary,
		bridgeTools:
			parseEnum(env.AGY_BRIDGE_TOOLS, BRIDGE_TOOLS_MODES) ??
			parseEnum(raw.bridgeTools, BRIDGE_TOOLS_MODES) ??
			DEFAULT_BRIDGE_SETTINGS.bridgeTools,
		nativeSteps:
			parseEnum(env.AGY_NATIVE_STEPS, NATIVE_STEPS_MODES) ??
			parseEnum(raw.nativeSteps, NATIVE_STEPS_MODES) ??
			DEFAULT_BRIDGE_SETTINGS.nativeSteps,
		approvalsGateMode:
			parseEnum(env.AGY_APPROVALS_GATE_MODE, APPROVAL_GATE_MODES) ??
			parseEnum(raw.approvalsGateMode, APPROVAL_GATE_MODES) ??
			DEFAULT_BRIDGE_SETTINGS.approvalsGateMode,
		approvalsMode:
			parseEnum(env.AGY_APPROVALS_MODE, APPROVAL_MODE_CHOICES) ??
			parseEnum(raw.approvalsMode, APPROVAL_MODE_CHOICES) ??
			DEFAULT_BRIDGE_SETTINGS.approvalsMode,
		digest: parseBool(env.AGY_DIGEST) ?? parseBool(raw.digest) ?? DEFAULT_BRIDGE_SETTINGS.digest,
		handoff: parseEnum(env.AGY_HANDOFF, HANDOFF_MODES) ?? parseEnum(raw.handoff, HANDOFF_MODES) ?? DEFAULT_BRIDGE_SETTINGS.handoff,
		systemPrompt: parseBool(env.AGY_SYSTEM_PROMPT) ?? parseBool(raw.systemPrompt) ?? DEFAULT_BRIDGE_SETTINGS.systemPrompt,
		askTool: parseBool(env.AGY_ASK_TOOL) ?? parseBool(raw.askTool) ?? DEFAULT_BRIDGE_SETTINGS.askTool,
		webTools: parseBool(env.AGY_WEB_TOOLS) ?? parseBool(raw.webTools) ?? DEFAULT_BRIDGE_SETTINGS.webTools,
		backgroundWatch: parseBool(env.AGY_BACKGROUND_WATCH) ?? parseBool(raw.backgroundWatch) ?? DEFAULT_BRIDGE_SETTINGS.backgroundWatch,
		leanAgent: parseBool(env.AGY_LEAN_AGENT) ?? parseBool(raw.leanAgent) ?? DEFAULT_BRIDGE_SETTINGS.leanAgent,
		readOnly: parseBool(env.AGY_READ_ONLY) ?? parseBool(raw.readOnly) ?? DEFAULT_BRIDGE_SETTINGS.readOnly,
		turnTimeoutMin:
			parsePositiveNumber(env.AGY_TURN_TIMEOUT_MIN) ?? parsePositiveNumber(raw.turnTimeoutMin) ?? DEFAULT_BRIDGE_SETTINGS.turnTimeoutMin,
		inactivityTimeoutMin:
			parsePositiveNumber(env.AGY_INACTIVITY_TIMEOUT_MIN) ??
			parsePositiveNumber(raw.inactivityTimeoutMin) ??
			DEFAULT_BRIDGE_SETTINGS.inactivityTimeoutMin,
		acpSessionTimeoutMs:
			parsePositiveNumber(env.AGY_ACP_SESSION_TIMEOUT_MS) ??
			parsePositiveNumber(raw.acpSessionTimeoutMs) ??
			DEFAULT_BRIDGE_SETTINGS.acpSessionTimeoutMs,
		acpUsageEstimate:
			parseEnum(env.AGY_USAGE_ESTIMATE, USAGE_ESTIMATE_MODES) ??
			parseEnum(raw.acpUsageEstimate, USAGE_ESTIMATE_MODES) ??
			DEFAULT_BRIDGE_SETTINGS.acpUsageEstimate,
		defaultModel: parseString(env.AGY_DEFAULT_MODEL) ?? parseString(raw.defaultModel) ?? DEFAULT_BRIDGE_SETTINGS.defaultModel,
		defaultThinking:
			parseEnum(env.AGY_DEFAULT_THINKING, THINKING_TIERS) ??
			parseEnum(raw.defaultThinking, THINKING_TIERS) ??
			DEFAULT_BRIDGE_SETTINGS.defaultThinking,
		debug: parseBool(env.AGY_DEBUG) ?? parseBool(raw.debug) ?? DEFAULT_BRIDGE_SETTINGS.debug,
	};
}

export async function loadBridgeSettings(
	cwd: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<BridgeSettings> {
	let raw: Record<string, unknown> = {};
	try {
		raw = await getPluginSettings(PLUGIN_ID, cwd);
	} catch {}
	return resolveBridgeSettings(raw, env);
}

export interface BridgeSettingsStore {
	get(): BridgeSettings;
	getOverrides(): Readonly<Partial<BridgeSettings>>;
	setBase(base: BridgeSettings): void;
	update(patch: Partial<BridgeSettings>): BridgeSettings;
	resetOverrides(): BridgeSettings;
}

export function createBridgeSettingsStore(initial: BridgeSettings = DEFAULT_BRIDGE_SETTINGS): BridgeSettingsStore {
	let base: BridgeSettings = initial;
	let overrides: Partial<BridgeSettings> = {};
	return {
		get(): BridgeSettings {
			return { ...base, ...overrides };
		},
		getOverrides(): Readonly<Partial<BridgeSettings>> {
			return { ...overrides };
		},
		setBase(nextBase: BridgeSettings): void {
			base = nextBase;
		},
		update(patch: Partial<BridgeSettings>): BridgeSettings {
			const next: Partial<BridgeSettings> = { ...overrides };
			for (const [key, value] of Object.entries(patch)) {
				if (value !== undefined) {
					Object.assign(next, { [key]: value });
				}
			}
			overrides = next;
			return { ...base, ...overrides };
		},
		resetOverrides(): BridgeSettings {
			overrides = {};
			return base;
		},
	};
}
