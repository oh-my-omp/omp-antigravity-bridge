import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { AcpDriver } from "./src/acp/driver.ts";
import { acpHomeStagingDir, canonicalizeStagedHomePath, defaultAgentDir, sweepStagedAgyHomes } from "./src/acp/home.ts";
import { gateHooksStaged, removeGateHooks, stageGateHooks, writeApprovalHookScript } from "./src/bridge/approval-hook.ts";
import { buildApprovalToolDefinition } from "./src/bridge/approval-tool.ts";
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
import { createBridgeSettingsStore, loadBridgeSettings, resolveBridgeSettings } from "./src/host/plugin-settings.ts";
import { listVisibleSkills, readSkillBody } from "./src/host/skills.ts";
import { buildBridgeCatalogFromHost } from "./src/host/tool-catalog.ts";
import { ANTIGRAVITY_API, FALLBACK_MODELS, loadModelCatalog, toProviderModelConfigs } from "./src/provider/models.ts";
import { makeSessionKey, SessionStore } from "./src/provider/sessions.ts";
import { createAntigravityStreamSimple, preemptParkedTurnForCompaction, type RoundTripBridge } from "./src/provider/stream.ts";
import { type AskOneshotRequest, type AskOneshotResult, buildAskAntigravityToolDefinition } from "./src/tools/ask-antigravity.ts";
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

const FAIL_REASON_TURN_END = "antigravity turn ended with an unresolved tool call";
const FAIL_REASON_SHUTDOWN = "antigravity session shut down";

export interface AntigravityBridgeOverrides {
	readonly driver?: TurnDriver;
	readonly store?: SessionStore;
	readonly models?: readonly AgyModelEntry[];
	readonly initialSettings?: Partial<BridgeSettings>;
	readonly agentDir?: string;
	readonly skipBridgeServer?: boolean;
	readonly runOneshotTurn?: (request: AskOneshotRequest) => Promise<AskOneshotResult>;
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

function logsDirForBridge(agentDir: string): string {
	return path.join(agentDir, "antigravity-bridge", "logs");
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
				const reset = bucket.resetTime ? ` · resets ${resetLabel(bucket.resetTime)}` : "";
				lines.push(`  ${quotaBar(bucket.remainingFraction)} ${pct}% ${bucket.name}${reset}`);
			}
		}
		return lines.join("\n");
	});
}

async function runStandaloneOneshot(binary: string, agentDir: string, request: AskOneshotRequest): Promise<AskOneshotResult> {
	const driver = new AcpDriver({
		bin: binary,
		binArgs: ["acp"],
		isolateHome: { agentDir },
		permissions: () => "deny",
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

export function createAntigravityBridgeExtension(overrides: AntigravityBridgeOverrides = {}) {
	return async function antigravityBridgeExtension(pi: ExtensionAPI): Promise<void> {
		const agentDir = overrides.agentDir ?? defaultAgentDir();
		const baseSettings = resolveBridgeSettings(overrides.initialSettings, process.env);
		const settingsStore = createBridgeSettingsStore(baseSettings);
		const getSettings = (): BridgeSettings => settingsStore.get();
		const getBinary = (): string => resolveAgyBinary(getSettings().binary);

		const log: BridgeLogFn = (event, data, level = "debug") => {
			const payload = data ? { ...data } : undefined;
			if (level === "error") pi.logger.error(`antigravity-bridge: ${event}`, payload);
			else if (level === "warn") pi.logger.warn(`antigravity-bridge: ${event}`, payload);
			else if (level === "debug" && !getSettings().debug) return;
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

		let activeUi: ExtensionUIContext | undefined;
		let currentCwd = process.cwd();
		let currentSessionManager: ExtensionContext["sessionManager"] | undefined;
		let currentKind: SessionKind = "main";
		let realmSession: RealmSession | undefined;
		let mcpHandle: BridgeEndpoint | undefined;
		let lastConversationId: string | undefined;
		let gateUnavailable: string | undefined;
		let pendingNativeTools = 0;
		let startupSweepRan = false;
		let approvalToolRegistered = false;

		const getAuthorizedTools = () => {
			const settings = getSettings();
			return buildBridgeCatalogFromHost(pi, {
				mode: settings.bridgeTools,
				hidden: hiddenBridgeTools,
				lean: settings.leanAgent,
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
				sessionOpTimeoutMs: () => getSettings().acpSessionTimeoutMs,
				permissions: () => {
					const settings = getSettings();
					if (settings.readOnly) return "deny";
					const posture = readHostApprovalPosture(pi.pi.settings, currentCwd);
					return resolveAcpPermissionPolicy(settings.approvalsMode, posture);
				},
				onPermissionRequest: async (req) => {
					const settings = getSettings();
					if (settings.readOnly || settings.approvalsMode === "deny" || !activeUi) return undefined;
					const options = req.options.map((option) => ({
						label: option.name ?? option.kind ?? option.optionId,
						description: option.kind,
					}));
					const title = req.toolCall?.title ? `agy requests: ${req.toolCall.title}` : "agy requests permission";
					const picked = await activeUi.select(title, options);
					if (picked === undefined) return undefined;
					const idx = options.findIndex((item) => item.label === picked);
					return idx >= 0 ? req.options[idx]?.optionId : undefined;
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
				const view = event.callId ? roundTrips.poll(event.callId) : undefined;
				const { switched, live } = foldPollEvent(pollRuns, event, view, new Date());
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
						runOneshotTurn: overrides.runOneshotTurn ?? ((request) => runStandaloneOneshot(getBinary(), agentDir, request)),
						log,
					}),
				),
			);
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
					`Antigravity doctor`,
					`  binary: ${binary}`,
					`  agy version: ${version.status} (${version.version ?? (version.raw || "unavailable")})`,
					`  driver: ${snapshot.state} (spawns=${snapshot.stats.spawns}, turns=${snapshot.stats.turns}, reused=${snapshot.stats.reused})`,
					`  mcp bridge: ${mcpHandle ? `127.0.0.1:${mcpHandle.port}` : "inactive"}`,
					`  approval gate: ${gateMode} (mode=${getSettings().approvalsMode}, host=${posture?.approvalMode ?? "unreadable"})`,
					`  models: ${catalog.length}`,
					`  bound sessions: ${store.size}`,
				].join("\n");
			},
			getAuthInfo: () => agyAuthInstructions(getBinary()),
			getAccountInfo: async () => formatAgyAccountLine(await fetchAgyAccount(getBinary())),
			getQuotaInfo: () => formatQuotaReport(getBinary()),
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
				gateUnavailable = undefined;
				roundTrips.approvalPark = undefined;
				removeGateHooks(bridgeDir);
				return;
			}
			try {
				const scriptPath = approvalHookScriptPath(logsDirForBridge(agentDir));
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
				ensureApprovalTool();
				roundTrips.approvalPark = handle.approvals;
				gateUnavailable = undefined;
			} catch (err) {
				gateUnavailable = `Approval gate failed to stage: ${err instanceof Error ? err.message : String(err)}`;
				log("approval-gate-stage-failed", { error: gateUnavailable }, "error");
			}
		};

		const activateSession = async (ctx: ExtensionContext): Promise<void> => {
			currentCwd = ctx.cwd || process.cwd();
			currentSessionManager = ctx.sessionManager;
			currentKind = ctx.agent.kind === "sub" ? "sub" : "main";
			if (ctx.hasUI) activeUi = ctx.ui;

			try {
				const loaded = await loadBridgeSettings(currentCwd, process.env);
				settingsStore.setBase(overrides.initialSettings ? { ...loaded, ...overrides.initialSettings } : loaded);
			} catch (err) {
				log("settings-load-failed", { error: err instanceof Error ? err.message : String(err) }, "warn");
			}

			if (currentKind === "main" && !startupSweepRan) {
				startupSweepRan = true;
				try {
					sweepStagedAgyHomes(acpHomeStagingDir(agentDir));
					sweepStaleBridgeDirs(path.join(agentDir, "antigravity-bridge", "bridge"));
				} catch (err) {
					log("startup-sweep-failed", { error: err instanceof Error ? err.message : String(err) }, "warn");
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
					const scriptPath = approvalHookScriptPath(logsDirForBridge(agentDir));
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
			await activateSession(ctx);
		});

		pi.on("session_switch", async (_event, ctx) => {
			await activateSession(ctx);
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
			closePollRun();
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});

		pi.on("session_shutdown", async () => {
			activeUi = undefined;
			const handle = mcpHandle;
			mcpHandle = undefined;
			store.flush();
			try {
				await acpDriver.close("recycle", "session shutdown");
				roundTrips.failAll(FAIL_REASON_SHUTDOWN);
				await handle?.close();
				hiddenBridgeTools.clear();
			} finally {
				await realmSession?.leave();
				realmSession = undefined;
			}
		});
	};
}

export default createAntigravityBridgeExtension();
