import { describe, expect, test } from "bun:test";
import type { ExtensionContext, ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { BridgeSettings } from "../src/contracts.ts";
import {
	type AgyWebToolsDeps,
	createAgyReadUrlTool,
	createAgyWebSearchTool,
	verifyWebTurnSteps,
	type WebTurnRequest,
} from "../src/tools/web-tools.ts";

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
		webTools: true,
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

function makeCtx(provider = "anthropic", cwd = process.cwd()): ExtensionContext {
	return {
		cwd,
		model: { provider },
	} as ExtensionContext;
}

const dummyTheme = {} as ExtensionTheme;

describe("src/tools/web-tools.ts", () => {
	test("verifyWebTurnSteps strictly enforces native gated tool completion", () => {
		expect(verifyWebTurnSteps([{ name: "search_web", status: "completed" }], "search_web").ok).toBe(true);

		const readWithSecondarySearch = verifyWebTurnSteps(
			[
				{ name: "search_web", status: "completed" },
				{ name: "read_url_content", status: "completed" },
			],
			"read_url_content",
		);
		expect(readWithSecondarySearch.ok).toBe(true);

		const readOnlySearch = verifyWebTurnSteps([{ name: "search_web", status: "completed" }], "read_url_content");
		expect(readOnlySearch.ok).toBe(false);
		if (!readOnlySearch.ok) {
			expect(readOnlySearch.kind).toBe("unverified");
			expect(readOnlySearch.reason).toContain("refusing it as unverified");
		}

		const noSteps = verifyWebTurnSteps([], "search_web");
		expect(noSteps.ok).toBe(false);
		if (!noSteps.ok) {
			expect(noSteps.kind).toBe("unverified");
			expect(noSteps.reason).toContain("refusing it as unverified");
		}

		const incompleteStep = verifyWebTurnSteps([{ name: "search_web", status: "started" }], "search_web");
		expect(incompleteStep.ok).toBe(false);

		const disallowed = verifyWebTurnSteps(
			[
				{ name: "search_web", status: "completed" },
				{ name: "run_command", status: "started" },
			],
			"search_web",
		);
		expect(disallowed.ok).toBe(false);
		if (!disallowed.ok) {
			expect(disallowed.kind).toBe("disallowed");
			expect(disallowed.reason).toContain("run_command");
		}

		const mcpSpoof = verifyWebTurnSteps([{ name: "search_web", status: "completed", mcpServer: "pi-bridge" }], "search_web");
		expect(mcpSpoof.ok).toBe(false);
		if (!mcpSpoof.ok) {
			expect(mcpSpoof.kind).toBe("disallowed");
		}
	});

	describe("agy_web_search", () => {
		function makeSearchTool(overrides: Partial<AgyWebToolsDeps> = {}) {
			const calls: WebTurnRequest[] = [];
			const tool = createAgyWebSearchTool({
				getSettings: () => defaultSettings(),
				runWebTurn: async (req) => {
					calls.push(req);
					req.onProgress("searching web...");
					return {
						text: "Bun 1.2 released with native S3 support [source: bun.sh].",
						outcome: { status: "OK" },
						steps: [{ name: "search_web", status: "completed" }],
					};
				},
				...overrides,
			});
			return { tool, calls };
		}

		test("enforces omompTool schema validation", () => {
			const { tool } = makeSearchTool();
			expect(() => tool.execute("ws-0", { query: "   " }, undefined, undefined, makeCtx())).toThrow();
		});

		test("refuses circular calls when active provider is antigravity or agy", async () => {
			const { tool, calls } = makeSearchTool();
			const resA = await tool.execute("ws-1", { query: "bun release" }, undefined, undefined, makeCtx("antigravity"));
			expect(resA.isError).toBe(true);
			expect(resA.details?.status).toBe("REFUSED");

			const resB = await tool.execute("ws-2", { query: "bun release" }, undefined, undefined, makeCtx("agy"));
			expect(resB.isError).toBe(true);
			expect(resB.details?.status).toBe("REFUSED");
			expect(calls).toHaveLength(0);
		});

		test("refuses queries exceeding maximum length", async () => {
			const { tool, calls } = makeSearchTool();
			const res = await tool.execute("ws-long", { query: "a".repeat(2001) }, undefined, undefined, makeCtx());
			expect(res.isError).toBe(true);
			expect(res.details?.status).toBe("REFUSED");
			expect(calls).toHaveLength(0);
		});

		test("returns verified search answer with domain forwarding and progress updates", async () => {
			const { tool, calls } = makeSearchTool();
			const updates: string[] = [];
			const res = await tool.execute(
				"ws-ok",
				{ query: "latest bun release", domain: "bun.sh" },
				undefined,
				(partial) => {
					const first = partial.content[0];
					if (first?.type === "text") updates.push(first.text);
				},
				makeCtx("openai"),
			);

			expect(calls).toHaveLength(1);
			expect(calls[0]?.gatedTool).toBe("search_web");
			expect(calls[0]?.prompt).toContain("latest bun release");
			expect(calls[0]?.prompt).toContain("bun.sh");
			expect(updates).toEqual(["searching web..."]);
			expect(res.isError).toBeUndefined();
			expect(res.details?.verified).toBe(true);
			expect(res.details?.status).toBe("OK");
			expect(res.details?.domain).toBe("bun.sh");
			const first = res.content[0];
			expect(first?.type === "text" && first.text).toContain("Bun 1.2");
		});

		test("refuses unverified answer when agy did not execute native search_web", async () => {
			const { tool } = makeSearchTool({
				runWebTurn: async () => ({
					text: "Answered from memory without searching.",
					outcome: { status: "OK" },
					steps: [],
				}),
			});

			const res = await tool.execute("ws-unverified", { query: "today weather" }, undefined, undefined, makeCtx());
			expect(res.isError).toBe(true);
			expect(res.details?.verified).toBe(false);
			expect(res.details?.status).toBe("UNVERIFIED");
			const first = res.content[0];
			expect(first?.type === "text" && first.text).toContain("refusing it as unverified");
		});

		test("refuses turn when a disallowed tool is executed", async () => {
			const { tool } = makeSearchTool({
				runWebTurn: async () => ({
					text: "Ran shell command.",
					outcome: { status: "OK" },
					steps: [
						{ name: "search_web", status: "completed" },
						{ name: "run_command", status: "completed" },
					],
				}),
			});

			const res = await tool.execute("ws-disallowed", { query: "test" }, undefined, undefined, makeCtx());
			expect(res.isError).toBe(true);
			expect(res.details?.status).toBe("REFUSED");
			const first = res.content[0];
			expect(first?.type === "text" && first.text).toContain("disallowed tool");
		});

		test("renderCall and renderResult produce native JSXNode without .render method", () => {
			const { tool } = makeSearchTool();
			const callNode = tool.renderCall?.(
				{ query: "typescript 5.8", domain: "typescriptlang.org" },
				{ expanded: false, isPartial: false },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(callNode)).toBe(true);
			expect(collectText(callNode)).toContain("agy_web_search");
			expect(collectText(callNode)).toContain("domain=typescriptlang.org");
			expect(collectText(callNode)).toContain("typescript 5.8");

			const partialNode = tool.renderResult?.(
				{
					content: [{ type: "text", text: "searching..." }],
					details: {
						tool: "agy_web_search",
						gatedTool: "search_web",
						target: "typescript 5.8",
						model: "gemini-4-hydrogen",
						verified: false,
						observedTools: [],
						status: "OK",
						durationMs: 250,
					},
				},
				{ expanded: false, isPartial: true },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(partialNode)).toBe(true);
			expect(collectText(partialNode)).toContain("searching...");

			const okNode = tool.renderResult?.(
				{
					content: [{ type: "text", text: "Cited answer body" }],
					details: {
						tool: "agy_web_search",
						gatedTool: "search_web",
						target: "typescript 5.8",
						domain: "typescriptlang.org",
						model: "gemini-4-hydrogen",
						verified: true,
						observedTools: ["search_web"],
						status: "OK",
						durationMs: 1400,
					},
				},
				{ expanded: true, isPartial: false },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(okNode)).toBe(true);
			expect(collectText(okNode)).toContain("✓ agy_web_search");
			expect(collectText(okNode)).toContain("verified:search_web");
			expect(collectText(okNode)).toContain("Cited answer body");

			const unverifiedNode = tool.renderResult?.(
				{
					content: [{ type: "text", text: "Web search failed: refusing it as unverified" }],
					isError: true,
					details: {
						tool: "agy_web_search",
						gatedTool: "search_web",
						target: "typescript 5.8",
						model: "gemini-4-hydrogen",
						verified: false,
						observedTools: [],
						status: "UNVERIFIED",
						durationMs: 900,
					},
				},
				{ expanded: false, isPartial: false },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(unverifiedNode)).toBe(true);
			expect(collectText(unverifiedNode)).toContain("✗ agy_web_search error");
			expect(collectText(unverifiedNode)).toContain("unverified");
		});
	});

	describe("agy_read_url", () => {
		function makeReadUrlTool(overrides: Partial<AgyWebToolsDeps> = {}) {
			const calls: WebTurnRequest[] = [];
			const tool = createAgyReadUrlTool({
				getSettings: () => defaultSettings(),
				runWebTurn: async (req) => {
					calls.push(req);
					return {
						text: "# Example Domain\nMain content extracted cleanly.",
						outcome: { status: "OK" },
						steps: [{ name: "read_url_content", status: "completed" }],
					};
				},
				...overrides,
			});
			return { tool, calls };
		}

		test("refuses circular calls when active provider is antigravity or agy", async () => {
			const { tool, calls } = makeReadUrlTool();
			const res = await tool.execute("ru-circ", { url: "https://example.com" }, undefined, undefined, makeCtx("antigravity"));
			expect(res.isError).toBe(true);
			expect(res.details?.status).toBe("REFUSED");
			expect(calls).toHaveLength(0);
		});

		test("validates http and https URLs strictly", async () => {
			const { tool, calls } = makeReadUrlTool();

			const invalid = await tool.execute("ru-inv", { url: "not-a-url" }, undefined, undefined, makeCtx());
			expect(invalid.isError).toBe(true);
			expect(invalid.details?.status).toBe("REFUSED");

			const fileScheme = await tool.execute("ru-file", { url: "file:///etc/passwd" }, undefined, undefined, makeCtx());
			expect(fileScheme.isError).toBe(true);
			expect(fileScheme.details?.status).toBe("REFUSED");

			const jsScheme = await tool.execute("ru-js", { url: "javascript:alert(1)" }, undefined, undefined, makeCtx());
			expect(jsScheme.isError).toBe(true);
			expect(jsScheme.details?.status).toBe("REFUSED");

			expect(calls).toHaveLength(0);
		});

		test("reads http(s) URL with focus when read_url_content step is verified", async () => {
			const { tool, calls } = makeReadUrlTool();
			const res = await tool.execute(
				"ru-ok",
				{ url: "https://example.com/docs", focus: "pricing table" },
				undefined,
				undefined,
				makeCtx("anthropic"),
			);

			expect(calls).toHaveLength(1);
			expect(calls[0]?.gatedTool).toBe("read_url_content");
			expect(calls[0]?.prompt).toContain("https://example.com/docs");
			expect(calls[0]?.prompt).toContain("pricing table");
			expect(res.isError).toBeUndefined();
			expect(res.details?.verified).toBe(true);
			expect(res.details?.status).toBe("OK");
			expect(res.details?.focus).toBe("pricing table");
			const first = res.content[0];
			expect(first?.type === "text" && first.text).toContain("Example Domain");
		});

		test("refuses as unverified when agy only executed search_web instead of read_url_content", async () => {
			const { tool } = makeReadUrlTool({
				runWebTurn: async () => ({
					text: "Summary guessed from web search snippet.",
					outcome: { status: "OK" },
					steps: [{ name: "search_web", status: "completed" }],
				}),
			});

			const res = await tool.execute("ru-search-only", { url: "https://example.com/page" }, undefined, undefined, makeCtx());
			expect(res.isError).toBe(true);
			expect(res.details?.verified).toBe(false);
			expect(res.details?.status).toBe("UNVERIFIED");
			const first = res.content[0];
			expect(first?.type === "text" && first.text).toContain("read_url_content");
			expect(first?.type === "text" && first.text).toContain("refusing it as unverified");
		});

		test("renderCall and renderResult return native JSXNode without .render method", () => {
			const { tool } = makeReadUrlTool();
			const callNode = tool.renderCall?.(
				{ url: "https://example.com/guide", focus: "API reference" },
				{ expanded: false, isPartial: false },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(callNode)).toBe(true);
			expect(collectText(callNode)).toContain("agy_read_url");
			expect(collectText(callNode)).toContain("https://example.com/guide");
			expect(collectText(callNode)).toContain('focus="API reference"');

			const resNode = tool.renderResult?.(
				{
					content: [{ type: "text", text: "Page body" }],
					details: {
						tool: "agy_read_url",
						gatedTool: "read_url_content",
						target: "https://example.com/guide",
						focus: "API reference",
						model: "gemini-4-hydrogen",
						verified: true,
						observedTools: ["read_url_content"],
						status: "OK",
						durationMs: 800,
					},
				},
				{ expanded: false, isPartial: false },
				dummyTheme,
			) as JSXNode | undefined;
			expect(isNativeJsxNode(resNode)).toBe(true);
			expect(collectText(resNode)).toContain("✓ agy_read_url");
			expect(collectText(resNode)).toContain("verified:read_url_content");
		});
	});
});
