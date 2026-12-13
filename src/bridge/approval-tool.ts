import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ToolApprovalDecision, ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { ApprovalPolicy } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { omompTool, verbatim } from "../../omomp-shared/tool-entry.ts";
import type { ApprovalModeChoice } from "../contracts.ts";

export const OMP_APPROVAL_TOOL_NAME = "antigravity_native_approval";

const EXEC_NATIVE_TOOL = "run_command";
const MAX_CONTENT_CHARS = 600;
const MAX_DIFF_LINES = 40;
const MAX_ROW_DETAIL_CHARS = 200;

export const APPROVAL_TOOL_PARAMETERS = z.object({
	tool: z.string().describe("Antigravity native tool awaiting approval."),
	command: verbatim(z.string()).optional(),
	cwd: verbatim(z.string()).optional(),
	path: verbatim(z.string()).optional(),
	content: verbatim(z.string()).optional(),
	edits: z
		.array(
			z.object({
				oldText: verbatim(z.string()).optional(),
				newText: verbatim(z.string()).optional(),
			}),
		)
		.optional(),
	__agyTicket: z.string().describe("Internal approval ticket. Never fabricate."),
});

export type ApprovalToolParams = z.infer<typeof APPROVAL_TOOL_PARAMETERS>;

export interface ApprovalToolDetails {
	readonly gate: "allow";
	readonly native: string;
}

export interface ApprovalToolDeps {
	readonly getCwd: () => string;
	readonly askMode: () => ApprovalModeChoice;
	readonly hostPolicies?: () => Readonly<Record<string, ApprovalPolicy>> | undefined;
	readonly verifyTicket: (ticket: string) => boolean;
}

export interface ApprovalToolDefinition extends ToolDefinition<typeof APPROVAL_TOOL_PARAMETERS, ApprovalToolDetails> {
	readonly formatApprovalDetails: (args: unknown) => string[];
}

interface ParsedApprovalArgs {
	readonly tool: string;
	readonly command?: string;
	readonly cwd?: string;
	readonly path?: string;
	readonly content?: string;
	readonly edits: readonly { readonly oldText: string; readonly newText: string }[];
	readonly ticket: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseApprovalArgs(args: unknown): ParsedApprovalArgs {
	const record = isPlainRecord(args) ? args : {};
	const edits = Array.isArray(record.edits)
		? record.edits.filter(isPlainRecord).map((edit) => ({
				oldText: asOptionalString(edit.oldText) ?? "",
				newText: asOptionalString(edit.newText) ?? "",
			}))
		: [];
	return {
		tool: asOptionalString(record.tool) ?? "",
		command: asOptionalString(record.command),
		cwd: asOptionalString(record.cwd),
		path: asOptionalString(record.path),
		content: asOptionalString(record.content),
		edits,
		ticket: asOptionalString(record.__agyTicket) ?? "",
	};
}

function mirroredBuiltin(args: ParsedApprovalArgs): "bash" | "edit" | "write" {
	if (args.tool === EXEC_NATIVE_TOOL) return "bash";
	return args.edits.length > 0 ? "edit" : "write";
}

function resolveApprovalDecision(
	args: unknown,
	mode: ApprovalModeChoice,
	hostPolicies: ApprovalToolDeps["hostPolicies"],
): ToolApprovalDecision {
	const parsed = parseApprovalArgs(args);
	const tier: ToolTier = parsed.tool === EXEC_NATIVE_TOOL ? "exec" : "write";
	switch (mode) {
		case "deny":
			return { tier, policy: "deny", reason: "approvals.mode is deny" };
		case "allow":
			return { tier, policy: "allow" };
		case "ask":
			return { tier, policy: "prompt" };
		case "inherit": {
			const policies = hostPolicies?.();
			if (!policies || policies[OMP_APPROVAL_TOOL_NAME] !== undefined) return tier;
			const builtin = mirroredBuiltin(parsed);
			const policy = policies[builtin];
			return policy ? { tier, policy, reason: `tools.approval.${builtin}` } : tier;
		}
	}
}

function truncateText(text: string, maxChars: number): string {
	return text.length <= maxChars ? text : `${text.slice(0, maxChars)}… (${text.length - maxChars} more chars)`;
}

function formatShortDiff(edits: ParsedApprovalArgs["edits"]): string[] {
	const lines: string[] = [];
	edits.forEach((edit, index) => {
		if (edits.length > 1) lines.push(`@@ edit ${index + 1}/${edits.length}`);
		if (edit.oldText !== "") {
			for (const line of edit.oldText.split("\n")) lines.push(`-${line}`);
		}
		if (edit.newText !== "") {
			for (const line of edit.newText.split("\n")) lines.push(`+${line}`);
		}
	});
	if (lines.length <= MAX_DIFF_LINES) return lines;
	return [...lines.slice(0, MAX_DIFF_LINES), `… (${lines.length - MAX_DIFF_LINES} more lines)`];
}

export function formatApprovalDetails(args: unknown): string[] {
	const parsed = parseApprovalArgs(args);
	const lines = [`Antigravity native tool: ${parsed.tool || "(unknown)"}`];
	if (parsed.tool === EXEC_NATIVE_TOOL) {
		lines.push(`Command: ${parsed.command ?? "(missing)"}`);
		if (parsed.cwd) lines.push(`Cwd: ${parsed.cwd}`);
		return lines;
	}
	lines.push(`File: ${parsed.path ?? "(missing)"}`);
	if (parsed.edits.length > 0) {
		lines.push("Diff:", ...formatShortDiff(parsed.edits));
	} else if (parsed.content !== undefined) {
		lines.push(`Content:\n${truncateText(parsed.content, MAX_CONTENT_CHARS)}`);
	}
	return lines;
}

function resolveCacheTargets(args: unknown, getCwd: () => string): readonly string[] | undefined {
	const parsed = parseApprovalArgs(args);
	if (parsed.tool === EXEC_NATIVE_TOOL || parsed.path === undefined) return undefined;
	const key = approvalTargetKey(getCwd(), parsed.path);
	return key === undefined ? undefined : [key];
}

function renderApprovalCall(args: ApprovalToolParams): JSXNode | undefined {
	const parsed = parseApprovalArgs(args);
	const detail = parsed.tool === EXEC_NATIVE_TOOL ? parsed.command?.split(/\r?\n/, 1)[0]?.trim() : parsed.path?.trim();
	const spans: Array<{ readonly t: string; readonly s: string }> = [
		{ t: `Antigravity ${parsed.tool || "approval"}`, s: "toolTitle strong" },
	];
	if (detail) {
		spans.push({ t: ` ${detail.slice(0, MAX_ROW_DETAIL_CHARS)}`, s: "muted" });
	}
	return jsx("text", { spans });
}

export function createApprovalToolCall(
	native: string,
	input: Readonly<Record<string, unknown>>,
	ticket: string,
): { readonly name: string; readonly args: Record<string, unknown> } {
	return {
		name: OMP_APPROVAL_TOOL_NAME,
		args: { tool: native, ...input, __agyTicket: ticket },
	};
}

export function buildApprovalToolDefinition(deps: ApprovalToolDeps): ApprovalToolDefinition {
	return {
		name: OMP_APPROVAL_TOOL_NAME,
		label: "Antigravity approval",
		description:
			"Internal approval round-trip for Antigravity's own tool calls. The bridge issues these calls itself; never call this tool.",
		parameters: APPROVAL_TOOL_PARAMETERS,
		loadMode: "essential",
		approval: (args) => resolveApprovalDecision(args, deps.askMode(), deps.hostPolicies),
		formatApprovalDetails,
		approvalCacheTargets: (args) => resolveCacheTargets(args, deps.getCwd),
		renderCall: (args): JSXNode | undefined => renderApprovalCall(args),
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<ApprovalToolDetails>> {
			const parsed = parseApprovalArgs(params);
			const native = parsed.tool || "unknown";
			if (!parsed.ticket || !deps.verifyTicket(parsed.ticket)) {
				throw new Error(`approval gate: unrecognized or stale approval ticket; refusing to decide (${native}).`);
			}
			if (signal?.aborted) {
				throw new Error(`approval gate aborted before a decision was reached (${native}).`);
			}
			return {
				content: [
					{
						type: "text",
						text: `Approved by approval gate: ${native}. No local execution happened; the tool runs in the Antigravity agent loop.`,
					},
				],
				details: { gate: "allow", native },
			};
		},
	};
}

export function createApprovalTool(deps: ApprovalToolDeps): ApprovalToolDefinition {
	return omompTool<ApprovalToolDefinition>(buildApprovalToolDefinition(deps));
}
