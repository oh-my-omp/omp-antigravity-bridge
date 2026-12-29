import { describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { cfgProvidersOpenaiLiveSteering } from "@oh-my-pi/pi-coding-agent/session/settings";
import { LiveSteeringSwitch } from "../src/host/live-steering.ts";

const enabled = (settings: Settings): boolean => cfgProvidersOpenaiLiveSteering.get(settings);

describe("live steering switch", () => {
	test("opens live steering for an antigravity subagent only, and closes it for another provider", () => {
		const parent = Settings.isolated({});
		const child = parent.overlay({});
		const steering = new LiveSteeringSwitch();

		steering.sync(child, "antigravity");
		expect(enabled(child)).toBe(true);
		expect(enabled(parent)).toBe(false);

		steering.sync(child, "anthropic");
		expect(enabled(child)).toBe(false);
	});

	test("keeps live steering the user turned on", () => {
		const settings = Settings.isolated({ "providers.openaiLiveSteering": true });
		const steering = new LiveSteeringSwitch();

		steering.sync(settings, "antigravity");
		steering.sync(settings, "openai-codex");

		expect(enabled(settings)).toBe(true);
	});
});
