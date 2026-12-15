import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext, ExtensionTheme, ToolDefinition, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import type { BridgeLogFn, BridgeSettings, ThinkingTier, TurnOutcome, TurnStatus } from "../contracts.ts";
import { describedWithTopics, type ToolTopic, type ToolTopics } from "./topics.ts";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const MAX_TIMEOUT_MINUTES = 1440;

export const PLAN_MODE_GUARD =
	"[READ-ONLY / REVIEW-ONLY MODE] Plan and review only. Do NOT create, edit, write, or delete any files, and do NOT run mutating commands. Provide analysis, findings, or a concrete plan in your final response.";

export const DIGEST_MODE_INSTRUCTION =
	"[COMPACT DIGEST] Respond with a concise, structured digest of key findings, file/line references, and decisions instead of pasting full file contents.";

export type AskExecutionMode = "plan" | "accept-edits";

const ASK_TOPICS: readonly ToolTopic[] = [
	{
		name: "modes",
		when: "before choosing plan or accept-edits, or before sharing this conversation with includeContext",
		body: [
			"# Plan, accept-edits and shared context",
			"",
			"- `accept-edits` lets Antigravity change files in the workspace it runs in. `plan` appends a read-only, review-only guard to the prompt; the guard is an instruction to agy, and the agy CLI does not enforce it.",
			"- While the bridge's `readOnly` setting is on, only `plan` runs; an `accept-edits` call is refused.",
			"- `includeContext` exports this omp conversation as markdown to a temporary file in the workspace (the system temp directory if that fails) and tells agy to read it before the task. The file is removed when the run ends. Agy spends tokens reading it, so share the conversation only when the task needs it; otherwise put the needed context into the prompt.",
		].join("\n"),
	},
	{
		name: "runs",
		when: "before continuing an earlier conversation or starting a background run",
		body: [
			"# Continuation and background runs",
			"",
			"- A finished run ends its answer with `[agy conversationId: <id> - pass as conversationId to continue this conversation]`. Pass that id to the next call to continue the same Antigravity conversation; without it every call starts a new one.",
			"- A foreground run streams progress while it works. A run that fails or is aborted comes back as an error carrying whatever text agy produced.",
			"- A background run returns at once with `Background run <taskId> started (status=running, …)`. Its answer does not come back to this conversation: when it ends, omp shows the user a notification with its status, conversation id and the first 200 characters of the answer. Background runs are refused in print and json modes.",
			"- AskAntigravity is refused while this session's own provider is antigravity, since the session already talks to Antigravity.",
		].join("\n"),
	},
];

const thinkingTierSchema = z.enum(["minimal", "low", "medium", "high", "xhigh"]);

export const askAntigravityParameters = z.object({
	prompt: z.string().min(1).describe("Self-contained task description for Antigravity (agy). Include all needed context."),
	cwd: z.string().min(1).describe("Absolute workspace path agy runs in. Defaults to current project root.").optional(),
	model: z.string().min(1).describe("Model alias or exact id. Omit for the configured default.").optional(),
	thinking: thinkingTierSchema.describe("Thinking effort tier for Antigravity. Omit for the configured default.").optional(),
	effort: thinkingTierSchema
		.describe("Alias for thinking (agy effort tier). Pass one of thinking or effort; passing different values is an error.")
		.optional(),
	mode: z
		.enum(["plan", "accept-edits"])
		.describe("Execution mode: plan (read-only/review-only guardrails, allowed in readOnly) or accept-edits (refused in readOnly).")
		.optional(),
	digest: z
		.boolean()
		.describe("Request compact digest output instead of full file contents. Defaults true for plan, false for accept-edits.")
		.optional(),
	conversationId: z
		.string()
		.min(1)
		.describe("Optional conversationId from a previous AskAntigravity call to continue that conversation.")
		.optional(),
	timeoutMinutes: z
		.number()
		.positive()
		.max(MAX_TIMEOUT_MINUTES)
		.describe(
			`Timeout cap in minutes for this one-shot turn, at most ${MAX_TIMEOUT_MINUTES}. Defaults to the bridge's turnTimeoutMin setting.`,
		)
		.optional(),
	includeContext: z
		.boolean()
		.describe("When true, export current session context to a temporary markdown file and point Antigravity at it.")
		.optional(),
	background: z.boolean().describe("When true, start the delegation in the background and return a task handle immediately.").optional(),
});

export type AskAntigravityParams = (typeof askAntigravityParameters)["_output"];

export interface AskOneshotRequest {
	readonly prompt: string;
	readonly cwd: string;
	readonly model: string;
	readonly thinking: ThinkingTier;
	readonly mode: AskExecutionMode;
	readonly digest: boolean;
	readonly includeContext: boolean;
	readonly conversationId?: string;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	readonly onProgress: (text: string) => void;
}

export interface AskOneshotResult {
	readonly text: string;
	readonly outcome: TurnOutcome;
}

export interface AskBackgroundRequest extends Omit<AskOneshotRequest, "signal" | "onProgress"> {
	readonly contextFile?: string;
	readonly cleanup?: () => void;
}

export interface AskBackgroundHandle {
	readonly taskId: string;
	readonly conversationId?: string;
	readonly status?: "running" | "queued";
	readonly message?: string;
}

export interface AskAntigravityDetails {
	readonly model: string;
	readonly thinking: ThinkingTier;
	readonly mode?: AskExecutionMode;
	readonly digest?: boolean;
	readonly includeContext?: boolean;
	readonly background?: boolean;
	readonly taskId?: string;
	readonly cwd: string;
	readonly conversationId?: string;
	readonly status: TurnStatus | "REFUSED" | "BACKGROUND";
	readonly durationMs: number;
	readonly error?: string;
}

export interface AskAntigravityDeps {
	readonly getSettings: () => BridgeSettings;
	readonly runOneshotTurn: (request: AskOneshotRequest) => Promise<AskOneshotResult>;
	readonly exportContextMarkdown?: (ctx: ExtensionContext) => string | undefined;
	readonly contextDir?: string;
	readonly startBackgroundTurn?: (request: AskBackgroundRequest) => Promise<AskBackgroundHandle> | AskBackgroundHandle;
	readonly log?: BridgeLogFn;
}

export function buildAskPrompt(options: {
	readonly prompt: string;
	readonly mode: AskExecutionMode;
	readonly digest: boolean;
	readonly contextFile?: string;
}): string {
	const sections: string[] = [];
	if (options.contextFile) {
		sections.push(
			`The full conversation context (as markdown) is at: ${options.contextFile}\nRead that file first for context, then complete the task below.\n\n---`,
		);
	}
	if (options.digest) {
		sections.push(DIGEST_MODE_INSTRUCTION);
	}
	sections.push(options.prompt);
	if (options.mode === "plan") {
		sections.push(PLAN_MODE_GUARD);
	}
	return sections.join("\n\n");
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

function stageContextFile(markdown: string, preferredDir: string): { readonly filePath: string; readonly cleanup: () => void } {
	const fileName = `.ask-context-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.md`;
	const tryWrite = (dir: string): string => {
		mkdirSync(dir, { recursive: true });
		const target = path.join(dir, fileName);
		writeFileSync(target, markdown, { mode: 0o600 });
		return target;
	};

	let filePath: string;
	try {
		filePath = tryWrite(preferredDir);
	} catch {
		filePath = tryWrite(os.tmpdir());
	}

	let cleaned = false;
	const cleanup = (): void => {
		if (cleaned) return;
		cleaned = true;
		try {
			rmSync(filePath, { force: true });
		} catch {}
	};

	return { filePath, cleanup };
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

export type AskAntigravityToolDefinition = ToolDefinition<typeof askAntigravityParameters, AskAntigravityDetails> & ToolTopics;

export function buildAskAntigravityToolDefinition(deps: AskAntigravityDeps): AskAntigravityToolDefinition {
	return {
		name: "AskAntigravity",
		label: "Ask Antigravity",
		...describedWithTopics(
			"AskAntigravity",
			"Delegate a self-contained sub-task to Google Antigravity (agy) and get its answer back.",
			ASK_TOPICS,
		),
		parameters: askAntigravityParameters,
		renderCall(args: AskAntigravityParams, _options: ToolRenderResultOptions, _theme: ExtensionTheme): JSXNode | undefined {
			const settings = deps.getSettings();
			const model = args.model?.trim() || settings.defaultModel;
			const thinking: ThinkingTier = args.thinking ?? args.effort ?? settings.defaultThinking;
			const mode: AskExecutionMode = args.mode ?? "accept-edits";
			const useDigest = typeof args.digest === "boolean" ? args.digest : mode === "plan";

			const tags = [`model=${model}`, `thinking=${thinking}`];
			if (mode !== "accept-edits") tags.push(`mode=${mode}`);
			if (useDigest) tags.push("digest");
			if (args.conversationId) tags.push("continue");
			if (args.includeContext) tags.push("context=full");
			if (args.background) tags.push("bg");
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
			const isBackground = details?.status === "BACKGROUND";

			const tags: string[] = [];
			if (details?.model) tags.push(`model=${details.model}`);
			if (details?.thinking) tags.push(`thinking=${details.thinking}`);
			if (details?.mode && details.mode !== "accept-edits") tags.push(`mode=${details.mode}`);
			if (details?.digest) tags.push("digest");
			if (details?.includeContext) tags.push("context=full");
			if (details?.background || isBackground) tags.push("bg");
			if (details?.taskId) tags.push(`task=${details.taskId}`);
			if (details?.conversationId) tags.push(`session=${details.conversationId.slice(0, 8)}`);

			const statusLabel = errored ? "✗ AskAntigravity error" : isBackground ? "◉ AskAntigravity" : "✓ AskAntigravity";

			const headerChildren: JSXNode[] = [
				node("text", {
					spans: [
						{
							t: statusLabel,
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
			const mode: AskExecutionMode = params.mode ?? "accept-edits";
			const useDigest = typeof params.digest === "boolean" ? params.digest : mode === "plan";
			const cwd = params.cwd?.trim() || ctx.cwd || process.cwd();
			const initialThinking: ThinkingTier = params.thinking ?? params.effort ?? settings.defaultThinking;
			const baseDetails = {
				model,
				thinking: initialThinking,
				mode,
				digest: useDigest,
				includeContext: false,
				background: Boolean(params.background),
				cwd,
				conversationId: params.conversationId,
			};

			if (isCircularProvider(ctx.model?.provider)) {
				return refusedResult(
					tr(
						"Error: AskAntigravity cannot be called when the active provider is already antigravity.",
						"错误：当前活动提供方已是 antigravity，禁止循环调用 AskAntigravity。",
					),
					baseDetails,
				);
			}

			if (params.thinking !== undefined && params.effort !== undefined && params.thinking !== params.effort) {
				return refusedResult(
					tr(
						"Error: thinking and effort are synonyms for the same knob; pass one, not both with different values.",
						"错误：thinking 与 effort 表示同一思考档位，请仅传递其一或保持一致。",
					),
					baseDetails,
				);
			}

			if (settings.readOnly && mode !== "plan") {
				return refusedResult(
					tr(
						'Error: AskAntigravity accept-edits mode is disabled while readOnly mode is enabled. Use mode: "plan" or disable readOnly.',
						'错误：只读模式开启时禁用 AskAntigravity 的 accept-edits 模式，请改用 mode: "plan" 或关闭只读模式。',
					),
					baseDetails,
				);
			}

			if (model.startsWith("-")) {
				return refusedResult(tr(`Error: invalid model id "${model}".`, `错误：无效的模型 ID "${model}"。`), baseDetails);
			}

			try {
				if (!statSync(cwd).isDirectory()) {
					return refusedResult(tr(`Error: cwd is not a directory: ${cwd}`, `错误：cwd 不是目录：${cwd}`), baseDetails);
				}
			} catch {
				return refusedResult(tr(`Error: cwd does not exist: ${cwd}`, `错误：cwd 不存在：${cwd}`), baseDetails);
			}

			const timeoutMin = params.timeoutMinutes ?? settings.turnTimeoutMin;
			const timeoutMs = Math.max(1000, Math.round(timeoutMin * 60_000));
			const startedAt = Date.now();
			const thinking: ThinkingTier = initialThinking;

			let stagedContext: { readonly filePath: string; readonly cleanup: () => void } | undefined;
			if (params.includeContext) {
				try {
					const exported = deps.exportContextMarkdown?.(ctx)?.trim();
					if (exported && exported.length > 0) {
						stagedContext = stageContextFile(exported, deps.contextDir ?? cwd);
					}
				} catch {
					stagedContext = undefined;
				}
			}

			const hasContextFile = stagedContext !== undefined;
			const effectivePrompt = buildAskPrompt({
				prompt: params.prompt,
				mode,
				digest: useDigest,
				contextFile: stagedContext?.filePath,
			});

			if (params.background) {
				if (ctx.mode === "print" || ctx.mode === "json") {
					stagedContext?.cleanup();
					return refusedResult(
						tr(
							"Error: background mode is not available in print or json mode; call again without background.",
							"错误：print 或 json 模式下不可用后台模式，请去掉 background 参数重试。",
						),
						{ ...baseDetails, includeContext: hasContextFile },
					);
				}

				deps.log?.(
					"ask-start",
					{
						model,
						thinking,
						mode,
						digest: useDigest,
						includeContext: hasContextFile,
						background: true,
						cwd,
						continue: Boolean(params.conversationId),
						timeoutMin,
					},
					"info",
				);

				if (deps.startBackgroundTurn) {
					try {
						const handle = await deps.startBackgroundTurn({
							prompt: effectivePrompt,
							cwd,
							model,
							thinking,
							mode,
							digest: useDigest,
							includeContext: hasContextFile,
							conversationId: params.conversationId,
							timeoutMs,
							contextFile: stagedContext?.filePath,
							cleanup: stagedContext?.cleanup,
						});
						const convId = handle.conversationId ?? params.conversationId;
						const taskStatus = handle.status ?? "running";
						const message =
							handle.message ??
							`Background run ${handle.taskId} started (status=${taskStatus}, model=${model}${convId ? `, conversationId=${convId}` : ""}).`;
						return {
							content: [{ type: "text", text: message }],
							details: {
								model,
								thinking,
								mode,
								digest: useDigest,
								includeContext: hasContextFile,
								background: true,
								taskId: handle.taskId,
								cwd,
								conversationId: convId,
								status: "BACKGROUND",
								durationMs: Date.now() - startedAt,
							},
						};
					} catch (err) {
						stagedContext?.cleanup();
						const durationMs = Date.now() - startedAt;
						const message = err instanceof Error ? err.message : String(err);
						deps.log?.("ask-error", { error: message, background: true, durationMs }, "error");
						return {
							isError: true,
							content: [{ type: "text", text: `AskAntigravity background start failed: ${message}` }],
							details: {
								model,
								thinking,
								mode,
								digest: useDigest,
								includeContext: hasContextFile,
								background: true,
								cwd,
								conversationId: params.conversationId,
								status: "ERROR",
								durationMs,
								error: message,
							},
						};
					}
				}

				const taskId = `agy-bg-${randomBytes(4).toString("hex")}`;
				const cleanupLater = stagedContext?.cleanup;
				void deps
					.runOneshotTurn({
						prompt: effectivePrompt,
						cwd,
						model,
						thinking,
						mode,
						digest: useDigest,
						includeContext: hasContextFile,
						conversationId: params.conversationId,
						timeoutMs,
						signal: undefined,
						onProgress: () => {},
					})
					.then((bgResult) => {
						deps.log?.(
							"ask-bg-end",
							{
								taskId,
								status: bgResult.outcome.status,
								conversationId: bgResult.outcome.conversationId ?? params.conversationId,
								durationMs: Date.now() - startedAt,
							},
							bgResult.outcome.status === "OK" ? "info" : "warn",
						);
					})
					.catch((err) => {
						deps.log?.(
							"ask-bg-error",
							{ taskId, error: err instanceof Error ? err.message : String(err), durationMs: Date.now() - startedAt },
							"error",
						);
					})
					.finally(() => {
						cleanupLater?.();
					});

				return {
					content: [
						{
							type: "text",
							text: `Background run ${taskId} started (status=running, model=${model}${params.conversationId ? `, conversationId=${params.conversationId}` : ""}).`,
						},
					],
					details: {
						model,
						thinking,
						mode,
						digest: useDigest,
						includeContext: hasContextFile,
						background: true,
						taskId,
						cwd,
						conversationId: params.conversationId,
						status: "BACKGROUND",
						durationMs: Date.now() - startedAt,
					},
				};
			}

			deps.log?.(
				"ask-start",
				{
					model,
					thinking,
					mode,
					digest: useDigest,
					includeContext: hasContextFile,
					background: false,
					cwd,
					continue: Boolean(params.conversationId),
					timeoutMin,
				},
				"info",
			);

			try {
				const result = await deps.runOneshotTurn({
					prompt: effectivePrompt,
					cwd,
					model,
					thinking,
					mode,
					digest: useDigest,
					includeContext: hasContextFile,
					conversationId: params.conversationId,
					timeoutMs,
					signal,
					onProgress: (progressText) => {
						onUpdate?.({
							content: [{ type: "text", text: progressText }],
							details: {
								model,
								thinking,
								mode,
								digest: useDigest,
								includeContext: hasContextFile,
								background: false,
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
					mode,
					digest: useDigest,
					includeContext: hasContextFile,
					background: false,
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
						mode,
						digest: useDigest,
						includeContext: hasContextFile,
						background: false,
						cwd,
						conversationId: params.conversationId,
						status: "ERROR",
						durationMs,
						error: message,
					},
				};
			} finally {
				stagedContext?.cleanup();
			}
		},
	};
}

export function createAskAntigravityTool(deps: AskAntigravityDeps): AskAntigravityToolDefinition {
	return omompTool(buildAskAntigravityToolDefinition(deps));
}
