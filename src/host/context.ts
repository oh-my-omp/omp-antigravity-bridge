import type { Context } from "@oh-my-pi/pi-ai";

export const OMP_DEFAULT_PROMPT_IDENTITY = "You are omp's trusted coding assistant.";

export const OMP_SKILLS_INTRO =
	"Skills: when a skill below matches the task, call the `activate_skill` tool with its name first; it returns the skill's instructions.";

export const OMP_COMPACTION_PREFIXES: readonly string[] = ["Prior model work/tool state available.", "Context replaced. The <handoff>"];

export const OMP_BRANCH_SUMMARY_PREFIX = "Branch-return summary:";

export interface OmpPromptOptions {
	readonly skillsTool: boolean;
}

const MCP_MOUNT_NOTICE_BULLET = /^- `mcp__[^`]+`(?:[\s—–-]|$)/;
const MCP_MOUNT_NOTICE_UNAVAILABLE = /^Unavailable\b/;
const MCP_MOUNT_NOTICE_AVAILABLE = /^Available\b/;

export function isUserLikeRole(role: unknown): boolean {
	return role === "user" || role === "developer";
}

export function isOmpCompactionSummary(text: string): boolean {
	const head = text.trimStart();
	return OMP_COMPACTION_PREFIXES.some((prefix) => head.startsWith(prefix));
}

export function isOmpBranchSummary(text: string): boolean {
	return text.trimStart().startsWith(OMP_BRANCH_SUMMARY_PREFIX);
}

export function isOmpSummaryText(text: string): boolean {
	return isOmpCompactionSummary(text) || isOmpBranchSummary(text);
}

function lineBlock(text: string, tag: string): string | undefined {
	return new RegExp(`^<${tag}>\\n[\\s\\S]*?\\n</${tag}>$`, "m").exec(text)?.[0];
}

function isProjectPrompt(part: string): boolean {
	return part.trimStart().startsWith("<project-context>");
}

function projectPromptParts(part: string): { readonly blocks: readonly string[]; readonly append: string } {
	const repoRules = lineBlock(part, "repo-rules");
	const rest = repoRules ? part.replace(repoRules, "") : part;
	const close = /^<\/project-context>$/m.exec(rest);
	const body = close ? rest.slice(0, close.index) : rest;
	const afterClose = close ? rest.slice(close.index + close[0].length) : "";
	const critical = /^<critical>\n[\s\S]*?\n<\/critical>$/m.exec(afterClose);
	const append = critical ? afterClose.slice(critical.index + critical[0].length).trim() : "";
	const blocks = [repoRules, lineBlock(body, "dir-context"), lineBlock(body, "workspace-roots")].filter(
		(piece): piece is string => piece !== undefined,
	);
	return { blocks, append };
}

export function stripMcpToolCommandsSection(text: string): string {
	if (!text.includes("## MCP Tool Commands")) return text;
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const current = lines[i];
		if (current === undefined) continue;
		if (current === "## MCP Tool Commands") {
			let j = i + 1;
			while (j < lines.length && (lines[j] ?? "").trim() === "") j += 1;
			if (j < lines.length && (lines[j] ?? "").startsWith("Run each as a command with the bash tool.")) {
				j += 1;
				while (j < lines.length) {
					const line = lines[j] ?? "";
					if (line.trim() === "" || line.startsWith("- ") || line.startsWith("Additional mounted MCP tools omitted:")) {
						j += 1;
						continue;
					}
					break;
				}
				if (out.length > 0 && out[out.length - 1] !== "" && j < lines.length) out.push("");
				i = j - 1;
				continue;
			}
		}
		out.push(current);
	}
	return out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function compactOmpUserMessageText(text: string): string {
	if (!text.includes("Tool command inventory changed.")) return text;
	return text.replace(/<system-notice>\r?\n[\s\S]*?\r?\n<\/system-notice>/g, (block) => {
		const lines = block.split(/\r?\n/);
		const firstBody = lines.slice(1, -1).find((line) => line.trim().length > 0);
		if (firstBody !== "Tool command inventory changed.") return block;
		let mcpCount = 0;
		let insertAt = -1;
		let unavailable = false;
		const kept: string[] = [];
		for (const line of lines) {
			if (MCP_MOUNT_NOTICE_UNAVAILABLE.test(line)) unavailable = true;
			else if (MCP_MOUNT_NOTICE_AVAILABLE.test(line)) unavailable = false;
			if (!unavailable && MCP_MOUNT_NOTICE_BULLET.test(line)) {
				if (insertAt < 0) insertAt = kept.length;
				mcpCount += 1;
				continue;
			}
			kept.push(line);
		}
		if (mcpCount === 0) return block;
		kept.splice(
			insertAt,
			0,
			`- (${mcpCount} mounted MCP tool commands omitted; use \`bridge_tool_info\` / \`bridge_call_tool\` or run \`<tool-name> --help\` via bash)`,
		);
		return kept.join("\n");
	});
}

export function normalizeOmpSystemPrompt(systemPrompt: string | readonly string[] | undefined, opts: OmpPromptOptions): string {
	if (systemPrompt === undefined) return "";
	const parts = typeof systemPrompt === "string" ? [systemPrompt] : systemPrompt;
	const body = parts[0] ?? "";
	if (!body.trimStart().startsWith(OMP_DEFAULT_PROMPT_IDENTITY)) return parts.join("\n\n");
	const projectIdx = parts.findIndex((part, index) => index > 0 && isProjectPrompt(part));
	const afterBody = (projectIdx < 0 ? parts.slice(1) : parts.slice(projectIdx + 1)).map(stripMcpToolCommandsSection);
	const project = projectIdx < 0 ? { blocks: [], append: "" } : projectPromptParts(parts[projectIdx] ?? "");
	const append = stripMcpToolCommandsSection(project.append);
	const skills = opts.skillsTool ? lineBlock(body, "skills") : undefined;
	const genericRules = lineBlock(body, "generic-rules");
	return [...project.blocks, skills ? `${OMP_SKILLS_INTRO}\n${skills}` : undefined, genericRules, append, ...afterBody]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n\n");
}

export function extractContextSystemPrompt(context: Context, opts: OmpPromptOptions): string | undefined {
	const raw = context.systemPrompt;
	if (!raw || raw.length === 0) return undefined;
	const joined = raw.join("\n\n");
	if (!joined.trim()) return undefined;
	return normalizeOmpSystemPrompt(raw, opts);
}

export function extractContextToolNames(context: Context): string[] {
	const tools = context.tools;
	if (!Array.isArray(tools)) return [];
	const names: string[] = [];
	const seen = new Set<string>();
	for (const tool of tools) {
		const name = tool.name.trim();
		if (!name || seen.has(name)) continue;
		seen.add(name);
		names.push(name);
	}
	return names;
}
