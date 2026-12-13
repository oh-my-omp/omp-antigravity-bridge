import type {
	ApprovalDecision,
	ApprovalPark,
	ApprovalRequestPayload,
	BridgedToolSpec,
	BridgeLogFn,
	McpBridgeDeps,
	McpToolCallResult,
	PollRunData,
	PollView,
	PromptImageBlock,
	SkillEntry,
} from "../contracts.ts";
import { mapNativeToolToApproval } from "./approval-hook.ts";
import { createApprovalToolCall, OMP_APPROVAL_TOOL_NAME } from "./approval-tool.ts";

export const POLL_TOOL_NAME = "bridge_poll_result";
export const TOOL_INFO_TOOL_NAME = "bridge_tool_info";
export const CALL_TOOL_NAME = "bridge_call_tool";
export const ACTIVATE_SKILL_TOOL_NAME = "activate_skill";

export const ESCALATE_AFTER_MS = 20_000;
export const DELEGATION_ESCALATE_MS = 120_000;
export const POLL_WAIT_MS = 110_000;
export const POLL_HANDOFF_AFTER = 3;
export const BRIDGE_TIMEOUT_MS = 480_000;
export const ESCALATED_TIMEOUT_MS = 1_800_000;
export const APPROVAL_PARK_MS = BRIDGE_TIMEOUT_MS;

const MAX_PARK_TOMBSTONES = 64;
const MAX_DESC_NAMES_CHARS = 4000;
const MAX_INFO_TOOLS_PER_CALL = 20;
const DELEGATION_NAME_RE = /subagent|delegate|^agent(_|$)/i;
const MARKER_FIELDS = ["__agyGate", "__agyTicket", "__agyTool"] as const;
const BRIDGE_INTERNAL_TOOLS = new Set([
	"AskAntigravity",
	OMP_APPROVAL_TOOL_NAME,
	POLL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	CALL_TOOL_NAME,
	ACTIVATE_SKILL_TOOL_NAME,
]);

export interface BridgeEscalation {
	readonly escalated: true;
	readonly callId: string;
	readonly name: string;
}

export interface EscalatedCallRecord extends PollView {
	readonly text?: string;
	readonly isError?: boolean;
	readonly reason?: string;
	readonly images?: readonly PromptImageBlock[];
	readonly delivered?: boolean;
	readonly pollAnswers?: number;
	readonly conversationId?: string;
}

interface MutableEscalatedRecord {
	readonly callId: string;
	readonly target: string;
	state: PollView["state"];
	text?: string;
	isError?: boolean;
	reason?: string;
	images?: readonly PromptImageBlock[];
	delivered?: boolean;
	pollAnswers?: number;
	conversationId?: string;
}

export interface ParkedBridgeCall {
	readonly callId: string;
	readonly name: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly kind: "bridge" | "approval";
}

export interface RoundTripHost {
	hasActiveTurn(): boolean;
	emitBridgeCall(call: ParkedBridgeCall): void;
	onParkSettled?(): void;
}

export interface ToolRoundTripsOptions {
	readonly host?: RoundTripHost;
	readonly log?: BridgeLogFn;
	readonly escalateAfterMs?: number | ((name: string) => number);
	readonly bridgeTimeoutMs?: number;
	readonly escalatedTimeoutMs?: number;
	readonly approvalParkMs?: number;
}

export interface LateToolResult {
	readonly callId?: string;
	readonly name: string;
	readonly reason: string;
	readonly text: string;
	readonly isError: boolean;
	readonly images?: readonly PromptImageBlock[];
}

export interface SteerCarryPayload {
	readonly text: string;
	readonly images?: readonly PromptImageBlock[];
}

export interface BridgeMcpDispatchOptions {
	readonly roundTrips: ToolRoundTrips;
	readonly listAuthorizedTools: () => readonly BridgedToolSpec[];
	readonly listSkills?: () => readonly SkillEntry[];
	readonly readSkillBody?: (skill: SkillEntry) => string;
	readonly canonicalizeArgs?: (name: string, args: Readonly<Record<string, unknown>>) => Record<string, unknown>;
	readonly pollWaitMs?: number;
	readonly log?: BridgeLogFn;
}

export function defaultEscalateAfterMs(name: string, extraLongNames: readonly string[] = []): number {
	return name === "task" || DELEGATION_NAME_RE.test(name) || extraLongNames.includes(name) ? DELEGATION_ESCALATE_MS : ESCALATE_AFTER_MS;
}

export function stripMarkerFields(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...args };
	for (const field of MARKER_FIELDS) delete out[field];
	return out;
}

export function buildSteerCarryText(text: string): string {
	return text
		? `[pi] The user sent this message while the tool ran; it supersedes the current plan. Answer it first:\n${text}`
		: "[pi] The user sent an image while this tool ran; it supersedes the current plan.";
}

export function buildLateResultPrompt(late: readonly LateToolResult[], userPrompt?: string): string {
	const blocks = late.map((item) =>
		[
			`pi tool "${item.name}": ${item.reason}.`,
			item.isError ? "The tool reported an error:" : "Result:",
			item.text.trim() || "(no output)",
		].join("\n"),
	);
	const header = "Late tool delivery: treat the following as the results of your earlier tool calls.";
	const body = [header, ...blocks].join("\n\n");
	return userPrompt ? `${body}\n\n${userPrompt}` : body;
}

export class EscalationRegistry {
	readonly #calls = new Map<string, MutableEscalatedRecord>();
	readonly #waiters = new Map<string, Set<() => void>>();

	#trim(): void {
		while (this.#calls.size > MAX_PARK_TOMBSTONES) {
			const settled = [...this.#calls.entries()].filter(([, entry]) => entry.state !== "pending");
			const victim = (settled.find(([, entry]) => entry.delivered) ?? settled[0])?.[0];
			if (victim === undefined) break;
			this.#calls.delete(victim);
		}
	}

	#fireWaiters(callId: string): void {
		const waiters = this.#waiters.get(callId);
		if (!waiters) return;
		this.#waiters.delete(callId);
		for (const wake of waiters) wake();
	}

	escalate(callId: string, target: string): void {
		this.#calls.set(callId, { callId, target, state: "pending" });
		this.#trim();
	}

	settleDone(callId: string, text: string, isError: boolean, images: readonly PromptImageBlock[] = []): void {
		const entry = this.#calls.get(callId);
		if (!entry) return;
		entry.state = "settled";
		entry.text = text;
		entry.isError = isError;
		if (images.length > 0) entry.images = [...images];
		this.#trim();
		this.#fireWaiters(callId);
	}

	settleFailed(callId: string, reason: string): void {
		const entry = this.#calls.get(callId);
		if (!entry) return;
		entry.state = "failed";
		entry.reason = reason;
		this.#trim();
		this.#fireWaiters(callId);
	}

	waitForSettle(callId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		const entry = this.#calls.get(callId);
		if (entry?.state !== "pending" || signal?.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let done = false;
			const waiters = this.#waiters.get(callId) ?? new Set<() => void>();
			this.#waiters.set(callId, waiters);
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				waiters.delete(finish);
				if (waiters.size === 0 && this.#waiters.get(callId) === waiters) this.#waiters.delete(callId);
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			waiters.add(finish);
			const timer = setTimeout(finish, timeoutMs);
			timer.unref?.();
			signal?.addEventListener("abort", finish, { once: true });
		});
	}

	poll(callId: string): EscalatedCallRecord | undefined {
		const entry = this.#calls.get(callId);
		return entry ? { ...entry } : undefined;
	}

	markDelivered(callId: string): boolean {
		const entry = this.#calls.get(callId);
		if (!entry || entry.state === "pending") return false;
		entry.delivered = true;
		return true;
	}

	noteStillRunningPoll(callId: string): void {
		const entry = this.#calls.get(callId);
		if (entry?.state !== "pending") return;
		entry.pollAnswers = (entry.pollAnswers ?? 0) + 1;
	}

	claimUndelivered(callId: string): EscalatedCallRecord | undefined {
		const entry = this.#calls.get(callId);
		if (entry?.state !== "settled" || entry.delivered) return undefined;
		entry.delivered = true;
		return { ...entry };
	}

	claimAllUndelivered(): readonly EscalatedCallRecord[] {
		const out: EscalatedCallRecord[] = [];
		for (const entry of this.#calls.values()) {
			if (entry.state !== "settled" || entry.delivered) continue;
			entry.delivered = true;
			out.push({ ...entry });
		}
		return out;
	}

	unclaim(callId: string): void {
		const entry = this.#calls.get(callId);
		if (entry && entry.state === "settled") entry.delivered = false;
	}

	stampConversation(conversationId: string): void {
		for (const entry of this.#calls.values()) {
			if (entry.state === "pending") entry.conversationId ??= conversationId;
		}
	}
}

export function formatEscalatedAck(escalation: BridgeEscalation): McpToolCallResult {
	return {
		content: [
			{
				type: "text",
				text: [
					`STILL RUNNING: the pi tool "${escalation.name}" has not finished yet.`,
					`Call ${POLL_TOOL_NAME} with callId "${escalation.callId}" to get the result. Call it again immediately after each answer: each poll now blocks up to 110 seconds and returns the moment the call settles. Do other work between polls only when that work is genuinely useful.`,
					"Keep polling until the call reports done or failed. If a poll answer tells you to stop polling and end your turn, obey it: the bridge delivers the result as your next message in this conversation. Ending the turn on your own initiative, without that instruction, strands the result.",
				].join("\n"),
			},
		],
		isError: false,
	};
}

export function formatPollAnswer(callId: string, view: EscalatedCallRecord | undefined): McpToolCallResult {
	if (!view) {
		return {
			content: [
				{
					type: "text",
					text: `Error: no escalated bridge call "${callId}". It either finished within the first seconds (its result is in your original tool result) or the callId is wrong.`,
				},
			],
			isError: true,
		};
	}
	if (view.state === "pending") {
		const handoff = (view.pollAnswers ?? 0) >= POLL_HANDOFF_AFTER;
		return {
			content: [
				{
					type: "text",
					text: handoff
						? `STILL RUNNING: "${view.target}" (callId ${callId}) is taking long. Stop polling: end your turn now, and the bridge will deliver the result as your next message in this conversation. Do not call ${POLL_TOOL_NAME} again for this callId.`
						: `STILL RUNNING: "${view.target}" (callId ${callId}) has not finished. Call ${POLL_TOOL_NAME} again now: it blocks up to 110 seconds and returns the moment the call settles.`,
				},
			],
			isError: false,
		};
	}
	if (view.state === "failed") {
		return {
			content: [
				{
					type: "text",
					text: `Error: bridge call "${view.target}" (callId ${callId}) failed: ${view.reason ?? "unknown error"}`,
				},
			],
			isError: true,
		};
	}
	return {
		content: [
			...(view.images ?? []).map((image) => ({
				type: "image" as const,
				data: image.data,
				mimeType: image.mimeType,
			})),
			{ type: "text", text: view.text || "(no output)" },
		],
		isError: view.isError ?? false,
	};
}

export async function answerPoll(
	roundTrips: Pick<ToolRoundTrips, "poll" | "markDelivered" | "waitForSettle" | "noteStillRunningPoll">,
	callId: string,
	signal: AbortSignal,
	opts: { readonly waitMs?: number; readonly log?: BridgeLogFn } = {},
): Promise<McpToolCallResult> {
	const waitMs = opts.waitMs ?? POLL_WAIT_MS;
	if (roundTrips.poll(callId)?.state === "pending") {
		await roundTrips.waitForSettle(callId, waitMs, signal);
	}
	const view = roundTrips.poll(callId);
	if (view && view.state === "pending" && !signal.aborted) {
		if ((view.pollAnswers ?? 0) >= POLL_HANDOFF_AFTER) {
			opts.log?.("poll-handoff", { callId, target: view.target }, "info");
		}
		roundTrips.noteStillRunningPoll(callId);
	}
	if (view && view.state !== "pending" && !signal.aborted) {
		roundTrips.markDelivered(callId);
	}
	return formatPollAnswer(callId, view);
}

interface PendingEntry {
	readonly kind: "bridge" | "approval";
	readonly name: string;
	readonly nativeName?: string;
	readonly started: number;
	resolve?: (result: McpToolCallResult | BridgeEscalation) => void;
	reject?: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
	escalated?: boolean;
	escalateTimer?: ReturnType<typeof setTimeout>;
	onAbort?: () => void;
	signal?: AbortSignal;
}

export class ToolRoundTrips {
	readonly #pending = new Map<string, PendingEntry>();
	readonly #dead = new Map<string, { readonly name: string; readonly reason: string }>();
	readonly #escalations = new EscalationRegistry();
	readonly #host?: RoundTripHost;
	readonly #log: BridgeLogFn;
	readonly #escalateAfterMs: number | ((name: string) => number);
	readonly #bridgeTimeoutMs: number;
	readonly #escalatedTimeoutMs: number;
	readonly #approvalParkMs: number;
	#turnListener: ((call: ParkedBridgeCall) => void) | null = null;
	#approvalPark?: ApprovalPark;

	constructor(opts: ToolRoundTripsOptions = {}) {
		this.#host = opts.host;
		this.#log = opts.log ?? (() => {});
		this.#escalateAfterMs = opts.escalateAfterMs ?? defaultEscalateAfterMs;
		this.#bridgeTimeoutMs = opts.bridgeTimeoutMs ?? BRIDGE_TIMEOUT_MS;
		this.#escalatedTimeoutMs = opts.escalatedTimeoutMs ?? ESCALATED_TIMEOUT_MS;
		this.#approvalParkMs = opts.approvalParkMs ?? APPROVAL_PARK_MS;
	}

	get pendingIds(): readonly string[] {
		return [...this.#pending.keys()];
	}

	get hasPending(): boolean {
		return this.#pending.size > 0;
	}

	get deadIds(): readonly string[] {
		return [...this.#dead.keys()];
	}

	get approvalPark(): ApprovalPark | undefined {
		return this.#approvalPark;
	}

	set approvalPark(api: ApprovalPark | undefined) {
		this.#approvalPark = api;
	}

	attachTurn(listener: (call: ParkedBridgeCall) => void): () => void {
		this.#turnListener = listener;
		return () => {
			if (this.#turnListener === listener) this.#turnListener = null;
		};
	}

	hasActiveTurn(): boolean {
		return this.#turnListener !== null || (this.#host?.hasActiveTurn() ?? false);
	}

	#emitCall(call: ParkedBridgeCall): void {
		if (this.#turnListener) {
			this.#turnListener(call);
			return;
		}
		this.#host?.emitBridgeCall(call);
	}

	canCarry(toolCallId: string): boolean {
		const entry = this.#pending.get(toolCallId);
		return entry?.kind === "bridge" && entry.escalated !== true;
	}

	consumeDead(toolCallId: string): { readonly name: string; readonly reason: string } | undefined {
		const dead = this.#dead.get(toolCallId);
		if (!dead) return undefined;
		this.#dead.delete(toolCallId);
		return dead;
	}

	poll(callId: string): EscalatedCallRecord | undefined {
		return this.#escalations.poll(callId);
	}

	markDelivered(callId: string): boolean {
		return this.#escalations.markDelivered(callId);
	}

	waitForSettle(callId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		return this.#escalations.waitForSettle(callId, timeoutMs, signal);
	}

	noteStillRunningPoll(callId: string): void {
		this.#escalations.noteStillRunningPoll(callId);
	}

	claimUndelivered(callId: string): EscalatedCallRecord | undefined {
		return this.#escalations.claimUndelivered(callId);
	}

	claimAllUndelivered(): readonly EscalatedCallRecord[] {
		return this.#escalations.claimAllUndelivered();
	}

	unclaim(callId: string): void {
		this.#escalations.unclaim(callId);
	}

	stampConversation(conversationId: string): void {
		this.#escalations.stampConversation(conversationId);
	}

	onToolCall = (
		callId: string,
		name: string,
		args: Readonly<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<McpToolCallResult | BridgeEscalation> => {
		if (!this.hasActiveTurn()) {
			return Promise.reject(new Error("no active antigravity turn; the pi tool bridge only works while an antigravity model is streaming"));
		}
		return new Promise<McpToolCallResult | BridgeEscalation>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#fail(callId, `pi tool round-trip timed out after ${Math.round(this.#bridgeTimeoutMs / 1000)}s`);
			}, this.#bridgeTimeoutMs);
			timer.unref?.();
			const onAbort = () => this.#fail(callId, "agy disconnected before the tool result arrived");
			signal.addEventListener("abort", onAbort, { once: true });
			const entry: PendingEntry = {
				kind: "bridge",
				name,
				started: Date.now(),
				resolve,
				reject,
				timer,
				onAbort,
				signal,
			};
			const escalateMs = typeof this.#escalateAfterMs === "function" ? this.#escalateAfterMs(name) : this.#escalateAfterMs;
			if (escalateMs > 0) {
				entry.escalateTimer = setTimeout(() => {
					const current = this.#pending.get(callId);
					if (current?.kind !== "bridge") return;
					current.escalated = true;
					if (current.timer !== undefined) {
						clearTimeout(current.timer);
						current.timer = setTimeout(() => {
							this.#fail(callId, `escalated bridge call timed out after ${Math.round(this.#escalatedTimeoutMs / 60_000)} minutes`);
						}, this.#escalatedTimeoutMs);
						current.timer.unref?.();
					}
					this.#escalations.escalate(callId, current.name);
					resolve({ escalated: true, callId, name: current.name });
				}, escalateMs);
				entry.escalateTimer.unref?.();
			}
			this.#pending.set(callId, entry);
			this.#emitCall({ callId, name, args: stripMarkerFields(args), kind: "bridge" });
		});
	};

	onApproval = (ticket: string, payload: ApprovalRequestPayload): void => {
		const deny = (reason: string): void => {
			this.#log("approval-denied-pre-park", { ticket, reason }, "warn");
			this.#approvalPark?.resolve(ticket, { allow: false, reason });
		};
		if (!this.#approvalPark) {
			deny("approval park is not wired");
			return;
		}
		if (!payload.tool) {
			deny("approval payload has no tool name");
			return;
		}
		if (!this.hasActiveTurn()) {
			deny("no active antigravity turn");
			return;
		}
		const mapped = mapNativeToolToApproval(payload.tool, payload.input);
		if (!mapped) {
			deny(`tool ${payload.tool} did not map to an approval payload (ungated or malformed arguments)`);
			return;
		}
		const call = createApprovalToolCall(mapped.tool, mapped.input, ticket);
		const timer = setTimeout(() => {
			this.#failApproval(ticket, `approval gate timed out after ${Math.round(this.#approvalParkMs / 1000)}s`, "timeout");
		}, this.#approvalParkMs);
		timer.unref?.();
		this.#pending.set(ticket, {
			kind: "approval",
			name: call.name,
			nativeName: mapped.tool,
			started: Date.now(),
			timer,
		});
		this.#emitCall({ callId: ticket, name: call.name, args: call.args, kind: "approval" });
		this.#log("approval-parked", { ticket, native: mapped.tool, tool: call.name }, "debug");
	};

	resolve(
		toolCallId: string,
		text: string,
		isError: boolean,
		images: readonly PromptImageBlock[] = [],
		steer?: SteerCarryPayload,
	): boolean {
		const entry = this.#pending.get(toolCallId);
		if (!entry) return false;
		this.#pending.delete(toolCallId);
		if (entry.timer !== undefined) clearTimeout(entry.timer);
		if (entry.escalateTimer !== undefined) clearTimeout(entry.escalateTimer);
		if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
		if (entry.kind === "approval") {
			const decision: ApprovalDecision = isError
				? { allow: false, reason: text || `blocked by approval gate (${entry.nativeName ?? "unknown"})` }
				: { allow: true };
			const delivered = this.#approvalPark?.resolve(toolCallId, decision) ?? false;
			this.#log(
				delivered ? "approval-decision" : "approval-late",
				{
					ticket: toolCallId,
					native: entry.nativeName,
					decision: decision.allow ? "allow" : "deny",
					reason: decision.allow ? undefined : decision.reason,
					latencyMs: Date.now() - entry.started,
				},
				delivered ? "info" : "debug",
			);
			this.#host?.onParkSettled?.();
			return true;
		}
		if (entry.escalated) {
			this.#escalations.settleDone(toolCallId, text, isError, images);
		} else {
			const content: Array<
				{ readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string }
			> = [...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })), { type: "text", text }];
			if (steer) {
				for (const image of steer.images ?? []) {
					content.push({ type: "image", data: image.data, mimeType: image.mimeType });
				}
				content.push({ type: "text", text: buildSteerCarryText(steer.text) });
			}
			entry.resolve?.({ content, isError });
		}
		this.#host?.onParkSettled?.();
		this.#log("round-trip-resolved", { callId: toolCallId, name: entry.name, isError }, "debug");
		return true;
	}

	failAll(reason: string): void {
		for (const id of [...this.#pending.keys()]) {
			const entry = this.#pending.get(id);
			if (!entry) continue;
			if (entry.kind === "approval") {
				this.#failApproval(id, reason, "shutdown");
				continue;
			}
			if (entry.escalated) continue;
			this.#fail(id, reason);
		}
	}

	#failApproval(ticket: string, reason: string, cause: "timeout" | "shutdown"): void {
		const entry = this.#pending.get(ticket);
		this.#pending.delete(ticket);
		if (entry?.timer !== undefined) clearTimeout(entry.timer);
		const resolved = this.#approvalPark?.resolve(ticket, { allow: false, reason }) ?? false;
		this.#log(
			resolved ? `approval-${cause}` : "approval-late",
			{ ticket, native: entry?.nativeName, reason },
			resolved && cause === "timeout" ? "warn" : "debug",
		);
		this.#host?.onParkSettled?.();
	}

	#fail(callId: string, reason: string): void {
		const entry = this.#pending.get(callId);
		if (!entry) return;
		this.#pending.delete(callId);
		if (entry.timer !== undefined) clearTimeout(entry.timer);
		if (entry.escalateTimer !== undefined) clearTimeout(entry.escalateTimer);
		if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
		this.#dead.set(callId, { name: entry.name, reason });
		while (this.#dead.size > MAX_PARK_TOMBSTONES) {
			const oldest = this.#dead.keys().next().value;
			if (oldest === undefined) break;
			this.#dead.delete(oldest);
		}
		if (entry.escalated) {
			this.#escalations.settleFailed(callId, reason);
		} else {
			entry.reject?.(new Error(reason));
		}
		this.#host?.onParkSettled?.();
		this.#log("round-trip-fail", { callId, name: entry.name, reason }, "warn");
	}
}

export function bridgeToolInfoDef(proxied: readonly BridgedToolSpec[]): BridgedToolSpec {
	const cleaned = proxied.map((tool) => tool.name.replace(/[\r\n]+/g, " ").trim()).filter(Boolean);
	let namesText = "";
	let shown = 0;
	for (const name of cleaned) {
		const next = shown === 0 ? name : `${namesText}, ${name}`;
		if (next.length > MAX_DESC_NAMES_CHARS && shown > 0) break;
		namesText = next;
		shown += 1;
	}
	const remainder = cleaned.length - shown;
	const suffix = remainder > 0 ? `, ... (+${remainder} more; pass names: ["*"] to list all)` : "";
	return {
		name: TOOL_INFO_TOOL_NAME,
		description: `Inspect description and parameter schema for extension Pi tools before calling them via ${CALL_TOOL_NAME}. Pass ["*"] to list all names. Available extension tools (${cleaned.length}): ${namesText}${suffix}`,
		inputSchema: {
			type: "object",
			properties: {
				names: {
					type: "array",
					items: { type: "string" },
					description: 'Exact Pi tool names to inspect (or ["*"] to list all available extension tools).',
				},
			},
			required: ["names"],
		},
		direct: true,
		readOnly: true,
	};
}

export function bridgeCallToolDef(): BridgedToolSpec {
	return {
		name: CALL_TOOL_NAME,
		description: `Invoke an extension Pi tool listed in ${TOOL_INFO_TOOL_NAME}. Inspect its schema with ${TOOL_INFO_TOOL_NAME} first, then pass its exact name and a stringified JSON object in arguments_json.`,
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Exact Pi tool name to invoke." },
				arguments_json: {
					type: "string",
					description: "Stringified JSON object of tool arguments (omit or '{}' if none).",
				},
			},
			required: ["name"],
		},
		direct: true,
	};
}

export function bridgePollResultDef(): BridgedToolSpec {
	return {
		name: POLL_TOOL_NAME,
		description:
			"Fetch the result of a long-running bridge tool call that answered STILL RUNNING with a callId. The poll blocks up to 110 seconds for the result; call it again immediately if it still reports running.",
		inputSchema: {
			type: "object",
			properties: {
				callId: { type: "string", description: "callId from the STILL RUNNING answer" },
			},
			required: ["callId"],
		},
		direct: true,
		readOnly: true,
	};
}

export function activateSkillDef(skills: readonly SkillEntry[]): BridgedToolSpec {
	const summary = skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
	const names = skills.map((skill) => skill.name);
	return {
		name: ACTIVATE_SKILL_TOOL_NAME,
		description: `Activate a pi Agent Skill by name. Catalog:\n${summary}`,
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					enum: names,
					description: "Exact skill name to activate.",
				},
			},
			required: ["name"],
		},
		direct: true,
		readOnly: true,
	};
}

export function formatBridgeToolInfo(proxied: readonly BridgedToolSpec[], rawNames: unknown): McpToolCallResult {
	const names = Array.isArray(rawNames)
		? rawNames.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
		: [];
	if (names.length === 0) {
		return { content: [{ type: "text", text: "Error: names must be a non-empty array of tool names" }], isError: true };
	}
	if (names.includes("*")) {
		const list = proxied.map((tool) => tool.name).join(", ") || "(none)";
		return {
			content: [{ type: "text", text: `Available extension tools (${proxied.length}): ${list}` }],
			isError: false,
		};
	}
	const capped = names.slice(0, MAX_INFO_TOOLS_PER_CALL);
	const byName = new Map(proxied.map((tool) => [tool.name, tool]));
	const sections: string[] = [];
	const missing: string[] = [];
	for (const name of capped) {
		const tool = byName.get(name);
		if (!tool) {
			missing.push(name);
			continue;
		}
		sections.push(`### ${tool.name}\n${tool.description}\n\nParameters schema:\n${JSON.stringify(tool.inputSchema, null, 2)}`);
	}
	if (missing.length > 0) sections.push(`Unknown or inactive tools: ${missing.join(", ")}`);
	if (names.length > MAX_INFO_TOOLS_PER_CALL) {
		sections.push(`Note: truncated to first ${MAX_INFO_TOOLS_PER_CALL} requested tools (${names.length} requested).`);
	}
	return {
		content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
		isError: missing.length === capped.length,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBridgeCallRequest(
	raw: Readonly<Record<string, unknown>>,
	authorized: readonly BridgedToolSpec[],
): { readonly ok: true; readonly name: string; readonly args: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name) return { ok: false, error: "Error: name must be a non-empty string" };
	if (BRIDGE_INTERNAL_TOOLS.has(name) || !authorized.some((tool) => tool.name === name)) {
		return { ok: false, error: `Pi tool ${name} is not active or not exposed to Antigravity` };
	}
	const rawJson = raw.arguments_json;
	if (rawJson === undefined || rawJson === null || rawJson === "") {
		return { ok: true, name, args: {} };
	}
	if (isPlainRecord(rawJson)) {
		return { ok: true, name, args: { ...rawJson } };
	}
	if (typeof rawJson !== "string") {
		return { ok: false, error: "Error: arguments_json must be a stringified JSON object" };
	}
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (!isPlainRecord(parsed)) {
			return { ok: false, error: "Error: arguments_json must decode to a JSON object" };
		}
		return { ok: true, name, args: parsed };
	} catch (error) {
		return {
			ok: false,
			error: `Error: invalid arguments_json (${error instanceof Error ? error.message : String(error)})`,
		};
	}
}

export function createBridgeMcpDeps(opts: BridgeMcpDispatchOptions): McpBridgeDeps {
	const log: BridgeLogFn = opts.log ?? (() => {});

	const dispatchPiTool = (
		callId: string,
		targetName: string,
		rawArgs: Readonly<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<McpToolCallResult> => {
		const targetArgs = opts.canonicalizeArgs ? opts.canonicalizeArgs(targetName, rawArgs) : rawArgs;
		return opts.roundTrips.onToolCall(callId, targetName, targetArgs, signal).then((result) => {
			if (!("escalated" in result)) return result;
			log("call-tool-escalated", { name: targetName, callId: result.callId }, "info");
			return formatEscalatedAck(result);
		});
	};

	return {
		listTools() {
			const authorized = opts.listAuthorizedTools();
			const direct = authorized.filter((tool) => tool.direct);
			const proxied = authorized.filter((tool) => !tool.direct);
			const tools: BridgedToolSpec[] = [...direct];
			if (proxied.length > 0) {
				tools.push(bridgeToolInfoDef(proxied), bridgeCallToolDef());
			}
			const skills = opts.listSkills?.() ?? [];
			if (skills.length > 0) {
				tools.push(activateSkillDef(skills));
			}
			tools.push(bridgePollResultDef());
			return tools;
		},
		onToolCall(callId, name, args, signal) {
			if (name === POLL_TOOL_NAME) {
				const wanted = typeof args.callId === "string" ? args.callId : "";
				log("poll-tool", { callId: wanted }, "debug");
				return answerPoll(opts.roundTrips, wanted, signal, { waitMs: opts.pollWaitMs, log });
			}
			if (name === TOOL_INFO_TOOL_NAME) {
				const proxied = opts.listAuthorizedTools().filter((tool) => !tool.direct);
				return Promise.resolve(formatBridgeToolInfo(proxied, args.names));
			}
			if (name === CALL_TOOL_NAME) {
				const parsed = parseBridgeCallRequest(args, opts.listAuthorizedTools());
				if (!parsed.ok) {
					return Promise.resolve({ content: [{ type: "text", text: parsed.error }], isError: true });
				}
				return dispatchPiTool(callId, parsed.name, parsed.args, signal);
			}
			if (name === ACTIVATE_SKILL_TOOL_NAME) {
				const wanted = typeof args.name === "string" ? args.name.trim() : "";
				const skills = opts.listSkills?.() ?? [];
				const skill = skills.find((entry) => entry.name === wanted);
				if (!skill) {
					return Promise.resolve({
						content: [{ type: "text", text: `Error: unknown skill: ${wanted || "(none given)"}` }],
						isError: true,
					});
				}
				const body = opts.readSkillBody ? opts.readSkillBody(skill) : skill.description;
				return Promise.resolve({
					content: [{ type: "text", text: `${body}\n\n[skill resources dir: ${skill.dir}]` }],
					isError: false,
				});
			}
			if (!opts.listAuthorizedTools().some((tool) => tool.name === name)) {
				return Promise.resolve({
					content: [{ type: "text", text: `Pi tool ${name} is not active or not exposed to Antigravity` }],
					isError: true,
				});
			}
			return dispatchPiTool(callId, name, args, signal);
		},
		onApproval(ticket, payload) {
			opts.roundTrips.onApproval(ticket, payload);
		},
	};
}

const POLL_STATE_RANK: Readonly<Record<PollRunData["state"], number>> = {
	running: 0,
	settled: 1,
	failed: 2,
};

interface MutablePollRun {
	readonly target: string;
	count: number;
	firstAt: string;
	lastAt: string;
	state: PollRunData["state"];
}

export class PollRunFolder {
	#run: MutablePollRun | undefined;

	get open(): PollRunData | undefined {
		return this.#run ? { ...this.#run } : undefined;
	}

	add(target: string, state: PollRunData["state"], at: Date): PollRunData | undefined {
		let closed: PollRunData | undefined;
		if (this.#run && this.#run.target !== target) closed = this.#close();
		if (!this.#run) {
			const iso = at.toISOString();
			this.#run = { target, count: 0, state: "running", firstAt: iso, lastAt: iso };
		}
		this.#run.count += 1;
		this.#run.lastAt = at.toISOString();
		if (POLL_STATE_RANK[state] > POLL_STATE_RANK[this.#run.state]) {
			this.#run.state = state;
		}
		return closed;
	}

	flush(): PollRunData | undefined {
		return this.#run ? this.#close() : undefined;
	}

	#close(): PollRunData {
		const run = { ...this.#run! };
		this.#run = undefined;
		return run;
	}
}

export interface PollEventInput {
	readonly status: "started" | "completed" | "failed";
	readonly callId?: string;
}

export interface PollEventResult {
	readonly switched?: PollRunData;
	readonly live?: { readonly target: string; readonly count: number };
}

const UNKNOWN_POLL_TARGET = "unknown call";

function mapPollViewState(state: PollView["state"] | undefined): PollRunData["state"] {
	if (state === "settled") return "settled";
	if (state === "failed") return "failed";
	return "running";
}

export function foldPollEvent(folder: PollRunFolder, event: PollEventInput, view: PollView | undefined, at: Date): PollEventResult {
	const target = view?.target ?? (event.callId ? UNKNOWN_POLL_TARGET : (folder.open?.target ?? UNKNOWN_POLL_TARGET));
	if (event.status === "started") {
		const open = folder.open;
		return { live: { target, count: (open?.target === target ? open.count : 0) + 1 } };
	}
	const state: PollRunData["state"] = event.status === "failed" ? "failed" : mapPollViewState(view?.state);
	const switched = folder.add(target, state, at);
	const open = folder.open;
	return {
		...(switched ? { switched } : {}),
		...(open ? { live: { target: open.target, count: open.count } } : {}),
	};
}
