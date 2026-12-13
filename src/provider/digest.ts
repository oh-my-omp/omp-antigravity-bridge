import { createHash } from "node:crypto";
import type { Context, Message, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { BridgeToolsMode, HandoffMode, PromptImageBlock, PromptResourceBlock } from "../contracts.ts";
import { buildSyncHistoryResource, buildSyncTranscript, packPromptFrame } from "./history-sync.ts";

export const ACP_MESSAGE_BUDGET_BYTES = 96_000;
export const ACP_DIGEST_DEFAULT_MAX_CHARS = 24_000;
export const ACP_DIGEST_UNCAPPED = Number.POSITIVE_INFINITY;
export const SYS_PROMPT_UPDATE_CAP = 8;

const COMPACTION_MARKER = "compacted into the following summary";
const OMP_COMPACTION_PREFIXES: readonly string[] = ["Prior model work/tool state available.", "Context replaced. The <handoff>"];
const OMP_BRANCH_SUMMARY_PREFIX = "Branch-return summary:";
const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch";
const BASH_RUN_PREFIX = "Ran `";

const TOOL_RESULT_HEAD = 800;
const TOOL_RESULT_TAIL = 300;
const TOOL_CALL_ARGS_CAP = 200;

export const RESUME_PROMPT =
	"[The previous attempt of this turn failed and was discarded. Check your conversation history for the last step you completed, then continue the task from there. Do not repeat completed actions.]";

export const COMPACTION_RESUME_PROMPT =
	"[The conversation was compacted into a summary and moved to a fresh Antigravity session. Continue the task from the compaction summary and any recent context above without repeating completed actions.]";

export const TOOLS_DISABLED_NOTE =
	"[Tool calls are disabled for this request. Do not call any tool; answer in text only, from the context you already have.]";

export const TOOLS_DISABLED_RESULT =
	"Refused: tool calls are disabled for this request. Do not call any tool; answer in text only, from the context you already have.";

export const DIGEST_PREAMBLE =
	"[The following is context from the broader OMP session that this Antigravity turn was not directly spawned for: compaction summaries and turns handled by other providers or OMP's own tools. Your own prior turns are already in your conversation history. Use this for continuity only.]";

export const SYSTEM_PROMPT_PREAMBLE =
	"[The following is the system prompt of the OMP session that spawned this conversation: operating instructions plus project context. Apply it for this whole conversation.]";

export const SYSTEM_PROMPT_UPDATE_PREAMBLE =
	"[The OMP session's system prompt has changed. The block below supersedes every earlier OMP system prompt block in this conversation: replace all previously stated OMP operating instructions and project context with the block below and apply it from now on.]";

export const SYSTEM_PROMPT_END = "[END SYSTEM PROMPT]";

export const TOOL_PRIORITY_NOTE =
	"[Tool priority: this conversation runs inside OMP, not as a standalone agy session; the user only sees what surfaces in OMP. When a bridged OMP tool covers the same purpose as a native tool, prefer the bridged tool. Extension tools not declared directly are listed in bridge_tool_info and invoked through bridge_call_tool. When a bridge call answers STILL RUNNING, poll bridge_poll_result until it settles or instructs you to end your turn.]";

export const ACP_TOOL_NOTE =
	"[ACP note: bridged OMP file and shell tools are declared directly in your tool list. For long-running commands, prefer the bridged bash tool over native shell commands so polling keeps the turn alive.]";

export const CODEMODE_NOTE =
	'[Codemode configuration: call bridged OMP tools inside codemode scripts via tools.<name>(args) with {"code": "<JavaScript>"}. Keep script return values compact (under ~8 KB).]';

export const CODEMODE_MIXED_NOTE =
	'[Codemode is also available for batched multi-step operations via bridge_call_tool with name "codemode" and {"code": "<JavaScript>"}. Keep script return values compact (under ~8 KB).]';

export interface TrailingUserRun {
	readonly prompt: string | null;
	readonly images: readonly PromptImageBlock[];
	readonly runStart: number;
	readonly texts: readonly string[];
}

export interface RetryResumeInput {
	readonly messages: readonly Message[];
	readonly userPrompt: string | null;
	readonly hasImages: boolean;
	readonly hasLateResults: boolean;
	readonly hasBoundConversation: boolean;
	readonly isCompactionHandoff: boolean;
	readonly isEphemeral: boolean;
}

export type RetryResumeDecision =
	| { readonly kind: "none" }
	| { readonly kind: "retry-resume"; readonly prompt: string }
	| { readonly kind: "compaction-resume"; readonly prompt: string };

export interface DigestOptions {
	readonly ownProvider?: string;
	readonly maxChars?: number;
	readonly bound?: boolean;
	readonly seenSummaryId?: string;
	readonly includeLast?: boolean;
	readonly end?: number;
	readonly compactUserText?: (text: string) => string;
	readonly redact?: (text: string) => string;
}

export interface DigestResult {
	readonly text: string;
	readonly windowStart: number;
	readonly windowEnd: number;
	readonly deliveredFrom: number;
	readonly summaryFingerprint?: string;
}

export interface AcpDigestFit {
	chars(promptBytes: number, cap: number): number | null;
	fits(digest: string, promptBytes: number): boolean;
	buildFitted(
		messages: readonly Message[],
		watermark: number,
		promptBytes: number,
		cap: number,
		opts?: Omit<DigestOptions, "maxChars">,
	): DigestResult | undefined;
	block(digest: string): string;
}

export interface SysPromptPlanInput {
	readonly enabled: boolean;
	readonly current: string | undefined;
	readonly bound: boolean;
	readonly storedHash: string | undefined;
	readonly storedUpdates: number | undefined;
	readonly plain: boolean;
}

export interface SysPromptPlan {
	readonly ship: "fresh" | "update" | null;
	readonly capped: boolean;
	readonly claimHash: string | undefined;
	readonly claimUpdates: number | undefined;
}

export interface PromptBuildOptions {
	readonly bridgeTools?: BridgeToolsMode;
	readonly hasCodemode?: boolean;
	readonly hasBash?: boolean;
	readonly lean?: boolean;
	readonly sendEmptySystemPrompt?: boolean;
	readonly sysPromptUpdate?: boolean;
	readonly userAppend?: string;
}

export interface SyncBudgetFallbackInfo {
	readonly reason: "text-budget" | "image-budget";
	readonly textBytes: number;
	readonly imageBytes: number;
}

export interface AcpPromptPackageInput {
	readonly context: Context;
	readonly options?: SimpleStreamOptions;
	readonly prompt: string;
	readonly runStart: number;
	readonly watermark: number;
	readonly bound: boolean;
	readonly seenSummaryId?: string;
	readonly storedSysHash?: string;
	readonly storedSysUpdates?: number;
	readonly systemPromptText?: string;
	readonly systemPromptEnabled: boolean;
	readonly digestEnabled: boolean;
	readonly handoff?: HandoffMode;
	readonly syncFallbackActive?: boolean;
	readonly requestImages?: readonly PromptImageBlock[];
	readonly compactionHandoff: boolean;
	readonly compactionResume: boolean;
	readonly isRetryResume: boolean;
	readonly isLateBoundDelivery: boolean;
	readonly isEphemeral: boolean;
	readonly toolsDisabled: boolean;
	readonly digestMaxChars?: number;
	readonly ownProvider?: string;
	readonly promptBuildOptions?: PromptBuildOptions;
	readonly compactUserText?: (text: string) => string;
	readonly redact?: (text: string) => string;
	readonly onOverBudget?: (bytes: number) => void;
	readonly onSyncBudgetFallback?: (info: SyncBudgetFallbackInfo) => void;
}

export interface AcpPromptPackage {
	readonly prompt: string;
	readonly resources: readonly PromptResourceBlock[];
	readonly sysPlan: SysPromptPlan;
	readonly digestResult?: DigestResult;
	readonly digestShipped: boolean;
	readonly digestDropped: boolean;
	readonly syncShipped?: boolean;
	readonly syncImages?: readonly PromptImageBlock[];
	readonly syncFallbackTriggered?: boolean;
	readonly overBudgetBytes?: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isUserLikeRole(role: string): boolean {
	return role === "user" || role === "developer";
}

export function blocksToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isObjectRecord(block) && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function extractImagesFromContent(content: unknown): PromptImageBlock[] {
	if (!Array.isArray(content)) return [];
	const images: PromptImageBlock[] = [];
	for (const block of content) {
		if (
			isObjectRecord(block) &&
			block.type === "image" &&
			typeof block.data === "string" &&
			block.data.length > 0 &&
			typeof block.mimeType === "string" &&
			block.mimeType.length > 0
		) {
			images.push({ data: block.data, mimeType: block.mimeType });
		}
	}
	return images;
}

export function isCompactionSummaryText(text: string): boolean {
	const head = text.trimStart();
	if (OMP_COMPACTION_PREFIXES.some((prefix) => head.startsWith(prefix))) return true;
	return text.includes(COMPACTION_MARKER);
}

export function isSummaryBacklogText(text: string): boolean {
	if (isCompactionSummaryText(text)) return true;
	const head = text.trimStart();
	return head.startsWith(OMP_BRANCH_SUMMARY_PREFIX) || head.startsWith(BRANCH_SUMMARY_PREFIX) || head.startsWith(BASH_RUN_PREFIX);
}

export function stripSummaryWrapping(text: string): string {
	if (isCompactionSummaryText(text)) {
		const standaloneOpen = text.indexOf("\n<handoff>\n");
		const inlineOpen = standaloneOpen >= 0 ? -1 : text.indexOf("<handoff>\n");
		const openTag = standaloneOpen >= 0 ? "\n<handoff>\n" : "<handoff>\n";
		const handoffOpen = standaloneOpen >= 0 ? standaloneOpen : inlineOpen;
		const handoffClose = text.lastIndexOf("</handoff>");
		if (handoffOpen >= 0 && handoffClose > handoffOpen) {
			return text.slice(handoffOpen + openTag.length, handoffClose).trim();
		}
	}
	const open = text.indexOf("<summary>");
	const close = text.lastIndexOf("</summary>");
	if (open >= 0 && close > open) {
		return text.slice(open + "<summary>".length, close).trim();
	}
	return text.trim();
}

export function boundaryFingerprint(message: Message | undefined): string | undefined {
	return message ? `${message.role}:${message.timestamp}` : undefined;
}

export function findLastCompactionIdx(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message || !isUserLikeRole(message.role)) continue;
		if (isCompactionSummaryText(blocksToText(message.content))) return i;
	}
	return -1;
}

export function compactionFingerprint(message: Message): string {
	const text = stripSummaryWrapping(blocksToText(message.content));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function singleMessageParts(
	message: Message | undefined,
	compactUserText?: (text: string) => string,
): { readonly text: string | null; readonly images: PromptImageBlock[] } {
	if (!message || !isUserLikeRole(message.role)) return { text: null, images: [] };
	const compact = compactUserText ?? ((value: string) => value);
	if (typeof message.content === "string") {
		return { text: compact(message.content).trim() || null, images: [] };
	}
	const texts: string[] = [];
	const images: PromptImageBlock[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			const cleaned = compact(block.text);
			if (cleaned.trim()) texts.push(cleaned);
		} else if (block.type === "image") {
			images.push({ data: block.data, mimeType: block.mimeType });
		}
	}
	return { text: texts.join("\n").trim() || null, images };
}

export function extractTrailingUserRun(
	messages: readonly Message[],
	watermark: number,
	boundaryTrusted: boolean,
	compactUserText?: (text: string) => string,
): TrailingUserRun {
	const last = messages.length - 1;
	const lastMessage = last >= 0 ? messages[last] : undefined;
	if (!lastMessage || !isUserLikeRole(lastMessage.role)) {
		return { prompt: null, images: [], runStart: messages.length, texts: [] };
	}
	if (!boundaryTrusted) {
		const single = singleMessageParts(lastMessage, compactUserText);
		return {
			prompt: single.text,
			images: single.images,
			runStart: last,
			texts: single.text ? [single.text] : [],
		};
	}

	let start = last;
	while (start > 0) {
		const prev = messages[start - 1];
		if (!prev || !isUserLikeRole(prev.role)) break;
		start -= 1;
	}
	for (let i = start; i < messages.length; i++) {
		const current = messages[i];
		if (current && isSummaryBacklogText(blocksToText(current.content))) {
			start = i + 1;
		}
	}
	if (watermark > start) start = watermark;
	if (start > last) {
		const single = singleMessageParts(lastMessage, compactUserText);
		return {
			prompt: single.text,
			images: single.images,
			runStart: last,
			texts: single.text ? [single.text] : [],
		};
	}

	const compact = compactUserText ?? ((value: string) => value);
	const texts: string[] = [];
	const images: PromptImageBlock[] = [];
	for (let i = start; i <= last; i++) {
		const current = messages[i];
		if (!current) continue;
		if (typeof current.content === "string") {
			const cleaned = compact(current.content);
			if (cleaned.trim()) texts.push(cleaned);
			continue;
		}
		if (!Array.isArray(current.content)) continue;
		for (const block of current.content) {
			if (block.type === "text") {
				const cleaned = compact(block.text);
				if (cleaned.trim()) texts.push(cleaned);
			} else if (block.type === "image") {
				images.push({ data: block.data, mimeType: block.mimeType });
			}
		}
	}
	const prompt = texts.join("\n\n").trim() || null;
	return { prompt, images, runStart: start, texts };
}

export function resolveRetryResume(input: RetryResumeInput): RetryResumeDecision {
	if (input.userPrompt || input.hasImages || input.hasLateResults) {
		return { kind: "none" };
	}
	const lastMessage = input.messages[input.messages.length - 1];
	const lastRole = lastMessage?.role;
	if (lastRole !== "toolResult" && lastRole !== "assistant") {
		return { kind: "none" };
	}
	if (input.hasBoundConversation) {
		return { kind: "retry-resume", prompt: RESUME_PROMPT };
	}
	if (!input.isEphemeral && (input.isCompactionHandoff || findLastCompactionIdx(input.messages) >= 0)) {
		return { kind: "compaction-resume", prompt: COMPACTION_RESUME_PROMPT };
	}
	return { kind: "none" };
}

function capToolResultBody(text: string): string {
	if (!text) return "(no text output)";
	const overflow = text.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
	if (overflow <= 0) return text;
	return `${text.slice(0, TOOL_RESULT_HEAD)}\n[${overflow} chars elided]\n${text.slice(-TOOL_RESULT_TAIL)}`;
}

function renderToolCalls(content: unknown, redact?: (text: string) => string): string {
	if (!Array.isArray(content)) return "";
	const lines: string[] = [];
	for (const block of content) {
		if (!isObjectRecord(block) || block.type !== "toolCall") continue;
		const name = typeof block.name === "string" ? block.name : "?";
		let argsText: string;
		try {
			argsText = JSON.stringify(block.arguments ?? {});
		} catch {
			argsText = "(unserializable args)";
		}
		if (argsText.length > TOOL_CALL_ARGS_CAP) {
			argsText = `${argsText.slice(0, TOOL_CALL_ARGS_CAP)}…`;
		}
		const safeArgs = redact ? redact(argsText) : argsText;
		lines.push(`[tool call: ${name}(${safeArgs})]`);
	}
	return lines.join("\n");
}

export function buildContextDigestResult(messages: readonly Message[], watermark: number, opts: DigestOptions = {}): DigestResult {
	const ownProvider = opts.ownProvider ?? "antigravity";
	const maxChars = opts.maxChars ?? ACP_DIGEST_DEFAULT_MAX_CHARS;
	if (messages.length === 0) {
		return { text: "", windowStart: 0, windowEnd: 0, deliveredFrom: 0 };
	}

	const compactionIdx = findLastCompactionIdx(messages);
	let summaryPart: string | undefined;
	let summaryFingerprint: string | undefined;
	if (compactionIdx >= 0) {
		const summaryMessage = messages[compactionIdx];
		if (summaryMessage) {
			const fp = compactionFingerprint(summaryMessage);
			if (fp !== opts.seenSummaryId) {
				summaryFingerprint = fp;
				summaryPart = `[OMP compaction summary]\n${stripSummaryWrapping(blocksToText(summaryMessage.content))}`;
			}
		}
	}

	let start = Math.max(0, Math.floor(watermark));
	if (compactionIdx >= 0) {
		if (start < compactionIdx + 1 || watermark > messages.length) {
			start = compactionIdx + 1;
		}
	} else if (watermark > messages.length) {
		start = 0;
	}

	const end =
		opts.end !== undefined
			? Math.max(0, Math.min(messages.length, opts.end))
			: opts.includeLast
				? messages.length
				: Math.max(0, messages.length - 1);

	const compactUser = opts.compactUserText ?? ((value: string) => value);
	const deltaParts: string[] = [];
	const partIndices: number[] = [];

	for (let i = start; i < end; i++) {
		const message = messages[i];
		if (!message) continue;
		if (message.role === "assistant") {
			if (opts.bound !== false && message.provider === ownProvider) continue;
			const body = [blocksToText(message.content).trim(), renderToolCalls(message.content, opts.redact)]
				.filter((part) => part.length > 0)
				.join("\n");
			if (!body) continue;
			deltaParts.push(`[assistant turn from ${message.provider}]\n${body}`);
			partIndices.push(i);
		} else if (isUserLikeRole(message.role)) {
			const rawText = blocksToText(message.content);
			if (isCompactionSummaryText(rawText)) continue;
			const cleaned = compactUser(rawText).trim();
			if (!cleaned) continue;
			const header =
				cleaned.startsWith(OMP_BRANCH_SUMMARY_PREFIX) || cleaned.startsWith(BRANCH_SUMMARY_PREFIX)
					? "[OMP branch summary]"
					: "[earlier user message]";
			deltaParts.push(`${header}\n${cleaned}`);
			partIndices.push(i);
		} else if (message.role === "toolResult") {
			const text = blocksToText(message.content).trim();
			const capped = capToolResultBody(opts.redact ? opts.redact(text) : text);
			deltaParts.push(`[tool result: ${message.toolName}${message.isError ? " (error)" : ""}]\n${capped}`);
			partIndices.push(i);
		}
	}

	const sep = "\n\n";
	const marker = "[truncated]";
	const finiteCap = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 0;

	if (summaryPart && finiteCap > 0 && summaryPart.length > finiteCap) {
		const room = Math.max(0, finiteCap - marker.length - 1);
		summaryPart = `${summaryPart.slice(0, room)}\n${marker}`;
	}

	let delta = deltaParts.join(sep);
	let oldestKept = partIndices[0] ?? end;

	if (finiteCap > 0) {
		const summaryCost = summaryPart ? summaryPart.length + sep.length : 0;
		const budget = Math.max(0, finiteCap - summaryCost);
		if (delta.length > budget) {
			const kept: string[] = [];
			let used = 0;
			oldestKept = end;
			for (let i = deltaParts.length - 1; i >= 0; i--) {
				const part = deltaParts[i];
				const idx = partIndices[i];
				if (part === undefined || idx === undefined) continue;
				const cost = part.length + (kept.length > 0 ? sep.length : 0);
				if (used + cost > budget) break;
				kept.unshift(part);
				oldestKept = idx;
				used += cost;
			}
			if (kept.length > 0) {
				delta = `${marker}\n${kept.join(sep)}`;
			} else {
				const newest = deltaParts[deltaParts.length - 1] ?? "";
				const room = Math.max(0, budget - marker.length - 1);
				delta = room > 0 && newest.length > 0 ? `${marker}\n${newest.slice(-room)}` : "";
			}
		}
	}

	const text = [summaryPart, delta].filter((part): part is string => Boolean(part && part.length > 0)).join(sep);
	return {
		text,
		windowStart: start,
		windowEnd: end,
		deliveredFrom: text ? oldestKept : end,
		...(summaryFingerprint !== undefined ? { summaryFingerprint } : {}),
	};
}

export function buildContextDigest(messages: readonly Message[], watermark: number, opts: DigestOptions = {}): string {
	return buildContextDigestResult(messages, watermark, opts).text;
}

export function acpMessageBytes(prompt: string, contextText = ""): number {
	return Buffer.byteLength(prompt, "utf8") + Buffer.byteLength(contextText, "utf8");
}

export function createAcpDigestFit(preamble: string = DIGEST_PREAMBLE, separator = "\n\n"): AcpDigestFit {
	const framingBytes = Buffer.byteLength(preamble + separator, "utf8");
	const remainingRoom = (promptBytes: number): number => ACP_MESSAGE_BUDGET_BYTES - promptBytes - framingBytes;

	return {
		chars(promptBytes: number, cap: number): number | null {
			const room = remainingRoom(promptBytes);
			return room > 0 ? Math.min(cap, room) : null;
		},
		fits(digest: string, promptBytes: number): boolean {
			return Buffer.byteLength(digest, "utf8") <= remainingRoom(promptBytes);
		},
		buildFitted(
			messages: readonly Message[],
			watermark: number,
			promptBytes: number,
			cap: number,
			opts: Omit<DigestOptions, "maxChars"> = {},
		): DigestResult | undefined {
			const room = remainingRoom(promptBytes);
			if (room <= 0) return undefined;
			const initialMaxChars = Math.min(cap, room);
			let result = buildContextDigestResult(messages, watermark, { ...opts, maxChars: initialMaxChars });
			for (let attempt = 0; attempt < 3; attempt++) {
				const bytes = Buffer.byteLength(result.text, "utf8");
				if (bytes <= room) break;
				const built = Math.min(initialMaxChars, result.text.length);
				const nextMaxChars = Math.floor((built * room) / bytes) - 64;
				if (nextMaxChars <= 0) break;
				result = buildContextDigestResult(messages, watermark, { ...opts, maxChars: nextMaxChars });
			}
			return result;
		},
		block(digest: string): string {
			return `${preamble}${separator}${digest}`;
		},
	};
}

export const acpDigest: AcpDigestFit = createAcpDigestFit(DIGEST_PREAMBLE, "\n\n");

export function buildEmbeddedContextResource(
	digest: string,
	uriSuffix: string | number,
	preamble: string = DIGEST_PREAMBLE,
): PromptResourceBlock {
	return {
		uri: `urn:omp-antigravity-bridge:context-digest/${uriSuffix}`,
		text: `${preamble}\n\n${digest}`,
		mimeType: "text/plain",
	};
}

export function hashSysPrompt(sys: string): string {
	return createHash("sha256").update(sys).digest("hex");
}

export function planSystemPrompt(input: SysPromptPlanInput, cap: number = SYS_PROMPT_UPDATE_CAP): SysPromptPlan {
	const preserved: SysPromptPlan = {
		ship: null,
		capped: false,
		claimHash: input.storedHash,
		claimUpdates: input.storedUpdates,
	};
	if (!input.enabled || input.current === undefined) return preserved;
	const hash = hashSysPrompt(input.current);
	if (!input.bound) {
		return { ship: "fresh", capped: false, claimHash: hash, claimUpdates: 0 };
	}
	if (input.storedHash === undefined) {
		return { ship: null, capped: false, claimHash: hash, claimUpdates: 0 };
	}
	if (hash === input.storedHash) return preserved;
	if (!input.plain) return preserved;
	const currentUpdates = input.storedUpdates ?? 0;
	if (currentUpdates >= cap) {
		return { ship: null, capped: true, claimHash: input.storedHash, claimUpdates: input.storedUpdates };
	}
	return { ship: "update", capped: false, claimHash: hash, claimUpdates: currentUpdates + 1 };
}

function composeToolNotes(options?: PromptBuildOptions): string {
	if (options?.lean) return "";
	const mode = options?.bridgeTools ?? "all";
	if (mode === "none") return "";
	const notes: string[] = [TOOL_PRIORITY_NOTE];
	if (mode === "all" && options?.hasBash !== false) {
		notes.push(ACP_TOOL_NOTE);
	}
	if (mode === "all" && options?.hasCodemode) {
		notes.push(CODEMODE_MIXED_NOTE);
	}
	if (mode === "codemode" && options?.hasCodemode !== false) {
		notes.push(CODEMODE_NOTE);
	}
	return notes.join("\n\n");
}

export function buildFullPrompt(systemPrompt: string | undefined, digest: string, prompt: string, options?: PromptBuildOptions): string {
	const parts: string[] = [];
	const notes = composeToolNotes(options);
	const hasSys =
		(typeof systemPrompt === "string" && systemPrompt.length > 0) ||
		(options?.sendEmptySystemPrompt === true && (notes.length > 0 || Boolean(options.userAppend) || options.sysPromptUpdate === true));
	if (hasSys) {
		const preamble = options?.sysPromptUpdate ? SYSTEM_PROMPT_UPDATE_PREAMBLE : SYSTEM_PROMPT_PREAMBLE;
		const body = [systemPrompt, notes, options?.userAppend]
			.filter((part): part is string => typeof part === "string" && part.length > 0)
			.join("\n\n");
		parts.push(body.length > 0 ? `${preamble}\n\n${body}\n\n${SYSTEM_PROMPT_END}` : `${preamble}\n\n${SYSTEM_PROMPT_END}`);
	}
	if (digest) {
		parts.push(`${DIGEST_PREAMBLE}\n\n${digest}`);
	}
	if (prompt) {
		parts.push(prompt);
	}
	return parts.join("\n\n---\n\n");
}

function hasOptionFlag(options: SimpleStreamOptions | undefined, key: string): unknown {
	if (!options || !isObjectRecord(options)) return undefined;
	return key in options ? options[key] : undefined;
}

export function isEphemeralCall(context: Context, options?: SimpleStreamOptions): boolean {
	if (options?.cacheRetention === "none") return true;
	if (hasOptionFlag(options, "disableContinuation") === true) return true;
	if (typeof options?.sessionId === "string" && options.sessionId.includes(":side:")) return true;
	const hasTools = (context.tools?.length ?? 0) > 0;
	const hasToolContext = typeof hasOptionFlag(options, "getToolContext") === "function";
	if (!hasTools && !hasToolContext) return true;
	return false;
}

export function isHandoffUncappedCall(context: Context, options?: SimpleStreamOptions): boolean {
	if (options?.toolChoice !== "none") return false;
	if ((context.tools?.length ?? 0) === 0) return false;
	return isEphemeralCall(context, options);
}

export function defaultContextSystemPrompt(context: Context): string | undefined {
	if (!context.systemPrompt || context.systemPrompt.length === 0) return undefined;
	const joined = context.systemPrompt.filter((part) => part.trim().length > 0).join("\n\n");
	return joined.length > 0 ? joined : undefined;
}

export function planAcpPromptPackage(input: AcpPromptPackageInput): AcpPromptPackage {
	const rawSys = input.systemPromptText;
	const userAppend = input.promptBuildOptions?.userAppend;
	const effectiveSysForHash = rawSys !== undefined && userAppend ? `${rawSys}\n\n${userAppend}` : (rawSys ?? userAppend);

	const effectiveSysEnabled = input.systemPromptEnabled || (input.isEphemeral && (input.context.tools?.length ?? 0) === 0);

	const plain = !input.isRetryResume && !input.compactionResume && !input.isLateBoundDelivery;
	const sysPlan = planSystemPrompt({
		enabled: effectiveSysEnabled,
		current: effectiveSysForHash,
		bound: input.bound,
		storedHash: input.storedSysHash,
		storedUpdates: input.storedSysUpdates,
		plain,
	});

	const shipSys = sysPlan.ship === "fresh" || sysPlan.ship === "update";
	const shippedSys = shipSys ? (rawSys ?? "") : undefined;
	const deliveredPrompt = input.toolsDisabled && input.prompt ? `${input.prompt}\n\n${TOOLS_DISABLED_NOTE}` : input.prompt;

	const promptText = buildFullPrompt(shippedSys, "", deliveredPrompt, {
		...input.promptBuildOptions,
		userAppend: shipSys ? userAppend : undefined,
		sendEmptySystemPrompt: shippedSys === "",
		sysPromptUpdate: sysPlan.ship === "update",
	});

	const promptBytes = Buffer.byteLength(promptText, "utf8");
	const overBudgetBytes = promptBytes > ACP_MESSAGE_BUDGET_BYTES ? promptBytes : undefined;
	if (overBudgetBytes !== undefined && !input.isEphemeral) {
		input.onOverBudget?.(overBudgetBytes);
	}

	let syncFallbackTriggered = false;
	const syncWanted = input.handoff === "sync" && !input.syncFallbackActive && !input.isRetryResume && !input.isLateBoundDelivery;

	if (syncWanted) {
		const syncStart = input.bound ? input.watermark : 0;
		const syncEnd = input.compactionResume ? input.context.messages.length : input.runStart;
		const sync = buildSyncTranscript(input.context.messages, {
			start: syncStart,
			end: syncEnd,
			compactUserText: input.compactUserText,
			redact: input.redact,
		});
		if (sync.entryCount === 0) {
			return {
				prompt: promptText,
				resources: [],
				sysPlan,
				digestShipped: false,
				digestDropped: false,
				syncShipped: false,
				...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
			};
		}
		const totalTextBytes = acpMessageBytes(promptText, sync.text);
		if (totalTextBytes > ACP_MESSAGE_BUDGET_BYTES) {
			syncFallbackTriggered = true;
			input.onSyncBudgetFallback?.({ reason: "text-budget", textBytes: totalTextBytes, imageBytes: 0 });
		} else {
			const allImages: PromptImageBlock[] = [...sync.images, ...(input.requestImages ?? [])];
			const packed = packPromptFrame(allImages, totalTextBytes);
			if (packed.overflow) {
				syncFallbackTriggered = true;
				input.onSyncBudgetFallback?.({
					reason: "image-budget",
					textBytes: totalTextBytes,
					imageBytes: Math.max(0, packed.totalBytes - totalTextBytes),
				});
			} else {
				return {
					prompt: promptText,
					resources: [buildSyncHistoryResource(sync.text)],
					sysPlan,
					digestShipped: false,
					digestDropped: false,
					syncShipped: true,
					syncImages: sync.images,
					...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
				};
			}
		}
	}

	const uncapped = isHandoffUncappedCall(input.context, input.options);
	const digestCap = uncapped ? ACP_DIGEST_UNCAPPED : (input.digestMaxChars ?? ACP_DIGEST_DEFAULT_MAX_CHARS);
	const digestWanted =
		(input.digestEnabled ||
			input.compactionHandoff ||
			input.compactionResume ||
			uncapped ||
			syncFallbackTriggered ||
			input.syncFallbackActive === true) &&
		!input.isRetryResume &&
		!input.isLateBoundDelivery;

	const availableChars = acpDigest.chars(promptBytes, digestCap);
	if (!digestWanted || availableChars === null) {
		return {
			prompt: promptText,
			resources: [],
			sysPlan,
			digestShipped: false,
			digestDropped: false,
			...(syncFallbackTriggered ? { syncFallbackTriggered: true } : {}),
			...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
		};
	}

	const digestResult = acpDigest.buildFitted(input.context.messages, input.bound ? input.watermark : 0, promptBytes, digestCap, {
		ownProvider: input.ownProvider,
		bound: input.bound,
		seenSummaryId: input.seenSummaryId,
		end: input.runStart,
		includeLast: input.compactionResume,
		compactUserText: input.compactUserText,
		redact: input.redact,
	});

	if (!digestResult?.text) {
		return {
			prompt: promptText,
			resources: [],
			sysPlan,
			...(digestResult ? { digestResult } : {}),
			digestShipped: false,
			digestDropped: false,
			...(syncFallbackTriggered ? { syncFallbackTriggered: true } : {}),
			...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
		};
	}

	if (!acpDigest.fits(digestResult.text, promptBytes)) {
		return {
			prompt: promptText,
			resources: [],
			sysPlan,
			digestResult,
			digestShipped: false,
			digestDropped: true,
			...(syncFallbackTriggered ? { syncFallbackTriggered: true } : {}),
			...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
		};
	}

	const uriSuffix = input.bound ? input.context.messages.length : `fresh/${input.context.messages.length}`;
	const resource = buildEmbeddedContextResource(digestResult.text, uriSuffix);
	return {
		prompt: promptText,
		resources: [resource],
		sysPlan,
		digestResult,
		digestShipped: true,
		digestDropped: false,
		...(syncFallbackTriggered ? { syncFallbackTriggered: true } : {}),
		...(overBudgetBytes !== undefined ? { overBudgetBytes } : {}),
	};
}
