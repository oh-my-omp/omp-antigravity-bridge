import type { BridgedToolSpec, LeanAgentSpec } from "../contracts.ts";

export const LEAN_AGENT_NAME = "omp-bridge-lean";

export const COMPACT_RETURN_SENTENCE =
	"Batch related steps into one script; compute and filter inside the script and return only what the answer needs.";

const DIRECT_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export type LeanAgentTool = Pick<BridgedToolSpec, "name"> & {
	readonly description?: string;
};

export interface LeanAgentBodyInput {
	readonly tools: readonly LeanAgentTool[];
	readonly codemodeDirect?: boolean;
}

export function leanAgentBody({ tools, codemodeDirect = false }: LeanAgentBodyInput): string {
	const available = new Set(tools.map((tool) => tool.name));
	const direct = DIRECT_TOOL_NAMES.filter((name) => available.has(name));
	const parts: string[] = [
		'You run embedded in OMP as a lean agent: your only tool is call_mcp_tool, and it reaches exactly one MCP server, "pi-bridge" (the OMP extension bridge).',
		'Call it with ServerName "pi-bridge", ToolName set to the OMP tool name, and Arguments set to that tool\'s arguments object.',
	];
	if (direct.length > 0) {
		parts.push(`Direct OMP tools, call by ToolName with their arguments: ${direct.join(", ")}.`);
	}
	if (available.has("codemode")) {
		parts.push(
			codemodeDirect
				? 'All OMP tool work runs through ToolName "codemode": Arguments {"code": "<JavaScript source>"}.'
				: 'Batched or multi-step work can also run through ToolName "bridge_call_tool" with Arguments {"name":"codemode","arguments_json":"{\\"code\\":\\"<JavaScript source>\\"}"}.',
		);
		const cm = tools.find((tool) => tool.name === "codemode");
		if (cm?.description) {
			parts.push(cm.description);
		} else {
			parts.push(
				'Scripts run OMP-side as the body of an async function: top-level await and return work; call OMP tools as tools.<name>(args). ALL_TOOLS lists every callable tool, searchTools("<query>") ranks them, and describeTool("<name>") shows a call shape before you use it.',
			);
		}
		parts.push(COMPACT_RETURN_SENTENCE);
	}
	parts.push(
		'Other OMP tools (extensions) are not advertised by name: call ToolName "bridge_tool_info" with Arguments {"names":["*"]} to list them, or {"names":["<tool>"]} for one tool\'s schema, then run one with ToolName "bridge_call_tool" and Arguments {"name":"<tool>","arguments_json":"<its arguments as a stringified JSON object>"}.',
	);
	parts.push(
		'When a call answers STILL RUNNING with a callId, call ToolName "bridge_poll_result" with Arguments {"callId":"<id>"} until it settles. If the poll answer tells you to stop polling and end the turn, obey it: the settled result arrives as your next message.',
	);
	parts.push(
		"Your native task and subagent tools are not OMP's: never delegate through native subagent tools, do the work yourself through the OMP tools above, and keep results in your reply. The OMP read tool returns image files as visible images. When you need the user's input, ask through OMP's ask_user_question tool (discover it with bridge_tool_info).",
	);
	return `${parts.join("\n\n")}\n`;
}

export function createLeanAgentSpec(input: LeanAgentBodyInput): LeanAgentSpec {
	return {
		name: LEAN_AGENT_NAME,
		body: leanAgentBody(input),
	};
}
