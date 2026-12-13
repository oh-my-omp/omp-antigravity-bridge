import { statSync } from "node:fs";
import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext, ExtensionTheme, ToolDefinition, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import type { BridgeLogFn, BridgeSettings, ThinkingTier, TurnOutcome, TurnStatus } from "../contracts.ts";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const MAX_TIMEOUT_MINUTES = 1440;

export const askAntigravityParameters = z.object({
	prompt: z.string().min(1).describe("Self-contained task description for Antigravity (agy). Include all needed context."),
	cwd: z.string().min(1).describe("Absolute workspace path agy runs in. Defaults to current project root.").optional(),
	model: z.string().min(1).describe("Model alias or exact id. Omit for the configured default.").optional(),
	thinking: z
		.enum(["minimal", "low", "medium", "high", "xhigh"])
		.describe("Thinking effort tier for Antigravity. Omit for the configured default.")
		.optional(),
	conversationId: z
		.string()
		.min(1)
		.describe("Optional conversationId from a previous AskAntigravity call to continue that conversation.")
		.optional(),
	timeoutMinutes: z.number().positive().max(MAX_TIMEOUT_MINUTES).describe("Timeout cap in minutes for this one-shot turn.").optional(),
});

export type AskAntigravityParams = (typeof askAntigravityParameters)["_output"];

export interface AskOneshotRequest {
	readonly prompt: string;
	readonly cwd: string;
	readonly model: string;
	readonly thinking: ThinkingTier;
	readonly conversationId?: string;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	readonly onProgress: (text: string) => void;
}

export interface AskOneshotResult {
	readonly text: string;
	readonly outcome: TurnOutcome;
}

export interface AskAntigravityDetails {
	readonly model: string;
	readonly thinking: ThinkingTier;
	readonly cwd: string;
	readonly conversationId?: string;
	readonly status: TurnStatus | "REFUSED";
	readonly durationMs: number;
	readonly error?: string;
}

export interface AskAntigravityDeps {
	readonly getSettings: () => BridgeSettings;
	readonly runOneshotTurn: (request: AskOneshotRequest) => Promise<AskOneshotResult>;
	readonly log?: BridgeLogFn;
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function previewText(text: string): { readonly shown: string; readonly truncated: boolean } {
	const clipped = text.length > PREVIEW_MAX_CHARS ? text.slice(0, PREVIEW_MAX_CHARS) : text;
	const allLines = text.split("\n");
	const lines = clipped.split("\n").slice(0, PREVIEW_MAX_LINES);
	const truncated = text.length > PREVIEW_MAX_CHARS || allLines.length > PREVIEW_MAX_LINES;
	return { shown: lines.join("\n"), truncated };
}

function resultText(result: AgentToolResult<AskAntigravityDetails>): string {
	return result.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
}

function isCircularProvider(provider: string | undefined): boolean {
	return provider === "antigravity" || provider === "agy";
}

function refusedResult(
	message: string,
	details: Omit<AskAntigravityDetails, "status" | "durationMs" | "error">,
): AgentToolResult<AskAntigravityDetails> {
	return {
		isError: true,
		content: [{ type: "text", text: message }],
		details: {
			...details,
			status: "REFUSED",
			durationMs: 0,
			error: message,
		},
	};
}

export function buildAskAntigravityToolDefinition(
	deps: AskAntigravityDeps,
): ToolDefinition<typeof askAntigravityParameters, AskAntigravityDetails> {
	return {
		name: "AskAntigravity",
		label: "Ask Antigravity",
		description:
			"Delegate a self-contained one-shot sub-task to Google Antigravity (agy) via ACP. Use when you want Gemini/Antigravity reasoning or an isolated sub-task without switching the active provider.",
		parameters: askAntigravityParameters,
		renderCall(args: AskAntigravityParams, _options: ToolRenderResultOptions, _theme: ExtensionTheme): JSXNode | undefined {
			const settings = deps.getSettings();
			const model = args.model?.trim() || settings.defaultModel;
			const thinking: ThinkingTier = args.thinking ?? settings.defaultThinking;
			const tags = [`model=${model}`, `thinking=${thinking}`];
			if (args.conversationId) tags.push("continue");
			const preview = previewText(args.prompt ?? "");

			return node("col", {
				gap: "none",
				children: [
					node("row", {
						gap: "sm",
						align: "baseline",
						children: [
							node("text", { spans: [{ t: "AskAntigravity", s: "success" }] }),
							node("text", { spans: [{ t: `[${tags.join(", ")}]`, s: "accent" }] }),
						],
					}),
					preview.shown.length > 0 &&
						node("text", {
							spans: [{ t: `"${preview.shown}"`, s: "muted" }, ...(preview.truncated ? [{ t: " …", s: "dim" }] : [])],
							wrap: "word",
						}),
				],
			});
		},
		renderResult(
			result: AgentToolResult<AskAntigravityDetails>,
			options: ToolRenderResultOptions,
			_theme: ExtensionTheme,
			_args?: AskAntigravityParams,
		): JSXNode | undefined {
			const details = result.details;
			const cancelled = options.cancelled === true;
			const body = resultText(result);

			if (options.isPartial && !cancelled) {
				return node("row", {
					gap: "sm",
					align: "baseline",
					children: [
						node("spinner", {}),
						node("text", { spans: [{ t: "AskAntigravity", s: "success" }] }),
						node("text", { spans: [{ t: body || tr("working…", "处理中…"), s: "muted" }], truncate: "end" }),
					],
				});
			}

			const errored =
				cancelled ||
				result.isError === true ||
				details?.status === "ERROR" ||
				details?.status === "ABORTED" ||
				details?.status === "REFUSED";

			const tags: string[] = [];
			if (details?.model) tags.push(`model=${details.model}`);
			if (details?.thinking) tags.push(`thinking=${details.thinking}`);
			if (details?.conversationId) tags.push(`session=${details.conversationId.slice(0, 8)}`);

			const headerChildren: JSXNode[] = [
				node("text", {
					spans: [
						{
							t: errored ? "✗ AskAntigravity error" : "✓ AskAntigravity",
							s: errored ? "error" : "success",
						},
					],
				}),
				tags.length > 0 && node("text", { spans: [{ t: `[${tags.join(", ")}]`, s: "accent" }] }),
				details !== undefined &&
					details.durationMs > 0 &&
					node("text", { spans: [{ t: `${(details.durationMs / 1000).toFixed(1)}s`, s: "dim" }] }),
			];

			const children: JSXNode[] = [node("row", { gap: "sm", align: "baseline", children: headerChildren })];

			if (body.length > 0) {
				if (options.expanded) {
					children.push(node("md", { text: body }));
				} else {
					const preview = previewText(body);
					children.push(node("text", { spans: [{ t: preview.shown, s: "toolOutput" }], wrap: "word" }));
					if (preview.truncated) {
						children.push(
							node("text", {
								spans: [{ t: tr("… (expand for full output)", "…（展开查看完整输出）"), s: "dim" }],
							}),
						);
					}
				}
			}

			return node("col", { gap: "none", children });
		},
		async execute(
			_toolCallId: string,
			params: AskAntigravityParams,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<AskAntigravityDetails> | undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<AskAntigravityDetails>> {
			const settings = deps.getSettings();
			const model = params.model?.trim() || settings.defaultModel;
			const thinking: ThinkingTier = params.thinking ?? settings.defaultThinking;
			const cwd = params.cwd?.trim() || ctx.cwd || process.cwd();

			if (isCircularProvider(ctx.model?.provider)) {
				return refusedResult(
					tr(
						"Error: AskAntigravity cannot be called when the active provider is already antigravity.",
						"错误：当前活动提供方已是 antigravity，禁止循环调用 AskAntigravity。",
					),
					{ model, thinking, cwd, conversationId: params.conversationId },
				);
			}

			if (settings.readOnly) {
				return refusedResult(
					tr("Error: AskAntigravity is disabled while readOnly mode is enabled.", "错误：只读模式开启时禁用 AskAntigravity。"),
					{ model, thinking, cwd, conversationId: params.conversationId },
				);
			}

			if (model.startsWith("-")) {
				return refusedResult(tr(`Error: invalid model id "${model}".`, `错误：无效的模型 ID "${model}"。`), {
					model,
					thinking,
					cwd,
					conversationId: params.conversationId,
				});
			}

			try {
				if (!statSync(cwd).isDirectory()) {
					return refusedResult(tr(`Error: cwd is not a directory: ${cwd}`, `错误：cwd 不是目录：${cwd}`), {
						model,
						thinking,
						cwd,
						conversationId: params.conversationId,
					});
				}
			} catch {
				return refusedResult(tr(`Error: cwd does not exist: ${cwd}`, `错误：cwd 不存在：${cwd}`), {
					model,
					thinking,
					cwd,
					conversationId: params.conversationId,
				});
			}

			const timeoutMin = params.timeoutMinutes ?? settings.turnTimeoutMin;
			const timeoutMs = Math.max(1000, Math.round(timeoutMin * 60_000));
			const startedAt = Date.now();

			deps.log?.("ask-start", { model, thinking, cwd, continue: Boolean(params.conversationId), timeoutMin }, "info");

			try {
				const result = await deps.runOneshotTurn({
					prompt: params.prompt,
					cwd,
					model,
					thinking,
					conversationId: params.conversationId,
					timeoutMs,
					signal,
					onProgress: (progressText) => {
						onUpdate?.({
							content: [{ type: "text", text: progressText }],
							details: {
								model,
								thinking,
								cwd,
								conversationId: params.conversationId,
								status: "OK",
								durationMs: Date.now() - startedAt,
							},
						});
					},
				});

				const durationMs = Date.now() - startedAt;
				const convId = result.outcome.conversationId ?? params.conversationId;
				const details: AskAntigravityDetails = {
					model,
					thinking,
					cwd,
					conversationId: convId,
					status: result.outcome.status,
					durationMs,
					error: result.outcome.error,
				};

				deps.log?.(
					"ask-end",
					{ status: result.outcome.status, durationMs, conversationId: convId },
					result.outcome.status === "OK" ? "info" : "warn",
				);

				if (result.outcome.status !== "OK") {
					const message =
						result.outcome.error ??
						(result.outcome.status === "ABORTED"
							? tr("Antigravity turn was aborted.", "Antigravity 调用已中止。")
							: tr("Antigravity turn failed.", "Antigravity 调用失败。"));
					const combined = result.text.trim().length > 0 ? `${result.text.trim()}\n\n[${message}]` : message;
					return {
						isError: true,
						content: [{ type: "text", text: combined }],
						details,
					};
				}

				const trimmed = result.text.trim();
				const footer = convId ? `\n\n[agy conversationId: ${convId} - pass as conversationId to continue this conversation]` : "";
				return {
					content: [{ type: "text", text: `${trimmed}${footer}` }],
					details,
				};
			} catch (err) {
				const durationMs = Date.now() - startedAt;
				const message = err instanceof Error ? err.message : String(err);
				deps.log?.("ask-error", { error: message, durationMs }, "error");
				return {
					isError: true,
					content: [{ type: "text", text: `AskAntigravity failed: ${message}` }],
					details: {
						model,
						thinking,
						cwd,
						conversationId: params.conversationId,
						status: "ERROR",
						durationMs,
						error: message,
					},
				};
			}
		},
	};
}

export function createAskAntigravityTool(deps: AskAntigravityDeps): ToolDefinition<typeof askAntigravityParameters, AskAntigravityDetails> {
	return omompTool(buildAskAntigravityToolDefinition(deps));
}
