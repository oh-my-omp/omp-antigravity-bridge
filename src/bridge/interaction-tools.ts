import { randomUUID } from "node:crypto";
import type { Context, Tool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { SubmittedResult } from "../provider/stream.ts";
import type { InteractionTool } from "./interaction-server.ts";

const YIELD_TOOL = "yield";

export function sendMessageTool(pi: ExtensionAPI, ctx: ExtensionContext): InteractionTool {
	const self = ctx.agent;
	const parent = self.parentId ? ` The agent that started you is "${self.parentId}".` : "";
	return {
		name: "SendMessage",
		description: `Send a message to an OMP agent. This is how you do what OMP instructions call \`write agent://<id>\`. Your own id is "${self.id}".${parent} Returns at once; an answer arrives later as a message in this conversation.`,
		inputSchema: {
			type: "object",
			properties: {
				to: { type: "string", description: 'Exact id of the receiving OMP agent, e.g. "Main".' },
				message: { type: "string", description: "The message text. The receiver sees nothing else of this conversation." },
			},
			required: ["to", "message"],
			additionalProperties: false,
		},
		async call({ to, message }) {
			if (typeof to !== "string" || to.trim() === "") throw new Error("`to` must name an OMP agent id");
			if (typeof message !== "string" || message.trim() === "") throw new Error("`message` must not be empty");
			const result = await InternalUrlRouter.instance().write(`agent://${encodeURIComponent(to.trim())}`, message, {
				cwd: ctx.cwd,
				session: {
					cwd: ctx.cwd,
					hasUI: false,
					settings: pi.pi.settings,
					getSessionFile: () => ctx.sessionManager.getSessionFile() ?? null,
					getSessionSpawns: () => null,
					agentRegistry: AgentRegistry.global(),
					getAgentId: () => self.id,
					taskDepth: self.depth,
				},
			});
			if (result?.isError) throw new Error(result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));
			return JSON.stringify(result ?? { sent: true });
		},
	};
}

export class ResultInbox {
	#yieldTool: Pick<Tool, "name" | "description" | "parameters"> | undefined;
	#results: SubmittedResult[] = [];

	observe(declared: Context["tools"], registered: () => readonly Pick<Tool, "name" | "description" | "parameters">[]): void {
		const isYield = (tool: { readonly name: string }): boolean => tool.name === YIELD_TOOL;
		this.#yieldTool = declared?.find(isYield) ?? registered().find(isYield);
	}

	take(): readonly SubmittedResult[] {
		return this.#results.splice(0);
	}

	tool(): InteractionTool | undefined {
		const target = this.#yieldTool;
		if (!target) return undefined;
		return {
			name: "SubmitResult",
			description:
				"Hand in the result of your assignment to the OMP agent that started you. This is how you do what OMP instructions call `yield`, with the same arguments. Call it when the work is done, then end your turn.",
			inputSchema: toolWireSchema(target),
			call: async (args) => {
				this.#results.push({ callId: `yield_${randomUUID()}`, name: YIELD_TOOL, arguments: args });
				return "Recorded. OMP receives it when this turn ends.";
			},
		};
	}
}
