import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { AcpDriver } from "./src/acp/driver.ts";
import {
	armBackgroundWatch,
	BACKGROUND_WATCH_ENTRY_TYPE,
	type BackgroundWatchEntry,
	type BackgroundWatchEntryView,
	type BackgroundWatchHandle,
	rearmPlansFromEntries,
} from "./src/bridge/background-watch.ts";
import { withDialogLock } from "./src/bridge/dialog-lock.ts";
import {
	INTERACTION_SERVER_NAME,
	type InteractionServer,
	type InteractionTool,
	startInteractionServer,
} from "./src/bridge/interaction-server.ts";
import { ResultInbox, sendMessageTool } from "./src/bridge/interaction-tools.ts";
import { bridgeRealm } from "./src/bridge/realm.ts";
import type {
	AcpMcpServerConfig,
	AgyModelEntry,
	BridgeLogFn,
	BridgeSettings,
	NativeDisplayEvent,
	RealmSession,
	SessionKind,
	TurnDriver,
	TurnOutcome,
} from "./src/contracts.ts";
import { AGY_AGENT, agyModelRefusal } from "./src/host/agent-model.ts";
import { compactOmpUserMessageText, extractContextSystemPrompt } from "./src/host/context.ts";
import { LiveSteeringSwitch, sessionSettings } from "./src/host/live-steering.ts";
import { loadBridgeSettings } from "./src/host/plugin-settings.ts";
import { readPromptAppend } from "./src/host/prompt-append.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS, loadModelCatalog, toProviderModelConfigs } from "./src/provider/models.ts";
import { makeSessionKey, SessionStore } from "./src/provider/sessions.ts";
import { createAntigravityStream } from "./src/provider/stream.ts";
import {
	type AskBackgroundHandle,
	type AskBackgroundRequest,
	type AskOneshotRequest,
	type AskOneshotResult,
	buildAskAntigravityToolDefinition,
} from "./src/tools/ask-antigravity.ts";
import { agyConversationDir, listAgyTasks, resolveAgyBinary, tailAgyTaskLog } from "./src/util/agy-cli.ts";
import { createAgySetupChecker } from "./src/util/agy-setup.ts";
import { createDailyLogger, defaultLogsDir } from "./src/util/daily-log.ts";
import { redactText } from "./src/util/redact.ts";
import { collectNativeFileOps, emitNativeEventStep, registerCardRenderers } from "./src/view/cards.ts";
import { formatHandoffToast, ModelChangeTracker } from "./src/view/handoff-toast.ts";

export interface AntigravityBridgeOverrides {
	readonly driver?: TurnDriver;
	readonly store?: SessionStore;
	readonly models?: readonly AgyModelEntry[];
	readonly initialSettings?: Partial<BridgeSettings>;
	readonly agentDir?: string;
	readonly skipSetupCheck?: boolean;
	readonly runOneshotTurn?: (request: AskOneshotRequest) => Promise<AskOneshotResult>;
}

function formatWarningToast(event: string, data?: Readonly<Record<string, unknown>>): string | undefined {
	if (event.startsWith("abort:") || event === "connection-exited") return undefined;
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

async function runStandaloneOneshot(binary: string, request: AskOneshotRequest): Promise<AskOneshotResult> {
	const driver = new AcpDriver({ bin: binary, binArgs: ["acp"] });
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

export function createAntigravityBridgeExtension(overrides: AntigravityBridgeOverrides = {}) {
	return async function antigravityBridgeExtension(pi: ExtensionAPI): Promise<void> {
		const agentDir = overrides.agentDir ?? getAgentDir();
		const logsDir = defaultLogsDir(agentDir);
		const loadSettings = async (cwd: string): Promise<BridgeSettings> => {
			const loaded = await loadBridgeSettings(cwd, process.env, pi.logger);
			return overrides.initialSettings ? { ...loaded, ...overrides.initialSettings } : loaded;
		};
		let settings = await loadSettings(process.cwd());
		const getSettings = (): BridgeSettings => settings;
		const getBinary = (): string => resolveAgyBinary(getSettings().binary);
		const dailyLog = createDailyLogger({ dir: logsDir, debug: settings.debug });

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
		const results = new ResultInbox();
		const modelChanges = new ModelChangeTracker();
		const liveSteering = new LiveSteeringSwitch();
		const backgroundWatchers = new Map<string, { readonly handle: BackgroundWatchHandle; readonly armedAt: number }>();
		const usageByMessage = new Map<number, { readonly input: number; readonly output: number; readonly cacheRead: number }>();

		let currentCwd = process.cwd();
		let currentContext: ExtensionContext | undefined;
		let currentKind: SessionKind = "main";
		let realmSession: RealmSession | undefined;
		let interaction: Promise<InteractionServer> | undefined;
		let interactionConfig: AcpMcpServerConfig | undefined;
		let pendingNativeTools = 0;
		let backgroundWatchDisposed = false;
		let lastUsageStatus = "";
		let backgroundTaskSeq = 0;

		const interactionTools = (): readonly InteractionTool[] => {
			if (!currentContext) return [];
			const submit = results.tool();
			const send = sendMessageTool(pi, currentContext);
			return submit ? [send, submit] : [send];
		};

		const ensureInteraction = async (): Promise<void> => {
			interaction ??= startInteractionServer(interactionTools, log);
			const starting = interaction;
			try {
				interactionConfig = (await starting).config;
			} catch (error) {
				if (interaction === starting) interaction = undefined;
				throw error;
			}
		};

		const acpDriver: TurnDriver =
			overrides.driver ??
			new AcpDriver({
				bin: getBinary,
				binArgs: ["acp"],
				sessionOpTimeoutMs: () => getSettings().acpSessionTimeoutMs,
				mcpServers: () => (interactionConfig ? [interactionConfig] : []),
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

		acpDriver.onTurnEnd = (outcome: TurnOutcome): void => {
			log(
				"turn-end",
				{ status: outcome.status, error: outcome.error?.slice(0, 500), aborted: outcome.aborted },
				outcome.status === "OK" ? "info" : "warn",
			);
		};

		const handleNativeStep = (event: NativeDisplayEvent, mode = getSettings().nativeSteps): string | undefined => {
			if (event.mcpServer === INTERACTION_SERVER_NAME) return undefined;
			if (event.status === "started") {
				pendingNativeTools += 1;
				setStatus("agy-native", `agy ${event.name}… (${pendingNativeTools})`);
				return undefined;
			}
			pendingNativeTools = Math.max(0, pendingNativeTools - 1);
			if (pendingNativeTools === 0) setStatus("agy-native", undefined);
			return emitNativeEventStep(pi, mode, event);
		};

		const provider = createAntigravityStream({
			driver: acpDriver,
			store,
			entries: () => catalog,
			settings: getSettings,
			resolveCwd: () => currentCwd,
			normalizeSystemPrompt: extractContextSystemPrompt,
			compactUserText: compactOmpUserMessageText,
			redact: redactText,
			onRequest: async (context) => {
				results.observe(context.tools, () => (currentKind === "sub" ? pi.getAllTools() : []));
				await ensureInteraction();
			},
			takeSubmittedResults: () => results.take(),
			onNativeStep: handleNativeStep,
			onNativeBackground: (info) => armConversationWatcher(info.conversationId, info.turnStartMs),
			promptAppend: () => readPromptAppend(agentDir),
			log,
		});

		const runOneshot = overrides.runOneshotTurn ?? ((request: AskOneshotRequest) => runStandaloneOneshot(getBinary(), request));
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
			currentContext = ctx;
			currentKind = ctx.agent.kind === "sub" ? "sub" : "main";
			if (ctx.hasUI) activeUi = ctx.ui;
			modelChanges.baseline(ctx.model);

			settings = await loadSettings(currentCwd);

			rearmBackgroundWatchesFromSession(ctx);

			if (currentKind === "main" && isStartup && !overrides.skipSetupCheck && !overrides.driver) {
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

			realmSession ??= realm.join({
				kind: currentKind,
				sessionId: () => currentContext?.sessionManager.getSessionId(),
				streamSimple: provider.streamSimple,
			});
		};

		pi.on("session_start", async (_event, ctx) => {
			await activateSession(ctx, true);
		});

		pi.on("session_switch", async (_event, ctx) => {
			await activateSession(ctx, false);
		});

		pi.on("before_subagent_spawn", (event) => {
			const reason = event.agent === AGY_AGENT ? agyModelRefusal(event.patterns) : undefined;
			return reason === undefined ? undefined : { block: true, reason };
		});

		pi.on("before_agent_start", (_event, ctx) => {
			liveSteering.sync(sessionSettings(ctx), ctx.model?.provider);
			const switched = modelChanges.observe(ctx.model);
			if (!switched || !ctx.hasUI) return;
			const sid = ctx.sessionManager.getSessionId();
			const settings = getSettings();
			const key = makeSessionKey({ sessionId: sid, cwd: ctx.cwd });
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

		pi.on("session_before_compact", (event) => {
			realmSession?.claim(event.signal);
			try {
				if (event.preparation?.fileOps) {
					collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
				}
			} catch (err) {
				log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}
		});

		pi.on("session_before_tree", (event) => {
			realmSession?.claim(event.signal);
		});

		pi.on("session_compact", (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const key = makeSessionKey({ sessionId: sid, cwd: ctx.cwd });
			const rotated = store.rotateOnCompaction(key);
			if (rotated) {
				log("session-compact-rotate", { key, previousConversation: rotated }, "info");
			}
		});

		pi.on("turn_start", (_event, ctx) => {
			liveSteering.sync(sessionSettings(ctx), ctx.model?.provider);
			if (ctx.model?.provider !== "antigravity") provider.abandonDetachedTurn();
		});

		pi.on("agent_end", (_event, ctx) => {
			pendingNativeTools = 0;
			lastUsageStatus = "";
			usageByMessage.clear();
			provider.abandonDetachedTurn();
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
			const server = interaction;
			interaction = undefined;
			interactionConfig = undefined;
			store.flush();
			try {
				await acpDriver.close("recycle", "session shutdown");
				await server?.then(
					(started) => started.close(),
					() => {},
				);
				await dailyLog.flush();
			} finally {
				realmSession?.leave();
				realmSession = undefined;
			}
		});
	};
}

export default createAntigravityBridgeExtension();
