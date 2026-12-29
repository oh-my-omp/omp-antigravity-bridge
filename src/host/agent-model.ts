import { PLUGIN_ID } from "./plugin-settings.ts";

export const AGY_AGENT = "agy";

const PROVIDER_PREFIX = "antigravity/";

export function agyModelRefusal(patterns: readonly string[]): string | undefined {
	if (patterns.length > 0 && patterns.every((pattern) => pattern.startsWith(PROVIDER_PREFIX))) return undefined;
	return `The ${AGY_AGENT} agent has no Antigravity model configured (resolved to: ${patterns.join(", ") || "nothing"}). Ask the user to open /model and bind the role @${PLUGIN_ID} to an ${PROVIDER_PREFIX}… model, then start the agent again.`;
}
