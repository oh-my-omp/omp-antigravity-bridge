import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { AcpDriver } from "./src/acp/driver.ts";
import { acpHomeStagingDir, canonicalizeStagedHomePath, defaultAgentDir, sweepStagedAgyHomes } from "./src/acp/home.ts";
import { createLeanAgentSpec } from "./src/acp/lean-agent.ts";
import {
	gateHooksStaged,
	mergeGateGroupIntoAcpHome,
	removeGateHooks,
	stageGateHooks,
	writeApprovalHookScript,
} from "./src/bridge/approval-hook.ts";
import { buildApprovalToolDefinition } from "./src/bridge/approval-tool.ts";
import {
	armBackgroundWatch,
	BACKGROUND_WATCH_ENTRY_TYPE,
	type BackgroundWatchEntry,
	type BackgroundWatchEntryView,
	type BackgroundWatchHandle,
	rearmPlansFromEntries,
} from "./src/bridge/background-watch.ts";
import { withDialogLock } from "./src/bridge/dialog-lock.ts";
import { APPROVAL_PARK_TIMEOUT_MS, sweepStaleBridgeDirs, TOKEN_HEADER } from "./src/bridge/mcp-server.ts";
import { approvalHookScriptPath, bridgeRealm, isWorkerRealm, liveSessionId, pidTag } from "./src/bridge/realm.ts";
import {
	createBridgeMcpDeps,
	defaultEscalateAfterMs,
	foldPollEvent,
	POLL_TOOL_NAME,
	PollRunFolder,
	ToolRoundTrips,
} from "./src/bridge/round-trip.ts";
import { formatSubagentRoster, SubagentRoster } from "./src/bridge/subagent-roster.ts";
import type {
	AgyModelEntry,
	BridgeEndpoint,
	BridgeLogFn,
	BridgeSettings,
	NativeDisplayEvent,
	RealmSession,
	SessionKind,
	TurnDriver,
	TurnOutcome,
} from "./src/contracts.ts";
import { readHostApprovalPosture, resolveAcpPermissionPolicy, resolveEffectiveGateMode } from "./src/host/approval-settings.ts";
import { compactOmpUserMessageText, extractContextSystemPrompt } from "./src/host/context.ts";
import { readDirectTools } from "./src/host/direct-tools.ts";
import { createBridgeSettingsStore, loadBridgeSettings } from "./src/host/plugin-settings.ts";
import { readPromptAppend } from "./src/host/prompt-append.ts";
import { listVisibleSkills, readSkillBody } from "./src/host/skills.ts";
import { buildBridgeCatalogFromHost } from "./src/host/tool-catalog.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS, loadModelCatalog, toProviderModelConfigs } from "./src/provider/models.ts";
import { makeSessionKey, SessionStore } from "./src/provider/sessions.ts";
import { createAntigravityStreamSimple, preemptParkedTurnForCompaction, type RoundTripBridge } from "./src/provider/stream.ts";
import {
	type AskBackgroundHandle,
	type AskBackgroundRequest,
	type AskOneshotRequest,
	type AskOneshotResult,
	buildAskAntigravityToolDefinition,
} from "./src/tools/ask-antigravity.ts";
import {
	buildAgyReadUrlToolDefinition,
	buildAgyWebSearchToolDefinition,
	type ObservedWebToolStep,
	type WebTurnRequest,
	type WebTurnResult,
} from "./src/tools/web-tools.ts";
import {
	agyAuthInstructions,
	agyConversationDir,
	checkAgyVersion,
	fetchAgyAccount,
	fetchAgyQuota,
	formatAgyAccountLine,
	listAgyArtifacts,
	listAgyTasks,
	quotaBar,
	resetLabel,
	resolveAgyBinary,
	tailAgyTaskLog,
} from "./src/util/agy-cli.ts";
import { createAgySetupChecker } from "./src/util/agy-setup.ts";
import { createDailyLogger, defaultLogsDir } from "./src/util/daily-log.ts";
import { redactText } from "./src/util/redact.ts";
import {
	collectNativeFileOps,
	emitDisplayCard,
	emitNativeEventStep,
	POLL_RUN_CARD,
	pollRunSummary,
	registerCardRenderers,
} from "./src/view/cards.ts";
import { registerAgyCommand } from "./src/view/command.ts";
import { formatHandoffToast, ModelChangeTracker } from "./src/view/handoff-toast.ts";

const FAIL_REASON_TURN_END = "antigravity turn ended with an unresolved tool call";
const FAIL_REASON_SHUTDOWN = "antigravity session shut down";

export interface AntigravityBridgeOverrides {
	readonly driver?: TurnDriver;
	readonly store?: SessionStore;
	readonly models?: readonly AgyModelEntry[];
	readonly initialSettings?: Partial<BridgeSettings>;
	readonly agentDir?: string;
	readonly skipBridgeServer?: boolean;
	readonly skipSetupCheck?: boolean;
	readonly runOneshotTurn?: (request: AskOneshotRequest) => Promise<AskOneshotResult>;
	readonly runWebTurn?: (request: WebTurnRequest) => Promise<WebTurnResult>;
}

function createRoundTripAdapter(roundTrips: ToolRoundTrips): RoundTripBridge {
	return {
		get pendingIds() {
			return roundTrips.pendingIds;
		},
		get deadIds() {
			return roundTrips.deadIds;
		},
		subscribeParked: (listener) =>
			roundTrips.attachTurn((call) => {
				listener({
					callId: call.callId,
					name: call.name,
					arguments: call.args,
					kind: call.kind,
				});
			}),
		isEscalated: (callId) => roundTrips.poll(callId) !== undefined,
		resolve: (toolCallId, text, isError, images) => roundTrips.resolve(toolCallId, text, isError, images),
		consumeDead: (toolCallId) => roundTrips.consumeDead(toolCallId),
		claimAllUndelivered: () =>
			roundTrips.claimAllUndelivered().map((entry) => ({
				callId: entry.callId,
				name: entry.target,
				reason: entry.reason ?? "settled",
				text: entry.text ?? "",
				isError: entry.isError ?? false,
				images: entry.images,
			})),
		unclaim: (callId) => roundTrips.unclaim(callId),
		failAll: (reason) => roundTrips.failAll(reason),
	};
}

function bridgeDirForRealm(agentDir: string): string {
	return path.join(agentDir, "antigravity-bridge", "bridge", `realm-${pidTag()}`);
}

function formatWarningToast(event: string, data?: Readonly<Record<string, unknown>>): string | undefined {
	if (event.startsWith("abort:") || event === "connection-exited") return undefined;
	if (event === "round-trip-fail") {
		return `Bridge tool call failed: ${String(data?.name ?? "tool")} (${String(data?.reason ?? "unknown")})`;
	}
	if (event === "stall" || event.startsWith("stall:")) {
		return "Antigravity stalled with no output; the turn was stopped";
	}
	if (event === "timeout" || event.startsWith("timeout:")) {
		return "Antigravity turn timed out";
	}
	if (event === "acp-message-over-budget") {
		return `Message is ${String(data?.bytes ?? "")} bytes (above ${String(data?.budget ?? "")} ACP budget); sent without context summary`;
	}
	if (event === "sync-budget-fallback") {
		return "Session history exceeded ACP sync budget; falling back to digest handoff until compaction";
	}
	return undefined;
}

function formatQuotaReport(binary: string): Promise<string> {
	return fetchAgyQuota(binary).then((report) => {
		if (!report || report.groups.length === 0) {
			return "Quota information unavailable from agy.";
		}
		const lines: string[] = [];
		for (const group of report.groups) {
			lines.push(group.name);
			for (const bucket of group.buckets) {
				const pct = Math.round(bucket.remainingFraction * 100);
				const label = bucket.resetTime ? resetLabel(bucket.resetTime) : "";
				const reset = label ? ` · ${label}` : "";
				lines.push(`  ${quotaBar(bucket.remainingFraction)} ${pct}% ${bucket.name}${reset}`);
			}
		}
		return lines.join("\n");
	});
}

function extractEntryText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const rec = block as { readonly type?: unknown; readonly text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
	}
	return parts.join("\n");
}

function exportSessionContextMarkdown(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getEntries();
	const sections: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		const role = msg.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractEntryText(msg.content).trim();
		if (text.length === 0) continue;
		sections.push(`## ${role === "user" ? "User" : "Assistant"}\n\n${text}`);
	}
	if (sections.length === 0) return undefined;
	return `# Exported Session Context\n\n${sections.join("\n\n")}\n`;
}

async function runStandaloneOneshot(binary: string, agentDir: string, request: AskOneshotRequest): Promise<AskOneshotResult> {
	const driver = new AcpDriver({
		bin: binary,
		binArgs: ["acp"],
		isolateHome: { agentDir },
		permissions: () => (request.mode === "plan" ? "deny" : "auto"),
	});
	const chunks: string[] = [];
	try {
		const handle = await driver.run({
			prompt: request.prompt,
			cwd: request.cwd,
			model: request.model,
			thinking: request.thinking,
			conversationId: request.conversationId,
			signal: request.signal,
			turnTimeoutMs: request.timeoutMs,
			inactivityTimeoutMs: Math.min(request.timeoutMs, 5 * 60_000),
			onActivity: (activity) => {
				if (activity.kind === "text") {
					chunks.push(activity.delta);
					request.onProgress(chunks.join(""));
				}
			},
		});
		const outcome = await handle.outcome;
		return { text: chunks.join(""), outcome };
	} finally {
		await driver.close("shutdown", "oneshot complete");
	}
}

async function runStandaloneWebTurn(binary: string, agentDir: string, request: WebTurnRequest): Promise<WebTurnResult> {
	const driver = new AcpDriver({
		bin: binary,
		binArgs: ["acp"],
		isolateHome: { agentDir },
		permissions: () => "deny",
	});
	const chunks: string[] = [];
	const steps: ObservedWebToolStep[] = [];
	try {
		const handle = await driver.run({
			prompt: request.prompt,
			cwd: request.cwd,
			model: request.model,
			signal: request.signal,
			turnTimeoutMs: request.timeoutMs,
			inactivityTimeoutMs: Math.min(request.timeoutMs, 60_000),
			onActivity: (activity) => {
				if (activity.kind === "text") {
					chunks.push(activity.delta);
					request.onProgress(chunks.join(""));
				} else if (activity.kind === "tool_call") {
					steps.push({ name: activity.name, status: activity.status, mcpServer: activity.mcpServer });
				}
			},
		});
		const outcome = await handle.outcome;
		return { text: chunks.join(""), outcome, steps };
	} finally {
		await driver.close("shutdown", "web turn complete");
	}
}

export function createAntigravityBridgeExtension(overrides: AntigravityBridgeOverrides = {}) {
	return async function antigravityBridgeExtension(pi: ExtensionAPI): Promise<void> {
		const agentDir = overrides.agentDir ?? defaultAgentDir();
		const logsDir = defaultLogsDir(agentDir);
		const loadBaseSettings = async (cwd: string): Promise<BridgeSettings> => {
			const loaded = await loadBridgeSettings(cwd, process.env);
			return overrides.initialSettings ? { ...loaded, ...overrides.initialSettings } : loaded;
		};
		const baseSettings = await loadBaseSettings(process.cwd());
		const settingsStore = createBridgeSettingsStore(baseSettings);
		const getSettings = (): BridgeSettings => settingsStore.get();
		const getBinary = (): string => resolveAgyBinary(getSettings().binary);
		const dailyLog = createDailyLogger({ dir: logsDir, debug: baseSettings.debug });

		let activeUi: ExtensionUIContext | undefined;

		const log: BridgeLogFn = (event, data, level = "debug") => {
			const payload = data ? { ...data } : undefined;
			dailyLog.log(event, payload, level);
			if (level === "error") pi.logger.error(`antigravity-bridge: ${event}`, payload);
			else if (level === "warn") {
				pi.logger.warn(`antigravity-bridge: ${event}`, payload);
				const toast = formatWarningToast(event, data);
				if (toast) activeUi?.notify(toast, "warning");
			} else if (level === "debug" && !getSettings().debug) return;
			else pi.logger.debug(`antigravity-bridge: ${event}`, payload);
		};

		let catalog: readonly AgyModelEntry[] = overrides.models ?? FALLBACK_MODELS;
		if (!overrides.models) {
			try {
				catalog = await loadModelCatalog(getBinary(), { agentDir });
			} catch (err) {
				log("models-load-fallback", { error: err instanceof Error ? err.message : String(err) }, "warn");
				catalog = FALLBACK_MODELS;
			}
		}

		const realm = bridgeRealm();
		const store = overrides.store ?? new SessionStore({ agentDir });
		const hiddenBridgeTools = new Set<string>();
		const pollRuns = new PollRunFolder();
		const roster = new SubagentRoster();
		const modelChanges = new ModelChangeTracker();
		const backgroundWatchers = new Map<string, { readonly handle: BackgroundWatchHandle; readonly armedAt: number }>();
		const usageByMessage = new Map<number, { readonly input: number; readonly output: number; readonly cacheRead: number }>();

		let currentCwd = process.cwd();
		let currentSessionManager: ExtensionContext["sessionManager"] | undefined;
		let currentKind: SessionKind = "main";
		let realmSession: RealmSession | undefined;
		let mcpHandle: BridgeEndpoint | undefined;
		let lastConversationId: string | undefined;
		let gateActive = false;
		let gateUnavailable: string | undefined;
		let pendingNativeTools = 0;
		let startupSweepRan = false;
		let approvalToolRegistered = false;
		let backgroundWatchDisposed = false;
		let lastUsageStatus = "";
		let backgroundTaskSeq = 0;

		const getAuthorizedTools = () => {
			const settings = getSettings();
			return buildBridgeCatalogFromHost(pi, {
				mode: settings.bridgeTools,
				hidden: hiddenBridgeTools,
				lean: settings.leanAgent,
				extraDirect: readDirectTools(agentDir),
			}).allBridged;
		};

		const getVisibleSkills = () => listVisibleSkills(pi);

		const roundTrips = new ToolRoundTrips({
			log,
			escalateAfterMs: (name) => defaultEscalateAfterMs(name),
		});

		const acpDriver: TurnDriver =
			overrides.driver ??
			new AcpDriver({
				bin: getBinary,
				binArgs: ["acp"],
				isolateHome: { agentDir },
				onHomeStaged: (stagedHome) => {
					if (!gateActive) return;
					const bridgeDir = bridgeDirForRealm(agentDir);
					if (!gateHooksStaged(bridgeDir)) return;
					mergeGateGroupIntoAcpHome(stagedHome, bridgeDir, pidTag());
				},
				leanAgent: () => {
					const settings = getSettings();
					if (!settings.leanAgent || !mcpHandle) return undefined;
					const tools = getAuthorizedTools();
					if (tools.length === 0) return undefined;
					return createLeanAgentSpec({ tools, codemodeDirect: settings.bridgeTools === "codemode" });
				},
				sessionOpTimeoutMs: () => getSettings().acpSessionTimeoutMs,
				permissions: () => {
					const settings = getSettings();
					if (settings.readOnly) return "deny";
					const posture = readHostApprovalPosture(pi.pi.settings, currentCwd);
					return resolveAcpPermissionPolicy(settings.approvalsMode, posture);
				},
				onPermissionRequest: async (req) => {
					const settings = getSettings();
					const ui = activeUi;
					if (settings.readOnly || settings.approvalsMode === "deny" || !ui) return undefined;
					return withDialogLock(async () => {
						const options = req.options.map((option) => ({
							label: option.name ?? option.kind ?? option.optionId,
							description: option.kind,
						}));
						const title = req.toolCall?.title ? `agy requests: ${req.toolCall.title}` : "agy requests permission";
						const picked = await ui.select(title, options);
						if (picked === undefined) return undefined;
						const idx = options.findIndex((item) => item.label === picked);
						return idx >= 0 ? req.options[idx]?.optionId : undefined;
					});
				},
				mcpServers: () => {
					if (!mcpHandle) return [];
					return [
						{
							name: "pi-bridge",
							type: "http",
							url: `http://127.0.0.1:${mcpHandle.port}/mcp`,
							headers: [{ name: TOKEN_HEADER, value: mcpHandle.token }],
						},
					];
				},
				log,
			});

		const setStatus = (key: string, text: string | undefined): void => {
			activeUi?.setStatus(key, text);
		};

		const persistSettledTwin = (conversationId: string, armedAt: number, taskIds: readonly number[]): void => {
			try {
				const entry: BackgroundWatchEntry = {
					kind: "settled",
					conversationId,
					armedAt,
					settledAt: Date.now(),
					taskIds,
				};
				pi.appendEntry(BACKGROUND_WATCH_ENTRY_TYPE, entry);
			} catch {}
		};

		const sendTaskWake = (content: string): void => {
			if (backgroundWatchDisposed || !getSettings().backgroundWatch) return;
			try {
				pi.sendMessage(
					{ customType: "agy-background-task", content: redactText(content), display: true },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			} catch {}
		};

		const armConversationWatcher = (
			conversationId: string,
			turnStartMs: number,
			opts?: { readonly armedAt?: number; readonly recordArmed?: boolean },
		): void => {
			if (backgroundWatchDisposed || !getSettings().backgroundWatch) return;
			const superseded = backgroundWatchers.get(conversationId);
			if (superseded && !superseded.handle.stopped) {
				superseded.handle.stop();
				persistSettledTwin(conversationId, superseded.armedAt, []);
			}
			const armedAt = opts?.armedAt ?? Date.now();
			if (opts?.recordArmed !== false) {
				try {
					const armedEntry: BackgroundWatchEntry = { kind: "armed", conversationId, turnStartMs, armedAt };
					pi.appendEntry(BACKGROUND_WATCH_ENTRY_TYPE, armedEntry);
				} catch {}
			}
			const handle = armBackgroundWatch({
				conversationId,
				conversationDir: agyConversationDir(conversationId),
				turnStartMs,
				listTasks: listAgyTasks,
				tail: tailAgyTaskLog,
				redact: redactText,
				onSettle: (result) => persistSettledTwin(conversationId, armedAt, result.taskIds),
				sendWake: sendTaskWake,
				log,
			});
			backgroundWatchers.set(conversationId, { handle, armedAt });
		};

		const closePollRun = (): void => {
			const settled = pollRuns.flush();
			if (settled && getSettings().nativeSteps === "cards") {
				emitDisplayCard(pi, POLL_RUN_CARD, settled, pollRunSummary(settled));
			}
			setStatus("agy-poll", undefined);
		};

		const onTurnEnd = (outcome: TurnOutcome): void => {
			log(
				"turn-end",
				{ status: outcome.status, error: outcome.error?.slice(0, 500), aborted: outcome.aborted },
				outcome.status === "OK" ? "info" : "warn",
			);
			roundTrips.failAll(FAIL_REASON_TURN_END);
			closePollRun();
			if (outcome.conversationId) {
				lastConversationId = outcome.conversationId;
				roundTrips.stampConversation(outcome.conversationId);
			}
		};
		acpDriver.onTurnEnd = onTurnEnd;

		const handleNativeStep = (event: NativeDisplayEvent, mode = getSettings().nativeSteps): string | undefined => {
			if (event.name === POLL_TOOL_NAME) {
				const polled = event.callIdArgument;
				const view = polled ? roundTrips.poll(polled) : undefined;
				const { switched, live } = foldPollEvent(
					pollRuns,
					{ status: event.status, ...(polled ? { callId: polled } : {}) },
					view,
					new Date(),
				);
				if (switched && mode === "cards") {
					emitDisplayCard(pi, POLL_RUN_CARD, switched, pollRunSummary(switched));
				}
				setStatus("agy-poll", live ? `agy poll → ${live.target} (x${live.count})` : undefined);
				return undefined;
			}
			closePollRun();
			if (/^pi-bridge(?:-\d+)?$/.test(event.mcpServer ?? "")) return undefined;
			if (event.status === "started") {
				pendingNativeTools += 1;
				setStatus("agy-native", `agy ${event.name}… (${pendingNativeTools})`);
				return undefined;
			}
			pendingNativeTools = Math.max(0, pendingNativeTools - 1);
			if (pendingNativeTools === 0) setStatus("agy-native", undefined);
			return emitNativeEventStep(pi, mode, event);
		};

		const activeHomesSet = (): ReadonlySet<string> => {
			const staged = acpDriver.snapshot().stagedHome;
			return staged ? new Set([staged]) : new Set();
		};

		const streamSimple = createAntigravityStreamSimple({
			driver: acpDriver,
			store,
			entries: () => catalog,
			settings: getSettings,
			roundTrips: createRoundTripAdapter(roundTrips),
			resolveCwd: () => currentCwd,
			normalizeSystemPrompt: (context) =>
				extractContextSystemPrompt(context, {
					skillsTool: getVisibleSkills().length > 0 && getSettings().bridgeTools !== "none",
				}),
			compactUserText: compactOmpUserMessageText,
			canonicalizePath: (value) => canonicalizeStagedHomePath(value, activeHomesSet(), { stagingDir: acpHomeStagingDir(agentDir) }),
			redact: redactText,
			hasActiveTool: (name) => pi.getActiveTools().includes(name),
			catalogHasTool: (name) => getAuthorizedTools().some((tool) => tool.name === name),
			onNativeStep: handleNativeStep,
			onNativeBackground: (info) => armConversationWatcher(info.conversationId, info.turnStartMs),
			onSubagentActivity: (activity) => roster.fold(activity),
			promptAppend: () => readPromptAppend(agentDir),
			gateUnavailable: () => gateUnavailable,
			log,
		});

		const ensureApprovalTool = (): void => {
			if (approvalToolRegistered) return;
			approvalToolRegistered = true;
			pi.registerTool(
				omompTool(
					buildApprovalToolDefinition({
						getCwd: () => currentCwd,
						askMode: () => (getSettings().readOnly ? "deny" : getSettings().approvalsMode),
						hostPolicies: () => readHostApprovalPosture(pi.pi.settings, currentCwd)?.policies,
						verifyTicket: (ticket) => mcpHandle?.approvals.has(ticket) ?? false,
					}),
				),
			);
		};

		const runOneshot = overrides.runOneshotTurn ?? ((request: AskOneshotRequest) => runStandaloneOneshot(getBinary(), agentDir, request));
		const startAskBackground = (request: AskBackgroundRequest): AskBackgroundHandle => {
			backgroundTaskSeq += 1;
			const taskId = `agy-bg-${backgroundTaskSeq}`;
			void runOneshot({
				...request,
				onProgress: () => {},
			})
				.then((result) => {
					const conv = result.outcome.conversationId ?? request.conversationId ?? "unknown";
					const preview = result.text.trim().slice(0, 200);
					activeUi?.notify(
						`AskAntigravity background task ${taskId} (${result.outcome.status}, conv=${conv})${preview ? `: ${preview}` : ""}`,
						result.outcome.status === "OK" ? "info" : "warning",
					);
				})
				.catch((err) => {
					activeUi?.notify(`AskAntigravity background task ${taskId} failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				})
				.finally(() => {
					request.cleanup?.();
				});
			return {
				taskId,
				conversationId: request.conversationId,
				status: "running",
			};
		};

		registerCardRenderers(pi);

		pi.registerProvider("antigravity", {
			baseUrl: "agy-bridge://antigravity",
			apiKey: "agy-acp-managed",
			api: ANTIGRAVITY_API,
			models: toProviderModelConfigs(catalog),
			streamSimple: realm.streamSimple,
			fetchDynamicModels: async () => {
				if (overrides.models) return toProviderModelConfigs(overrides.models);
				const refreshed = await loadModelCatalog(getBinary(), { agentDir });
				catalog = refreshed;
				return toProviderModelConfigs(refreshed);
			},
		});

		if (getSettings().askTool) {
			pi.registerTool(
				omompTool(
					buildAskAntigravityToolDefinition({
						getSettings,
						runOneshotTurn: runOneshot,
						exportContextMarkdown: exportSessionContextMarkdown,
						startBackgroundTurn: startAskBackground,
						log,
					}),
				),
			);
		}

		if (getSettings().webTools) {
			const webDeps = {
				getSettings,
				runWebTurn: overrides.runWebTurn ?? ((request: WebTurnRequest) => runStandaloneWebTurn(getBinary(), agentDir, request)),
				log,
			};
			pi.registerTool(omompTool(buildAgyWebSearchToolDefinition(webDeps)));
			pi.registerTool(omompTool(buildAgyReadUrlToolDefinition(webDeps)));
		}

		registerAgyCommand(pi, {
			getSettings,
			updateSettings: (patch) => settingsStore.update(patch),
			getSnapshot: () => acpDriver.snapshot(),
			getBoundSessionCount: () => store.size,
			getMcpPort: () => mcpHandle?.port,
			getModels: () => catalog,
			clearSessions: () => {
				const count = store.size;
				store.clear();
				store.flush();
				return count;
			},
			runDoctor: async () => {
				const binary = getBinary();
				const version = await checkAgyVersion(binary);
				const snapshot = acpDriver.snapshot();
				const posture = readHostApprovalPosture(pi.pi.settings, currentCwd);
				const gateMode = resolveEffectiveGateMode(getSettings().approvalsGateMode, posture);
				return [
					"Antigravity doctor",
					`  binary: ${binary}`,
					`  agy version: ${version.status} (${version.version ?? (version.raw || "unavailable")})`,
					`  driver: ${snapshot.state} (spawns=${snapshot.stats.spawns}, turns=${snapshot.stats.turns}, reused=${snapshot.stats.reused})`,
					`  mcp bridge: ${mcpHandle ? `127.0.0.1:${mcpHandle.port}` : "inactive"}`,
					`  approval gate: ${gateMode} (mode=${getSettings().approvalsMode}, host=${posture?.approvalMode ?? "unreadable"})`,
					`  handoff: ${getSettings().handoff} (digest=${getSettings().digest}, leanAgent=${getSettings().leanAgent})`,
					`  backgroundWatch: ${getSettings().backgroundWatch} · webTools: ${getSettings().webTools}`,
					`  logs: ${dailyLog.todayPath()}`,
					`  models: ${catalog.length}`,
					`  bound sessions: ${store.size}`,
				].join("\n");
			},
			getAuthInfo: () => agyAuthInstructions(getBinary()),
			getAccountInfo: async () => formatAgyAccountLine(await fetchAgyAccount(getBinary())),
			getQuotaInfo: () => formatQuotaReport(getBinary()),
			getSubagentReport: () => formatSubagentRoster(roster),
			getLogsInfo: () => {
				const today = dailyLog.todayPath();
				let tail = "(no log entries written today)";
				try {
					if (fs.existsSync(today)) {
						const lines = fs.readFileSync(today, "utf8").trim().split("\n").filter(Boolean);
						tail = lines.length > 0 ? lines.slice(-10).join("\n") : tail;
					}
				} catch {}
				return [`Logs directory: ${dailyLog.dir}`, `Today's log: ${today}`, "", tail].join("\n");
			},
			getToolVisibility: () => ({
				visible: getAuthorizedTools().map((tool) => tool.name),
				hidden: [...hiddenBridgeTools],
			}),
			hideTool: (name) => {
				const existed = hiddenBridgeTools.has(name);
				hiddenBridgeTools.add(name);
				return !existed;
			},
			showTool: (name) => hiddenBridgeTools.delete(name),
			resetHiddenTools: () => {
				const count = hiddenBridgeTools.size;
				hiddenBridgeTools.clear();
				return count;
			},
			listArtifacts: async () => {
				const convId = acpDriver.snapshot().conversationId ?? lastConversationId;
				if (!convId) return [];
				const found = await listAgyArtifacts(agyConversationDir(convId));
				return found.map((item) => ({
					id: item.name,
					name: item.name,
					path: item.absolutePath,
					updatedAt: new Date(item.modifiedMs).toISOString(),
				}));
			},
			listTasks: async () => {
				const convId = acpDriver.snapshot().conversationId ?? lastConversationId;
				if (!convId) return [];
				const found = await listAgyTasks(agyConversationDir(convId));
				return found.map((item) => ({
					id: String(item.id),
					title: item.logPath,
					status: !item.livenessKnown ? "unknown" : item.active ? "active" : "idle",
				}));
			},
			tailTask: async (id) => {
				const convId = acpDriver.snapshot().conversationId ?? lastConversationId;
				if (!convId) return "No active Antigravity conversation.";
				const found = await listAgyTasks(agyConversationDir(convId));
				const target = found.find((item) => String(item.id) === id);
				if (!target) return `Task ${id} not found.`;
				return tailAgyTaskLog(target.logPath);
			},
			log,
		});

		const setupApprovalGate = (first: boolean, handle: BridgeEndpoint): void => {
			const settings = getSettings();
			const posture = readHostApprovalPosture(pi.pi.settings, currentCwd);
			const effective = resolveEffectiveGateMode(settings.approvalsGateMode, posture);
			const bridgeDir = bridgeDirForRealm(agentDir);
			if (effective === "off") {
				gateActive = false;
				gateUnavailable = undefined;
				roundTrips.approvalPark = undefined;
				removeGateHooks(bridgeDir);
				return;
			}
			try {
				const scriptPath = approvalHookScriptPath(logsDir);
				if (first || !gateHooksStaged(bridgeDir) || !fs.existsSync(scriptPath)) {
					writeApprovalHookScript(scriptPath, {
						port: handle.port,
						token: handle.realmToken,
						deadlineMs: APPROVAL_PARK_TIMEOUT_MS,
					});
					stageGateHooks(bridgeDir, {
						port: handle.port,
						token: handle.realmToken,
						scriptPath,
						parkBudgetMs: APPROVAL_PARK_TIMEOUT_MS,
						tag: pidTag(),
					});
				}
				const existingStagedHome = acpDriver.snapshot().stagedHome;
				if (existingStagedHome) {
					mergeGateGroupIntoAcpHome(existingStagedHome, bridgeDir, pidTag());
				}
				ensureApprovalTool();
				gateActive = true;
				roundTrips.approvalPark = handle.approvals;
				gateUnavailable = undefined;
			} catch (err) {
				gateActive = false;
				gateUnavailable = `Approval gate failed to stage: ${err instanceof Error ? err.message : String(err)}`;
				log("approval-gate-stage-failed", { error: gateUnavailable }, "error");
			}
		};

		const rearmBackgroundWatchesFromSession = (ctx: ExtensionContext): void => {
			try {
				const records: BackgroundWatchEntryView[] = [];
				for (const entry of ctx.sessionManager.getEntries()) {
					if (entry.type === "custom" && entry.customType === BACKGROUND_WATCH_ENTRY_TYPE) {
						records.push({ customType: entry.customType, data: entry.data });
					}
				}
				const { plans, expired } = rearmPlansFromEntries(records);
				if (!getSettings().backgroundWatch) {
					for (const plan of [...expired, ...plans]) persistSettledTwin(plan.conversationId, plan.armedAt, []);
					return;
				}
				for (const plan of expired) persistSettledTwin(plan.conversationId, plan.armedAt, []);
				for (const plan of plans) {
					if (!backgroundWatchers.has(plan.conversationId)) {
						armConversationWatcher(plan.conversationId, plan.turnStartMs, { armedAt: plan.armedAt, recordArmed: false });
						log("background-watch-rearm", { conversation: plan.conversationId, armedAt: plan.armedAt }, "info");
					}
				}
			} catch (err) {
				log("background-watch-rearm-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}
		};

		let setupChecker: (() => Promise<unknown>) | undefined;

		const activateSession = async (ctx: ExtensionContext, isStartup: boolean): Promise<void> => {
			currentCwd = ctx.cwd || process.cwd();
			currentSessionManager = ctx.sessionManager;
			currentKind = ctx.agent.kind === "sub" ? "sub" : "main";
			if (ctx.hasUI) activeUi = ctx.ui;
			modelChanges.baseline(ctx.model);

			try {
				settingsStore.setBase(await loadBaseSettings(currentCwd));
			} catch (err) {
				log("settings-load-failed", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}

			rearmBackgroundWatchesFromSession(ctx);

			if (currentKind === "main" && !startupSweepRan) {
				startupSweepRan = true;
				try {
					sweepStagedAgyHomes(acpHomeStagingDir(agentDir));
					sweepStaleBridgeDirs(path.join(agentDir, "antigravity-bridge", "bridge"));
				} catch (err) {
					log("startup-sweep-failed", { error: err instanceof Error ? err.message : String(err) }, "warn");
				}
				if (isStartup && !overrides.skipSetupCheck && !overrides.driver) {
					setupChecker ??= createAgySetupChecker({
						binary: getBinary(),
						binaryOverride: getSettings().binary || process.env.AGY_BIN || undefined,
						hasUI: ctx.hasUI && ctx.mode === "tui",
						ui: ctx.hasUI
							? {
									confirm: (title, body) => ctx.ui.confirm(title, body),
									notify: (message, level) => ctx.ui.notify(message, level),
									setStatus: (id, text) => ctx.ui.setStatus(id, text),
								}
							: undefined,
						withLock: withDialogLock,
						log,
					});
					void setupChecker();
				}
			}

			realmSession ??= realm.join({
				kind: currentKind,
				sessionId: () => liveSessionId(currentSessionManager),
				cwd: () => currentCwd,
				streamSimple,
				hasActiveTurn: () => acpDriver.activeHandle !== null,
				conversationId: () => acpDriver.snapshot().conversationId ?? lastConversationId,
			});

			if (overrides.skipBridgeServer || isWorkerRealm() || getSettings().bridgeTools === "none") {
				return;
			}

			const mcpDeps = createBridgeMcpDeps({
				roundTrips,
				listAuthorizedTools: getAuthorizedTools,
				listSkills: getVisibleSkills,
				readSkillBody,
				canonicalizeArgs: (_name, args) => canonicalizeStagedHomePath(args, activeHomesSet(), { stagingDir: acpHomeStagingDir(agentDir) }),
				log,
			});

			const attached = await realmSession.attachBridge(mcpDeps, log);
			if (attached.ok && attached.handle) {
				mcpHandle = attached.handle;
				if (attached.first) {
					const scriptPath = approvalHookScriptPath(logsDir);
					const bridgeDir = bridgeDirForRealm(agentDir);
					realm.registerTeardownCleanup(() => {
						removeGateHooks(bridgeDir);
						fs.rmSync(scriptPath, { force: true });
					});
				}
				setupApprovalGate(attached.first, attached.handle);
			} else {
				log("mcp-bridge-attach-failed", { reason: attached.reason }, "warn");
			}
		};

		pi.on("session_start", async (_event, ctx) => {
			await activateSession(ctx, true);
		});

		pi.on("session_switch", async (_event, ctx) => {
			await activateSession(ctx, false);
		});

		pi.on("before_agent_start", (_event, ctx) => {
			const switched = modelChanges.observe(ctx.model);
			if (!switched || !ctx.hasUI) return;
			const sid = ctx.sessionManager.getSessionId();
			const settings = getSettings();
			const key = makeSessionKey({ sessionId: sid, cwd: ctx.cwd, lean: settings.leanAgent });
			const hasPriorMessages = ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
			const toast = formatHandoffToast({
				model: switched,
				bound: store.get(key) !== undefined,
				hasPriorMessages,
				handoff: settings.handoff,
				digestEnabled: settings.digest,
				source: "set",
			});
			if (toast) ctx.ui.notify(toast, "info");
		});

		pi.on("agent_start", () => {
			usageByMessage.clear();
		});

		pi.on("message_update", (event, ctx) => {
			if (!ctx.hasUI || getSettings().acpUsageEstimate === "off") return;
			const msg = event.message;
			if (msg.role !== "assistant" || msg.provider !== "antigravity") return;
			const { input, output, cacheRead } = msg.usage;
			usageByMessage.set(msg.timestamp, { input, output, cacheRead });
			let totalIn = 0;
			let totalCache = 0;
			for (const u of usageByMessage.values()) {
				totalIn += u.input;
				totalCache += u.cacheRead;
			}
			const cacheBase = totalIn + totalCache;
			const cachePct = cacheBase > 0 ? Math.round((totalCache / cacheBase) * 100) : 0;
			const text = `ACP ≈ ${input} in / ${output} out · cache ${cachePct}% · ${usageByMessage.size} calls`;
			if (text !== lastUsageStatus) {
				lastUsageStatus = text;
				ctx.ui.setStatus("agy-usage", ctx.ui.theme.fg("dim", text));
			}
		});

		pi.on("session_before_compact", async (event) => {
			realmSession?.claim(event.signal);
			try {
				if (event.preparation?.fileOps) {
					collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
				}
			} catch (err) {
				log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}
			try {
				const preempted = await preemptParkedTurnForCompaction(acpDriver, createRoundTripAdapter(roundTrips), { log });
				if (preempted && activeUi) {
					activeUi.notify(
						"Compaction interrupted a parked Antigravity turn; its tool results will be re-sent to the next conversation.",
						"warning",
					);
				}
			} catch (err) {
				log("compaction-preempt-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}
		});

		pi.on("session_before_tree", (event) => {
			realmSession?.claim(event.signal);
		});

		pi.on("session_compact", (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const key = makeSessionKey({ sessionId: sid, cwd: ctx.cwd, lean: getSettings().leanAgent });
			const rotated = store.rotateOnCompaction(key);
			if (rotated) {
				log("session-compact-rotate", { key, previousConversation: rotated }, "info");
			}
		});

		pi.on("agent_end", (_event, ctx) => {
			pendingNativeTools = 0;
			lastUsageStatus = "";
			usageByMessage.clear();
			closePollRun();
			if (ctx.hasUI) {
				ctx.ui.setStatus("agy-native", undefined);
				ctx.ui.setStatus("agy-usage", undefined);
			}
		});

		pi.on("session_shutdown", async () => {
			activeUi = undefined;
			backgroundWatchDisposed = true;
			for (const watch of backgroundWatchers.values()) watch.handle.stop();
			backgroundWatchers.clear();
			lastUsageStatus = "";
			usageByMessage.clear();
			const handle = mcpHandle;
			mcpHandle = undefined;
			store.flush();
			try {
				await acpDriver.close("recycle", "session shutdown");
				roundTrips.failAll(FAIL_REASON_SHUTDOWN);
				await handle?.close();
				hiddenBridgeTools.clear();
				await dailyLog.flush();
			} finally {
				await realmSession?.leave();
				realmSession = undefined;
			}
		});
	};
}

export default createAntigravityBridgeExtension();
