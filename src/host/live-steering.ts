import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { cfgProvidersOpenaiLiveSteering } from "@oh-my-pi/pi-coding-agent/session/settings";

export function sessionSettings(ctx: ExtensionContext): Settings | undefined {
	const session = AgentRegistry.global().get(ctx.agent.id)?.session;
	return session && isLocalAgentSession(session) ? session.settings : undefined;
}

export class LiveSteeringSwitch {
	#opened: Settings | undefined;

	sync(settings: Settings | undefined, provider: string | undefined): void {
		if (provider === "antigravity") {
			if (!settings || cfgProvidersOpenaiLiveSteering.get(settings)) return;
			cfgProvidersOpenaiLiveSteering.override(settings, true);
			this.#opened = settings;
			return;
		}
		if (this.#opened) cfgProvidersOpenaiLiveSteering.clearOverride(this.#opened);
		this.#opened = undefined;
	}
}
