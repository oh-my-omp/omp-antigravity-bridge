import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";

export type NativeStepsMode = "inline" | "cards";
export type UsageEstimateMode = "estimate" | "off";
export type HandoffMode = "digest" | "sync";
export type ThinkingTier = "minimal" | "low" | "medium" | "high" | "xhigh";
export type SessionKind = "main" | "sub";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface BridgeSettings {
	readonly binary: string;
	readonly nativeSteps: NativeStepsMode;
	readonly digest: boolean;
	readonly handoff: HandoffMode;
	readonly systemPrompt: boolean;
	readonly askTool: boolean;
	readonly backgroundWatch: boolean;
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
	readonly prompted: Promise<void>;
	conversationId(): string | undefined;
	steer(prompt: string): boolean;
	abort(reason?: string): void;
}

export interface TurnDriver {
	onTurnEnd?: (outcome: TurnOutcome) => void;
	run(request: TurnRequest): Promise<TurnHandle>;
	close(mode: "recycle" | "shutdown", reason?: string): Promise<void>;
}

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
}

export type BridgeStreamSimple = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

export interface SessionPort {
	readonly kind: SessionKind;
	sessionId(): string | undefined;
	readonly streamSimple: BridgeStreamSimple;
}

export interface RealmSession {
	claim(signal: AbortSignal | undefined): void;
	leave(): void;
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
