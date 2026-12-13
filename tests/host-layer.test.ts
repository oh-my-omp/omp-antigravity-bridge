import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Context } from "@oh-my-pi/pi-ai";
import { Settings, type SlashCommandInfo } from "@oh-my-pi/pi-coding-agent";
import {
	hostGateWanted,
	OMP_APPROVAL_TOOL_NAME,
	readHostApprovalPosture,
	resolveAcpPermissionPolicy,
	resolveEffectiveGateMode,
} from "../src/host/approval-settings.ts";
import {
	compactOmpUserMessageText,
	extractContextSystemPrompt,
	extractContextToolNames,
	isOmpBranchSummary,
	isOmpCompactionSummary,
	isOmpSummaryText,
	isUserLikeRole,
	normalizeOmpSystemPrompt,
	OMP_DEFAULT_PROMPT_IDENTITY,
	OMP_SKILLS_INTRO,
	stripMcpToolCommandsSection,
} from "../src/host/context.ts";
import {
	createBridgeSettingsStore,
	DEFAULT_BRIDGE_SETTINGS,
	loadBridgeSettings,
	resolveBridgeSettings,
} from "../src/host/plugin-settings.ts";
import {
	activateSkillSchema,
	catalogSummary,
	findSkillByName,
	listVisibleSkills,
	readSkillBody,
	skillVisibility,
} from "../src/host/skills.ts";
import {
	buildBridgeCatalog,
	CALL_TOOL_NAME,
	type CatalogToolInfo,
	formatBridgeToolInfo,
	isOmpHarnessTool,
	isOmpMcpTool,
	isOmpPiSideBuiltin,
	isOmpTranscriptControlTool,
	parseBridgeCallRequest,
	selectBridgedTools,
	TOOL_INFO_TOOL_NAME,
	toPlainJsonSchema,
} from "../src/host/tool-catalog.ts";
import {
	agyAuthInstructions,
	agyBrainRoot,
	agyConversationDir,
	agyVersionVerdict,
	checkAgyVersion,
	compareVersionTuples,
	formatAgyAccountLine,
	isAgyInstalled,
	listAgyArtifacts,
	listAgyTasks,
	parseAcpAuthenticateTier,
	parseAgyLoginStatus,
	parseAgyUsageJson,
	parseAgyVersionTriple,
	parseLsofOwners,
	quotaBar,
	resetAgyVersionCache,
	resetLabel,
	resolveAgyBinary,
	tailAgyTaskLog,
} from "../src/util/agy-cli.ts";
import { writeJsonAtomic, writeTextAtomic } from "../src/util/atomic-write.ts";
import { formatInlineDiff } from "../src/util/diff.ts";
import { redactText, redactValue } from "../src/util/redact.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetAgyVersionCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("host/plugin-settings", () => {
	test("returns defaults when raw settings and env are empty", () => {
		expect(resolveBridgeSettings({}, {})).toEqual(DEFAULT_BRIDGE_SETTINGS);
	});

	test("applies raw plugin settings and lets env overrides win", () => {
		const resolved = resolveBridgeSettings(
			{
				binary: "/usr/local/bin/agy",
				bridgeTools: "mcp",
				nativeSteps: "cards",
				approvalsGateMode: "dedicated",
				approvalsMode: "ask",
				digest: false,
				systemPrompt: false,
				askTool: false,
				leanAgent: true,
				readOnly: true,
				turnTimeoutMin: 20,
				inactivityTimeoutMin: 8,
				acpSessionTimeoutMs: 45_000,
				acpUsageEstimate: "off",
				defaultModel: "gemini-4-neon",
				defaultThinking: "high",
				debug: true,
			},
			{
				AGY_BIN: "/opt/bin/agy",
				AGY_BRIDGE_TOOLS: "codemode",
				AGY_NATIVE_STEPS: "inline",
				AGY_APPROVALS_GATE_MODE: "off",
				AGY_APPROVALS_MODE: "deny",
				AGY_DIGEST: "true",
				AGY_SYSTEM_PROMPT: "1",
				AGY_ASK_TOOL: "yes",
				AGY_LEAN_AGENT: "false",
				AGY_READ_ONLY: "0",
				AGY_TURN_TIMEOUT_MIN: "30",
				AGY_INACTIVITY_TIMEOUT_MIN: "10",
				AGY_ACP_SESSION_TIMEOUT_MS: "60000",
				AGY_USAGE_ESTIMATE: "estimate",
				AGY_DEFAULT_MODEL: "gemini-4-carbon",
				AGY_DEFAULT_THINKING: "xhigh",
				AGY_DEBUG: "off",
			},
		);

		expect(resolved).toEqual({
			binary: "/opt/bin/agy",
			bridgeTools: "codemode",
			nativeSteps: "inline",
			approvalsGateMode: "off",
			approvalsMode: "deny",
			digest: true,
			systemPrompt: true,
			askTool: true,
			leanAgent: false,
			readOnly: false,
			turnTimeoutMin: 30,
			inactivityTimeoutMin: 10,
			acpSessionTimeoutMs: 60_000,
			acpUsageEstimate: "estimate",
			defaultModel: "gemini-4-carbon",
			defaultThinking: "xhigh",
			debug: false,
		});
	});

	test("ignores invalid raw and env values", () => {
		const resolved = resolveBridgeSettings(
			{
				bridgeTools: "invalid",
				turnTimeoutMin: -5,
				defaultThinking: "ultra",
			},
			{
				AGY_BRIDGE_TOOLS: "bogus",
				AGY_TURN_TIMEOUT_MIN: "NaN",
				AGY_INACTIVITY_TIMEOUT_MIN: "0",
				AGY_DIGEST: "maybe",
			},
		);
		expect(resolved.bridgeTools).toBe("all");
		expect(resolved.turnTimeoutMin).toBe(15);
		expect(resolved.inactivityTimeoutMin).toBe(5);
		expect(resolved.digest).toBe(true);
		expect(resolved.defaultThinking).toBe("medium");
	});

	test("supports mutable runtime session overrides", () => {
		const store = createBridgeSettingsStore(DEFAULT_BRIDGE_SETTINGS);
		expect(store.get().nativeSteps).toBe("inline");
		store.update({ nativeSteps: "cards", readOnly: true });
		expect(store.get().nativeSteps).toBe("cards");
		expect(store.get().readOnly).toBe(true);
		expect(store.getOverrides()).toEqual({ nativeSteps: "cards", readOnly: true });
		store.setBase({ ...DEFAULT_BRIDGE_SETTINGS, defaultModel: "gemini-4-carbon" });
		expect(store.get().defaultModel).toBe("gemini-4-carbon");
		expect(store.get().nativeSteps).toBe("cards");
		store.resetOverrides();
		expect(store.get().nativeSteps).toBe("inline");
		expect(store.getOverrides()).toEqual({});
	});

	test("loadBridgeSettings resolves cleanly for a temp directory", async () => {
		const dir = makeTempDir("omp-bridge-settings-");
		const settings = await loadBridgeSettings(dir, { AGY_DEFAULT_MODEL: "gemini-4-neon" });
		expect(settings.defaultModel).toBe("gemini-4-neon");
	});
});

describe("host/approval-settings", () => {
	test("fails closed when settings are undefined", () => {
		expect(readHostApprovalPosture(undefined, "/tmp")).toBeUndefined();
		expect(hostGateWanted(undefined)).toBe(true);
		expect(resolveEffectiveGateMode("auto", undefined)).toBe("dedicated");
		expect(resolveAcpPermissionPolicy("inherit", undefined)).toBe("deny");
	});

	test("reads plain yolo posture from Settings.isolated without gating", () => {
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.approval": {},
			"tools.restrictedFolders": [],
		});
		const posture = readHostApprovalPosture(settings, "/tmp");
		expect(posture).toEqual({
			approvalMode: "yolo",
			policies: {},
			restrictedFolders: [],
		});
		expect(hostGateWanted(posture)).toBe(false);
		expect(resolveEffectiveGateMode("auto", posture)).toBe("off");
		expect(resolveAcpPermissionPolicy("inherit", posture)).toBe("auto");
	});

	test("gates when mode is non-yolo, restricted folders exist, or relevant tool is prompt/deny", () => {
		const writeSettings = Settings.isolated({ "tools.approvalMode": "write" });
		const writePosture = readHostApprovalPosture(writeSettings, "/tmp");
		expect(hostGateWanted(writePosture)).toBe(true);
		expect(resolveEffectiveGateMode("auto", writePosture)).toBe("dedicated");
		expect(resolveEffectiveGateMode("off", writePosture)).toBe("off");
		expect(resolveEffectiveGateMode("dedicated", { approvalMode: "yolo", policies: {}, restrictedFolders: [] })).toBe("dedicated");

		const folderSettings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": ["/etc"],
		});
		expect(hostGateWanted(readHostApprovalPosture(folderSettings, "/tmp"))).toBe(true);

		const toolSettings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.approval": { bash: "prompt" },
		});
		expect(hostGateWanted(readHostApprovalPosture(toolSettings, "/tmp"))).toBe(true);

		const dedicatedSettings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.approval": { [OMP_APPROVAL_TOOL_NAME]: "deny" },
		});
		expect(hostGateWanted(readHostApprovalPosture(dedicatedSettings, "/tmp"))).toBe(true);
	});

	test("resolves ACP permission policy for allow, ask, deny, and inherit", () => {
		const yolo = { approvalMode: "yolo" as const, policies: {}, restrictedFolders: [] };
		const ask = { approvalMode: "always-ask" as const, policies: {}, restrictedFolders: [] };
		expect(resolveAcpPermissionPolicy("allow", ask)).toBe("auto");
		expect(resolveAcpPermissionPolicy("ask", yolo)).toBe("deny");
		expect(resolveAcpPermissionPolicy("deny", yolo)).toBe("deny");
		expect(resolveAcpPermissionPolicy("inherit", yolo)).toBe("auto");
		expect(resolveAcpPermissionPolicy("inherit", ask)).toBe("deny");
	});
});

describe("host/context", () => {
	test("trims default OMP system prompt to actionable blocks and strips MCP Tool Commands", () => {
		const defaultBody = [
			OMP_DEFAULT_PROMPT_IDENTITY,
			"Lots of OMP protocol boilerplate.",
			"<skills>",
			"- alpha: Alpha skill",
			"</skills>",
			"<generic-rules>",
			"Always run tests.",
			"</generic-rules>",
		].join("\n");
		const projectPart = [
			"<project-context>",
			"<repo-rules>",
			"Follow AGENTS.md.",
			"</repo-rules>",
			"<dir-context>",
			"cwd=/repo",
			"</dir-context>",
			"<workspace-roots>",
			"/repo",
			"</workspace-roots>",
			"</project-context>",
			"<critical>",
			"Critical boilerplate.",
			"</critical>",
			"## MCP Server Instructions",
			"Keep server guidance.",
			"",
			"## MCP Tool Commands",
			"Run each as a command with the bash tool.",
			"- mcp__demo_one: One",
			"- mcp__demo_two: Two",
			"Additional mounted MCP tools omitted: 3",
			"",
			"User custom note.",
		].join("\n");
		const subagentBrief = "You are a focused worker.\n\n## MCP Tool Commands\nRun each as a command with the bash tool.\n- mcp__x: x";

		const normalized = normalizeOmpSystemPrompt([defaultBody, "eval prelude", projectPart, subagentBrief], {
			skillsTool: true,
		});
		expect(normalized).toContain("<repo-rules>\nFollow AGENTS.md.\n</repo-rules>");
		expect(normalized).toContain("<dir-context>\ncwd=/repo\n</dir-context>");
		expect(normalized).toContain("<workspace-roots>\n/repo\n</workspace-roots>");
		expect(normalized).toContain(`${OMP_SKILLS_INTRO}\n<skills>\n- alpha: Alpha skill\n</skills>`);
		expect(normalized).toContain("<generic-rules>\nAlways run tests.\n</generic-rules>");
		expect(normalized).toContain("## MCP Server Instructions\nKeep server guidance.");
		expect(normalized).toContain("User custom note.");
		expect(normalized).toContain("You are a focused worker.");
		expect(normalized).not.toContain("## MCP Tool Commands");
		expect(normalized).not.toContain("Lots of OMP protocol boilerplate.");
		expect(normalized).not.toContain("eval prelude");

		const withoutSkills = normalizeOmpSystemPrompt([defaultBody], { skillsTool: false });
		expect(withoutSkills).not.toContain("<skills>");
		expect(withoutSkills).toContain("<generic-rules>");
	});

	test("passes custom system prompts through unchanged", () => {
		const ctx: Context = {
			systemPrompt: ["Custom prompt part 1", "Custom prompt part 2"],
			messages: [],
		};
		expect(extractContextSystemPrompt(ctx, { skillsTool: true })).toBe("Custom prompt part 1\n\nCustom prompt part 2");
		expect(extractContextSystemPrompt({ systemPrompt: ["   "], messages: [] }, { skillsTool: true })).toBeUndefined();
	});

	test("compacts MCP mount notices while preserving Unavailable entries and non-MCP commands", () => {
		const input = [
			"Hello",
			"<system-notice>",
			"Tool command inventory changed.",
			"Available:",
			"- `mcp__srv_a` — first",
			"- `mcp__srv_b` — second",
			"- `custom_cli` — keep me",
			"Unavailable; invocations fail:",
			"- `mcp__srv_old` — removed",
			"</system-notice>",
		].join("\n");
		const compacted = compactOmpUserMessageText(input);
		expect(compacted).toContain("2 mounted MCP tool commands omitted");
		expect(compacted).not.toContain("mcp__srv_a");
		expect(compacted).not.toContain("mcp__srv_b");
		expect(compacted).toContain("- `custom_cli` — keep me");
		expect(compacted).toContain("- `mcp__srv_old` — removed");
	});

	test("classifies summaries, roles, and extracts deduplicated tool names", () => {
		expect(isUserLikeRole("user")).toBe(true);
		expect(isUserLikeRole("developer")).toBe(true);
		expect(isUserLikeRole("assistant")).toBe(false);

		expect(isOmpCompactionSummary("  Prior model work/tool state available.\n...")).toBe(true);
		expect(isOmpCompactionSummary("Context replaced. The <handoff>...")).toBe(true);
		expect(isOmpBranchSummary("Branch-return summary: done")).toBe(true);
		expect(isOmpSummaryText("Branch-return summary: done")).toBe(true);
		expect(isOmpSummaryText("Regular message")).toBe(false);

		expect(stripMcpToolCommandsSection("No section here")).toBe("No section here");

		const ctx: Context = {
			messages: [],
			tools: [
				{ name: "read", description: "read", parameters: z.object({}) },
				{ name: "read", description: "dup", parameters: z.object({}) },
				{ name: "bash", description: "bash", parameters: z.object({}) },
			],
		};
		expect(extractContextToolNames(ctx)).toEqual(["read", "bash"]);
	});
});

describe("host/skills", () => {
	test("lists visible skills from pi.getCommands() and filters by <skills> block", () => {
		const dir = makeTempDir("omp-bridge-skills-");
		const alphaPath = path.join(dir, "alpha", "SKILL.md");
		const hiddenPath = path.join(dir, "hidden", "SKILL.md");
		fs.mkdirSync(path.dirname(alphaPath), { recursive: true });
		fs.mkdirSync(path.dirname(hiddenPath), { recursive: true });
		fs.writeFileSync(alphaPath, "# Alpha\nDo alpha.");
		fs.writeFileSync(hiddenPath, "# Hidden\nDo hidden.");

		const commands: SlashCommandInfo[] = [
			{ name: "skill:alpha", description: "Alpha skill", source: "skill", path: alphaPath },
			{ name: "skill:hidden", description: "Hidden skill", source: "skill", path: hiddenPath },
			{ name: "skill:nodesc", description: "", source: "skill", path: alphaPath },
			{ name: "agy", description: "Command", source: "extension" },
		];
		const host = { getCommands: () => commands };
		const visible = listVisibleSkills(host, {
			systemPrompt: () => [`${OMP_DEFAULT_PROMPT_IDENTITY}\n<skills>\n- alpha: Alpha skill\n</skills>`],
		});
		expect(visible).toHaveLength(1);
		expect(visible[0]?.name).toBe("alpha");
		expect(findSkillByName(visible, "alpha")?.filePath).toBe(alphaPath);
		expect(catalogSummary(visible)).toBe("- alpha: Alpha skill");
		expect(activateSkillSchema(visible)).toEqual({
			type: "object",
			properties: {
				name: {
					type: "string",
					enum: ["alpha"],
					description: "Skill name from the catalog in this tool's description.",
				},
			},
			required: ["name"],
		});
		expect(readSkillBody(visible[0]!)).toBe("# Alpha\nDo alpha.");

		const noneVisible = skillVisibility({ systemPrompt: () => OMP_DEFAULT_PROMPT_IDENTITY });
		expect(noneVisible?.(visible[0]!)).toBe(false);
		expect(skillVisibility({ systemPrompt: () => "Custom prompt" })).toBeUndefined();
	});

	test("readSkillBody blocks symlinks escaping skill directory", () => {
		const dir = makeTempDir("omp-bridge-skill-escape-");
		const outside = path.join(dir, "secret.txt");
		const skillDir = path.join(dir, "myskill");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(outside, "top-secret");
		const linkPath = path.join(skillDir, "SKILL.md");
		fs.symlinkSync(outside, linkPath);
		const body = readSkillBody({ name: "myskill", description: "desc", filePath: linkPath, dir: skillDir });
		expect(body).toContain("escapes skill directory");
	});
});

describe("host/tool-catalog", () => {
	const readSchema = z.object({
		path: z.string(),
		limit: z.number().optional(),
	});

	const tools: CatalogToolInfo[] = [
		{ name: "read", description: "Read file", parameters: readSchema, sourceInfo: { source: "builtin", path: "<builtin:read>" } },
		{
			name: "glob",
			description: "Glob files",
			parameters: z.object({ pattern: z.string() }),
			sourceInfo: { source: "builtin", path: "<builtin:glob>" },
		},
		{
			name: "task",
			description: "Spawn subagent",
			parameters: z.object({ prompt: z.string() }),
			sourceInfo: { source: "builtin", path: "<builtin:task>" },
		},
		{
			name: "codemode",
			description: "Run script",
			parameters: z.object({ code: z.string() }),
			sourceInfo: { source: "builtin", path: "<builtin:codemode>" },
		},
		{ name: "resolve", description: "Harness resolve", sourceInfo: { source: "builtin", path: "<builtin:resolve>" } },
		{ name: "checkpoint", description: "Transcript checkpoint", sourceInfo: { source: "builtin", path: "<builtin:checkpoint>" } },
		{ name: "AskAntigravity", description: "Bridge ask", sourceInfo: { source: "extension", path: "/ext/index.ts" } },
		{ name: OMP_APPROVAL_TOOL_NAME, description: "Approval gate", sourceInfo: { source: "extension", path: "/ext/index.ts" } },
		{
			name: "mcp__github_list",
			description: "List repos",
			parameters: z.object({ org: z.string() }),
			sourceInfo: { source: "mcp", path: "mcp:github" },
			mcpServerName: "github",
			mcpReadOnlyHint: true,
		},
		{
			name: "resolve",
			description: "User extension resolve",
			parameters: z.object({ id: z.string() }),
			sourceInfo: { source: "extension", path: "/user/my-ext.ts" },
		},
	];
	const allActive = tools.map((tool) => tool.name);

	test("lowers omptype schemas using toJsonSchema({ io: 'input' })", () => {
		const lowered = toPlainJsonSchema(readSchema);
		expect(lowered.type).toBe("object");
		expect(lowered.properties).toBeDefined();
		expect(lowered.required).toEqual(["path"]);
	});

	test("classifies harness, transcript-control, pi-side builtin, and MCP tools", () => {
		expect(isOmpHarnessTool(tools[4]!)).toBe(true);
		expect(isOmpHarnessTool(tools[9]!)).toBe(false);
		expect(isOmpTranscriptControlTool(tools[5]!)).toBe(true);
		expect(isOmpPiSideBuiltin(tools[2]!)).toBe(true);
		expect(isOmpPiSideBuiltin(tools[0]!)).toBe(false);
		expect(isOmpMcpTool(tools[8]!)).toBe(true);
	});

	test("builds catalog for all, codemode, mcp, and none modes", () => {
		const allCatalog = buildBridgeCatalog(tools, allActive, { mode: "all", hidden: new Set(["glob"]) });
		expect(allCatalog.direct.map((t) => t.name)).toEqual(["read"]);
		expect(allCatalog.proxied.map((t) => t.name)).toEqual(["task", "codemode", "mcp__github_list", "resolve"]);
		expect(allCatalog.allBridged.map((t) => t.name)).toEqual(["read", TOOL_INFO_TOOL_NAME, CALL_TOOL_NAME]);

		const codemodeCatalog = buildBridgeCatalog(tools, allActive, { mode: "codemode" });
		expect(codemodeCatalog.direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(codemodeCatalog.proxied.map((t) => t.name)).toEqual(["task", "mcp__github_list", "resolve"]);

		const mcpCatalog = buildBridgeCatalog(tools, allActive, { mode: "mcp" });
		expect(mcpCatalog.direct).toEqual([]);
		expect(mcpCatalog.proxied.map((t) => t.name)).toEqual(["mcp__github_list"]);

		expect(selectBridgedTools(tools, allActive, "none")).toEqual([]);
	});

	test("formats bridge_tool_info and parses bridge_call_tool requests", () => {
		const authorized = selectBridgedTools(tools, allActive, "all");
		const listAll = formatBridgeToolInfo(authorized, ["*"]);
		expect(listAll.isError).toBe(false);
		expect(listAll.content[0]?.text).toContain("mcp__github_list");

		const detail = formatBridgeToolInfo(authorized, ["task", "nonexistent"]);
		expect(detail.isError).toBe(false);
		expect(detail.content[0]?.text).toContain("### task");
		expect(detail.content[0]?.text).toContain("Unknown or inactive tools: nonexistent");

		const okCall = parseBridgeCallRequest({ name: "task", arguments_json: '{"prompt":"hi"}' }, authorized);
		expect(okCall).toEqual({ ok: true, name: "task", args: { prompt: "hi" } });

		const blocked = parseBridgeCallRequest({ name: "AskAntigravity", arguments_json: "{}" }, authorized);
		expect(blocked.ok).toBe(false);

		const badJson = parseBridgeCallRequest({ name: "task", arguments_json: "[1,2]" }, authorized);
		expect(badJson.ok).toBe(false);
	});
});

describe("util/atomic-write", () => {
	test("writes atomically with 0600 mode and preserves symlink targets", () => {
		const dir = makeTempDir("omp-bridge-atomic-");
		const nested = path.join(dir, "a", "b", "data.json");
		writeJsonAtomic(nested, { ok: true });
		expect(JSON.parse(fs.readFileSync(nested, "utf8"))).toEqual({ ok: true });
		if (process.platform !== "win32") {
			expect(fs.statSync(nested).mode & 0o777).toBe(0o600);
		}

		const target = path.join(dir, "real.txt");
		const link = path.join(dir, "link.txt");
		fs.symlinkSync(target, link);
		writeTextAtomic(link, "hello", { mode: 0o644 });
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe("hello");
	});
});

describe("util/redact", () => {
	test("redacts API keys, OAuth tokens, headers, and JSON secret fields", () => {
		const input = [
			"AIzaSyAbCdEfGhIjKlMnOpQrStUv",
			"sk-proj-1234567890abcdef",
			"ya29.a0AfH6SMBx1234567890",
			"Authorization: Bearer supersecretvalue",
			'{"refresh_token":"1//0eSecretRefreshToken12345","ok":"keep"}',
		].join(" ");
		const redacted = redactText(input);
		expect(redacted).not.toContain("AIzaSy");
		expect(redacted).not.toContain("sk-proj-");
		expect(redacted).not.toContain("ya29.");
		expect(redacted).not.toContain("supersecretvalue");
		expect(redacted).not.toContain("SecretRefreshToken");
		expect(redacted).toContain('"ok":"keep"');
		expect(redactValue({ nested: ["sk-1234567890abcdef"] })).toEqual({ nested: ["<redacted>"] });
	});
});

describe("util/diff", () => {
	test("formats line-numbered inline diffs with truncation and binary/unchanged guards", () => {
		expect(formatInlineDiff("same\n", "same\n")).toBe("");
		expect(formatInlineDiff("a\u0000b", "c")).toBe("");

		const diff = formatInlineDiff("line1\nline2\nline3\n", "line1\nchanged\nline3\n");
		expect(diff).toContain(" 1 line1");
		expect(diff).toContain("-2 line2");
		expect(diff).toContain("+2 changed");
		expect(diff).toContain(" 3 line3");

		const bigOld = Array.from({ length: 20 }, (_, i) => `old-${i}`).join("\n");
		const bigNew = Array.from({ length: 20 }, (_, i) => `new-${i}`).join("\n");
		const truncated = formatInlineDiff(bigOld, bigNew, 5);
		expect(truncated).toContain("more diff lines");
	});
});

describe("util/agy-cli", () => {
	test("resolves binary, parses versions, and checks a fake agy executable", async () => {
		expect(resolveAgyBinary("", { AGY_BIN: "/custom/agy" })).toBe("/custom/agy");
		expect(resolveAgyBinary("/explicit/agy", { AGY_BIN: "/custom/agy" })).toBe("/explicit/agy");
		expect(resolveAgyBinary("", {})).toBe("agy");

		expect(parseAgyVersionTriple("agy_acp_server_1.10.2")).toBe("1.10.2");
		expect(compareVersionTuples("1.10.0", "1.9.9")).toBeGreaterThan(0);
		expect(agyVersionVerdict("agy 1.5.11")).toEqual({ status: "ok", version: "1.5.11", raw: "agy 1.5.11" });
		expect(agyVersionVerdict("agy 1.4.0")).toEqual({ status: "unsupported", version: "1.4.0", raw: "agy 1.4.0" });
		expect(agyVersionVerdict("agy dev-build")).toEqual({ status: "development", version: "dev", raw: "agy dev-build" });
		expect(agyVersionVerdict("nonsense")).toEqual({ status: "invalid", raw: "nonsense" });

		const dir = makeTempDir("omp-bridge-agy-bin-");
		const fakeAgy = path.join(dir, "agy");
		fs.writeFileSync(fakeAgy, "#!/bin/sh\necho 'agy 1.6.2'\n", { mode: 0o755 });
		expect(await isAgyInstalled(fakeAgy)).toBe(true);
		expect(await isAgyInstalled(path.join(dir, "missing-agy"))).toBe(false);
		const check = await checkAgyVersion(fakeAgy);
		expect(check.status).toBe("ok");
		expect(check.version).toBe("1.6.2");
	});

	test("parses account status, ACP tier, quota JSON, and formats quota helpers", () => {
		expect(parseAgyLoginStatus("Signed in as alice@example.com (oauth-personal)\n", 0)).toEqual({
			status: "signed_in",
			email: "alice@example.com",
			method: "oauth-personal",
		});
		expect(parseAgyLoginStatus("Not signed in", 1)).toEqual({ status: "signed_out" });
		expect(parseAcpAuthenticateTier({ _meta: { antigravity: { tier: { name: "Google AI Pro" } } } })).toBe("Google AI Pro");
		expect(formatAgyAccountLine({ status: "signed_in", email: "alice@example.com", plan: "Google AI Pro" })).toBe(
			"alice@example.com (Google AI Pro)",
		);

		const report = parseAgyUsageJson(
			JSON.stringify({
				status: "SUCCESS",
				command: {
					name: "usage",
					data: {
						groups: [
							{
								name: "Gemini 4",
								buckets: [{ id: "g4", name: "5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-14T19:53:00Z" }],
							},
						],
					},
				},
			}),
		);
		expect(report.groups).toHaveLength(1);
		expect(report.groups[0]?.buckets[0]?.remainingFraction).toBe(0.75);
		expect(quotaBar(0.5)).toBe("██████████░░░░░░░░░░");
		expect(resetLabel("2026-12-14T19:53:00", new Date("2026-12-14T10:00:00"))).toBe("resets 19:53");
		expect(agyAuthInstructions("agy")).toContain("agy login");
	});

	test("lists artifacts safely, parses lsof, lists tasks, and tails task logs", async () => {
		const home = makeTempDir("omp-bridge-brain-");
		expect(agyBrainRoot(home)).toBe(path.join(home, ".gemini", "antigravity-cli", "brain"));
		const convDir = agyConversationDir("conv-1", home);
		fs.mkdirSync(path.join(convDir, ".tempmediaStorage"), { recursive: true });
		fs.mkdirSync(path.join(convDir, ".system_generated", "tasks"), { recursive: true });

		fs.writeFileSync(path.join(convDir, "notes.md"), "# Notes");
		fs.writeFileSync(path.join(convDir, "notes.md.metadata.json"), "{}");
		fs.writeFileSync(path.join(convDir, ".tempmediaStorage", "shot.png"), "png");
		const outsideFile = path.join(home, "outside.txt");
		fs.writeFileSync(outsideFile, "nope");
		fs.symlinkSync(outsideFile, path.join(convDir, "escape.txt"));

		const artifacts = await listAgyArtifacts(convDir);
		expect(artifacts.map((a) => a.name).sort()).toEqual(["notes.md", "shot.png"]);
		expect(artifacts.find((a) => a.name === "shot.png")?.mediaType).toBe("image");

		const owners = parseLsofOwners("p1234\nn/tmp/task-1.log\np5678\nn/tmp/task-2.log\n");
		expect(owners.get("/tmp/task-1.log")?.has(1234)).toBe(true);
		expect(owners.get("/tmp/task-2.log")?.has(5678)).toBe(true);

		const log1 = path.join(convDir, ".system_generated", "tasks", "task-1.log");
		fs.writeFileSync(log1, "0123456789abcdef");
		const tasks = await listAgyTasks(convDir);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.id).toBe(1);
		expect(await tailAgyTaskLog(log1, 6)).toBe("abcdef");
	});
});
