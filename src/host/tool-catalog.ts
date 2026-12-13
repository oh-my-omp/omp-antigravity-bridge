import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";
import type { BridgedToolSpec, BridgeToolsMode } from "../contracts.ts";
import { OMP_APPROVAL_TOOL_NAME } from "./approval-settings.ts";
import { ACTIVATE_SKILL_TOOL_NAME } from "./skills.ts";

export const TOOL_INFO_TOOL_NAME = "bridge_tool_info";
export const CALL_TOOL_NAME = "bridge_call_tool";

const MAX_DESC_NAMES_CHARS = 4000;
const MAX_INFO_TOOLS_PER_CALL = 20;

export const OMP_HARNESS_TOOL_NAMES: ReadonlySet<string> = new Set([
	"resolve",
	"reject",
	"propose",
	"report_issue",
	"init_experiment",
	"run_experiment",
	"log_experiment",
	"update_notes",
]);

export const OMP_TRANSCRIPT_CONTROL_TOOLS: ReadonlySet<string> = new Set(["checkpoint", "rewind", "new_context"]);

export const ENGINE_GATED_BUILTINS: ReadonlySet<string> = new Set(["read", "bash", "edit", "write", "grep", "find", "glob", "ls"]);

export const BRIDGE_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
	"AskAntigravity",
	"antigravity",
	"agy_web_search",
	"agy_read_url",
	ACTIVATE_SKILL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	CALL_TOOL_NAME,
	OMP_APPROVAL_TOOL_NAME,
]);

export interface CatalogToolInfo {
	readonly name: string;
	readonly description?: string;
	readonly parameters?: unknown;
	readonly sourceInfo?: { readonly source?: string; readonly path?: string };
	readonly mcpServerName?: string;
	readonly mcpReadOnlyHint?: boolean;
}

export interface BridgeCatalogHost {
	getAllTools(): readonly ToolInfo[];
	getActiveTools(): readonly string[];
}

export interface BridgeCatalogOptions {
	readonly mode: BridgeToolsMode;
	readonly hidden?: ReadonlySet<string>;
	readonly lean?: boolean;
	readonly extraDirect?: ReadonlySet<string>;
}

export interface BridgeCatalog {
	readonly authorized: readonly CatalogToolInfo[];
	readonly direct: readonly BridgedToolSpec[];
	readonly proxied: readonly CatalogToolInfo[];
	readonly allBridged: readonly BridgedToolSpec[];
}

const DEFAULT_INPUT_SCHEMA: Readonly<Record<string, unknown>> = {
	type: "object",
	properties: {},
	additionalProperties: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toPlainJsonSchema(parameters: unknown): Readonly<Record<string, unknown>> {
	let raw: unknown = parameters;
	if (typeof parameters === "function" || (typeof parameters === "object" && parameters !== null)) {
		if ("toJsonSchema" in parameters && typeof parameters.toJsonSchema === "function") {
			try {
				raw = parameters.toJsonSchema.call(parameters, { io: "input" });
			} catch {
				return DEFAULT_INPUT_SCHEMA;
			}
		}
	}
	if (!isRecord(raw)) return DEFAULT_INPUT_SCHEMA;
	try {
		const cloned: unknown = JSON.parse(JSON.stringify(raw));
		return isRecord(cloned) ? cloned : DEFAULT_INPUT_SCHEMA;
	} catch {
		return DEFAULT_INPUT_SCHEMA;
	}
}

export function isOmpHarnessTool(tool: CatalogToolInfo): boolean {
	if (!OMP_HARNESS_TOOL_NAMES.has(tool.name)) return false;
	const source = tool.sourceInfo?.source;
	return source === "builtin" || (source === "extension" && tool.sourceInfo?.path === `<extension:${tool.name}>`);
}

export function isOmpTranscriptControlTool(tool: CatalogToolInfo): boolean {
	return tool.sourceInfo?.source === "builtin" && OMP_TRANSCRIPT_CONTROL_TOOLS.has(tool.name);
}

export function isOmpMcpTool(tool: CatalogToolInfo): boolean {
	return tool.sourceInfo?.source === "mcp" || typeof tool.mcpServerName === "string" || /pi-mcp-adapter/.test(tool.sourceInfo?.path ?? "");
}

export function isOmpPiSideBuiltin(tool: CatalogToolInfo): boolean {
	return (
		tool.sourceInfo?.source === "builtin" &&
		!ENGINE_GATED_BUILTINS.has(tool.name) &&
		!OMP_TRANSCRIPT_CONTROL_TOOLS.has(tool.name) &&
		!OMP_HARNESS_TOOL_NAMES.has(tool.name)
	);
}

function isCoreBuiltin(tool: CatalogToolInfo): boolean {
	return tool.sourceInfo?.source === "builtin" && !isOmpPiSideBuiltin(tool);
}

export function selectBridgedTools(
	all: readonly CatalogToolInfo[],
	active: readonly string[],
	mode: BridgeToolsMode,
	hidden: ReadonlySet<string> = new Set(),
): CatalogToolInfo[] {
	if (mode === "none") return [];
	const enabled = new Set(active);
	return all.filter((tool) => {
		if (!enabled.has(tool.name)) return false;
		if (hidden.has(tool.name)) return false;
		if (BRIDGE_INTERNAL_TOOLS.has(tool.name)) return false;
		if (isOmpHarnessTool(tool)) return false;
		if (isOmpTranscriptControlTool(tool)) return false;
		if (mode === "codemode") {
			return tool.name === "codemode" || !isCoreBuiltin(tool);
		}
		if (mode === "mcp") {
			return isOmpMcpTool(tool);
		}
		return !isCoreBuiltin(tool) || ENGINE_GATED_BUILTINS.has(tool.name) || tool.name === "codemode";
	});
}

function toDirectSpec(tool: CatalogToolInfo): BridgedToolSpec {
	return {
		name: tool.name,
		description: tool.description ?? tool.name,
		inputSchema: toPlainJsonSchema(tool.parameters),
		direct: true,
		readOnly: tool.mcpReadOnlyHint,
	};
}

export function bridgeToolInfoSpec(proxied: readonly CatalogToolInfo[]): BridgedToolSpec {
	const cleaned = proxied.map((tool) => tool.name.replace(/[\r\n]+/g, " ").trim()).filter(Boolean);
	let namesText = "";
	let shown = 0;
	for (const name of cleaned) {
		const next = shown === 0 ? name : `${namesText}, ${name}`;
		if (next.length > MAX_DESC_NAMES_CHARS && shown > 0) break;
		namesText = next;
		shown += 1;
	}
	const remainder = cleaned.length - shown;
	const suffix = remainder > 0 ? `, ... (+${remainder} more; pass names: ["*"] to list all)` : "";
	return {
		name: TOOL_INFO_TOOL_NAME,
		description: `Inspect description and parameter schema for OMP tools before calling them via ${CALL_TOOL_NAME}. Pass ["*"] to list all names. Available OMP tools (${cleaned.length}): ${namesText}${suffix}`,
		inputSchema: {
			type: "object",
			properties: {
				names: {
					type: "array",
					items: { type: "string" },
					description: 'Exact OMP tool names to inspect (or ["*"] to list all available tools).',
				},
			},
			required: ["names"],
		},
		direct: false,
		readOnly: true,
	};
}

export function bridgeCallToolSpec(): BridgedToolSpec {
	return {
		name: CALL_TOOL_NAME,
		description: `Invoke an OMP tool listed in ${TOOL_INFO_TOOL_NAME}. Inspect its schema with ${TOOL_INFO_TOOL_NAME} first, then pass its exact name and a stringified JSON object in arguments_json.`,
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Exact OMP tool name to invoke." },
				arguments_json: {
					type: "string",
					description: "Stringified JSON object of tool arguments (omit or '{}' if none).",
				},
			},
			required: ["name"],
		},
		direct: false,
	};
}

export function buildBridgeCatalog(all: readonly CatalogToolInfo[], active: readonly string[], opts: BridgeCatalogOptions): BridgeCatalog {
	const authorized = selectBridgedTools(all, active, opts.mode, opts.hidden);
	if (authorized.length === 0) {
		return { authorized: [], direct: [], proxied: [], allBridged: [] };
	}

	const lean = opts.lean ?? false;
	let directTools: CatalogToolInfo[] = [];
	let proxied: CatalogToolInfo[] = [];

	if (opts.mode === "codemode") {
		const codemodeTool = authorized.find((tool) => tool.name === "codemode");
		directTools = codemodeTool ? [codemodeTool] : [];
		proxied = lean ? [...authorized] : authorized.filter((tool) => tool.name !== "codemode");
	} else {
		const extras = lean ? undefined : opts.extraDirect;
		for (const tool of authorized) {
			if (tool.name === "codemode") {
				proxied.push(tool);
			} else if (ENGINE_GATED_BUILTINS.has(tool.name) || extras?.has(tool.name)) {
				directTools.push(tool);
			} else {
				proxied.push(tool);
			}
		}
		if (lean) {
			proxied = [...authorized];
		}
	}

	const direct = directTools.map(toDirectSpec);
	const allBridged: BridgedToolSpec[] = [...direct];
	if (proxied.length > 0) {
		allBridged.push(bridgeToolInfoSpec(proxied), bridgeCallToolSpec());
	}
	return { authorized, direct, proxied, allBridged };
}

export function buildBridgeCatalogFromHost(host: BridgeCatalogHost, opts: BridgeCatalogOptions): BridgeCatalog {
	return buildBridgeCatalog(host.getAllTools(), host.getActiveTools(), opts);
}

export function formatBridgeToolInfo(
	authorized: readonly CatalogToolInfo[],
	rawNames: unknown,
): { readonly content: readonly { readonly type: "text"; readonly text: string }[]; readonly isError: boolean } {
	const names = Array.isArray(rawNames)
		? rawNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0).map((name) => name.trim())
		: [];
	if (names.length === 0) {
		return {
			content: [{ type: "text", text: "Error: names must be a non-empty array of tool names" }],
			isError: true,
		};
	}
	if (names.includes("*")) {
		const list = authorized.map((tool) => tool.name).join(", ") || "(none)";
		return {
			content: [{ type: "text", text: `Available OMP tools (${authorized.length}): ${list}` }],
			isError: false,
		};
	}
	const capped = names.slice(0, MAX_INFO_TOOLS_PER_CALL);
	const byName = new Map(authorized.map((tool) => [tool.name, tool]));
	const sections: string[] = [];
	const missing: string[] = [];
	for (const name of capped) {
		const tool = byName.get(name);
		if (!tool) {
			missing.push(name);
			continue;
		}
		sections.push(
			`### ${tool.name}\n${tool.description ?? tool.name}\n\nParameters schema:\n${JSON.stringify(toPlainJsonSchema(tool.parameters), null, 2)}`,
		);
	}
	if (missing.length > 0) sections.push(`Unknown or inactive tools: ${missing.join(", ")}`);
	if (names.length > MAX_INFO_TOOLS_PER_CALL) {
		sections.push(`Note: truncated to first ${MAX_INFO_TOOLS_PER_CALL} requested tools (${names.length} requested).`);
	}
	return {
		content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
		isError: missing.length === capped.length,
	};
}

export function parseBridgeCallRequest(
	raw: Readonly<Record<string, unknown>>,
	authorized: readonly CatalogToolInfo[],
): { readonly ok: true; readonly name: string; readonly args: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name) return { ok: false, error: "Error: name must be a non-empty string" };
	if (BRIDGE_INTERNAL_TOOLS.has(name) || !authorized.some((tool) => tool.name === name)) {
		return { ok: false, error: `OMP tool ${name} is not active or not exposed to Antigravity` };
	}
	const rawJson = raw.arguments_json;
	if (rawJson === undefined || rawJson === null || rawJson === "") {
		return { ok: true, name, args: {} };
	}
	if (isRecord(rawJson)) {
		return { ok: true, name, args: rawJson };
	}
	if (typeof rawJson !== "string") {
		return { ok: false, error: "Error: arguments_json must be a stringified JSON object" };
	}
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (!isRecord(parsed)) {
			return { ok: false, error: "Error: arguments_json must decode to a JSON object" };
		}
		return { ok: true, name, args: parsed };
	} catch (err) {
		return {
			ok: false,
			error: `Error: invalid arguments_json (${err instanceof Error ? err.message : String(err)})`,
		};
	}
}
