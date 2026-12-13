import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";

export type BridgeToolsMode = "all" | "codemode" | "mcp" | "none";
export type NativeStepsMode = "inline" | "cards";
export type ApprovalGateMode = "auto" | "dedicated" | "off";
export type ApprovalModeChoice = "inherit" | "ask" | "allow" | "deny";
export type UsageEstimateMode = "estimate" | "off";
export type HandoffMode = "digest" | "sync";
export type ThinkingTier = "minimal" | "low" | "medium" | "high" | "xhigh";
export type SessionKind = "main" | "sub";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface BridgeSettings {
	readonly binary: string;
	readonly bridgeTools: BridgeToolsMode;
	readonly nativeSteps: NativeStepsMode;
	readonly approvalsGateMode: ApprovalGateMode;
	readonly approvalsMode: ApprovalModeChoice;
	readonly digest: boolean;
	readonly handoff: HandoffMode;
	readonly systemPrompt: boolean;
	readonly askTool: boolean;
	readonly webTools: boolean;
	readonly backgroundWatch: boolean;
	readonly leanAgent: boolean;
	readonly readOnly: boolean;
	readonly turnTimeoutMin: number;
	readonly inactivityTimeoutMin: number;
	readonly acpSessionTimeoutMs: number;
	readonly acpUsageEstimate: UsageEstimateMode;
	readonly defaultModel: string;
	readonly defaultThinking: ThinkingTier;
	readonly debug: boolean;
}

export interface NativeBackgroundInfo {
	readonly conversationId: string;
	readonly turnStartMs: number;
}

export type BridgeLogFn = (event: string, data?: Readonly<Record<string, unknown>>, level?: LogLevel) => void;

export interface PromptImageBlock {
	readonly data: string;
	readonly mimeType: string;
}

export interface PromptResourceBlock {
	readonly uri: string;
	readonly text: string;
	readonly mimeType?: string;
}

export interface AcpMcpServerHeader {
	readonly name: string;
	readonly value: string;
}

export interface AcpMcpServerConfig {
	readonly name: string;
	readonly type: "http";
	readonly url: string;
	readonly headers: readonly AcpMcpServerHeader[];
}

export interface PermissionOption {
	readonly optionId: string;
	readonly name?: string;
	readonly kind?: string;
}

export interface PermissionRequest {
	readonly sessionId: string;
	readonly toolCall?: {
		readonly toolCallId?: string;
		readonly title?: string;
		readonly kind?: string;
		readonly rawInput?: unknown;
	};
	readonly options: readonly PermissionOption[];
}

export interface LeanAgentSpec {
	readonly name: string;
	readonly body: string;
}

export interface UsageCounters {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly estimated?: boolean;
}

export type DriverActivity =
	| { readonly kind: "text"; readonly delta: string }
	| { readonly kind: "thinking"; readonly delta: string }
	| {
			readonly kind: "tool_call";
			readonly callId: string;
			readonly name: string;
			readonly status: "started" | "completed" | "failed";
			readonly mcpServer?: string;
			readonly path?: string;
			readonly command?: string;
			readonly query?: string;
			readonly output?: string;
			readonly diff?: string;
			readonly callIdArgument?: string;
			readonly rawInput?: unknown;
	  }
	| { readonly kind: "usage"; readonly usage: UsageCounters };

export interface TurnRequest {
	readonly prompt: string;
	readonly cwd: string;
	readonly model: string;
	readonly thinking?: ThinkingTier;
	readonly conversationId?: string;
	readonly images?: readonly PromptImageBlock[];
	readonly resources?: readonly PromptResourceBlock[];
	readonly signal?: AbortSignal;
	readonly turnTimeoutMs: number;
	readonly inactivityTimeoutMs: number;
	readonly onActivity: (activity: DriverActivity) => void;
}

export type TurnStatus = "OK" | "ERROR" | "ABORTED";

export interface TurnOutcome {
	readonly status: TurnStatus;
	readonly conversationId?: string;
	readonly error?: string;
	readonly aborted?: boolean;
	readonly usage?: UsageCounters;
}

export interface TurnHandle {
	readonly outcome: Promise<TurnOutcome>;
	conversationId(): string | undefined;
	pauseTimeouts(): void;
	resumeTimeouts(): void;
	abort(reason?: string): void;
}

export type DriverState = "idle" | "starting" | "running" | "closed";

export interface DriverSnapshot {
	readonly state: DriverState;
	readonly conversationId?: string;
	readonly agentInfo?: { readonly name?: string; readonly version?: string; readonly title?: string };
	readonly stagedHome?: string;
	readonly stats: {
		readonly spawns: number;
		readonly turns: number;
		readonly reused: number;
		readonly reconnects: number;
	};
	readonly lifecycle: readonly { readonly at: number; readonly event: string; readonly detail?: string }[];
}

export interface TurnDriver {
	readonly state: DriverState;
	readonly activeHandle: TurnHandle | null;
	onTurnEnd?: (outcome: TurnOutcome) => void;
	run(request: TurnRequest): Promise<TurnHandle>;
	snapshot(): DriverSnapshot;
	close(mode: "recycle" | "shutdown", reason?: string): Promise<void>;
}

export interface SkillEntry {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
	readonly dir: string;
}

export interface BridgedToolSpec {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
	readonly direct: boolean;
	readonly readOnly?: boolean;
}

export interface ApprovalRequestPayload {
	readonly tool: string;
	readonly input: Readonly<Record<string, unknown>>;
	readonly conversationId?: string;
	readonly cwd?: string;
}

export type ApprovalDecision = { readonly allow: true } | { readonly allow: false; readonly reason: string };

export interface NativeDisplayEvent {
	readonly callId?: string;
	readonly name: string;
	readonly status: "started" | "completed" | "failed";
	readonly mcpServer?: string;
	readonly path?: string;
	readonly command?: string;
	readonly query?: string;
	readonly output?: string;
	readonly diff?: string;
	readonly callIdArgument?: string;
}

export interface PollRunData {
	readonly target: string;
	readonly count: number;
	readonly firstAt: string;
	readonly lastAt: string;
	readonly state: "running" | "settled" | "failed";
}

export interface PollView {
	readonly callId: string;
	readonly target: string;
	readonly state: "pending" | "settled" | "failed";
}

export interface ApprovalPark {
	has(ticket: string): boolean;
	park(payload: ApprovalRequestPayload, timeoutMs: number): { readonly ticket: string; readonly decision: Promise<ApprovalDecision> };
	resolve(ticket: string, decision: ApprovalDecision): boolean;
	failAll(reason: string): void;
}

export interface McpToolCallResult {
	readonly content: readonly (
		| { readonly type: "text"; readonly text: string }
		| { readonly type: "image"; readonly data: string; readonly mimeType: string }
	)[];
	readonly isError?: boolean;
}

export interface McpBridgeDeps {
	listTools(): readonly BridgedToolSpec[];
	onToolCall(callId: string, name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<McpToolCallResult>;
	onApproval?(ticket: string, payload: ApprovalRequestPayload): void;
}

export interface McpServerHandle {
	readonly port: number;
	readonly token: string;
	readonly approvals: ApprovalPark;
	addRoute(deps: McpBridgeDeps): { readonly token: string; remove(): void };
	close(): Promise<void>;
}

export interface BridgeEndpoint {
	readonly port: number;
	readonly token: string;
	readonly realmToken: string;
	readonly approvals: ApprovalPark;
	close(): Promise<void>;
}

export interface BridgeAttachResult {
	readonly ok: boolean;
	readonly reason?: string;
	readonly handle?: BridgeEndpoint;
	readonly first: boolean;
}

export type BridgeStreamSimple = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

export interface SessionPort {
	readonly kind: SessionKind;
	sessionId(): string | undefined;
	cwd(): string;
	streamSimple: BridgeStreamSimple;
	hasActiveTurn(): boolean;
	conversationId(): string | undefined;
}

export interface RealmSession {
	attachBridge(deps: McpBridgeDeps, log: BridgeLogFn): Promise<BridgeAttachResult>;
	claim(signal: AbortSignal | undefined): void;
	leave(): Promise<void>;
}

export interface AgyModelEntry {
	readonly id: string;
	readonly name: string;
	readonly reasoning: boolean;
	readonly efforts: readonly ThinkingTier[];
	readonly defaultEffort?: ThinkingTier;
	readonly contextWindow: number;
	readonly maxTokens: number;
}

export interface SessionBinding {
	readonly conversationId: string;
	readonly updatedAt: number;
	readonly watermark?: number;
	readonly sysPromptHash?: string;
	readonly sysPromptUpdates?: number;
	readonly compactionFingerprint?: string;
}
