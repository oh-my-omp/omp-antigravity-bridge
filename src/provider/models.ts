import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Api, type Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-ai";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { AgyModelEntry, ThinkingTier } from "../contracts.ts";

export const MODELS_CACHE_TTL_MS = 5 * 60_000;
export const MODELS_DISCOVERY_TIMEOUT_MS = 8_000;
export const MODELS_OUTPUT_CAP_BYTES = 1024 * 1024;
export const ANTIGRAVITY_API: Api = "omp-antigravity-bridge" as Api;

const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_MAX_TOKENS = 65_536;

export const THINKING_TIER_ORDER: readonly ThinkingTier[] = ["minimal", "low", "medium", "high", "xhigh"];

const TIER_RANK: Readonly<Record<ThinkingTier, number>> = {
	minimal: 0,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
};

function tierToEffort(tier: ThinkingTier): Effort {
	const found = STANDARD_EFFORTS.find((effort) => String(effort) === tier);
	return found ?? STANDARD_EFFORTS[0]!;
}

const MODEL_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9._]*-[A-Za-z0-9._-]*$/;
const TIER_SUFFIX_RE = /^(.+)-(xhigh|high|medium|low|minimal)$/;
const LABEL_TIER_SUFFIX_RE = /\s*\((?:minimal|low|medium|high|xhigh)\)\s*$/i;
const EFFORT_CAPABLE_FAMILIES: readonly RegExp[] = [/^gemini-/, /^claude-/];
const HIDDEN_FAMILY_RE = /^gpt-oss-/;

export const FALLBACK_MODELS: readonly AgyModelEntry[] = [
	{
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		reasoning: true,
		efforts: ["low", "medium", "high", "xhigh"],
		defaultEffort: "medium",
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		reasoning: true,
		efforts: ["low", "medium", "high", "xhigh"],
		defaultEffort: "medium",
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		reasoning: true,
		efforts: ["low", "medium", "high", "xhigh"],
		defaultEffort: "medium",
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
];

export interface ResolvedModelAndEffort {
	readonly model: string;
	readonly effort?: ThinkingTier;
	readonly entry?: AgyModelEntry;
}

export interface LoadModelCatalogOptions {
	readonly cachePath?: string;
	readonly agentDir?: string;
	readonly ttlMs?: number;
	readonly timeoutMs?: number;
	readonly capBytes?: number;
	readonly now?: () => number;
	readonly spawnRaw?: (binary: string, timeoutMs: number, capBytes: number) => Promise<string>;
}

interface ModelsCachePayload {
	readonly raw: string;
	readonly savedAt: number;
}

function defaultAgentDir(): string {
	return process.env.OMP_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent");
}

export function defaultModelsCachePath(agentDir?: string): string {
	return path.join(agentDir ?? defaultAgentDir(), "antigravity-bridge", "models-cache.json");
}

export function normalizeSlug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function normalizeThinkingTier(value: string | undefined): ThinkingTier | undefined {
	if (!value) return undefined;
	switch (value.trim().toLowerCase()) {
		case "minimal":
			return "minimal";
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
		case "max":
			return "high";
		case "xhigh":
			return "xhigh";
		default:
			return undefined;
	}
}

export function clampThinkingTier(requested: string | undefined, efforts: readonly ThinkingTier[]): ThinkingTier {
	const candidate = normalizeThinkingTier(requested) ?? defaultEffortForTiers(efforts) ?? "low";
	if (efforts.length === 0) return candidate;
	if (efforts.includes(candidate)) return candidate;
	const idx = THINKING_TIER_ORDER.indexOf(candidate);
	for (let j = idx; j < THINKING_TIER_ORDER.length; j++) {
		const tier = THINKING_TIER_ORDER[j];
		if (tier !== undefined && efforts.includes(tier)) return tier;
	}
	for (let j = idx - 1; j >= 0; j--) {
		const tier = THINKING_TIER_ORDER[j];
		if (tier !== undefined && efforts.includes(tier)) return tier;
	}
	return efforts[0] ?? "low";
}

function defaultEffortForTiers(efforts: readonly ThinkingTier[]): ThinkingTier | undefined {
	if (efforts.length === 0) return undefined;
	if (efforts.includes("medium")) return "medium";
	if (efforts.includes("high")) return "high";
	return efforts[0];
}

function stripLabelTier(label: string): string {
	return label.replace(LABEL_TIER_SUFFIX_RE, "").trim();
}

function parseModelLine(line: string): { readonly slug: string; readonly label: string } | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	const match = /^(\S+)(?:\s+(.*))?$/.exec(trimmed);
	if (!match) return undefined;
	const slug = match[1] ?? "";
	if (!MODEL_LINE_RE.test(slug) || HIDDEN_FAMILY_RE.test(slug)) return undefined;
	const label = (match[2] ?? "").trim();
	return { slug, label };
}

export function parseAgyModelsOutput(raw: string): AgyModelEntry[] {
	const groups = new Map<
		string,
		{
			readonly items: Array<{ readonly slug: string; readonly label: string }>;
			readonly tiers: Set<ThinkingTier>;
			baseLabel?: string;
		}
	>();

	for (const line of raw.split(/\r?\n/)) {
		const parsed = parseModelLine(line);
		if (!parsed) continue;
		const tierMatch = TIER_SUFFIX_RE.exec(parsed.slug);
		const base = tierMatch?.[1] ?? parsed.slug;
		const tier = tierMatch?.[2] ? normalizeThinkingTier(tierMatch[2]) : undefined;
		let group = groups.get(base);
		if (!group) {
			group = { items: [], tiers: new Set<ThinkingTier>() };
			groups.set(base, group);
		}
		group.items.push(parsed);
		if (tier) group.tiers.add(tier);
		if (!group.baseLabel && parsed.label) {
			const stripped = stripLabelTier(parsed.label);
			if (stripped) group.baseLabel = stripped;
		}
	}

	const entries: AgyModelEntry[] = [];
	const seenIds = new Set<string>();

	for (const [base, group] of groups) {
		const efforts = [...group.tiers].sort((a, b) => TIER_RANK[a] - TIER_RANK[b]);
		const effortCapable = efforts.length >= 2 && EFFORT_CAPABLE_FAMILIES.some((re) => re.test(base));
		if (effortCapable) {
			if (seenIds.has(base)) continue;
			seenIds.add(base);
			entries.push({
				id: base,
				name: group.baseLabel || base,
				reasoning: true,
				efforts,
				defaultEffort: defaultEffortForTiers(efforts),
				contextWindow: DEFAULT_CONTEXT_WINDOW,
				maxTokens: DEFAULT_MAX_TOKENS,
			});
			continue;
		}
		for (const item of group.items) {
			if (seenIds.has(item.slug)) continue;
			seenIds.add(item.slug);
			entries.push({
				id: item.slug,
				name: item.label || item.slug,
				reasoning: false,
				efforts: [],
				contextWindow: DEFAULT_CONTEXT_WINDOW,
				maxTokens: DEFAULT_MAX_TOKENS,
			});
		}
	}

	return entries;
}

export function toProviderModelConfig(entry: AgyModelEntry): ProviderModelConfig {
	const hasEfforts = entry.efforts.length > 0;
	const efforts = entry.efforts.map(tierToEffort);
	const defaultLevel = entry.defaultEffort ? tierToEffort(entry.defaultEffort) : undefined;
	return {
		id: entry.id,
		name: entry.name,
		api: ANTIGRAVITY_API,
		reasoning: entry.reasoning || hasEfforts,
		...(hasEfforts
			? {
					thinking: {
						mode: "effort" as const,
						efforts,
						...(defaultLevel !== undefined ? { defaultLevel } : {}),
						requiresEffort: true,
					},
				}
			: {}),
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
	};
}

export function toProviderModelConfigs(entries: readonly AgyModelEntry[]): ProviderModelConfig[] {
	return entries.map(toProviderModelConfig);
}

function findModelEntry(slug: string, entries: readonly AgyModelEntry[]): AgyModelEntry | undefined {
	const exact = entries.find((entry) => entry.id === slug);
	if (exact) return exact;
	const lower = slug.toLowerCase();
	const ci = entries.find((entry) => entry.id.toLowerCase() === lower);
	if (ci) return ci;
	const normalized = normalizeSlug(slug);
	return entries.find((entry) => normalizeSlug(entry.id) === normalized);
}

export function resolveModelAndEffort(
	requested: string | undefined,
	entries: readonly AgyModelEntry[],
	defaultEffort?: ThinkingTier,
	overrideEffort?: string,
): ResolvedModelAndEffort {
	const catalog = entries.length > 0 ? entries : FALLBACK_MODELS;
	const trimmed = requested?.trim() ?? "";
	const stripped = trimmed.startsWith("antigravity/") ? trimmed.slice("antigravity/".length).trim() : trimmed;

	if (!stripped) {
		const fallback = catalog[0] ?? FALLBACK_MODELS[0]!;
		const effort =
			fallback.efforts.length > 0
				? clampThinkingTier(overrideEffort ?? defaultEffort ?? fallback.defaultEffort, fallback.efforts)
				: undefined;
		return { model: fallback.id, ...(effort !== undefined ? { effort } : {}), entry: fallback };
	}

	const direct = findModelEntry(stripped, catalog);
	if (direct) {
		const effort =
			direct.efforts.length > 0 ? clampThinkingTier(overrideEffort ?? defaultEffort ?? direct.defaultEffort, direct.efforts) : undefined;
		return { model: direct.id, ...(effort !== undefined ? { effort } : {}), entry: direct };
	}

	const tierMatch = TIER_SUFFIX_RE.exec(stripped);
	if (tierMatch?.[1] && tierMatch[2]) {
		const baseEntry = findModelEntry(tierMatch[1], catalog);
		if (baseEntry) {
			const suffixTier = normalizeThinkingTier(tierMatch[2]);
			const effort =
				baseEntry.efforts.length > 0
					? clampThinkingTier(overrideEffort ?? suffixTier ?? defaultEffort ?? baseEntry.defaultEffort, baseEntry.efforts)
					: undefined;
			return { model: baseEntry.id, ...(effort !== undefined ? { effort } : {}), entry: baseEntry };
		}
	}

	const explicitOverride = normalizeThinkingTier(overrideEffort);
	if (explicitOverride !== undefined) {
		return { model: stripped, effort: explicitOverride };
	}

	const isEffortFamilyBare = !TIER_SUFFIX_RE.test(stripped) && EFFORT_CAPABLE_FAMILIES.some((re) => re.test(stripped));
	if (isEffortFamilyBare && defaultEffort !== undefined) {
		return { model: stripped, effort: defaultEffort };
	}

	return { model: stripped };
}

function killProcessTree(proc: ReturnType<typeof spawn>): void {
	const pid = proc.pid;
	if (pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL");
			return;
		} catch {}
	}
	try {
		proc.kill("SIGKILL");
	} catch {}
}

export async function spawnAgyModelsRaw(
	binary: string,
	timeoutMs: number = MODELS_DISCOVERY_TIMEOUT_MS,
	capBytes: number = MODELS_OUTPUT_CAP_BYTES,
): Promise<string> {
	try {
		return await new Promise<string>((resolve) => {
			const proc = spawn(binary, ["models"], {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			proc.stdout?.setEncoding("utf8");
			let out = "";
			let settled = false;
			const finish = (value: string): void => {
				if (settled) return;
				settled = true;
				clearTimeout(watchdog);
				resolve(value);
			};
			proc.stdout?.on("data", (chunk: string) => {
				if (settled) return;
				if (out.length + chunk.length > capBytes) {
					killProcessTree(proc);
					finish("");
					return;
				}
				out += chunk;
			});
			proc.on("error", () => finish(""));
			proc.on("close", (code) => finish(code === 0 ? out : ""));
			const watchdog = setTimeout(() => {
				killProcessTree(proc);
				finish("");
			}, timeoutMs);
		});
	} catch {
		return "";
	}
}

function isModelsCachePayload(value: unknown): value is ModelsCachePayload {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const raw = "raw" in value ? value.raw : undefined;
	const savedAt = "savedAt" in value ? value.savedAt : undefined;
	return typeof raw === "string" && typeof savedAt === "number" && Number.isFinite(savedAt);
}

export function readModelsCache(cachePath: string): ModelsCachePayload | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
		return isModelsCachePayload(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function writeModelsCache(raw: string, cachePath: string, now: number = Date.now()): void {
	const dir = path.dirname(cachePath);
	const tmp = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(tmp, `${JSON.stringify({ raw, savedAt: now }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, cachePath);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {}
	}
}

export async function loadModelCatalogRaw(binary: string, options: LoadModelCatalogOptions = {}): Promise<string> {
	const cachePath = options.cachePath ?? defaultModelsCachePath(options.agentDir);
	const ttlMs = options.ttlMs ?? MODELS_CACHE_TTL_MS;
	const timeoutMs = options.timeoutMs ?? MODELS_DISCOVERY_TIMEOUT_MS;
	const capBytes = options.capBytes ?? MODELS_OUTPUT_CAP_BYTES;
	const nowFn = options.now ?? Date.now;
	const spawnFn = options.spawnRaw ?? spawnAgyModelsRaw;

	const cached = readModelsCache(cachePath);
	if (cached) {
		if (nowFn() - cached.savedAt < ttlMs) {
			return cached.raw;
		}
		void spawnFn(binary, timeoutMs, capBytes)
			.then((fresh) => {
				if (fresh) writeModelsCache(fresh, cachePath, nowFn());
			})
			.catch(() => {});
		return cached.raw;
	}

	const raw = await spawnFn(binary, timeoutMs, capBytes);
	if (raw) writeModelsCache(raw, cachePath, nowFn());
	return raw;
}

export async function loadModelCatalog(binary: string, options: LoadModelCatalogOptions = {}): Promise<readonly AgyModelEntry[]> {
	const raw = await loadModelCatalogRaw(binary, options);
	const parsed = parseAgyModelsOutput(raw);
	return parsed.length > 0 ? parsed : FALLBACK_MODELS;
}
