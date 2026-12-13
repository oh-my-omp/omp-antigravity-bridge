import path from "node:path";
import type { FileOperations, SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { CustomMessagePayload, ExtensionTheme, MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import type { NativeDisplayEvent, NativeStepsMode, PollRunData } from "../contracts.ts";

export const NATIVE_EVENT_CARD = "agy-native-event";
export const POLL_RUN_CARD = "agy-poll-run";
export const POLL_TOOL_NAME = "bridge_poll_result";

export const ACP_MUTATING_TOOLS: ReadonlySet<string> = new Set([
	"edit_file",
	"write_to_file",
	"create_file",
	"write_file",
	"replace_file_content",
	"multi_replace_file_content",
]);

export interface CardHost {
	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;
	sendMessage<T = unknown>(message: CustomMessagePayload<T>): void;
	appendEntry(customType: string, data?: unknown): void;
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isNativeStatus(value: unknown): value is NativeDisplayEvent["status"] {
	return value === "started" || value === "completed" || value === "failed";
}

function isPollState(value: unknown): value is PollRunData["state"] {
	return value === "running" || value === "settled" || value === "failed";
}

function isNativeDisplayEvent(value: unknown): value is NativeDisplayEvent {
	if (!isRecord(value)) return false;
	return typeof value.name === "string" && isNativeStatus(value.status);
}

function isPollRunData(value: unknown): value is PollRunData {
	if (!isRecord(value)) return false;
	return (
		typeof value.target === "string" &&
		typeof value.count === "number" &&
		typeof value.firstAt === "string" &&
		typeof value.lastAt === "string" &&
		isPollState(value.state)
	);
}

function firstLine(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const line = value.split(/\r?\n/, 1)[0]?.trim();
	return line && line.length > 0 ? line : undefined;
}

export function sanitizeCardText(text: string): string {
	const folded = text.replace(/\r\n?/g, "\n");
	let out = "";
	for (let i = 0; i < folded.length; i++) {
		const code = folded.charCodeAt(i);
		if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
			out += folded[i];
		}
	}
	return out.replace(/\n+$/, "");
}

function sanitizeOptional(value: string | undefined): string | undefined {
	return value === undefined ? undefined : sanitizeCardText(value);
}

function backtickFence(text: string, min: number): string {
	let longest = 0;
	for (const match of text.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	return "`".repeat(Math.max(min, longest + 1));
}

function codeSpan(text: string): string {
	const fence = backtickFence(text, 1);
	return text.includes("`") ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

export function nativeEventSummary(event: NativeDisplayEvent): string {
	const detail = event.path ?? firstLine(event.query)?.slice(0, 160) ?? firstLine(event.command)?.slice(0, 160);
	const mark = event.status === "failed" ? "✗" : "✓";
	return `[${NATIVE_EVENT_CARD}] ${mark} ${event.name}${detail ? ` ${detail}` : ""}`;
}

export function pollRunSummary(run: PollRunData): string {
	const failedSuffix = run.state === "failed" ? ", failed" : "";
	return `[${POLL_RUN_CARD}] ${POLL_TOOL_NAME} → ${run.target} (x${run.count}${failedSuffix})`;
}

export function nativeStepTrace(event: NativeDisplayEvent): string {
	const query = sanitizeOptional(event.query);
	const command = sanitizeOptional(event.command);
	const output = sanitizeOptional(event.output);
	const failed = event.status === "failed";
	const detail = event.path
		? path.basename(event.path)
		: (firstLine(query) ?? firstLine(command) ?? (failed ? undefined : firstLine(output)));
	const mark = failed ? "✗" : "✓";
	let line = `${mark} ${event.name}${detail ? ` ${codeSpan(sanitizeCardText(detail).slice(0, 160))}` : ""}`;
	const errorLine = failed ? firstLine(output) : undefined;
	if (errorLine) line += `: ${errorLine.slice(0, 200)}`;
	const diff = sanitizeOptional(event.diff);
	if (!diff) return `\n${line}\n\n`;
	const fence = backtickFence(diff, 3);
	return `\n${line}\n${fence}diff\n${diff}\n${fence}\n\n`;
}

function diffLineStyle(line: string): string {
	if (line.startsWith("+")) return "toolDiffAdded";
	if (line.startsWith("-")) return "toolDiffRemoved";
	return "toolDiffContext";
}

export function renderNativeEventCard(data: unknown, expanded: boolean, _theme?: ExtensionTheme): JSXNode | undefined {
	const raw = isNativeDisplayEvent(data) ? data : undefined;
	const event =
		raw === undefined
			? undefined
			: {
					...raw,
					query: sanitizeOptional(raw.query),
					command: sanitizeOptional(raw.command),
					output: sanitizeOptional(raw.output),
					diff: sanitizeOptional(raw.diff),
				};
	const failed = event?.status === "failed";
	const detail = event?.path
		? path.basename(event.path)
		: (firstLine(event?.query) ?? firstLine(event?.command) ?? firstLine(event?.output));

	const children: JSXNode[] = [
		node("row", {
			gap: "sm",
			align: "baseline",
			children: [
				node("text", { spans: [{ t: failed ? "✗" : "✓", s: failed ? "error" : "success" }] }),
				node("text", { spans: [{ t: event?.name ?? "Antigravity", s: "toolTitle" }] }),
				detail !== undefined && node("text", { spans: [{ t: detail.slice(0, 160), s: "muted" }], truncate: "end" }),
			],
		}),
	];

	if (expanded && event !== undefined) {
		if (event.path) {
			children.push(node("text", { spans: [{ t: sanitizeCardText(event.path), s: "dim" }] }));
		}
		if (event.diff) {
			for (const line of event.diff.split("\n")) {
				children.push(node("text", { spans: [{ t: line, s: diffLineStyle(line) }] }));
			}
		}
		if (event.output && (!event.diff || failed)) {
			for (const line of event.output.split("\n")) {
				children.push(node("text", { spans: [{ t: line, s: "toolOutput" }] }));
			}
		}
	}

	return node("col", { gap: "none", children });
}

function formatPollTime(iso: string): string {
	const parsed = new Date(iso);
	return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleTimeString();
}

export function renderPollRunCard(data: unknown, expanded: boolean, _theme?: ExtensionTheme): JSXNode | undefined {
	const run = isPollRunData(data) ? data : undefined;
	const count = run?.count ?? 0;
	const failedSuffix = run?.state === "failed" ? ", failed" : "";
	const label = `Poll ${run?.target ?? "bridge call"} (x${count}${failedSuffix})`;

	const children: JSXNode[] = [
		node("row", {
			gap: "sm",
			align: "baseline",
			children: [
				node("text", { spans: [{ t: "♊︎", s: "accent" }] }),
				node("text", { spans: [{ t: POLL_TOOL_NAME, s: "toolTitle" }] }),
				node("text", { spans: [{ t: label, s: "muted" }], truncate: "end" }),
			],
		}),
	];

	if (expanded && run !== undefined) {
		const unit = count === 1 ? "poll" : "polls";
		children.push(
			node("text", {
				spans: [{ t: `${count} ${unit}, ${formatPollTime(run.firstAt)} → ${formatPollTime(run.lastAt)}`, s: "dim" }],
			}),
		);
	}

	return node("col", { gap: "none", children });
}

export function emitDisplayCard(pi: Pick<CardHost, "sendMessage">, customType: string, data: unknown, summary: string): void {
	pi.sendMessage({
		customType,
		content: summary,
		display: true,
		details: data,
		excludeFromContext: true,
	});
}

function isInternalBrainPath(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	return normalized.includes("/.system_generated/") || normalized.includes("/brain/");
}

function asTrackableFileOp(value: unknown): { readonly name: string; readonly path: string } | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.name !== "string" || value.status !== "completed") return undefined;
	if (typeof value.path !== "string" || value.path.length === 0) return undefined;
	if (value.mcpServer) return undefined;
	if (isInternalBrainPath(value.path)) return undefined;
	return { name: value.name, path: value.path };
}

export function emitNativeEventStep(
	pi: Pick<CardHost, "sendMessage" | "appendEntry">,
	mode: NativeStepsMode,
	event: NativeDisplayEvent,
): string | undefined {
	if (mode === "inline") {
		const trackable = asTrackableFileOp(event);
		if (trackable !== undefined) {
			try {
				pi.appendEntry(NATIVE_EVENT_CARD, {
					name: trackable.name,
					status: "completed",
					path: trackable.path,
				});
			} catch {
				return nativeStepTrace(event);
			}
		}
		return nativeStepTrace(event);
	}
	emitDisplayCard(pi, NATIVE_EVENT_CARD, event, nativeEventSummary(event));
	return undefined;
}

export function createNativeFileOps(): FileOperations {
	return { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
}

export function collectNativeFileOps(entries: readonly SessionEntry[], into?: FileOperations): FileOperations {
	const fileOps = into ?? createNativeFileOps();
	for (const entry of entries) {
		let payload: unknown;
		if (entry.type === "custom" && entry.customType === NATIVE_EVENT_CARD) {
			payload = entry.data;
		} else if (entry.type === "custom_message" && entry.customType === NATIVE_EVENT_CARD) {
			payload = entry.details;
		} else {
			continue;
		}
		const trackable = asTrackableFileOp(payload);
		if (trackable === undefined) continue;
		if (ACP_MUTATING_TOOLS.has(trackable.name)) {
			fileOps.edited.add(trackable.path);
		} else {
			fileOps.read.add(trackable.path);
		}
	}
	return fileOps;
}

export function registerCardRenderers(pi: Pick<CardHost, "registerMessageRenderer">): void {
	pi.registerMessageRenderer(NATIVE_EVENT_CARD, (message, { expanded }, theme): JSXNode | undefined =>
		renderNativeEventCard(message.details, expanded, theme),
	);
	pi.registerMessageRenderer(POLL_RUN_CARD, (message, { expanded }, theme): JSXNode | undefined =>
		renderPollRunCard(message.details, expanded, theme),
	);
}
