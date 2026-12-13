import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { CustomMessage, CustomMessagePayload, ExtensionContext, ExtensionTheme, MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { BridgeSettings, DriverSnapshot, NativeDisplayEvent, PollRunData } from "../src/contracts.ts";
import {
	type AskAntigravityDeps,
	type AskBackgroundRequest,
	type AskOneshotRequest,
	createAskAntigravityTool,
	DIGEST_MODE_INSTRUCTION,
	PLAN_MODE_GUARD,
} from "../src/tools/ask-antigravity.ts";
import {
	collectNativeFileOps,
	emitNativeEventStep,
	NATIVE_EVENT_CARD,
	nativeEventSummary,
	nativeStepTrace,
	POLL_RUN_CARD,
	pollRunSummary,
	registerCardRenderers,
	renderNativeEventCard,
	renderPollRunCard,
	sanitizeCardText,
} from "../src/view/cards.ts";
import {
	AGY_SUBCOMMANDS,
	type AgyCommandContext,
	type AgyCommandDeps,
	createAgyCommand,
	getAgyArgumentCompletions,
	registerAgyCommand,
} from "../src/view/command.ts";

function isNativeJsxNode(value: JSXNode | undefined): boolean {
	if (value === undefined || value === null || typeof value !== "object") return false;
	return !("render" in value && typeof value.render === "function");
}

function collectText(node: JSXNode | undefined): string {
	if (node === undefined || node === null || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (typeof node === "function") return collectText(node());
	if (Array.isArray(node)) return node.map((item) => collectText(item)).join("\n");
	const parts: string[] = [];
	const uiNode = node as {
		props?: () => Record<string, unknown>;
		children?: () => readonly JSXNode[];
	};
	const resolvedProps = typeof uiNode.props === "function" ? uiNode.props() : undefined;
	if (resolvedProps) {
		if (typeof resolvedProps.text === "string") parts.push(resolvedProps.text);
		if (Array.isArray(resolvedProps.spans)) {
			for (const span of resolvedProps.spans) {
				if (typeof span === "object" && span !== null && "t" in span && typeof span.t === "string") {
					parts.push(span.t);
				}
			}
		}
	}
	const resolvedChildren = typeof uiNode.children === "function" ? uiNode.children() : undefined;
	if (Array.isArray(resolvedChildren)) {
		for (const child of resolvedChildren) {
			const text = collectText(child);
			if (text.length > 0) parts.push(text);
		}
	}
	return parts.join(" ");
}

function defaultSettings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
	return {
		binary: "",
		bridgeTools: "all",
		nativeSteps: "inline",
		approvalsGateMode: "auto",
		approvalsMode: "inherit",
		digest: true,
		handoff: "digest",
		systemPrompt: true,
		askTool: true,
		webTools: false,
		backgroundWatch: true,
		leanAgent: false,
		readOnly: false,
		turnTimeoutMin: 15,
		inactivityTimeoutMin: 5,
		acpSessionTimeoutMs: 30_000,
		acpUsageEstimate: "estimate",
		defaultModel: "gemini-4-hydrogen",
		defaultThinking: "medium",
		debug: false,
		...overrides,
	};
}

function defaultSnapshot(): DriverSnapshot {
	return {
		state: "idle",
		conversationId: "conv-12345678-abcd",
		stats: { spawns: 1, turns: 3, reused: 2, reconnects: 0 },
		lifecycle: [],
	};
}

const dummyTheme = {} as ExtensionTheme;

describe("src/view/cards.ts", () => {
	test("sanitizeCardText normalizes CRLF, strips C0/DEL, and trims trailing newlines", () => {
		const raw = "hello\r\n\x1b[31mworld\x00\x7f\tindented\n\n";
		expect(sanitizeCardText(raw)).toBe("hello\n[31mworld\tindented");
	});

	test("nativeEventSummary and pollRunSummary produce concise labels", () => {
		const ev: NativeDisplayEvent = {
			name: "edit_file",
			status: "completed",
			path: "/repo/src/app.ts",
		};
		expect(nativeEventSummary(ev)).toBe("[agy-native-event] ✓ edit_file /repo/src/app.ts");

		const run: PollRunData = {
			target: "bash",
			count: 4,
			firstAt: "2026-12-13T10:00:00.000Z",
			lastAt: "2026-12-13T10:00:05.000Z",
			state: "failed",
		};
		expect(pollRunSummary(run)).toBe("[agy-poll-run] bridge_poll_result → bash (x4, failed)");
	});

	test("nativeStepTrace formats inline markdown and dynamically extends diff fence", () => {
		const ev: NativeDisplayEvent = {
			name: "edit_file",
			status: "completed",
			path: "/repo/src/doc.md",
			diff: "+```ts\n+const x = 1;\n+```",
		};
		const trace = nativeStepTrace(ev);
		expect(trace).toContain("✓ edit_file `doc.md`");
		expect(trace).toContain("````diff\n+```ts\n+const x = 1;\n+```\n````");

		const failed: NativeDisplayEvent = {
			name: "run_command",
			status: "failed",
			command: "bun test",
			output: "Exit code 1\nstack trace",
		};
		const failedTrace = nativeStepTrace(failed);
		expect(failedTrace).toContain("✗ run_command `bun test`: Exit code 1");
	});

	test("renderNativeEventCard and renderPollRunCard return native JSXNode without .render method", () => {
		const ev: NativeDisplayEvent = {
			name: "edit_file",
			status: "completed",
			path: "/repo/src/index.ts",
			diff: "+export const ok = true;\n-export const ok = false;",
		};
		const collapsed = renderNativeEventCard(ev, false, dummyTheme);
		expect(isNativeJsxNode(collapsed)).toBe(true);
		expect(collectText(collapsed)).toContain("edit_file");
		expect(collectText(collapsed)).toContain("index.ts");
		expect(collectText(collapsed)).not.toContain("+export const ok = true;");

		const expanded = renderNativeEventCard(ev, true, dummyTheme);
		expect(isNativeJsxNode(expanded)).toBe(true);
		expect(collectText(expanded)).toContain("/repo/src/index.ts");
		expect(collectText(expanded)).toContain("+export const ok = true;");

		const poll: PollRunData = {
			target: "read",
			count: 2,
			firstAt: "2026-12-13T10:00:00.000Z",
			lastAt: "2026-12-13T10:00:02.000Z",
			state: "settled",
		};
		const pollNode = renderPollRunCard(poll, true, dummyTheme);
		expect(isNativeJsxNode(pollNode)).toBe(true);
		expect(collectText(pollNode)).toContain("Poll read (x2)");
		expect(collectText(pollNode)).toContain("2 polls");
	});

	test("emitNativeEventStep supports inline mode with fileOp entry and cards mode with excludeFromContext", () => {
		const sent: CustomMessagePayload<unknown>[] = [];
		const appended: { customType: string; data: unknown }[] = [];
		const host = {
			sendMessage<T = unknown>(msg: CustomMessagePayload<T>): void {
				sent.push(msg);
			},
			appendEntry(customType: string, data?: unknown): void {
				appended.push({ customType, data });
			},
		};

		const ev: NativeDisplayEvent = {
			name: "edit_file",
			status: "completed",
			path: "/repo/src/a.ts",
		};

		const trace = emitNativeEventStep(host, "inline", ev);
		expect(trace).toContain("edit_file");
		expect(sent).toHaveLength(0);
		expect(appended).toHaveLength(1);
		expect(appended[0]?.customType).toBe(NATIVE_EVENT_CARD);

		const cardReturn = emitNativeEventStep(host, "cards", ev);
		expect(cardReturn).toBeUndefined();
		expect(sent).toHaveLength(1);
		const cardMsg = sent[0];
		expect(typeof cardMsg).toBe("object");
		if (typeof cardMsg === "object" && cardMsg !== null) {
			expect(cardMsg.customType).toBe(NATIVE_EVENT_CARD);
			expect(cardMsg.display).toBe(true);
			expect(cardMsg.excludeFromContext).toBe(true);
		}
	});

	test("collectNativeFileOps folds custom and custom_message entries and skips MCP/brain/failed", () => {
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "1",
				parentId: null,
				timestamp: "2026-12-13T10:00:00.000Z",
				customType: NATIVE_EVENT_CARD,
				data: { name: "read_file", status: "completed", path: "/repo/README.md" },
			},
			{
				type: "custom_message",
				id: "2",
				parentId: "1",
				timestamp: "2026-12-13T10:00:01.000Z",
				customType: NATIVE_EVENT_CARD,
				content: "edit",
				display: true,
				excludeFromContext: true,
				details: { name: "edit_file", status: "completed", path: "/repo/src/main.ts" },
			},
			{
				type: "custom",
				id: "3",
				parentId: "2",
				timestamp: "2026-12-13T10:00:02.000Z",
				customType: NATIVE_EVENT_CARD,
				data: { name: "edit_file", status: "failed", path: "/repo/src/ignored-fail.ts" },
			},
			{
				type: "custom",
				id: "4",
				parentId: "3",
				timestamp: "2026-12-13T10:00:03.000Z",
				customType: NATIVE_EVENT_CARD,
				data: { name: "read_file", status: "completed", path: "/repo/mcp.ts", mcpServer: "omp" },
			},
			{
				type: "custom",
				id: "5",
				parentId: "4",
				timestamp: "2026-12-13T10:00:04.000Z",
				customType: NATIVE_EVENT_CARD,
				data: { name: "read_file", status: "completed", path: "/tmp/brain/notes.md" },
			},
		];

		const ops = collectNativeFileOps(entries);
		expect([...ops.read]).toEqual(["/repo/README.md"]);
		expect([...ops.edited]).toEqual(["/repo/src/main.ts"]);
	});

	test("registerCardRenderers registers both native JSX message renderers", () => {
		const renderers = new Map<string, MessageRenderer>();
		registerCardRenderers({
			registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void {
				renderers.set(customType, renderer as MessageRenderer);
			},
		});

		expect(renderers.has(NATIVE_EVENT_CARD)).toBe(true);
		expect(renderers.has(POLL_RUN_CARD)).toBe(true);

		const evMsg: CustomMessage<NativeDisplayEvent> = {
			role: "custom",
			customType: NATIVE_EVENT_CARD,
			content: "ev",
			display: true,
			details: { name: "view_file", status: "completed", path: "/repo/a.ts" },
			timestamp: Date.now(),
		};
		const rendered = renderers.get(NATIVE_EVENT_CARD)?.(evMsg, { expanded: false }, dummyTheme);
		expect(isNativeJsxNode(rendered as JSXNode | undefined)).toBe(true);
	});
});

describe("src/view/command.ts", () => {
	function makeDeps(overrides: Partial<AgyCommandDeps> = {}): {
		deps: AgyCommandDeps;
		stdout: string[];
		getSettings: () => BridgeSettings;
	} {
		let settings = defaultSettings();
		const stdout: string[] = [];
		const deps: AgyCommandDeps = {
			getSettings: () => settings,
			updateSettings: (patch) => {
				settings = { ...settings, ...patch };
				return settings;
			},
			getSnapshot: () => defaultSnapshot(),
			getBoundSessionCount: () => 2,
			getMcpPort: () => 43210,
			getModels: () => [
				{
					id: "gemini-4-hydrogen",
					name: "Gemini 4 Hydrogen",
					reasoning: true,
					efforts: ["low", "medium", "high"],
					contextWindow: 1_000_000,
					maxTokens: 65_536,
				},
			],
			clearSessions: () => 2,
			runDoctor: () => "Doctor OK",
			getAuthInfo: () => "Run agy login",
			getAccountInfo: () => "user@example.com",
			getQuotaInfo: () => "Quota 95%",
			listArtifacts: () => [{ id: "a1", name: "plan.md", path: "/tmp/plan.md" }],
			openArtifact: (id) => `Opened ${id}`,
			listTasks: () => [{ id: "t1", title: "Build", status: "running" }],
			tailTask: (id) => `Tailing ${id}`,
			writeStdout: (chunk) => {
				stdout.push(chunk);
			},
			...overrides,
		};
		return { deps, stdout, getSettings: () => settings };
	}

	function makePrintCtx(): AgyCommandContext {
		return {
			hasUI: false,
			mode: "print",
		};
	}

	function makeTuiCtx(selectChoice?: string): {
		ctx: AgyCommandContext;
		notifications: { message: string; type?: string }[];
	} {
		const notifications: { message: string; type?: string }[] = [];
		const ctx: AgyCommandContext = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify(message: string, type?: "info" | "warning" | "error") {
					notifications.push({ message, type });
				},
				async select() {
					return selectChoice;
				},
			},
		};
		return { ctx, notifications };
	}

	test("getAgyArgumentCompletions completes all subcommands and nested modes", () => {
		const all = getAgyArgumentCompletions("");
		expect(all?.map((item) => item.value)).toEqual([...AGY_SUBCOMMANDS]);

		const st = getAgyArgumentCompletions("st");
		expect(st?.map((item) => item.value)).toEqual(["status", "steps"]);

		const toolsModes = getAgyArgumentCompletions("tools ");
		expect(toolsModes?.map((item) => item.value)).toEqual(["tools all", "tools codemode", "tools mcp", "tools none"]);

		const stepsModes = getAgyArgumentCompletions("steps c");
		expect(stepsModes?.map((item) => item.value)).toEqual(["steps cards"]);
	});

	test("print mode writes subcommand reports to stdout", async () => {
		const { deps, stdout, getSettings } = makeDeps();
		const cmd = createAgyCommand(deps);
		const ctx = makePrintCtx();

		await cmd.handler("status", ctx);
		expect(stdout.join("")).toContain("driver:     idle");
		expect(stdout.join("")).toContain("port 43210");

		stdout.length = 0;
		await cmd.handler("doctor", ctx);
		expect(stdout.join("")).toBe("Doctor OK\n");

		stdout.length = 0;
		await cmd.handler("clear", ctx);
		expect(stdout.join("")).toContain("2");

		stdout.length = 0;
		await cmd.handler("tools codemode", ctx);
		expect(getSettings().bridgeTools).toBe("codemode");

		stdout.length = 0;
		await cmd.handler("steps cards", ctx);
		expect(getSettings().nativeSteps).toBe("cards");

		stdout.length = 0;
		await cmd.handler("artifacts open a1", ctx);
		expect(stdout.join("")).toBe("Opened a1\n");

		stdout.length = 0;
		await cmd.handler("tasks tail t1", ctx);
		expect(stdout.join("")).toBe("Tailing t1\n");

		stdout.length = 0;
		await cmd.handler("settings", ctx);
		expect(stdout.join("")).toContain("bridgeTools:         codemode");
	});

	test("TUI mode uses ctx.ui.select and ctx.ui.notify", async () => {
		const { deps } = makeDeps();
		const registered: string[] = [];
		registerAgyCommand(
			{
				registerCommand(name) {
					registered.push(name);
				},
			},
			deps,
		);
		expect(registered).toEqual(["agy"]);

		const cmd = createAgyCommand(deps);
		const { ctx, notifications } = makeTuiCtx("quota");
		await cmd.handler("", ctx);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.message).toBe("Quota 95%");
	});
});

describe("src/tools/ask-antigravity.ts", () => {
	function makeTool(overrides: Partial<AskAntigravityDeps> = {}) {
		const calls: AskOneshotRequest[] = [];
		const tool = createAskAntigravityTool({
			getSettings: () => defaultSettings(),
			runOneshotTurn: async (req) => {
				calls.push(req);
				req.onProgress("thinking...");
				return {
					text: "Here is the answer.",
					outcome: { status: "OK", conversationId: "conv-99998888" },
				};
			},
			...overrides,
		});
		return { tool, calls };
	}

	function makeCtx(provider = "anthropic", cwd = process.cwd()): ExtensionContext {
		return {
			cwd,
			model: { provider },
		} as ExtensionContext;
	}

	test("enforces omompTool schema validation", () => {
		const { tool } = makeTool();
		expect(() => tool.execute("tc-1", { prompt: "   " }, undefined, undefined, makeCtx())).toThrow();
	});

	test("blocks circular delegation when active provider is antigravity", async () => {
		const { tool, calls } = makeTool();
		const res = await tool.execute("tc-2", { prompt: "Review this file" }, undefined, undefined, makeCtx("antigravity"));
		expect(res.isError).toBe(true);
		expect(res.details?.status).toBe("REFUSED");
		expect(calls).toHaveLength(0);
	});

	test("runs one-shot turn, forwards signal/onUpdate/cwd, and returns structured result", async () => {
		const { tool, calls } = makeTool();
		const updates: string[] = [];
		const controller = new AbortController();

		const res = await tool.execute(
			"tc-3",
			{ prompt: "Summarize", model: "gemini-4-neon", thinking: "high", timeoutMinutes: 2 },
			controller.signal,
			(partial) => {
				const first = partial.content[0];
				if (first?.type === "text") updates.push(first.text);
			},
			makeCtx("anthropic", process.cwd()),
		);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.model).toBe("gemini-4-neon");
		expect(calls[0]?.thinking).toBe("high");
		expect(calls[0]?.timeoutMs).toBe(120_000);
		expect(calls[0]?.signal).toBe(controller.signal);
		expect(updates).toEqual(["thinking..."]);
		expect(res.isError).toBeUndefined();
		expect(res.details?.status).toBe("OK");
		expect(res.details?.conversationId).toBe("conv-99998888");
		const first = res.content[0];
		expect(first?.type === "text" && first.text).toContain("Here is the answer.");
		expect(first?.type === "text" && first.text).toContain("conv-99998888");
	});

	test("renderCall and renderResult return native JSXNode without .render method", () => {
		const { tool } = makeTool();
		const callNode = tool.renderCall?.(
			{ prompt: "Check build", model: "gemini-4-carbon", thinking: "xhigh", conversationId: "c1" },
			{ expanded: false, isPartial: false },
			dummyTheme,
		) as JSXNode | undefined;
		expect(isNativeJsxNode(callNode)).toBe(true);
		expect(collectText(callNode)).toContain("AskAntigravity");
		expect(collectText(callNode)).toContain("model=gemini-4-carbon");
		expect(collectText(callNode)).toContain("continue");

		const partialNode = tool.renderResult?.(
			{
				content: [{ type: "text", text: "streaming..." }],
				details: {
					model: "gemini-4-hydrogen",
					thinking: "medium",
					cwd: "/repo",
					status: "OK",
					durationMs: 500,
				},
			},
			{ expanded: false, isPartial: true },
			dummyTheme,
		) as JSXNode | undefined;
		expect(isNativeJsxNode(partialNode)).toBe(true);
		expect(collectText(partialNode)).toContain("streaming...");

		const doneNode = tool.renderResult?.(
			{
				content: [{ type: "text", text: "All green" }],
				details: {
					model: "gemini-4-hydrogen",
					thinking: "medium",
					cwd: "/repo",
					conversationId: "conv-12345678",
					status: "OK",
					durationMs: 1200,
				},
			},
			{ expanded: true, isPartial: false },
			dummyTheme,
		) as JSXNode | undefined;
		expect(isNativeJsxNode(doneNode)).toBe(true);
		expect(collectText(doneNode)).toContain("✓ AskAntigravity");
		expect(collectText(doneNode)).toContain("All green");

		const richCallNode = tool.renderCall?.(
			{
				prompt: "Audit changes",
				mode: "plan",
				effort: "high",
				includeContext: true,
				background: true,
			},
			{ expanded: false, isPartial: false },
			dummyTheme,
		) as JSXNode | undefined;
		expect(isNativeJsxNode(richCallNode)).toBe(true);
		const richCallText = collectText(richCallNode);
		expect(richCallText).toContain("thinking=high");
		expect(richCallText).toContain("mode=plan");
		expect(richCallText).toContain("digest");
		expect(richCallText).toContain("context=full");
		expect(richCallText).toContain("bg");

		const richResultNode = tool.renderResult?.(
			{
				content: [{ type: "text", text: "Background run bg-1 started." }],
				details: {
					model: "gemini-4-hydrogen",
					thinking: "high",
					mode: "plan",
					digest: true,
					includeContext: true,
					background: true,
					taskId: "bg-1",
					cwd: "/repo",
					status: "BACKGROUND",
					durationMs: 120,
				},
			},
			{ expanded: false, isPartial: false },
			dummyTheme,
		) as JSXNode | undefined;
		expect(isNativeJsxNode(richResultNode)).toBe(true);
		const richResultText = collectText(richResultNode);
		expect(richResultText).toContain("mode=plan");
		expect(richResultText).toContain("digest");
		expect(richResultText).toContain("context=full");
		expect(richResultText).toContain("bg");
		expect(richResultText).toContain("task=bg-1");
	});

	test("supports effort alias and refuses conflicting thinking and effort", async () => {
		const { tool, calls } = makeTool();

		const okEffort = await tool.execute("tc-eff-1", { prompt: "Review", effort: "xhigh" }, undefined, undefined, makeCtx());
		expect(okEffort.isError).toBeUndefined();
		expect(calls[0]?.thinking).toBe("xhigh");

		const okSame = await tool.execute("tc-eff-2", { prompt: "Review", thinking: "low", effort: "low" }, undefined, undefined, makeCtx());
		expect(okSame.isError).toBeUndefined();
		expect(calls[1]?.thinking).toBe("low");

		const conflict = await tool.execute("tc-eff-3", { prompt: "Review", thinking: "high", effort: "low" }, undefined, undefined, makeCtx());
		expect(conflict.isError).toBe(true);
		expect(conflict.details?.status).toBe("REFUSED");
		expect(calls).toHaveLength(2);
	});

	test("allows mode: plan in readOnly with review guardrails and refuses accept-edits", async () => {
		const { tool, calls } = makeTool({
			getSettings: () => defaultSettings({ readOnly: true }),
		});

		const refusedDefault = await tool.execute("tc-ro-1", { prompt: "Edit file" }, undefined, undefined, makeCtx());
		expect(refusedDefault.isError).toBe(true);
		expect(refusedDefault.details?.status).toBe("REFUSED");

		const refusedExplicit = await tool.execute("tc-ro-2", { prompt: "Edit file", mode: "accept-edits" }, undefined, undefined, makeCtx());
		expect(refusedExplicit.isError).toBe(true);
		expect(refusedExplicit.details?.status).toBe("REFUSED");
		expect(calls).toHaveLength(0);

		const planRes = await tool.execute("tc-ro-3", { prompt: "Review auth flow", mode: "plan" }, undefined, undefined, makeCtx());
		expect(planRes.isError).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.mode).toBe("plan");
		expect(calls[0]?.digest).toBe(true);
		expect(calls[0]?.prompt).toContain(PLAN_MODE_GUARD);
		expect(calls[0]?.prompt).toContain(DIGEST_MODE_INSTRUCTION);
		expect(planRes.details?.mode).toBe("plan");
		expect(planRes.details?.digest).toBe(true);
	});

	test("honors explicit digest overrides for plan and accept-edits modes", async () => {
		const { tool, calls } = makeTool();

		await tool.execute("tc-dig-1", { prompt: "Plan without digest", mode: "plan", digest: false }, undefined, undefined, makeCtx());
		expect(calls[0]?.digest).toBe(false);
		expect(calls[0]?.prompt).not.toContain(DIGEST_MODE_INSTRUCTION);
		expect(calls[0]?.prompt).toContain(PLAN_MODE_GUARD);

		await tool.execute("tc-dig-2", { prompt: "Edit with digest", mode: "accept-edits", digest: true }, undefined, undefined, makeCtx());
		expect(calls[1]?.digest).toBe(true);
		expect(calls[1]?.prompt).toContain(DIGEST_MODE_INSTRUCTION);
		expect(calls[1]?.prompt).not.toContain(PLAN_MODE_GUARD);
	});

	test("includeContext exports markdown to temp file, points agy at it, and cleans up in finally", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ask-ctx-test-"));
		let observedPath: string | undefined;
		let observedContent = "";

		try {
			const { tool } = makeTool({
				contextDir: tmpDir,
				exportContextMarkdown: () => "# Session Context\nUser asked to review auth.",
				runOneshotTurn: async (req) => {
					const match = req.prompt.match(/is at: ([^\n]+)/);
					observedPath = match?.[1]?.trim();
					if (observedPath && existsSync(observedPath)) {
						observedContent = readFileSync(observedPath, "utf8");
					}
					return { text: "Reviewed.", outcome: { status: "OK", conversationId: "conv-ctx-1" } };
				},
			});

			const res = await tool.execute("tc-ctx-1", { prompt: "Check context", includeContext: true }, undefined, undefined, makeCtx());
			expect(res.isError).toBeUndefined();
			expect(res.details?.includeContext).toBe(true);
			expect(observedPath).toBeDefined();
			expect(observedContent).toContain("User asked to review auth.");
			expect(observedPath ? existsSync(observedPath) : true).toBe(false);

			let failedPath: string | undefined;
			const { tool: failingTool } = makeTool({
				contextDir: tmpDir,
				exportContextMarkdown: () => "# Fail Context",
				runOneshotTurn: async (req) => {
					const match = req.prompt.match(/is at: ([^\n]+)/);
					failedPath = match?.[1]?.trim();
					throw new Error("boom");
				},
			});

			const failRes = await failingTool.execute(
				"tc-ctx-2",
				{ prompt: "Check cleanup on error", includeContext: true },
				undefined,
				undefined,
				makeCtx(),
			);
			expect(failRes.isError).toBe(true);
			expect(failedPath).toBeDefined();
			expect(failedPath ? existsSync(failedPath) : true).toBe(false);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("background mode uses injected startBackgroundTurn, supports detached fallback, and refuses print mode", async () => {
		const bgRequests: AskBackgroundRequest[] = [];
		const { tool, calls } = makeTool({
			startBackgroundTurn: async (req) => {
				bgRequests.push(req);
				return { taskId: "task-42", conversationId: "conv-bg-42", status: "running" };
			},
		});

		const res = await tool.execute(
			"tc-bg-1",
			{ prompt: "Run long audit", mode: "plan", background: true },
			undefined,
			undefined,
			makeCtx(),
		);
		expect(res.isError).toBeUndefined();
		expect(calls).toHaveLength(0);
		expect(bgRequests).toHaveLength(1);
		expect(bgRequests[0]?.mode).toBe("plan");
		expect(res.details?.status).toBe("BACKGROUND");
		expect(res.details?.background).toBe(true);
		expect(res.details?.taskId).toBe("task-42");
		expect(res.details?.conversationId).toBe("conv-bg-42");
		const first = res.content[0];
		expect(first?.type === "text" && first.text).toContain("task-42");
		expect(first?.type === "text" && first.text).toContain("conv-bg-42");

		const printCtx = { cwd: process.cwd(), model: { provider: "anthropic" }, mode: "print" } as ExtensionContext;
		const refusedPrint = await tool.execute("tc-bg-print", { prompt: "Run", background: true }, undefined, undefined, printCtx);
		expect(refusedPrint.isError).toBe(true);
		expect(refusedPrint.details?.status).toBe("REFUSED");

		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ask-bg-ctx-"));
		let resolveBg!: () => void;
		const bgGate = new Promise<void>((resolve) => {
			resolveBg = resolve;
		});
		let detachedPath: string | undefined;

		try {
			const { tool: detachedTool } = makeTool({
				contextDir: tmpDir,
				exportContextMarkdown: () => "# Detached context",
				runOneshotTurn: async (req) => {
					const match = req.prompt.match(/is at: ([^\n]+)/);
					detachedPath = match?.[1]?.trim();
					await bgGate;
					return { text: "Done", outcome: { status: "OK", conversationId: "conv-det" } };
				},
			});

			const detRes = await detachedTool.execute(
				"tc-bg-det",
				{ prompt: "Detached work", includeContext: true, background: true },
				undefined,
				undefined,
				makeCtx(),
			);
			expect(detRes.isError).toBeUndefined();
			expect(detRes.details?.status).toBe("BACKGROUND");
			expect(detRes.details?.taskId).toMatch(/^agy-bg-/);
			expect(detachedPath).toBeDefined();
			expect(detachedPath ? existsSync(detachedPath) : false).toBe(true);

			resolveBg();
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(detachedPath ? existsSync(detachedPath) : true).toBe(false);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
