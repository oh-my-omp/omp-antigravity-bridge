import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eFixtureRun,
	type UiE2eRequest,
} from "../omomp-shared/ui-e2e.ts";
import { type AgySimObservation, type AgySimPlan, agySimObservationSchema } from "./sim/agy-sim.ts";

const SIM = fileURLToPath(new URL("./sim/agy-sim.ts", import.meta.url));
const PLUGIN = "omp-antigravity-bridge";
const AGY_MODEL = "antigravity/gemini-4-hydrogen";
const COMPOSER_FACT = '[data-role="omp.composer.fact"]';
const TOOL_ROW = (n: number): string => `.sf-work-line:nth-child(${n} of .sf-work-line) .sf-work-row`;
const LIVE_WAIT_MS = 8000;

const README_PROMPT = "Summarize the README";
const README_THOUGHT = "Reading the workspace README before answering.";
const README_ANSWER = "README.md lists three sections.";
const README_DONE = " Done.";
const README_STEP = "✓ view_file README.md";
const NATIVE_STATUS = "agy view_file… (1)";
const USAGE_STATUS = "ACP ≈ 1200 in / 80 out · cache 25% · 1 calls";

const ASK_PROMPT = "List the TODO comments in src/";
const ASK_ANSWER_LINE = "src/a.ts:3 TODO tidy the parser";
const ASK_REPLY = "Antigravity found one TODO comment.";
const ASK_HEADER = "✓ AskAntigravity";

const wireMessageSchema = z.object({ role: z.string() });
function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function agyFixture(plan: AgySimPlan): (context: UiE2eFixtureContext) => Promise<UiE2eFixtureRun> {
	return async (context) => {
		const root = path.dirname(context.cwd);
		const bin = path.join(root, "agy-bin", "agy");
		await mkdir(path.dirname(bin), { recursive: true });
		await writeFile(bin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(SIM)} "$@"\n`, { mode: 0o755 });
		const planFile = path.join(root, "agy-plan.json");
		await writeFile(planFile, `${JSON.stringify(plan, null, 2)}\n`);
		await mkdir(path.join(context.homeDir, ".gemini"), { recursive: true });
		await writeFile(path.join(context.homeDir, ".gemini", "oauth_creds.json"), "{}\n");
		return { env: { AGY_BIN: bin, AGY_SIM_PLAN: planFile } };
	};
}

function simObservations(ctx: CommonVerifyContext): AgySimObservation[] {
	return ctx.observations.flatMap((record) => {
		const parsed = agySimObservationSchema.safeParse(record);
		return parsed.success ? [parsed.data] : [];
	});
}

function toolResults(request: UiE2eRequest): number {
	return request.messages.filter((message) => {
		const parsed = wireMessageSchema.safeParse(message);
		return parsed.success && parsed.data.role === "tool";
	}).length;
}

function first(screen: TuiScreen, text: string): TuiTextMatch {
	const match = screen.findText(text)[0];
	assert.ok(match, `${JSON.stringify(text)} is not on the TUI screen\n${screen.dumpAnnotated()}`);
	return match;
}

function assertStyledApart(screen: TuiScreen, left: TuiTextMatch, right: TuiTextMatch, what: string): void {
	assert.ok(
		tuiStylesDiffer(left.dominantStyle, right.dominantStyle),
		`${what}: ${tuiStyleKey(left.dominantStyle)} on both sides\n${screen.dumpAnnotated()}`,
	);
}

function isShown(match: TernMatchedElement | undefined): match is TernMatchedElement {
	return match?.computed.visible === true && match.tree.rect[2] > 0 && match.tree.rect[3] > 0;
}

async function shown(screen: TernScreen, selector: string, needle: string): Promise<TernMatchedElement> {
	const match = await screen.findByText(selector, needle);
	assert.ok(isShown(match), `no visible ${selector} holds ${JSON.stringify(needle)} in Tern`);
	return match;
}

async function shownWithin(screen: TernScreen, selector: string, needle: string): Promise<TernMatchedElement> {
	const deadline = Date.now() + LIVE_WAIT_MS;
	for (;;) {
		const match = await screen.findByText(selector, needle);
		if (isShown(match)) return match;
		assert.ok(Date.now() < deadline, `no visible ${selector} held ${JSON.stringify(needle)} within ${LIVE_WAIT_MS}ms in Tern`);
		await Bun.sleep(150);
	}
}

async function goneWithin(screen: TernScreen, selector: string, needle: string): Promise<void> {
	const deadline = Date.now() + LIVE_WAIT_MS;
	while (isShown(await screen.findByText(selector, needle))) {
		assert.ok(Date.now() < deadline, `${selector} still shows ${JSON.stringify(needle)} after ${LIVE_WAIT_MS}ms in Tern`);
		await Bun.sleep(150);
	}
}

function assertColoredApart(left: TernMatchedElement, right: TernMatchedElement, what: string): void {
	assert.notEqual(left.computed.color, right.computed.color, `${what}: both are ${left.computed.color} in Tern`);
}

function assertModelConfigured(observations: readonly AgySimObservation[]): void {
	const models = observations.flatMap((entry) => (entry.event === "config" && entry.configId === "model" ? [entry.value] : []));
	assert.ok(models.includes("gemini-4-hydrogen"), `agy was never switched to gemini-4-hydrogen: ${JSON.stringify(models)}`);
}

function promptsMatched(observations: readonly AgySimObservation[]): string[] {
	return observations.flatMap((entry) => (entry.event === "prompt" ? [entry.matched] : []));
}

function assertReadmeTurn(ctx: CommonVerifyContext): void {
	assert.equal(ctx.requests.length, 0, "an Antigravity turn reached the scripted provider");
	const observations = simObservations(ctx);
	assertModelConfigured(observations);
	assert.deepEqual(promptsMatched(observations), [README_PROMPT], "agy did not run the scripted README turn");
	const session = observations.find((entry) => entry.event === "session");
	assert.ok(session?.event === "session" && session.mcpServers.includes("omp"), "agy got no omp MCP server");
}

const readmePlan: AgySimPlan = {
	turns: [
		{
			match: README_PROMPT,
			steps: [
				{ kind: "thought", text: README_THOUGHT },
				{ kind: "tool", name: "view_file", toolKind: "read", input: { AbsolutePath: "README.md" }, output: "3 sections", holdMs: 6000 },
				{ kind: "usage", input: 1200, output: 80, cacheRead: 400 },
				{ kind: "text", text: README_ANSWER },
				{ kind: "wait", ms: 6000 },
				{ kind: "text", text: README_DONE },
			],
		},
	],
};

const askPlan: AgySimPlan = {
	turns: [
		{
			match: ASK_PROMPT,
			steps: [
				{ kind: "thought", text: "Scanning src/ for TODO markers." },
				{ kind: "text", text: ASK_ANSWER_LINE },
			],
		},
	],
};

const statusCovers = [
	{ kind: "status", file: "index.ts" },
	{ kind: "status", file: "index.ts", name: "agy-usage" },
] as const;

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "agy-provider-turn-statuses-tui",
			covers: statusCovers,
			backends: ["tui"],
			model: AGY_MODEL,
			config: { expandThinkingBlocks: true },
			fixture: agyFixture(readmePlan),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: README_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: NATIVE_STATUS },
				{ kind: "expect-text", text: USAGE_STATUS },
				{ kind: "expect-text", text: `${README_ANSWER}${README_DONE}` },
			],
			activationMarkers: [README_STEP, `${README_ANSWER}${README_DONE}`],
			assertCommon: assertReadmeTurn,
			assertTui({ screen }) {
				assertStyledApart(screen, first(screen, README_STEP), first(screen, README_ANSWER), "the inline native step and the answer");
				assert.equal(screen.findText(NATIVE_STATUS).length, 0, `the native-step status outlived the step\n${screen.dumpAnnotated()}`);
				assert.equal(screen.findText("ACP ≈").length, 0, `the usage status outlived the turn\n${screen.dumpAnnotated()}`);
			},
		},
		{
			id: "agy-provider-turn-statuses-tern",
			covers: statusCovers,
			backends: ["tern"],
			model: AGY_MODEL,
			fixture: agyFixture(readmePlan),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: README_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: README_THOUGHT },
			],
			activationMarkers: [README_THOUGHT],
			assertCommon: assertReadmeTurn,
			async assertTern({ screen }) {
				await shownWithin(screen, COMPOSER_FACT, NATIVE_STATUS);
				await screen.expectSurface(README_ANSWER);
				await goneWithin(screen, COMPOSER_FACT, NATIVE_STATUS);
				const usage = await shownWithin(screen, COMPOSER_FACT, USAGE_STATUS);
				assertColoredApart(usage, await shown(screen, "p", README_ANSWER), "the usage status and the answer");
				await screen.expectSurface(`${README_ANSWER}${README_DONE}`);
				await goneWithin(screen, COMPOSER_FACT, USAGE_STATUS);
			},
		},
		{
			id: "agy-native-step-cards",
			covers: [{ kind: "message-renderer", file: "src/view/cards.ts", name: "agy-native-event" }],
			model: AGY_MODEL,
			pluginSettings: { [PLUGIN]: { nativeSteps: "cards" } },
			fixture: agyFixture(readmePlan),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: README_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: `${README_ANSWER}${README_DONE}`, timeoutMs: 45_000 },
			],
			activationMarkers: ["view_file", "README.md", `${README_ANSWER}${README_DONE}`],
			assertTui({ screen }) {
				const card = first(screen, README_STEP);
				assert.ok(
					card.row > first(screen, README_ANSWER).row,
					`the native step card is not its own entry after the answer\n${screen.dumpAnnotated()}`,
				);
				assertStyledApart(screen, card, first(screen, README_THOUGHT), "the native step card and the thinking block");
			},
			async assertTern({ screen }) {
				const tool = await shown(screen, ".sf-t-strong", "view_file");
				assertColoredApart(tool, await shown(screen, ".sf-t-muted", "README.md"), "the native step card's tool and its path");
				assert.ok(
					tool.tree.rect[1] > (await shown(screen, "p", README_ANSWER)).tree.rect[1],
					"the native step card does not follow the answer in Tern",
				);
			},
		},
		{
			id: "ask-antigravity-delegation",
			covers: [{ kind: "tool-render", file: "src/tools/ask-antigravity.ts", name: "AskAntigravity" }],
			fixture: agyFixture(askPlan),
			provider: {
				kind: "dynamic",
				reply: (request) =>
					toolResults(request) === 0 ? { calls: [{ name: "AskAntigravity", arguments: { prompt: ASK_PROMPT } }] } : { text: ASK_REPLY },
			},
			steps: [
				{ kind: "type", text: "Delegate the TODO scan" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: ASK_REPLY },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "expect-text", text: ASK_HEADER },
			],
			activationMarkers: [ASK_HEADER, "model=gemini-4-hydrogen", "session=sim-", ASK_ANSWER_LINE, ASK_REPLY],
			assertCommon(ctx) {
				const observations = simObservations(ctx);
				assertModelConfigured(observations);
				const prompt = observations.find((entry) => entry.event === "prompt");
				assert.equal(prompt?.event === "prompt" ? prompt.text : undefined, ASK_PROMPT, "agy did not get the delegated prompt verbatim");
				const thinking = observations.flatMap((entry) =>
					entry.event === "config" && entry.configId === "thought_level" ? [entry.value] : [],
				);
				assert.deepEqual(thinking, ["medium"], "agy did not get the default thinking tier");
				const answered = ctx.requests.find((request) => toolResults(request) === 1);
				assert.ok(answered?.body.includes(ASK_ANSWER_LINE), "the model never saw Antigravity's answer");
				assert.ok(answered?.body.includes("[agy conversationId: sim-"), "the tool result does not carry the conversation id");
			},
			assertTui({ screen }) {
				assertStyledApart(
					screen,
					first(screen, ASK_HEADER),
					first(screen, ASK_ANSWER_LINE),
					"the AskAntigravity header and Antigravity's answer",
				);
			},
			async assertTern({ screen }) {
				const header = await shown(screen, ".sf-t-success", ASK_HEADER);
				assertColoredApart(header, await shown(screen, ".sf-t-accent", "session=sim-"), "the AskAntigravity status and its tags");
				assertColoredApart(header, await shown(screen, "span", ASK_ANSWER_LINE), "the AskAntigravity status and Antigravity's answer");
			},
		},
	],
});
