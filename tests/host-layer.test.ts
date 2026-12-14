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
import { DIRECT_TOOLS_FILENAME, directToolsPath, readDirectTools } from "../src/host/direct-tools.ts";
import { DEFAULT_BRIDGE_SETTINGS, loadBridgeSettings, PLUGIN_ID, resolveBridgeSettings } from "../src/host/plugin-settings.ts";
import { PROMPT_APPEND_FILENAME, promptAppendPath, readPromptAppend } from "../src/host/prompt-append.ts";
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
import {
	agyInstallCommand,
	agyMissingMessage,
	agyUpdateMessage,
	createAgySetupChecker,
	hasAntigravityAuthMetadata,
	runAgyOfficialInstaller,
} from "../src/util/agy-setup.ts";
import { writeJsonAtomic, writeTextAtomic } from "../src/util/atomic-write.ts";
import { createDailyLogger, defaultLogsDir } from "../src/util/daily-log.ts";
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
		expect(resolveBridgeSettings({}, {})).toEqual({ settings: DEFAULT_BRIDGE_SETTINGS, invalid: [] });
	});

	test("applies raw plugin settings and lets env overrides win", () => {
		const { settings: resolved, invalid } = resolveBridgeSettings(
			{
				binary: "/usr/local/bin/agy",
				bridgeTools: "mcp",
				nativeSteps: "cards",
				approvalsGateMode: "dedicated",
				approvalsMode: "ask",
				digest: false,
				handoff: "sync",
				systemPrompt: false,
				askTool: false,
				webTools: true,
				backgroundWatch: false,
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
				AGY_HANDOFF: "digest",
				AGY_SYSTEM_PROMPT: "1",
				AGY_ASK_TOOL: "yes",
				AGY_WEB_TOOLS: "0",
				AGY_BACKGROUND_WATCH: "true",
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
			handoff: "digest",
			systemPrompt: true,
			askTool: true,
			webTools: false,
			backgroundWatch: true,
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
		expect(invalid).toEqual([]);
	});

	test("falls back past invalid env and raw values and names each one", () => {
		const { settings: resolved, invalid } = resolveBridgeSettings(
			{
				bridgeTools: "invalid",
				handoff: "unknown",
				webTools: "maybe",
				backgroundWatch: "nope",
				turnTimeoutMin: -5,
				defaultThinking: "ultra",
			},
			{
				AGY_BRIDGE_TOOLS: "bogus",
				AGY_HANDOFF: "nope",
				AGY_WEB_TOOLS: "unsure",
				AGY_BACKGROUND_WATCH: "later",
				AGY_TURN_TIMEOUT_MIN: "NaN",
				AGY_INACTIVITY_TIMEOUT_MIN: "0",
				AGY_DIGEST: "maybe",
			},
		);
		expect(resolved.bridgeTools).toBe("all");
		expect(resolved.handoff).toBe("digest");
		expect(resolved.webTools).toBe(false);
		expect(resolved.backgroundWatch).toBe(true);
		expect(resolved.turnTimeoutMin).toBe(15);
		expect(resolved.inactivityTimeoutMin).toBe(5);
		expect(resolved.digest).toBe(true);
		expect(resolved.defaultThinking).toBe("medium");
		expect(invalid).toEqual([
			"AGY_BRIDGE_TOOLS",
			"bridgeTools",
			"AGY_DIGEST",
			"AGY_HANDOFF",
			"handoff",
			"AGY_WEB_TOOLS",
			"webTools",
			"AGY_BACKGROUND_WATCH",
			"backgroundWatch",
			"AGY_TURN_TIMEOUT_MIN",
			"turnTimeoutMin",
			"AGY_INACTIVITY_TIMEOUT_MIN",
			"defaultThinking",
		]);
	});

	test("loadBridgeSettings warns about a project's invalid setting and keeps its valid ones", async () => {
		const dir = makeTempDir("omp-bridge-settings-");
		fs.mkdirSync(path.join(dir, ".omp"));
		fs.writeFileSync(
			path.join(dir, ".omp", "plugin-overrides.json"),
			JSON.stringify({ settings: { [PLUGIN_ID]: { nativeSteps: "card", handoff: "sync" } } }),
		);
		const warnings: { message: string; data: unknown }[] = [];
		const settings = await loadBridgeSettings(
			dir,
			{ AGY_DEFAULT_MODEL: "gemini-4-neon" },
			{ warn: (message: string, data?: unknown) => void warnings.push({ message, data }) },
		);
		expect(settings.handoff).toBe("sync");
		expect(settings.nativeSteps).toBe("inline");
		expect(settings.defaultModel).toBe("gemini-4-neon");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toBe("antigravity-bridge ignored invalid plugin settings");
		expect(warnings[0]?.data).toEqual({ keys: expect.arrayContaining(["nativeSteps"]) });
	});

	test("loadBridgeSettings warns when plugin settings cannot be read and still applies env", async () => {
		const warnings: { message: string; data: unknown }[] = [];
		const settings = await loadBridgeSettings(
			makeTempDir("omp-bridge-settings-"),
			{ AGY_NATIVE_STEPS: "cards" },
			{ warn: (message: string, data?: unknown) => void warnings.push({ message, data }) },
			async () => {
				throw new Error("omp-plugins.lock.json is not JSON");
			},
		);
		expect(settings).toEqual({ ...DEFAULT_BRIDGE_SETTINGS, nativeSteps: "cards" });
		expect(warnings).toEqual([
			{ message: "antigravity-bridge could not read its plugin settings", data: { error: "omp-plugins.lock.json is not JSON" } },
		]);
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

describe("host/direct-tools", () => {
	test("returns empty set when file is missing and parses comments, blanks, BOM, and duplicates", () => {
		const agentDir = makeTempDir("omp-bridge-direct-tools-");
		expect(DIRECT_TOOLS_FILENAME).toBe("direct-tools.txt");
		expect(directToolsPath(agentDir)).toBe(path.join(agentDir, "antigravity-bridge", "direct-tools.txt"));
		expect(readDirectTools(agentDir).size).toBe(0);

		const filePath = directToolsPath(agentDir);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, "\uFEFF# comment\n\n  my_tool  \r\nother_tool\n# another\nmy_tool\n   \n");
		expect([...readDirectTools(agentDir)]).toEqual(["my_tool", "other_tool"]);
	});
});

describe("host/prompt-append", () => {
	test("returns undefined when missing or blank, trims content, and caps UTF-8 bytes cleanly", () => {
		const agentDir = makeTempDir("omp-bridge-prompt-append-");
		expect(PROMPT_APPEND_FILENAME).toBe("prompt-append.md");
		expect(promptAppendPath(agentDir)).toBe(path.join(agentDir, "antigravity-bridge", "prompt-append.md"));
		expect(readPromptAppend(agentDir)).toBeUndefined();

		const filePath = promptAppendPath(agentDir);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, "   \n\t  ");
		expect(readPromptAppend(agentDir)).toBeUndefined();

		fs.writeFileSync(filePath, "\uFEFF  Always verify tests.  \n");
		expect(readPromptAppend(agentDir)).toBe("Always verify tests.");

		fs.writeFileSync(filePath, "你好世界abcdef");
		const capped = readPromptAppend(agentDir, 7);
		expect(capped).toBe("你好");
		expect(Buffer.byteLength(capped ?? "", "utf8")).toBeLessThanOrEqual(7);
	});
});

describe("util/daily-log", () => {
	test("filters levels by default, redacts secrets, and prunes expired daily files", async () => {
		const agentDir = makeTempDir("omp-bridge-daily-log-");
		const logsDir = defaultLogsDir(agentDir);
		expect(logsDir).toBe(path.join(agentDir, "antigravity-bridge", "logs"));
		fs.mkdirSync(logsDir, { recursive: true });
		fs.writeFileSync(path.join(logsDir, "2026-11-20.ndjson"), '{"old":true}\n');
		fs.writeFileSync(path.join(logsDir, "2026-12-10.ndjson"), '{"recent":true}\n');
		fs.writeFileSync(path.join(logsDir, "keep-me.ndjson"), '{"other":true}\n');

		const fixedNow = (): Date => new Date(2026, 11, 14, 12, 0, 0);
		const logger = createDailyLogger({ dir: logsDir, retentionDays: 14, debug: false, now: fixedNow });
		expect(logger.todayPath()).toBe(path.join(logsDir, "2026-12-14.ndjson"));

		logger.log("routine.debug", { ok: true }, "debug");
		logger.log("routine.info", { ok: true }, "info");
		logger.log("routine.warn", { note: "minor" }, "warn");
		logger.log("turn.timeout", { detail: "AIzaSyAbCdEfGhIjKlMnOpQrStUv", headers: [{ name: "Authorization", value: "secret" }] }, "warn");
		logger.log("turn.error", { token: "top-secret", err: new Error("Authorization: Bearer supersecretvalue") }, "error");
		await logger.flush();

		expect(fs.existsSync(path.join(logsDir, "2026-11-20.ndjson"))).toBe(false);
		expect(fs.existsSync(path.join(logsDir, "2026-12-10.ndjson"))).toBe(true);
		expect(fs.existsSync(path.join(logsDir, "keep-me.ndjson"))).toBe(true);

		const lines = fs.readFileSync(logger.todayPath(), "utf8").trim().split("\n");
		expect(lines).toHaveLength(2);
		const first = JSON.parse(lines[0]!) as { event: string; level: string; data: Record<string, unknown> };
		const second = JSON.parse(lines[1]!) as { event: string; level: string; data: { token: string; err: { message: string } } };
		expect(first.event).toBe("turn.timeout");
		expect(first.level).toBe("warn");
		expect(first.data.detail).toBe("<redacted>");
		expect(first.data.headers).toBe("[redacted]");
		expect(second.event).toBe("turn.error");
		expect(second.data.token).toBe("[redacted]");
		expect(second.data.err.message).not.toContain("supersecretvalue");
	});

	test("writes all levels when debug is enabled", async () => {
		const logsDir = path.join(makeTempDir("omp-bridge-daily-debug-"), "logs");
		const fixedNow = (): Date => new Date(2026, 11, 14, 12, 0, 0);
		const logger = createDailyLogger({ dir: logsDir, debug: true, now: fixedNow });
		logger.log("evt.debug", { a: 1 }, "debug");
		logger.log("evt.info", { b: 2 }, "info");
		logger.log("evt.warn", { c: 3 }, "warn");
		logger.log("evt.error", { d: 4 }, "error");
		await logger.flush();
		const lines = fs.readFileSync(logger.todayPath(), "utf8").trim().split("\n");
		expect(lines).toHaveLength(4);
	});
});

describe("util/agy-setup", () => {
	test("detects auth metadata, formats messages, and builds platform install commands", () => {
		const home = makeTempDir("omp-bridge-auth-meta-");
		expect(hasAntigravityAuthMetadata(home, { env: {}, platform: "linux" })).toBe(false);
		fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
		fs.writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), "{}");
		expect(hasAntigravityAuthMetadata(home, { env: {}, platform: "linux" })).toBe(true);

		expect(agyMissingMessage()).toContain("Antigravity CLI (agy) is not installed");
		expect(agyMissingMessage("/custom/agy")).toContain("/custom/agy");
		expect(agyUpdateMessage("1.4.0", "1.5.3")).toContain("1.4.0");
		expect(agyUpdateMessage("1.4.0", "1.5.3")).toContain("1.5.3");

		expect(agyInstallCommand("darwin").command).toBe("bash");
		expect(agyInstallCommand("darwin").args[1]).toContain("https://antigravity.google/cli/install.sh");
		expect(agyInstallCommand("win32").command).toBe("powershell.exe");
	});

	test("runAgyOfficialInstaller handles success, exit failure, and verify failure", async () => {
		const ok = await runAgyOfficialInstaller({
			platform: "darwin",
			run: async () => ({ code: 0, output: "installed" }),
			verify: async () => true,
		});
		expect(ok).toEqual({ ok: true, output: "installed" });

		const failed = await runAgyOfficialInstaller({
			platform: "darwin",
			run: async () => ({ code: 1, output: "curl failed" }),
			verify: async () => true,
		});
		expect(failed).toEqual({ ok: false, error: "curl failed" });

		const unverified = await runAgyOfficialInstaller({
			platform: "darwin",
			run: async () => ({ code: 0, output: "already installed at /opt/agy" }),
			verify: async () => false,
		});
		expect(unverified.ok).toBe(false);
		if (!unverified.ok) {
			expect(unverified.error).toContain("already installed at /opt/agy");
		}
	});

	test("createAgySetupChecker handles headless missing, interactive install with lock, outdated version, and auth hint once per process", async () => {
		const logs: { event: string; level?: string }[] = [];
		const headlessCheck = createAgySetupChecker({
			hasUI: false,
			checkInstalled: async () => false,
			log: (event, _data, level) => logs.push({ event, level }),
		});
		const h1 = await headlessCheck();
		const h2 = await headlessCheck();
		expect(h1.status).toBe("missing_headless");
		expect(h2).toEqual(h1);
		expect(logs.filter((l) => l.event === "agy.setup.missing")).toHaveLength(1);

		let lockUsed = false;
		const statuses: (string | undefined)[] = [];
		const notices: { message: string; level: string }[] = [];
		const interactiveCheck = createAgySetupChecker({
			hasUI: true,
			ui: {
				confirm: async () => true,
				notify: (message, level) => notices.push({ message, level }),
				setStatus: (_id, text) => statuses.push(text),
			},
			withLock: async (fn) => {
				lockUsed = true;
				return fn();
			},
			checkInstalled: async () => false,
			runInstaller: async () => ({ ok: true, output: "done" }),
		});
		const installed = await interactiveCheck();
		expect(installed.status).toBe("installed");
		expect(lockUsed).toBe(true);
		expect(statuses).toEqual(["Installing Antigravity CLI…", undefined]);
		expect(notices[0]?.level).toBe("info");

		const outdatedNotices: string[] = [];
		const outdatedCheck = createAgySetupChecker({
			hasUI: true,
			ui: {
				notify: (message) => outdatedNotices.push(message),
			},
			checkInstalled: async () => true,
			checkVersion: async () => ({ status: "unsupported", version: "1.4.2", raw: "agy 1.4.2" }),
		});
		const outdated = await outdatedCheck();
		expect(outdated.status).toBe("outdated");
		expect(outdatedNotices[0]).toContain("1.4.2");

		const authNotices: string[] = [];
		const authHintCheck = createAgySetupChecker({
			hasUI: true,
			ui: {
				notify: (message) => authNotices.push(message),
			},
			checkInstalled: async () => true,
			checkVersion: async () => ({ status: "ok", version: "1.6.0", raw: "agy 1.6.0" }),
			hasAuthMetadata: () => false,
		});
		const authHint = await authHintCheck();
		expect(authHint.status).toBe("auth_hint");
		expect(authNotices[0]).toContain("agy login");
	});
});
