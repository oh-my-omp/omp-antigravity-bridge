import type { Settings } from "@oh-my-pi/pi-coding-agent";
import {
	type ApprovalMode,
	type ApprovalPolicy,
	approvalRestrictions,
	resolveApprovalFromContext,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { ApprovalGateMode, ApprovalModeChoice } from "../contracts.ts";

export type { ApprovalMode, ApprovalPolicy };

export const OMP_APPROVAL_TOOL_NAME = "antigravity_native_approval";

const GATE_RELEVANT_TOOLS: readonly string[] = [OMP_APPROVAL_TOOL_NAME, "bash", "write", "edit"];

export interface HostApprovalPosture {
	readonly approvalMode: ApprovalMode;
	readonly policies: Readonly<Record<string, ApprovalPolicy>>;
	readonly restrictedFolders: readonly string[];
}

function normalizePolicy(value: unknown): ApprovalPolicy | undefined {
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	if (lowered === "allow" || lowered === "deny" || lowered === "prompt") return lowered;
	return undefined;
}

export function readHostApprovalPosture(settings: Settings | undefined, cwd?: string): HostApprovalPosture | undefined {
	if (!settings) return undefined;
	try {
		const resolved = resolveApprovalFromContext({ settings });
		const policies: Record<string, ApprovalPolicy> = {};
		for (const [tool, value] of Object.entries(resolved.userPolicies)) {
			const normalized = normalizePolicy(value);
			if (normalized) policies[tool] = normalized;
		}
		const restrictions = approvalRestrictions(settings, cwd);
		const restrictedFolders = restrictions ? restrictions.restrictedFolders.filter((folder) => folder.trim().length > 0) : [];
		return {
			approvalMode: resolved.approvalMode,
			policies,
			restrictedFolders,
		};
	} catch {
		return undefined;
	}
}

export function hostGateWanted(posture: HostApprovalPosture | undefined): boolean {
	if (!posture) return true;
	if (posture.approvalMode !== "yolo") return true;
	if (posture.restrictedFolders.length > 0) return true;
	return GATE_RELEVANT_TOOLS.some((tool) => {
		const policy = posture.policies[tool];
		return policy === "prompt" || policy === "deny";
	});
}

export function resolveEffectiveGateMode(gateMode: ApprovalGateMode, posture: HostApprovalPosture | undefined): "dedicated" | "off" {
	if (gateMode === "off") return "off";
	if (gateMode === "dedicated") return "dedicated";
	return hostGateWanted(posture) ? "dedicated" : "off";
}

export function resolveAcpPermissionPolicy(askMode: ApprovalModeChoice, posture: HostApprovalPosture | undefined): "auto" | "deny" {
	if (askMode === "allow") return "auto";
	if (askMode !== "inherit") return "deny";
	return hostGateWanted(posture) ? "deny" : "auto";
}
