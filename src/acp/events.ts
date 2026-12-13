import { createTwoFilesPatch } from "diff";
import type { DriverActivity, TurnStatus, UsageCounters } from "../contracts.ts";

export interface AcpEditDiff {
	readonly path: string;
	readonly oldText?: string;
	readonly newText: string;
}

export interface TrackedToolCall {
	readonly name: string;
	readonly mcpServer?: string;
	readonly path?: string;
	readonly command?: string;
	readonly query?: string;
	readonly diff?: string;
	readonly callIdArgument?: string;
	readonly rawInput?: unknown;
}

const USAGE_KEY = /usage|tokens?/i;
const NATIVE_MCP_RE = /^mcp_(pi-bridge(?:-\d+)?)_(.+)$/;
const TITLE_TOOL_RE = /(?:Run|Running)\s+([A-Za-z_][\w.]*)/i;

export const KNOWN_STOP_REASONS: ReadonlySet<string> = new Set(["end_turn", "cancelled", "max_tokens", "refusal", "max_turn_requests"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonNegInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function chunkText(content: unknown): string {
	const rec = recordField(content);
	return typeof rec.text === "string" ? rec.text : "";
}

function rawArguments(rawInput: unknown): Record<string, unknown> {
	const rec = recordField(rawInput);
	return isRecord(rec.arguments) ? rec.arguments : rec;
}

function nativeMcpTool(update: Record<string, unknown>): { readonly server: string; readonly name: string } | undefined {
	const match = NATIVE_MCP_RE.exec(stringField(update.name) ?? "");
	if (!match) return undefined;
	const server = match[1];
	const name = match[2];
	return server && name ? { server, name } : undefined;
}

function leanMcpTool(
	update: Record<string, unknown>,
): { readonly server: string; readonly name: string; readonly args: Record<string, unknown> } | undefined {
	if (stringField(update.name) !== "call_mcp_tool") return undefined;
	const raw = recordField(update.rawInput);
	const server = stringField(raw.ServerName);
	const name = stringField(raw.ToolName);
	if (!server || !name) return undefined;
	return { server, name, args: recordField(raw.Arguments) };
}

function metaToolName(meta: unknown): string | undefined {
	return stringField(recordField(recordField(meta).mcp).tool);
}

function metaMcpServer(meta: unknown): string | undefined {
	return stringField(recordField(recordField(meta).mcp).server);
}

export function deriveToolName(title: unknown, kind: unknown): string {
	if (typeof title === "string") {
		const match = TITLE_TOOL_RE.exec(title);
		if (match?.[1]) return match[1];
	}
	return typeof kind === "string" && kind.length > 0 ? kind : "tool";
}

function contentDiff(content: unknown): AcpEditDiff | undefined {
	if (!Array.isArray(content)) return undefined;
	for (const entry of content) {
		const e = recordField(entry);
		if (e.type !== "diff") continue;
		const filePath = stringField(e.path);
		const newText = typeof e.newText === "string" ? e.newText : undefined;
		if (!filePath || newText === undefined) continue;
		const oldText = typeof e.oldText === "string" ? e.oldText : undefined;
		return oldText !== undefined ? { path: filePath, oldText, newText } : { path: filePath, newText };
	}
	return undefined;
}

export function formatNativeDiff(diff: AcpEditDiff): string {
	return createTwoFilesPatch(diff.path, diff.path, diff.oldText ?? "", diff.newText, "", "", { context: 3 }).trimEnd();
}

function contentText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const entry of content) {
		const outer = recordField(entry);
		const inner = recordField(outer.content ?? outer);
		if (typeof inner.text === "string" && inner.text.length > 0) parts.push(inner.text);
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

function firstString(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = stringField(rec[key]);
		if (value) return value;
	}
	return undefined;
}

function extractLocationPath(locations: unknown): string | undefined {
	if (!Array.isArray(locations)) return undefined;
	for (const loc of locations) {
		const p = stringField(recordField(loc).path);
		if (p) return p;
	}
	return undefined;
}

export function parseAcpTurnUsage(value: unknown): UsageCounters | undefined {
	if (!isRecord(value)) return undefined;
	const input = nonNegInt(value.inputTokens);
	const output = nonNegInt(value.outputTokens);
	if (input === undefined || output === undefined) return undefined;
	const cacheRead = nonNegInt(value.cachedReadTokens) ?? 0;
	const cacheWrite = nonNegInt(value.cachedWriteTokens) ?? 0;
	return { input, output, cacheRead, cacheWrite };
}

export function mapSessionUpdate(update: unknown, tracker?: Map<string, TrackedToolCall>): readonly DriverActivity[] {
	if (!isRecord(update)) return [];
	const kind = update.sessionUpdate;
	if (typeof kind !== "string") return [];

	switch (kind) {
		case "agent_message_chunk": {
			const delta = chunkText(update.content);
			return delta.length > 0 ? [{ kind: "text", delta }] : [];
		}
		case "agent_thought_chunk": {
			const delta = chunkText(update.content);
			return delta.length > 0 ? [{ kind: "thinking", delta }] : [];
		}
		case "user_message_chunk":
			return [];
		case "usage_update": {
			const exact = parseAcpTurnUsage(update.usage ?? update);
			if (exact) return [{ kind: "usage", usage: exact }];
			const used = nonNegInt(update.used);
			if (used !== undefined && used > 0) {
				return [{ kind: "usage", usage: { input: used, output: 0, cacheRead: 0, cacheWrite: 0 } }];
			}
			return [];
		}
		case "tool_call": {
			const callId = stringField(update.toolCallId);
			if (!callId) return [];
			const nativeMcp = nativeMcpTool(update);
			const lean = leanMcpTool(update);
			const name =
				metaToolName(update._meta) ??
				lean?.name ??
				nativeMcp?.name ??
				stringField(update.name) ??
				deriveToolName(update.title, update.kind);
			const mcpServer = metaMcpServer(update._meta) ?? lean?.server ?? nativeMcp?.server;
			const args = lean?.args ?? rawArguments(update.rawInput);
			const rawDiff = contentDiff(update.content);
			const diff = rawDiff ? formatNativeDiff(rawDiff) : undefined;
			const filePath =
				firstString(args, ["file_path", "filePath", "path", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchPath"]) ??
				extractLocationPath(update.locations) ??
				rawDiff?.path;
			const command = firstString(args, ["command", "CommandLine", "cmd"]);
			const query = firstString(args, ["query", "Query", "pattern", "Pattern", "SearchQuery"]);
			const callIdArgument = stringField(args.callId);
			const hasRawInput = Object.keys(args).length > 0;
			const tracked: TrackedToolCall = {
				name,
				...(mcpServer ? { mcpServer } : {}),
				...(filePath ? { path: filePath } : {}),
				...(command ? { command } : {}),
				...(query ? { query } : {}),
				...(diff ? { diff } : {}),
				...(callIdArgument ? { callIdArgument } : {}),
				...(hasRawInput ? { rawInput: args } : {}),
			};
			tracker?.set(callId, tracked);
			return [
				{
					kind: "tool_call",
					callId,
					name,
					status: "started",
					...(mcpServer ? { mcpServer } : {}),
					...(filePath ? { path: filePath } : {}),
					...(command ? { command } : {}),
					...(query ? { query } : {}),
					...(diff ? { diff } : {}),
					...(callIdArgument ? { callIdArgument } : {}),
					...(hasRawInput ? { rawInput: args } : {}),
				},
			];
		}
		case "tool_call_update": {
			const callId = stringField(update.toolCallId);
			if (!callId) return [];
			const status = update.status;
			if (status !== "completed" && status !== "failed") return [];
			if (status === "failed") {
				const raw = stringField(update.rawOutput);
				if (raw?.includes("approved but never executed")) return [];
			}
			let tracked = tracker?.get(callId);
			if (!tracked && tracker && tracker.size === 1 && status === "completed") {
				tracked = tracker.values().next().value;
				tracker.clear();
			} else {
				tracker?.delete(callId);
			}
			const mcpServer = metaMcpServer(update._meta) ?? leanMcpTool(update)?.server ?? nativeMcpTool(update)?.server ?? tracked?.mcpServer;
			const name = tracked?.name ?? metaToolName(update._meta) ?? stringField(update.name) ?? "tool";
			const rawDiff = contentDiff(update.content);
			const diff = rawDiff ? formatNativeDiff(rawDiff) : tracked?.diff;
			const output =
				status === "failed"
					? (stringField(update.rawOutput) ?? contentText(update.content) ?? "tool failed")
					: (contentText(update.content) ?? stringField(update.rawOutput));
			const filePath = tracked?.path ?? rawDiff?.path;
			return [
				{
					kind: "tool_call",
					callId,
					name,
					status,
					...(mcpServer ? { mcpServer } : {}),
					...(filePath ? { path: filePath } : {}),
					...(tracked?.command ? { command: tracked.command } : {}),
					...(tracked?.query ? { query: tracked.query } : {}),
					...(output !== undefined ? { output } : {}),
					...(diff ? { diff } : {}),
					...(tracked?.callIdArgument ? { callIdArgument: tracked.callIdArgument } : {}),
					...(tracked?.rawInput !== undefined ? { rawInput: tracked.rawInput } : {}),
				},
			];
		}
		default:
			return [];
	}
}

export function mapStopReason(stopReason: unknown): {
	readonly status: TurnStatus;
	readonly aborted: boolean;
	readonly error?: string;
} {
	switch (stopReason) {
		case "end_turn":
			return { status: "OK", aborted: false };
		case "cancelled":
			return { status: "ABORTED", aborted: true };
		case "max_tokens":
			return { status: "OK", aborted: false, error: "ACP: response hit the token cap" };
		case "refusal":
			return { status: "ERROR", aborted: false, error: "ACP: the model refused the request" };
		case "max_turn_requests":
			return { status: "ERROR", aborted: false, error: "ACP: turn exceeded the request limit" };
		default:
			return { status: "OK", aborted: false };
	}
}

export function frameCarriesUsage(value: unknown, depth = 0): boolean {
	if (depth > 8 || typeof value !== "object" || value === null) return false;
	if (Array.isArray(value)) return value.some((item) => frameCarriesUsage(item, depth + 1));
	for (const [key, item] of Object.entries(value)) {
		if (USAGE_KEY.test(key) && (typeof item === "number" || (typeof item === "object" && item !== null))) return true;
		if (frameCarriesUsage(item, depth + 1)) return true;
	}
	return false;
}
