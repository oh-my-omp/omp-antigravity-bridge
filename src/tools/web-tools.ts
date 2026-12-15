import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext, ExtensionTheme, ToolDefinition, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import type { BridgeLogFn, BridgeSettings, TurnOutcome, TurnStatus } from "../contracts.ts";
import { describedWithTopics, type ToolTopic, type ToolTopics } from "./topics.ts";

const MAX_QUERY_CHARS = 2000;
const DEFAULT_WEB_TIMEOUT_MS = 120_000;
const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const ALLOWED_NATIVE_WEB_TOOLS: ReadonlySet<string> = new Set(["search_web", "read_url_content"]);

export type WebGatedTool = "search_web" | "read_url_content";

function verificationTopic(tool: "agy_web_search" | "agy_read_url", gatedTool: WebGatedTool): ToolTopic {
	return {
		name: "verification",
		when: "before relying on an answer, or when a call fails as unverified or refused",
		body: [
			`# How ${tool} runs and is verified`,
			"",
			"- Each call runs a one-shot Antigravity turn with the bridge's default model and consumes your Antigravity quota.",
			`- Antigravity may use only its native \`search_web\` and \`read_url_content\` tools. The answer is accepted only after a completed \`${gatedTool}\` step was observed; an answer without one fails as unverified, and any other tool use fails the call.`,
			`- The turn stops after ${DEFAULT_WEB_TIMEOUT_MS / 60_000} minutes, or after the bridge's \`turnTimeoutMin\` if that is shorter.`,
			`- Use it from sessions whose provider is not Antigravity. While the session's provider is antigravity the call is refused; use native \`${gatedTool}\` there.`,
		].join("\n"),
	};
}

export interface ObservedWebToolStep {
	readonly name: string;
	readonly status: "started" | "completed" | "failed";
	readonly mcpServer?: string;
}

export interface WebTurnRequest {
	readonly prompt: string;
	readonly gatedTool: WebGatedTool;
	readonly cwd: string;
	readonly model: string;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	readonly onProgress: (text: string) => void;
}

export interface WebTurnResult {
	readonly text: string;
	readonly outcome: TurnOutcome;
	readonly steps: readonly ObservedWebToolStep[];
}

export interface AgyWebToolDetails {
	readonly tool: "agy_web_search" | "agy_read_url";
	readonly gatedTool: WebGatedTool;
	readonly target: string;
	readonly domain?: string;
	readonly focus?: string;
	readonly model: string;
	readonly verified: boolean;
	readonly observedTools: readonly string[];
	readonly status: TurnStatus | "REFUSED" | "UNVERIFIED";
	readonly durationMs: number;
	readonly error?: string;
}

export interface AgyWebToolsDeps {
	readonly getSettings: () => BridgeSettings;
	readonly runWebTurn: (request: WebTurnRequest) => Promise<WebTurnResult>;
	readonly timeoutMs?: number;
	readonly log?: BridgeLogFn;
}

export const agyWebSearchParameters = z.object({
	query: z.string().min(1).describe(`What to search for on the live web. Max ${MAX_QUERY_CHARS} characters.`),
	domain: z.string().min(1).describe("Optional domain to prioritize or restrict search results to.").optional(),
});

export type AgyWebSearchParams = (typeof agyWebSearchParameters)["_output"];

export const agyReadUrlParameters = z.object({
	url: z.string().min(1).describe("Absolute http:// or https:// URL to read."),
	focus: z.string().min(1).describe("Optional focus topic or section to extract from the page.").optional(),
});

export type AgyReadUrlParams = (typeof agyReadUrlParameters)["_output"];

export type AgyWebSearchToolDefinition = ToolDefinition<typeof agyWebSearchParameters, AgyWebToolDetails> & ToolTopics;
export type AgyReadUrlToolDefinition = ToolDefinition<typeof agyReadUrlParameters, AgyWebToolDetails> & ToolTopics;

export type WebStepVerification =
	| { readonly ok: true; readonly observedTools: readonly string[] }
	| { readonly ok: false; readonly kind: "disallowed" | "unverified"; readonly reason: string; readonly observedTools: readonly string[] };

export function verifyWebTurnSteps(steps: readonly ObservedWebToolStep[], gatedTool: WebGatedTool): WebStepVerification {
	const observedSet = new Set<string>();
	let gatedToolCompleted = false;

	for (const step of steps) {
		observedSet.add(step.name);
		const isNative = !step.mcpServer || step.mcpServer.trim().length === 0;
		const isAllowed = isNative && ALLOWED_NATIVE_WEB_TOOLS.has(step.name);
		if (!isAllowed) {
			if (step.status === "started" || step.status === "completed") {
				return {
					ok: false,
					kind: "disallowed",
					reason: `Antigravity web agent used a disallowed tool: ${step.name}`,
					observedTools: [...observedSet],
				};
			}
			continue;
		}
		if (step.name === gatedTool && step.status === "completed") {
			gatedToolCompleted = true;
		}
	}

	const observedTools = [...observedSet];
	if (!gatedToolCompleted) {
		return {
			ok: false,
			kind: "unverified",
			reason: `Antigravity returned an answer without an observed ${gatedTool} step; refusing it as unverified`,
			observedTools,
		};
	}

	return { ok: true, observedTools };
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

function resultText(result: AgentToolResult<AgyWebToolDetails>): string {
	return result.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
}

function isCircularProvider(provider: string | undefined): boolean {
	return provider === "antigravity" || provider === "agy";
}

function refusedWebResult(
	message: string,
	details: Omit<AgyWebToolDetails, "verified" | "observedTools" | "status" | "durationMs" | "error">,
): AgentToolResult<AgyWebToolDetails> {
	return {
		isError: true,
		content: [{ type: "text", text: message }],
		details: {
			...details,
			verified: false,
			observedTools: [],
			status: "REFUSED",
			durationMs: 0,
			error: message,
		},
	};
}

function renderWebResult(
	toolName: "agy_web_search" | "agy_read_url",
	result: AgentToolResult<AgyWebToolDetails>,
	options: ToolRenderResultOptions,
): JSXNode {
	const details = result.details;
	const cancelled = options.cancelled === true;
	const body = resultText(result);

	if (options.isPartial && !cancelled) {
		const fallback = toolName === "agy_web_search" ? tr("searching…", "搜索中…") : tr("reading…", "读取中…");
		return node("row", {
			gap: "sm",
			align: "baseline",
			children: [
				node("spinner", {}),
				node("text", { spans: [{ t: toolName, s: "success" }] }),
				node("text", { spans: [{ t: body || fallback, s: "muted" }], truncate: "end" }),
			],
		});
	}

	const errored =
		cancelled ||
		result.isError === true ||
		details?.status === "ERROR" ||
		details?.status === "ABORTED" ||
		details?.status === "REFUSED" ||
		details?.status === "UNVERIFIED";

	const tags: string[] = [];
	if (details?.verified) tags.push(`verified:${details.gatedTool}`);
	else if (details?.status === "UNVERIFIED") tags.push("unverified");
	if (details?.domain) tags.push(`domain=${details.domain}`);
	if (details?.target) {
		const shortTarget = details.target.length > 64 ? `${details.target.slice(0, 64)}…` : details.target;
		tags.push(shortTarget);
	}

	const headerChildren: JSXNode[] = [
		node("text", {
			spans: [
				{
					t: errored ? `✗ ${toolName} error` : `✓ ${toolName}`,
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
}

async function executeGatedWebTurn(options: {
	readonly deps: AgyWebToolsDeps;
	readonly toolName: "agy_web_search" | "agy_read_url";
	readonly gatedTool: WebGatedTool;
	readonly failurePrefix: string;
	readonly target: string;
	readonly prompt: string;
	readonly domain?: string;
	readonly focus?: string;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<AgyWebToolDetails> | undefined;
	readonly ctx: ExtensionContext;
}): Promise<AgentToolResult<AgyWebToolDetails>> {
	const { deps, toolName, gatedTool, failurePrefix, target, prompt, domain, focus, signal, onUpdate, ctx } = options;
	const settings = deps.getSettings();
	const model = settings.defaultModel;
	const cwd = ctx.cwd || process.cwd();
	const timeoutMs = deps.timeoutMs ?? Math.min(DEFAULT_WEB_TIMEOUT_MS, Math.max(1000, Math.round(settings.turnTimeoutMin * 60_000)));
	const startedAt = Date.now();

	deps.log?.("web-run-start", { tool: toolName, gatedTool, model, domain, hasFocus: Boolean(focus) }, "info");

	try {
		const result = await deps.runWebTurn({
			prompt,
			gatedTool,
			cwd,
			model,
			timeoutMs,
			signal,
			onProgress: (progressText) => {
				onUpdate?.({
					content: [{ type: "text", text: progressText }],
					details: {
						tool: toolName,
						gatedTool,
						target,
						domain,
						focus,
						model,
						verified: false,
						observedTools: [],
						status: "OK",
						durationMs: Date.now() - startedAt,
					},
				});
			},
		});

		const durationMs = Date.now() - startedAt;
		const verification = verifyWebTurnSteps(result.steps, gatedTool);

		if (result.outcome.status !== "OK") {
			const errorMessage =
				result.outcome.error ??
				(result.outcome.status === "ABORTED"
					? tr("web run aborted", "网页调用已中止")
					: tr("Antigravity web run failed", "Antigravity 网页调用失败"));
			const fullError = `${failurePrefix}: ${errorMessage}`;
			deps.log?.("web-run-failed", { tool: toolName, gatedTool, status: result.outcome.status, error: errorMessage, durationMs }, "warn");
			return {
				isError: true,
				content: [{ type: "text", text: fullError }],
				details: {
					tool: toolName,
					gatedTool,
					target,
					domain,
					focus,
					model,
					verified: false,
					observedTools: verification.observedTools,
					status: result.outcome.status,
					durationMs,
					error: fullError,
				},
			};
		}

		if (!verification.ok) {
			const fullError = `${failurePrefix}: ${verification.reason}`;
			deps.log?.(
				"web-run-unverified",
				{ tool: toolName, gatedTool, kind: verification.kind, observedTools: verification.observedTools, durationMs },
				"warn",
			);
			return {
				isError: true,
				content: [{ type: "text", text: fullError }],
				details: {
					tool: toolName,
					gatedTool,
					target,
					domain,
					focus,
					model,
					verified: false,
					observedTools: verification.observedTools,
					status: verification.kind === "unverified" ? "UNVERIFIED" : "REFUSED",
					durationMs,
					error: fullError,
				},
			};
		}

		const trimmed = result.text.trim();
		if (trimmed.length === 0) {
			const fullError = `${failurePrefix}: Antigravity web run produced no answer`;
			deps.log?.("web-run-empty", { tool: toolName, gatedTool, durationMs }, "warn");
			return {
				isError: true,
				content: [{ type: "text", text: fullError }],
				details: {
					tool: toolName,
					gatedTool,
					target,
					domain,
					focus,
					model,
					verified: true,
					observedTools: verification.observedTools,
					status: "ERROR",
					durationMs,
					error: fullError,
				},
			};
		}

		deps.log?.("web-run-ok", { tool: toolName, gatedTool, durationMs }, "info");
		return {
			content: [{ type: "text", text: trimmed }],
			details: {
				tool: toolName,
				gatedTool,
				target,
				domain,
				focus,
				model,
				verified: true,
				observedTools: verification.observedTools,
				status: "OK",
				durationMs,
			},
		};
	} catch (err) {
		const durationMs = Date.now() - startedAt;
		const message = err instanceof Error ? err.message : String(err);
		const fullError = `${failurePrefix}: ${message}`;
		deps.log?.("web-run-error", { tool: toolName, gatedTool, error: message, durationMs }, "error");
		return {
			isError: true,
			content: [{ type: "text", text: fullError }],
			details: {
				tool: toolName,
				gatedTool,
				target,
				domain,
				focus,
				model,
				verified: false,
				observedTools: [],
				status: "ERROR",
				durationMs,
				error: fullError,
			},
		};
	}
}

export function buildAgyWebSearchToolDefinition(deps: AgyWebToolsDeps): AgyWebSearchToolDefinition {
	return {
		name: "agy_web_search",
		label: "Antigravity Web Search",
		...describedWithTopics(
			"agy_web_search",
			"Search the live web through Google Antigravity for a cited answer when you need current info.",
			[verificationTopic("agy_web_search", "search_web")],
		),
		parameters: agyWebSearchParameters,
		renderCall(args: AgyWebSearchParams, _options: ToolRenderResultOptions, _theme: ExtensionTheme): JSXNode | undefined {
			const tags: string[] = [];
			if (args.domain?.trim()) tags.push(`domain=${args.domain.trim()}`);
			const preview = previewText(args.query ?? "");
			return node("col", {
				gap: "none",
				children: [
					node("row", {
						gap: "sm",
						align: "baseline",
						children: [
							node("text", { spans: [{ t: "agy_web_search", s: "success" }] }),
							tags.length > 0 && node("text", { spans: [{ t: `[${tags.join(", ")}]`, s: "accent" }] }),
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
			result: AgentToolResult<AgyWebToolDetails>,
			options: ToolRenderResultOptions,
			_theme: ExtensionTheme,
			_args?: AgyWebSearchParams,
		): JSXNode | undefined {
			return renderWebResult("agy_web_search", result, options);
		},
		async execute(
			_toolCallId: string,
			params: AgyWebSearchParams,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<AgyWebToolDetails> | undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<AgyWebToolDetails>> {
			const settings = deps.getSettings();
			const query = params.query.trim();
			const domain = params.domain?.trim() || undefined;
			const baseDetails = {
				tool: "agy_web_search" as const,
				gatedTool: "search_web" as const,
				target: query,
				domain,
				model: settings.defaultModel,
			};

			if (isCircularProvider(ctx.model?.provider)) {
				return refusedWebResult(
					tr(
						"Error: agy_web_search cannot be called when the active provider is already antigravity; use native search_web directly.",
						"错误：当前活动提供方已是 antigravity，禁止循环调用 agy_web_search，请直接使用原生 search_web。",
					),
					baseDetails,
				);
			}

			if (query.length === 0) {
				return refusedWebResult("query must be a non-empty string", baseDetails);
			}

			if (query.length > MAX_QUERY_CHARS) {
				return refusedWebResult(`query exceeds ${MAX_QUERY_CHARS} characters`, baseDetails);
			}

			const prompt = domain
				? `Search the web using search_web for: ${query}\nPrioritize sources from domain: ${domain}\nCite sources concisely and use no tools other than search_web.`
				: `Search the web using search_web for: ${query}\nCite sources concisely and use no tools other than search_web.`;

			return executeGatedWebTurn({
				deps,
				toolName: "agy_web_search",
				gatedTool: "search_web",
				failurePrefix: "Web search failed",
				target: query,
				prompt,
				domain,
				signal,
				onUpdate,
				ctx,
			});
		},
	};
}

export function createAgyWebSearchTool(deps: AgyWebToolsDeps): AgyWebSearchToolDefinition {
	return omompTool(buildAgyWebSearchToolDefinition(deps));
}

export function buildAgyReadUrlToolDefinition(deps: AgyWebToolsDeps): AgyReadUrlToolDefinition {
	return {
		name: "agy_read_url",
		label: "Antigravity Read URL",
		...describedWithTopics("agy_read_url", "Read a public http(s) page's main text through Google Antigravity.", [
			verificationTopic("agy_read_url", "read_url_content"),
		]),
		parameters: agyReadUrlParameters,
		renderCall(args: AgyReadUrlParams, _options: ToolRenderResultOptions, _theme: ExtensionTheme): JSXNode | undefined {
			const focus = args.focus?.trim();
			const urlText = args.url ?? "";
			return node("col", {
				gap: "none",
				children: [
					node("row", {
						gap: "sm",
						align: "baseline",
						children: [
							node("text", { spans: [{ t: "agy_read_url", s: "success" }] }),
							urlText.length > 0 && node("text", { spans: [{ t: urlText, s: "accent" }], truncate: "end" }),
						],
					}),
					focus &&
						focus.length > 0 &&
						node("text", {
							spans: [{ t: `focus="${focus}"`, s: "muted" }],
							wrap: "word",
						}),
				],
			});
		},
		renderResult(
			result: AgentToolResult<AgyWebToolDetails>,
			options: ToolRenderResultOptions,
			_theme: ExtensionTheme,
			_args?: AgyReadUrlParams,
		): JSXNode | undefined {
			return renderWebResult("agy_read_url", result, options);
		},
		async execute(
			_toolCallId: string,
			params: AgyReadUrlParams,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<AgyWebToolDetails> | undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<AgyWebToolDetails>> {
			const settings = deps.getSettings();
			const rawUrl = params.url.trim();
			const focus = params.focus?.trim() || undefined;
			const baseDetails = {
				tool: "agy_read_url" as const,
				gatedTool: "read_url_content" as const,
				target: rawUrl,
				focus,
				model: settings.defaultModel,
			};

			if (isCircularProvider(ctx.model?.provider)) {
				return refusedWebResult(
					tr(
						"Error: agy_read_url cannot be called when the active provider is already antigravity; use native read_url_content directly.",
						"错误：当前活动提供方已是 antigravity，禁止循环调用 agy_read_url，请直接使用原生 read_url_content。",
					),
					baseDetails,
				);
			}

			let parsedUrl: URL;
			try {
				parsedUrl = new URL(rawUrl);
			} catch {
				return refusedWebResult("url must be an absolute http(s) URL", baseDetails);
			}

			if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
				return refusedWebResult("only http and https URLs are supported", baseDetails);
			}

			const normalizedUrl = parsedUrl.toString();
			const basePrompt = `Read the content of ${normalizedUrl} with read_url_content and return its main content as plain text. Keep the structure (headings, lists) but drop navigation and ads.`;
			const prompt = focus ? `${basePrompt} Focus specifically on: ${focus}.` : basePrompt;

			return executeGatedWebTurn({
				deps,
				toolName: "agy_read_url",
				gatedTool: "read_url_content",
				failurePrefix: "URL read failed",
				target: normalizedUrl,
				prompt,
				focus,
				signal,
				onUpdate,
				ctx,
			});
		},
	};
}

export function createAgyReadUrlTool(deps: AgyWebToolsDeps): AgyReadUrlToolDefinition {
	return omompTool(buildAgyReadUrlToolDefinition(deps));
}
