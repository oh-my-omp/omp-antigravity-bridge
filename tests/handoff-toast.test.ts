import { afterEach, describe, expect, test } from "bun:test";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import { formatHandoffToast, isAntigravityModel, ModelChangeTracker, type ModelIdentity } from "../src/view/handoff-toast.ts";

const originalLang = process.env[LANGUAGE_ENV];

afterEach(() => {
	if (originalLang === undefined) {
		delete process.env[LANGUAGE_ENV];
	} else {
		process.env[LANGUAGE_ENV] = originalLang;
	}
});

describe("src/view/handoff-toast.ts", () => {
	const claude: ModelIdentity = { provider: "anthropic", id: "claude-sonnet-4" };
	const agy: ModelIdentity = { provider: "antigravity", id: "gemini-4-hydrogen", api: "omp-antigravity-bridge" };
	const agyNeon: ModelIdentity = { provider: "antigravity", id: "gemini-4-neon", api: "omp-antigravity-bridge" };

	test("ModelChangeTracker baselines session model and reports switches once", () => {
		const tracker = new ModelChangeTracker();
		tracker.baseline(claude);
		expect(tracker.observe(claude)).toBeUndefined();
		expect(tracker.observe(agy)).toEqual(agy);
		expect(tracker.observe(agy)).toBeUndefined();
		expect(tracker.observe(agyNeon)).toEqual(agyNeon);
		expect(tracker.observe(undefined)).toBeUndefined();
		expect(tracker.observe(claude)).toEqual(claude);
	});

	test("ModelChangeTracker.baselineOnSessionSwitch re-baselines on session_switch events", () => {
		const tracker = new ModelChangeTracker();
		const listeners = new Map<string, (event: unknown, ctx: { model?: ModelIdentity }) => void>();
		const fakePi = {
			on(event: string, handler: (event: unknown, ctx: { model?: ModelIdentity }) => void) {
				listeners.set(event, handler);
			},
		};
		tracker.baselineOnSessionSwitch(fakePi);
		expect(listeners.has("session_switch")).toBe(true);

		tracker.baseline(claude);
		listeners.get("session_switch")?.({}, { model: agy });
		expect(tracker.observe(agy)).toBeUndefined();
		expect(tracker.observe(claude)).toEqual(claude);

		tracker.baselineOnSessionSwitch({});
	});

	test("isAntigravityModel detects provider and bridge api", () => {
		expect(isAntigravityModel(undefined)).toBe(false);
		expect(isAntigravityModel(claude)).toBe(false);
		expect(isAntigravityModel(agy)).toBe(true);
		expect(isAntigravityModel({ provider: "agy", id: "m1" })).toBe(true);
		expect(isAntigravityModel({ provider: "custom", id: "m2", api: "agy-bridge" })).toBe(true);
	});

	test("formatHandoffToast returns bilingual toast for unbound mid-session switch in digest and sync modes", () => {
		process.env[LANGUAGE_ENV] = "en";
		const digestEn = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "digest",
		});
		expect(digestEn).toContain("digest");

		const syncEn = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "sync",
		});
		expect(syncEn).toContain("sync");

		process.env[LANGUAGE_ENV] = "zh";
		const digestZh = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "digest",
		});
		expect(digestZh).toContain("digest");
		expect(digestZh).toContain("Antigravity");

		const syncZh = formatHandoffToast({
			model: agy,
			bound: false,
			hasPriorMessages: true,
			handoff: "sync",
		});
		expect(syncZh).toContain("sync");
		expect(syncZh).toContain("Antigravity");
	});

	test("formatHandoffToast stays silent when bound, empty session, non-Antigravity, restore, or digest disabled", () => {
		expect(
			formatHandoffToast({
				model: agy,
				bound: true,
				hasPriorMessages: true,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: false,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: claude,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
				source: "restore",
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "digest",
				digestEnabled: false,
			}),
		).toBeUndefined();

		expect(
			formatHandoffToast({
				model: agy,
				bound: false,
				hasPriorMessages: true,
				handoff: "sync",
				digestEnabled: false,
			}),
		).toBeDefined();
	});
});
