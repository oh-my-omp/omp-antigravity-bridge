import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type Usage,
} from "@oh-my-pi/pi-ai";
import type {
	AgyModelEntry,
	BridgeLogFn,
	BridgeSettings,
	BridgeStreamSimple,
	DriverActivity,
	NativeBackgroundInfo,
	NativeDisplayEvent,
	NativeStepsMode,
	PromptImageBlock,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
	UsageCounters,
} from "../contracts.ts";
import {
	ACP_MESSAGE_BUDGET_BYTES,
	blocksToText,
	boundaryFingerprint,
	compactionFingerprint,
	defaultContextSystemPrompt,
	extractImagesFromContent,
	extractTrailingUserRun,
	findLastCompactionIdx,
	isEphemeralCall,
	planAcpPromptPackage,
	resolveRetryResume,
	type SysPromptPlan,
	TOOLS_DISABLED_RESULT,
} from "./digest.ts";
import { SYNC_IMAGE_BUDGET_BYTES } from "./history-sync.ts";
import { resolveModelAndEffort } from "./models.ts";
import { makeSessionKey, type SessionStore, type StoredSessionBinding } from "./sessions.ts";

export const COMPACTION_PREEMPT_CAUSE = "compaction";
export const START_SYSTEM_MESSAGE_MARKER = "The following is a <SYSTEM_MESSAGE>";
export const END_SYSTEM_MESSAGE_MARKER = "</SYSTEM_MESSAGE>";

const SYSTEM_MESSAGE_RE = /(?:\r?\n)?The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>(?:\r?\n)?/g;
const DEFAULT_PREEMPT_CLOSE_TIMEOUT_MS = 5_000;
const MS_PER_MINUTE = 60_000;

export interface ParkedToolCall {
	readonly callId: string;
	readonly name: string;
	readonly arguments: Readonly<Record<string, unknown>>;
	readonly kind: "bridge" | "approval";
}

export interface LateToolResult {
	readonly callId?: string;
	readonly name: string;
	readonly reason: string;
	readonly text: string;
	readonly isError: boolean;
	readonly images?: readonly PromptImageBlock[];
}

export interface CollectedToolResult {
	readonly toolCallId: string;
	readonly text: string;
	readonly isError: boolean;
	readonly images: readonly PromptImageBlock[];
}

export interface RoundTripBridge {
	readonly pendingIds: readonly string[];
	readonly deadIds?: readonly string[];
	subscribeParked?(listener: (call: ParkedToolCall) => void): () => void;
	isEscalated?(callId: string): boolean;
	resolve(toolCallId: string, text: string, isError: boolean, images?: readonly PromptImageBlock[]): boolean;
	consumeDead?(toolCallId: string): { readonly name: string; readonly reason: string } | undefined;
	claimAllUndelivered?(): readonly LateToolResult[];
	unclaim?(callId: string): void;
	failAll?(reason: string): void;
}

export interface AntigravityStreamDeps {
	readonly driver: TurnDriver;
	readonly store: SessionStore;
	readonly entries: readonly AgyModelEntry[] | (() => readonly AgyModelEntry[]);
	readonly settings: BridgeSettings | (() => BridgeSettings);
	readonly roundTrips?: RoundTripBridge;
	readonly resolveCwd?: () => string;
	readonly normalizeSystemPrompt?: (context: Context) => string | undefined;
	readonly compactUserText?: (text: string) => string;
	readonly canonicalizePath?: (value: string) => string;
	readonly redact?: (text: string) => string;
	readonly hasActiveTool?: (name: string) => boolean;
	readonly catalogHasTool?: (name: string) => boolean;
	readonly onNativeStep?: (event: NativeDisplayEvent, mode: NativeStepsMode) => string | undefined;
	readonly onNativeEvent?: (event: NativeDisplayEvent) => void;
	readonly onNativeBackground?: (info: NativeBackgroundInfo) => void;
	readonly onSubagentActivity?: (activity: DriverActivity) => void;
	readonly promptAppend?: () => string | undefined;
	readonly gateUnavailable?: () => string | undefined;
	readonly log?: BridgeLogFn;
	readonly ownProvider?: string;
}

export interface PreemptCompactionOptions {
	readonly closeTimeoutMs?: number;
	readonly log?: BridgeLogFn;
}

interface BlockState {
	readonly partial: AssistantMessage;
	readonly model: Model<Api>;
	textIdx: number | null;
	thinkingIdx: number | null;
	started: boolean;
}

interface StreamAttachment {
	readonly stream: AssistantMessageEventStream;
	readonly blocks: BlockState;
	readonly onPark: (call: ParkedToolCall) => void;
	readonly onOutcome: (outcome: TurnOutcome) => void;
}

interface ActiveTurnSession {
	readonly handle: TurnHandle;
	readonly key: string;
	readonly ephemeral: boolean;
	readonly toolsDisabled: boolean;
	readonly isContinuationBase: boolean;
	readonly existing: StoredSessionBinding | undefined;
	readonly sysPlan: SysPromptPlan;
	readonly nativeSteps: NativeStepsMode;
	readonly backgroundWatch: boolean;
	readonly turnStartMs: number;
	nativeBackgroundLaunched: boolean;
	nativeBackgroundNotified: boolean;
	nextCount: number;
	nextBoundary: string | undefined;
	settleSummaryId: string | undefined;
	toolBatches: number;
	lastActivityKind: DriverActivity["kind"] | null;
	latestUsage: UsageCounters | undefined;
	readonly sanitizer: StreamSanitizer;
	readonly bufferedActivities: DriverActivity[];
	readonly queuedParks: ParkedToolCall[];
	attached: StreamAttachment | null;
	settled: boolean;
	settledOutcome?: TurnOutcome;
	unsubscribeParked?: () => void;
}

export function sanitizeSystemMessage(text: string): string {
	if (!text) return "";
	return text.replace(SYSTEM_MESSAGE_RE, "");
}

export class StreamSanitizer {
	#buffer = "";
	#suppressing = false;
	#suppressedAcc = "";
	#emittedAny = false;

	push(chunk: string): string {
		if (!chunk) return "";
		this.#buffer += chunk;
		let out = "";

		while (this.#buffer.length > 0) {
			if (!this.#suppressing) {
				const startIdx = this.#buffer.indexOf(START_SYSTEM_MESSAGE_MARKER);
				if (startIdx !== -1) {
					if (startIdx > 0) {
						const before = this.#buffer.slice(0, startIdx);
						if (this.#emittedAny || before.trim() !== "") {
							const trimmedBefore = before.replace(/\r?\n$/, "");
							if (trimmedBefore.length > 0) {
								out += trimmedBefore;
								this.#emittedAny = true;
							}
						}
					}
					this.#buffer = this.#buffer.slice(startIdx + START_SYSTEM_MESSAGE_MARKER.length);
					this.#suppressing = true;
					this.#suppressedAcc = START_SYSTEM_MESSAGE_MARKER;
					continue;
				}

				const maxOverlap = Math.min(this.#buffer.length, START_SYSTEM_MESSAGE_MARKER.length - 1);
				let overlapLen = 0;
				for (let len = maxOverlap; len > 0; len--) {
					if (START_SYSTEM_MESSAGE_MARKER.startsWith(this.#buffer.slice(-len))) {
						overlapLen = len;
						break;
					}
				}

				if (overlapLen > 0) {
					const safeLen = this.#buffer.length - overlapLen;
					if (safeLen > 0) {
						out += this.#buffer.slice(0, safeLen);
						this.#emittedAny = true;
						this.#buffer = this.#buffer.slice(safeLen);
					}
					break;
				}

				out += this.#buffer;
				this.#emittedAny = true;
				this.#buffer = "";
				break;
			}

			const endIdx = this.#buffer.indexOf(END_SYSTEM_MESSAGE_MARKER);
			if (endIdx !== -1) {
				let afterEnd = endIdx + END_SYSTEM_MESSAGE_MARKER.length;
				if (!this.#emittedAny) {
					while (afterEnd < this.#buffer.length && (this.#buffer[afterEnd] === "\r" || this.#buffer[afterEnd] === "\n")) {
						afterEnd += 1;
					}
				} else if (this.#buffer.startsWith("\r\n\r\n", afterEnd)) {
					afterEnd += 4;
				} else if (this.#buffer.startsWith("\n\n", afterEnd) || this.#buffer.startsWith("\r\n", afterEnd)) {
					afterEnd += 2;
				} else if (this.#buffer.startsWith("\n", afterEnd)) {
					afterEnd += 1;
				}
				this.#buffer = this.#buffer.slice(afterEnd);
				this.#suppressing = false;
				this.#suppressedAcc = "";
				continue;
			}

			const maxOverlap = Math.min(this.#buffer.length, END_SYSTEM_MESSAGE_MARKER.length - 1);
			let overlapLen = 0;
			for (let len = maxOverlap; len > 0; len--) {
				if (END_SYSTEM_MESSAGE_MARKER.startsWith(this.#buffer.slice(-len))) {
					overlapLen = len;
					break;
				}
			}

			if (overlapLen > 0) {
				this.#suppressedAcc += this.#buffer.slice(0, -overlapLen);
				this.#buffer = this.#buffer.slice(-overlapLen);
			} else {
				this.#suppressedAcc += this.#buffer;
				this.#buffer = "";
			}
			break;
		}

		return out;
	}

	flush(): string {
		if (this.#suppressing) {
			const unclosed = this.#suppressedAcc + this.#buffer;
			this.#buffer = "";
			this.#suppressedAcc = "";
			this.#suppressing = false;
			if (unclosed.length > 0) this.#emittedAny = true;
			return unclosed;
		}
		const remaining = this.#buffer;
		this.#buffer = "";
		if (remaining.length > 0) this.#emittedAny = true;
		return remaining;
	}
}

export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function applyUsageCounters(usage: Usage, counters: UsageCounters, toolBatches: number): void {
	const input = Number.isFinite(counters.input) && counters.input >= 0 ? counters.input : 0;
	const output = Number.isFinite(counters.output) && counters.output >= 0 ? counters.output : 0;
	const cacheRead = Number.isFinite(counters.cacheRead) && counters.cacheRead >= 0 ? counters.cacheRead : 0;
	const cacheWrite = Number.isFinite(counters.cacheWrite) && counters.cacheWrite >= 0 ? counters.cacheWrite : 0;
	const batches = Math.max(0, Math.floor(toolBatches));
	usage.input = input;
	usage.output = output;
	usage.cacheRead = cacheRead;
	usage.cacheWrite = cacheWrite;
	usage.totalTokens = input + output + cacheWrite + Math.ceil(cacheRead / (batches + 1));
}

export function clampOverflowUsage(usage: Usage, contextWindow: number | null | undefined): void {
	if (contextWindow === undefined || contextWindow === null || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
	if (!Number.isFinite(usage.totalTokens) || usage.totalTokens <= 0) return;
	if (usage.totalTokens > contextWindow) return;
	if (!Number.isFinite(usage.input) || !Number.isFinite(usage.cacheRead)) return;
	if (usage.input < 0 || usage.cacheRead < 0) return;
	const rawInput = usage.input + usage.cacheRead;
	if (rawInput <= contextWindow) return;

	const target =
		Number.isFinite(usage.output) && usage.output >= 0 && usage.output < usage.totalTokens
			? usage.totalTokens - usage.output
			: usage.totalTokens;
	const scaledInput = Math.min(target, Math.max(0, Math.round((usage.input / rawInput) * target)));
	usage.input = scaledInput;
	usage.cacheRead = target - scaledInput;
}

export function applyModelCost(model: Model<Api>, usage: Usage): void {
	const input = (model.cost.input / 1_000_000) * usage.input;
	const output = (model.cost.output / 1_000_000) * usage.output;
	const cacheRead = (model.cost.cacheRead / 1_000_000) * usage.cacheRead;
	const cacheWrite = (model.cost.cacheWrite / 1_000_000) * usage.cacheWrite;
	usage.cost = { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

export function stampContextTokens(usage: Usage): void {
	if (!Number.isFinite(usage.totalTokens) || usage.totalTokens <= 0) return;
	usage.contextTokens = usage.totalTokens;
}

export function formatNativeStepTrace(event: NativeDisplayEvent): string {
	const detail = event.path ?? event.command ?? event.query;
	const serverPrefix = event.mcpServer ? `${event.mcpServer}/` : "";
	const head = detail
		? `- [native] \`${serverPrefix}${event.name}\` ${detail} (${event.status})`
		: `- [native] \`${serverPrefix}${event.name}\` (${event.status})`;
	if (event.diff && event.diff.trim().length > 0) {
		return `${head}\n\`\`\`diff\n${event.diff.trimEnd()}\n\`\`\``;
	}
	return head;
}

export function collectToolResults(messages: readonly Message[], pendingIds: readonly string[]): CollectedToolResult[] {
	if (pendingIds.length === 0) return [];
	const pending = new Set(pendingIds);
	const out: CollectedToolResult[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		if (!pending.has(message.toolCallId)) continue;
		out.push({
			toolCallId: message.toolCallId,
			text: blocksToText(message.content).trim(),
			isError: message.isError === true,
			images: extractImagesFromContent(message.content),
		});
	}
	return out;
}

export function buildLateResultPrompt(late: readonly LateToolResult[], userPrompt?: string): string {
	const blocks = late.map((item) =>
		[
			`OMP tool "${item.name}": ${item.reason}.`,
			item.isError ? "The tool reported an error:" : "Result:",
			item.text.trim() || "(no output)",
		].join("\n"),
	);
	const header = "Late tool delivery: treat the following as the results of your earlier tool calls.";
	const body = [header, ...blocks].join("\n\n");
	return userPrompt ? `${body}\n\n${userPrompt}` : body;
}

export function turnBlockedOnPi(roundTrips: Pick<RoundTripBridge, "pendingIds" | "isEscalated"> | undefined): boolean {
	if (!roundTrips) return false;
	return roundTrips.pendingIds.some((id) => !(roundTrips.isEscalated?.(id) ?? false));
}

export async function preemptParkedTurnForCompaction(
	driver: TurnDriver,
	roundTrips: Pick<RoundTripBridge, "pendingIds" | "isEscalated">,
	opts: PreemptCompactionOptions = {},
): Promise<boolean> {
	if (!driver.activeHandle || !turnBlockedOnPi(roundTrips)) return false;
	const closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_PREEMPT_CLOSE_TIMEOUT_MS;
	const closed = driver.close("recycle", COMPACTION_PREEMPT_CAUSE).then(
		() => "closed" as const,
		(err: unknown) => {
			opts.log?.("compaction-preempt-close-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
			return "closed" as const;
		},
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), closeTimeoutMs);
	});
	const result = await Promise.race([closed, timedOut]);
	if (timer !== undefined) clearTimeout(timer);
	if (result === "timeout") {
		opts.log?.("compaction-preempt-close-timeout", { closeTimeoutMs }, "warn");
	}
	opts.log?.("compaction-preempt", { cause: COMPACTION_PREEMPT_CAUSE }, "info");
	return true;
}

function newAssistantMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function ensureStarted(stream: AssistantMessageEventStream, state: BlockState): void {
	if (state.started) return;
	state.started = true;
	stream.push({ type: "start", partial: state.partial });
}

function closeText(stream: AssistantMessageEventStream, state: BlockState): void {
	if (state.textIdx === null) return;
	const idx = state.textIdx;
	state.textIdx = null;
	const block = state.partial.content[idx];
	const text = block && block.type === "text" ? block.text : "";
	stream.push({ type: "text_end", contentIndex: idx, content: text, partial: state.partial });
}

function closeThinking(stream: AssistantMessageEventStream, state: BlockState): void {
	if (state.thinkingIdx === null) return;
	const idx = state.thinkingIdx;
	state.thinkingIdx = null;
	const block = state.partial.content[idx];
	const thinking = block && block.type === "thinking" ? block.thinking : "";
	stream.push({ type: "thinking_end", contentIndex: idx, content: thinking, partial: state.partial });
}

function ensureTextOpen(stream: AssistantMessageEventStream, state: BlockState): void {
	if (state.textIdx !== null) return;
	closeThinking(stream, state);
	ensureStarted(stream, state);
	state.partial.content.push({ type: "text", text: "" });
	state.textIdx = state.partial.content.length - 1;
	stream.push({ type: "text_start", contentIndex: state.textIdx, partial: state.partial });
}

function ensureThinkingOpen(stream: AssistantMessageEventStream, state: BlockState): void {
	if (state.thinkingIdx !== null) return;
	closeText(stream, state);
	ensureStarted(stream, state);
	state.partial.content.push({ type: "thinking", thinking: "" });
	state.thinkingIdx = state.partial.content.length - 1;
	stream.push({ type: "thinking_start", contentIndex: state.thinkingIdx, partial: state.partial });
}

function appendText(stream: AssistantMessageEventStream, state: BlockState, delta: string): void {
	if (!delta) return;
	ensureTextOpen(stream, state);
	const idx = state.textIdx!;
	const block = state.partial.content[idx];
	if (block && block.type === "text") {
		block.text += delta;
	}
	stream.push({ type: "text_delta", contentIndex: idx, delta, partial: state.partial });
}

function appendThinking(stream: AssistantMessageEventStream, state: BlockState, delta: string): void {
	if (!delta) return;
	ensureThinkingOpen(stream, state);
	const idx = state.thinkingIdx!;
	const block = state.partial.content[idx];
	if (block && block.type === "thinking") {
		block.thinking += delta;
	}
	stream.push({ type: "thinking_delta", contentIndex: idx, delta, partial: state.partial });
}

function emitToolCallBlock(stream: AssistantMessageEventStream, state: BlockState, call: ParkedToolCall): void {
	closeText(stream, state);
	closeThinking(stream, state);
	ensureStarted(stream, state);
	const argsCopy: Record<string, unknown> = { ...call.arguments };
	const toolCall: ToolCall = {
		type: "toolCall",
		id: call.callId,
		name: call.name,
		arguments: argsCopy,
	};
	state.partial.content.push(toolCall);
	const contentIndex = state.partial.content.length - 1;
	stream.push({ type: "toolcall_start", contentIndex, partial: state.partial });
	const serialized = JSON.stringify(argsCopy);
	stream.push({ type: "toolcall_delta", contentIndex, delta: serialized, partial: state.partial });
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: state.partial });
}

function finalizeUsage(state: BlockState, counters: UsageCounters | undefined, toolBatches: number): void {
	if (counters) {
		applyUsageCounters(state.partial.usage, counters, toolBatches);
	}
	clampOverflowUsage(state.partial.usage, state.model.contextWindow);
	applyModelCost(state.model, state.partial.usage);
	stampContextTokens(state.partial.usage);
}

function finalizeStream(
	stream: AssistantMessageEventStream,
	state: BlockState,
	reason: "stop" | "toolUse" | "error" | "aborted",
	message?: string,
): void {
	closeText(stream, state);
	closeThinking(stream, state);
	ensureStarted(stream, state);
	if (reason === "stop" || reason === "toolUse") {
		state.partial.stopReason = reason;
		stream.push({ type: "done", reason, message: state.partial });
	} else {
		state.partial.stopReason = reason;
		if (message) state.partial.errorMessage = message;
		stream.push({ type: "error", reason, error: state.partial });
	}
	stream.end();
}

function buildSysFields(
	sysPlan: SysPromptPlan,
	existing: StoredSessionBinding | undefined,
	delivered: boolean,
	targetConversationId: string | undefined,
): Pick<StoredSessionBinding, "sysPromptHash" | "sysPromptUpdates"> {
	const inherit = targetConversationId === undefined || targetConversationId === existing?.conversationId;
	const hash = delivered && sysPlan.claimHash !== undefined ? sysPlan.claimHash : inherit ? existing?.sysPromptHash : undefined;
	const updates = delivered && sysPlan.claimUpdates !== undefined ? sysPlan.claimUpdates : inherit ? existing?.sysPromptUpdates : undefined;
	return {
		...(hash !== undefined ? { sysPromptHash: hash } : {}),
		...(updates !== undefined ? { sysPromptUpdates: updates } : {}),
	};
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNativeBackgroundLaunch(activity: DriverActivity): boolean {
	if (activity.kind !== "tool_call" || activity.mcpServer) return false;
	if (activity.status === "failed") return false;
	const isCommandTool = activity.name === "run_command" || activity.name === "execute" || activity.name === "run_workflow";
	if (!isCommandTool) return false;
	const args = isPlainRecord(activity.rawInput) ? activity.rawInput : undefined;
	if (args && (args.IsDaemon === true || args.isDaemon === true)) return false;
	if (activity.output && /running as a background task/i.test(activity.output)) return true;
	if (
		(activity.name === "run_command" || activity.name === "execute") &&
		args &&
		(typeof args.WaitMsBeforeAsync === "number" || typeof args.waitMsBeforeAsync === "number")
	) {
		return true;
	}
	return false;
}

function dedupeImages(images: readonly PromptImageBlock[]): PromptImageBlock[] {
	const seen = new Set<string>();
	const out: PromptImageBlock[] = [];
	for (const image of images) {
		const key = `${image.mimeType}:${image.data}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ data: image.data, mimeType: image.mimeType });
	}
	return out;
}

export function createAntigravityStreamSimple(deps: AntigravityStreamDeps): BridgeStreamSimple {
	let activeTurn: ActiveTurnSession | null = null;
	const sysCapWarned = new Set<string>();
	const syncFallbackKeys = new Set<string>();

	const readSettings = (): BridgeSettings => (typeof deps.settings === "function" ? deps.settings() : deps.settings);
	const readEntries = (): readonly AgyModelEntry[] => (typeof deps.entries === "function" ? deps.entries() : deps.entries);

	const deliverActivity = (session: ActiveTurnSession, activity: DriverActivity, replaying = false): void => {
		if (!replaying) {
			deps.onSubagentActivity?.(activity);
			if (isNativeBackgroundLaunch(activity)) {
				session.nativeBackgroundLaunched = true;
			}
			if (activity.kind === "usage") {
				session.latestUsage = activity.usage;
			}
			if (activity.kind === "tool_call" && session.lastActivityKind !== "tool_call") {
				session.toolBatches += 1;
			}
			session.lastActivityKind = activity.kind;
		}

		const attachment = session.attached;
		if (!attachment) {
			session.bufferedActivities.push(activity);
			return;
		}

		switch (activity.kind) {
			case "text": {
				const clean = session.sanitizer.push(activity.delta);
				if (clean) appendText(attachment.stream, attachment.blocks, clean);
				break;
			}
			case "thinking": {
				appendThinking(attachment.stream, attachment.blocks, activity.delta);
				break;
			}
			case "usage": {
				applyUsageCounters(attachment.blocks.partial.usage, activity.usage, session.toolBatches);
				stampContextTokens(attachment.blocks.partial.usage);
				break;
			}
			case "tool_call": {
				const canonicalPath = activity.path !== undefined && deps.canonicalizePath ? deps.canonicalizePath(activity.path) : activity.path;
				const event: NativeDisplayEvent = {
					callId: activity.callId,
					name: activity.name,
					status: activity.status,
					...(activity.mcpServer !== undefined ? { mcpServer: activity.mcpServer } : {}),
					...(canonicalPath !== undefined ? { path: canonicalPath } : {}),
					...(activity.command !== undefined ? { command: activity.command } : {}),
					...(activity.query !== undefined ? { query: activity.query } : {}),
					...(activity.output !== undefined ? { output: activity.output } : {}),
					...(activity.diff !== undefined ? { diff: activity.diff } : {}),
					...(activity.callIdArgument !== undefined ? { callIdArgument: activity.callIdArgument } : {}),
				};
				if (deps.onNativeStep) {
					const inlineTrace = deps.onNativeStep(event, session.nativeSteps);
					if (typeof inlineTrace === "string" && inlineTrace.length > 0) {
						const prefix = attachment.blocks.thinkingIdx !== null ? "\n" : "";
						appendThinking(attachment.stream, attachment.blocks, `${prefix}${inlineTrace}\n`);
					}
				} else if (session.nativeSteps === "inline") {
					const trace = formatNativeStepTrace(event);
					const prefix = attachment.blocks.thinkingIdx !== null ? "\n" : "";
					appendThinking(attachment.stream, attachment.blocks, `${prefix}${trace}\n`);
				} else {
					deps.onNativeEvent?.(event);
				}
				break;
			}
		}
	};

	const persistOnPark = (session: ActiveTurnSession): void => {
		if (session.ephemeral) return;
		const rotationGuard = session.isContinuationBase && deps.store.hasPendingCompactionHandoff(session.key);
		if (rotationGuard) return;
		const parkedConv = session.handle.conversationId() ?? deps.driver.snapshot().conversationId;
		if (!parkedConv) return;
		if (!session.existing) {
			deps.store.set(session.key, {
				conversationId: parkedConv,
				updatedAt: Date.now(),
				watermark: session.nextCount,
				...(session.nextBoundary !== undefined ? { digestBoundary: session.nextBoundary } : {}),
				...(session.settleSummaryId !== undefined ? { compactionFingerprint: session.settleSummaryId } : {}),
				...buildSysFields(session.sysPlan, undefined, true, parkedConv),
			});
			deps.store.consumePendingCompactionHandoff(session.key);
		} else if (session.sysPlan.ship === "update" && parkedConv === session.existing.conversationId) {
			deps.store.set(session.key, {
				...session.existing,
				conversationId: parkedConv,
				updatedAt: Date.now(),
				...buildSysFields(session.sysPlan, session.existing, true, parkedConv),
			});
		}
	};

	const persistOnSettle = (session: ActiveTurnSession, outcome: TurnOutcome): void => {
		if (session.ephemeral) return;
		const convId = outcome.conversationId ?? session.handle.conversationId();
		if (!convId) return;
		if (session.existing?.conversationId && convId !== session.existing.conversationId) {
			deps.store.delete(session.key);
			return;
		}
		if (outcome.status !== "OK" || outcome.aborted) return;
		const rotationGuard = session.isContinuationBase && deps.store.hasPendingCompactionHandoff(session.key);
		if (rotationGuard) {
			deps.log?.("rotation-binding-deferred", { conversation: convId, key: session.key }, "info");
			return;
		}
		deps.store.set(session.key, {
			conversationId: convId,
			updatedAt: Date.now(),
			watermark: session.nextCount,
			...(session.nextBoundary !== undefined ? { digestBoundary: session.nextBoundary } : {}),
			...(session.settleSummaryId !== undefined ? { compactionFingerprint: session.settleSummaryId } : {}),
			...buildSysFields(session.sysPlan, session.existing, true, convId),
		});
		deps.store.consumePendingCompactionHandoff(session.key);
	};

	const attachAndDrain = async (
		session: ActiveTurnSession,
		stream: AssistantMessageEventStream,
		blocks: BlockState,
		signal: AbortSignal | undefined,
	): Promise<void> => {
		if (signal?.aborted) {
			session.handle.abort("Operation aborted");
			finalizeUsage(blocks, session.latestUsage, session.toolBatches);
			finalizeStream(stream, blocks, "aborted", "Operation aborted");
			return;
		}

		ensureStarted(stream, blocks);

		if (session.settled && session.settledOutcome) {
			session.attached = {
				stream,
				blocks,
				onPark: () => {},
				onOutcome: () => {},
			};
			const buffered = session.bufferedActivities.splice(0, session.bufferedActivities.length);
			for (const item of buffered) {
				deliverActivity(session, item, true);
			}
			session.attached = null;
			const remaining = session.sanitizer.flush();
			if (remaining) appendText(stream, blocks, remaining);
			finalizeUsage(blocks, session.settledOutcome.usage ?? session.latestUsage, session.toolBatches);
			persistOnSettle(session, session.settledOutcome);
			if (session.settledOutcome.aborted || session.settledOutcome.status === "ABORTED") {
				finalizeStream(stream, blocks, "aborted", session.settledOutcome.error ?? "Operation aborted");
			} else if (session.settledOutcome.status === "ERROR") {
				finalizeStream(stream, blocks, "error", session.settledOutcome.error ?? "Antigravity turn failed");
			} else {
				if (blocks.textIdx === null && blocks.thinkingIdx === null) ensureTextOpen(stream, blocks);
				finalizeStream(stream, blocks, "stop");
			}
			return;
		}

		let resolveEvent!: (
			event:
				| { readonly kind: "park"; readonly call: ParkedToolCall }
				| { readonly kind: "outcome"; readonly outcome: TurnOutcome }
				| { readonly kind: "abort" },
		) => void;
		const eventPromise = new Promise<
			| { readonly kind: "park"; readonly call: ParkedToolCall }
			| { readonly kind: "outcome"; readonly outcome: TurnOutcome }
			| { readonly kind: "abort" }
		>((resolve) => {
			resolveEvent = resolve;
		});

		const onAbort = (): void => {
			session.handle.abort("Operation aborted");
			resolveEvent({ kind: "abort" });
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		session.attached = {
			stream,
			blocks,
			onPark: (call) => resolveEvent({ kind: "park", call }),
			onOutcome: (outcome) => resolveEvent({ kind: "outcome", outcome }),
		};

		const buffered = session.bufferedActivities.splice(0, session.bufferedActivities.length);
		for (const item of buffered) {
			deliverActivity(session, item, true);
		}

		const queuedPark = session.queuedParks.shift();
		if (queuedPark) {
			resolveEvent({ kind: "park", call: queuedPark });
		}

		const settled = await eventPromise;
		signal?.removeEventListener("abort", onAbort);
		session.attached = null;

		if (settled.kind === "abort") {
			finalizeUsage(blocks, session.latestUsage, session.toolBatches);
			finalizeStream(stream, blocks, "aborted", "Operation aborted");
			return;
		}

		if (settled.kind === "park") {
			const flushed = session.sanitizer.flush();
			if (flushed) appendText(stream, blocks, flushed);
			emitToolCallBlock(stream, blocks, settled.call);
			finalizeUsage(blocks, session.latestUsage, session.toolBatches);
			persistOnPark(session);
			finalizeStream(stream, blocks, "toolUse");
			return;
		}

		const flushed = session.sanitizer.flush();
		if (flushed) appendText(stream, blocks, flushed);
		finalizeUsage(blocks, settled.outcome.usage ?? session.latestUsage, session.toolBatches);
		persistOnSettle(session, settled.outcome);

		if (settled.outcome.aborted || settled.outcome.status === "ABORTED") {
			finalizeStream(stream, blocks, "aborted", settled.outcome.error ?? "Operation aborted");
			return;
		}
		if (settled.outcome.status === "ERROR") {
			finalizeStream(stream, blocks, "error", settled.outcome.error ?? "Antigravity turn failed");
			return;
		}
		if (blocks.textIdx === null && blocks.thinkingIdx === null) {
			ensureTextOpen(stream, blocks);
		}
		finalizeStream(stream, blocks, "stop");
	};

	const runStream = async (
		stream: AssistantMessageEventStream,
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions | undefined,
	): Promise<void> => {
		const partial = newAssistantMessage(model);
		const blocks: BlockState = { partial, model, textIdx: null, thinkingIdx: null, started: false };
		const settings = readSettings();

		if (options?.signal?.aborted) {
			finalizeStream(stream, blocks, "aborted", "Operation aborted");
			return;
		}

		const gateReason = deps.gateUnavailable?.();
		if (gateReason) {
			deps.log?.("turn-error", { reason: "approval-gate-unavailable", detail: gateReason }, "warn");
			finalizeStream(stream, blocks, "error", `Approval gate is required but unavailable (${gateReason}).`);
			return;
		}

		const cwd = options?.cwd ?? deps.resolveCwd?.() ?? process.cwd();
		const key = makeSessionKey({ sessionId: options?.sessionId, cwd, lean: settings.leanAgent });
		const ephemeral = isEphemeralCall(context, options);
		const existing = ephemeral ? undefined : deps.store.get(key);
		const compactionHandoff = !ephemeral && !existing?.conversationId && deps.store.hasPendingCompactionHandoff(key);
		const toolsDisabled = options?.toolChoice === "none";
		const messageCount = context.messages.length;
		const settleBoundary = boundaryFingerprint(context.messages[messageCount - 1]);

		const roundTrips = deps.roundTrips;
		const collectibleIds = ephemeral || (compactionHandoff && !deps.driver.activeHandle) ? [] : (roundTrips?.pendingIds ?? []);
		const matchedResults = collectToolResults(context.messages, collectibleIds);
		const isContinuation = matchedResults.length > 0;

		const escalatedNames: string[] = [];
		if (roundTrips && isContinuation) {
			for (const item of matchedResults) {
				if (roundTrips.isEscalated?.(item.toolCallId)) {
					escalatedNames.push(item.toolCallId);
				}
				roundTrips.resolve(item.toolCallId, item.text, item.isError, item.images);
			}
		}

		if (isContinuation && activeTurn && !activeTurn.settled && deps.driver.activeHandle === activeTurn.handle) {
			activeTurn.nextCount = messageCount;
			activeTurn.nextBoundary = settleBoundary;
			if (!turnBlockedOnPi(roundTrips)) {
				activeTurn.handle.resumeTimeouts();
			}
			await attachAndDrain(activeTurn, stream, blocks, options?.signal);
			return;
		}

		const late: LateToolResult[] = [];
		if (!ephemeral && !isContinuation && roundTrips) {
			for (const item of collectToolResults(context.messages, roundTrips.deadIds ?? [])) {
				const dead = roundTrips.consumeDead?.(item.toolCallId);
				if (dead) {
					late.push({
						name: dead.name,
						reason: dead.reason,
						text: item.text,
						isError: item.isError,
						...(item.images.length > 0 ? { images: item.images } : {}),
					});
				}
			}
		}
		if (!ephemeral && roundTrips?.claimAllUndelivered) {
			late.push(...roundTrips.claimAllUndelivered());
		}

		if (isContinuation && late.length === 0) {
			if (escalatedNames.length > 0) {
				appendText(stream, blocks, `[bridge] ${escalatedNames.join(", ")} settled; results are available via bridge_poll_result.`);
				finalizeStream(stream, blocks, "stop");
				return;
			}
			deps.log?.("turn-error", { reason: "tool-result-no-active-turn" }, "warn");
			finalizeStream(stream, blocks, "error", "Tool result arrived but no Antigravity turn is running.");
			return;
		}

		const rawWatermark = existing?.watermark ?? 0;
		const storedBoundary = existing?.digestBoundary;
		const boundaryTrusted =
			rawWatermark === 0 || storedBoundary === undefined || storedBoundary === boundaryFingerprint(context.messages[rawWatermark - 1]);
		const watermark = rawWatermark > 0 && boundaryTrusted ? rawWatermark : 0;

		const run = extractTrailingUserRun(context.messages, watermark, boundaryTrusted, deps.compactUserText);
		const retryDecision = resolveRetryResume({
			messages: context.messages,
			userPrompt: run.prompt,
			hasImages: run.images.length > 0,
			hasLateResults: late.length > 0,
			hasBoundConversation: Boolean(existing?.conversationId),
			isCompactionHandoff: compactionHandoff,
			isEphemeral: ephemeral,
		});

		const isRetryResume = retryDecision.kind === "retry-resume";
		const isCompactionResume = retryDecision.kind === "compaction-resume";
		const basePrompt = retryDecision.kind !== "none" ? retryDecision.prompt : (run.prompt ?? "");

		if (!basePrompt && run.images.length === 0 && late.length === 0) {
			deps.log?.("turn-error", { reason: "no-user-message" }, "error");
			finalizeStream(stream, blocks, "error", "No user message to send to Antigravity.");
			return;
		}

		const isLateBoundDelivery = late.length > 0 && Boolean(existing?.conversationId);
		const promptForPackage = isLateBoundDelivery
			? buildLateResultPrompt(late, basePrompt || undefined)
			: late.length > 0
				? `${basePrompt}${basePrompt ? "\n\n" : ""}${buildLateResultPrompt(late)}`
				: basePrompt;

		const systemPromptText = deps.normalizeSystemPrompt ? deps.normalizeSystemPrompt(context) : defaultContextSystemPrompt(context);
		const rawPromptAppend = deps.promptAppend?.();
		const userAppend = typeof rawPromptAppend === "string" && rawPromptAppend.trim().length > 0 ? rawPromptAppend.trim() : undefined;

		if (compactionHandoff || isCompactionResume) {
			syncFallbackKeys.delete(key);
		}

		const hasCodemode = deps.catalogHasTool?.("codemode") ?? deps.hasActiveTool?.("codemode") ?? false;
		const hasBash = deps.hasActiveTool?.("bash") ?? true;
		const requestImages: PromptImageBlock[] = [...run.images, ...late.flatMap((item) => item.images ?? [])];

		const pkg = planAcpPromptPackage({
			context,
			options,
			prompt: promptForPackage,
			runStart: run.runStart,
			watermark,
			bound: Boolean(existing?.conversationId),
			seenSummaryId: existing?.compactionFingerprint,
			storedSysHash: existing?.sysPromptHash,
			storedSysUpdates: existing?.sysPromptUpdates,
			systemPromptText,
			systemPromptEnabled: settings.systemPrompt,
			digestEnabled: settings.digest,
			handoff: settings.handoff,
			syncFallbackActive: syncFallbackKeys.has(key),
			requestImages,
			compactionHandoff,
			compactionResume: isCompactionResume,
			isRetryResume,
			isLateBoundDelivery,
			isEphemeral: ephemeral,
			toolsDisabled,
			ownProvider: deps.ownProvider ?? "antigravity",
			promptBuildOptions: {
				bridgeTools: settings.bridgeTools,
				hasCodemode,
				hasBash,
				lean: settings.leanAgent,
				...(userAppend !== undefined ? { userAppend } : {}),
			},
			compactUserText: deps.compactUserText,
			redact: deps.redact,
			onOverBudget: (bytes) => {
				deps.log?.("acp-message-over-budget", { bytes, budget: ACP_MESSAGE_BUDGET_BYTES }, "warn");
			},
			onSyncBudgetFallback: (info) => {
				syncFallbackKeys.add(key);
				deps.log?.(
					"sync-budget-fallback",
					{
						key,
						reason: info.reason,
						textBytes: info.textBytes,
						imageBytes: info.imageBytes,
						textBudget: ACP_MESSAGE_BUDGET_BYTES,
						imageBudget: SYNC_IMAGE_BUDGET_BYTES,
					},
					"warn",
				);
			},
		});

		if (pkg.sysPlan.capped && !sysCapWarned.has(key)) {
			sysCapWarned.add(key);
			deps.log?.("sysprompt-update-capped", { key, updates: existing?.sysPromptUpdates }, "warn");
		}

		let nextCount = messageCount;
		let nextBoundary = settleBoundary;
		if (pkg.digestDropped) {
			nextCount = existing?.watermark ?? 0;
			nextBoundary = existing?.digestBoundary;
		}
		let settleSummaryId = existing?.compactionFingerprint;
		if (pkg.digestShipped || pkg.syncShipped) {
			const compactionIdx = findLastCompactionIdx(context.messages);
			const summaryMessage = compactionIdx >= 0 ? context.messages[compactionIdx] : undefined;
			settleSummaryId = summaryMessage ? compactionFingerprint(summaryMessage) : undefined;
		}

		const resolved = resolveModelAndEffort(model.id, readEntries(), settings.defaultThinking, options?.reasoning);
		const images: PromptImageBlock[] = pkg.syncImages?.length ? dedupeImages([...pkg.syncImages, ...requestImages]) : requestImages;
		const turnStartMs = Date.now();

		let sessionRef: ActiveTurnSession | undefined;
		const earlyActivities: DriverActivity[] = [];
		let handle: TurnHandle;
		try {
			handle = await deps.driver.run({
				prompt: pkg.prompt,
				cwd,
				model: resolved.model,
				...(resolved.effort !== undefined ? { thinking: resolved.effort } : {}),
				...(existing?.conversationId && !ephemeral ? { conversationId: existing.conversationId } : {}),
				...(images.length > 0 ? { images } : {}),
				...(pkg.resources.length > 0 ? { resources: pkg.resources } : {}),
				signal: options?.signal,
				turnTimeoutMs: Math.max(1, settings.turnTimeoutMin) * MS_PER_MINUTE,
				inactivityTimeoutMs: Math.max(1, settings.inactivityTimeoutMin) * MS_PER_MINUTE,
				onActivity: (activity) => {
					if (sessionRef) {
						deliverActivity(sessionRef, activity);
					} else {
						earlyActivities.push(activity);
					}
				},
			});
		} catch (err) {
			for (const item of late) {
				if (item.callId) roundTrips?.unclaim?.(item.callId);
			}
			const msg = err instanceof Error ? err.message : String(err);
			if (options?.signal?.aborted) {
				finalizeStream(stream, blocks, "aborted", "Operation aborted");
				return;
			}
			deps.log?.("turn-error", { reason: "driver-start-failed", error: msg }, "error");
			finalizeStream(stream, blocks, "error", `Antigravity failed to start: ${msg}`);
			return;
		}

		const session: ActiveTurnSession = {
			handle,
			key,
			ephemeral,
			toolsDisabled,
			isContinuationBase: isContinuation,
			existing,
			sysPlan: pkg.sysPlan,
			nativeSteps: settings.nativeSteps,
			backgroundWatch: settings.backgroundWatch,
			turnStartMs,
			nativeBackgroundLaunched: false,
			nativeBackgroundNotified: false,
			nextCount,
			nextBoundary,
			settleSummaryId,
			toolBatches: 0,
			lastActivityKind: null,
			latestUsage: undefined,
			sanitizer: new StreamSanitizer(),
			bufferedActivities: [],
			queuedParks: [],
			attached: null,
			settled: false,
		};
		sessionRef = session;
		activeTurn = session;
		for (const early of earlyActivities) {
			deliverActivity(session, early);
		}

		if (roundTrips?.subscribeParked) {
			session.unsubscribeParked = roundTrips.subscribeParked((call) => {
				if (session.settled) return;
				if (session.toolsDisabled) {
					roundTrips.resolve(call.callId, TOOLS_DISABLED_RESULT, true);
					deps.log?.("bridge-call-refused", { tool: call.name, reason: "toolChoice none" }, "info");
					return;
				}
				session.handle.pauseTimeouts();
				if (session.attached) {
					session.attached.onPark(call);
				} else {
					session.queuedParks.push(call);
				}
			});
		}

		void handle.outcome.then(
			(outcome) => {
				session.settled = true;
				session.settledOutcome = outcome;
				session.unsubscribeParked?.();
				session.unsubscribeParked = undefined;
				if (activeTurn === session) activeTurn = null;
				if (
					session.backgroundWatch &&
					session.nativeBackgroundLaunched &&
					!session.nativeBackgroundNotified &&
					outcome.status === "OK" &&
					!outcome.aborted
				) {
					const conversationId = outcome.conversationId ?? session.handle.conversationId();
					if (conversationId) {
						session.nativeBackgroundNotified = true;
						deps.onNativeBackground?.({ conversationId, turnStartMs: session.turnStartMs });
					}
				}
				if (session.attached) {
					session.attached.onOutcome(outcome);
				}
			},
			(err: unknown) => {
				const outcome: TurnOutcome = {
					status: "ERROR",
					error: err instanceof Error ? err.message : String(err),
				};
				session.settled = true;
				session.settledOutcome = outcome;
				session.unsubscribeParked?.();
				session.unsubscribeParked = undefined;
				if (activeTurn === session) activeTurn = null;
				if (session.attached) {
					session.attached.onOutcome(outcome);
				}
			},
		);

		await attachAndDrain(session, stream, blocks, options?.signal);
	};

	return function streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		void runStream(stream, model, context, options).catch((err: unknown) => {
			const partial = newAssistantMessage(model);
			const blocks: BlockState = { partial, model, textIdx: null, thinkingIdx: null, started: false };
			const message = err instanceof Error ? err.message : String(err);
			deps.log?.("turn-error", { reason: "unhandled-stream-error", error: message }, "error");
			finalizeStream(stream, blocks, "error", message);
		});
		return stream;
	};
}
