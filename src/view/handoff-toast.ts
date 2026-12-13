import { tr } from "../../omomp-shared/i18n.ts";
import type { HandoffMode } from "../contracts.ts";

const ANTIGRAVITY_APIS: ReadonlySet<string> = new Set(["omp-antigravity-bridge", "agy-bridge"]);
const ANTIGRAVITY_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "agy"]);

export interface ModelIdentity {
	readonly provider: string;
	readonly id: string;
	readonly api?: string;
}

export interface HandoffToastInput {
	readonly model: ModelIdentity | undefined;
	readonly bound: boolean;
	readonly hasPriorMessages: boolean;
	readonly handoff: HandoffMode;
	readonly digestEnabled?: boolean;
	readonly source?: "set" | "cycle" | "restore";
}

export function isAntigravityModel(
	model: (Pick<ModelIdentity, "provider"> & Partial<Pick<ModelIdentity, "id" | "api">>) | undefined,
): boolean {
	if (!model) return false;
	if (model.api && ANTIGRAVITY_APIS.has(model.api)) return true;
	return ANTIGRAVITY_PROVIDERS.has(model.provider);
}

export class ModelChangeTracker {
	#lastKey: string | undefined;

	baseline(model: ModelIdentity | undefined): void {
		this.#lastKey = model ? `${model.provider}/${model.id}` : undefined;
	}

	observe(model: ModelIdentity | undefined): ModelIdentity | undefined {
		const key = model ? `${model.provider}/${model.id}` : undefined;
		if (key === this.#lastKey) return undefined;
		this.#lastKey = key;
		return model;
	}

	baselineOnSessionSwitch(pi: object): void {
		const on: unknown = Reflect.get(pi, "on");
		if (typeof on !== "function") return;
		const handler = (_event: unknown, ctx: { readonly model?: ModelIdentity }): void => {
			this.baseline(ctx.model);
		};
		Reflect.apply(on, pi, ["session_switch", handler]);
	}
}

export function formatHandoffToast(input: HandoffToastInput): string | undefined {
	if (input.source === "restore") return undefined;
	if (!isAntigravityModel(input.model)) return undefined;
	if (input.bound) return undefined;
	if (!input.hasPriorMessages) return undefined;
	if (input.handoff === "digest" && input.digestEnabled === false) return undefined;
	if (input.handoff === "sync") {
		return tr(
			"Switched to Antigravity: prior session context will sync into the new conversation.",
			"已切换至 Antigravity：先前会话上下文将以 sync 模式同步到新对话。",
		);
	}
	return tr(
		"Switched to Antigravity: prior session context will hand off as a digest to the new conversation.",
		"已切换至 Antigravity：先前会话上下文将以 digest 摘要模式交接到新对话。",
	);
}
