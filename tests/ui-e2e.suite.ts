import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import { getPluginsLockfile } from "@oh-my-pi/pi-utils";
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
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";
import {
	AGY_SIM_QUOTA_BUCKET,
	AGY_SIM_QUOTA_GROUP,
	AGY_SIM_VERSION,
	type AgySimObservation,
	type AgySimPlan,
	agySimObservationSchema,
} from "./sim/agy-sim.ts";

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

const WEB_QUERY = "omp antigravity bridge release";
const WEB_DOMAIN = "github.com";
const WEB_ANSWER = "The bridge shipped 0.1.0 (github.com/oh-my-omp/omp-antigravity-bridge).";
const READ_URL = "https://example.com/changelog";
const READ_FOCUS = "breaking changes";
const READ_ANSWER = "Breaking changes: none listed.";
const UNVERIFIED_URL = "https://example.com/unverified";
const UNVERIFIED_REFUSAL = "refusing it as unverified";
const WEB_REPLY = "Web research is done.";

const GATED_COMMAND = "git status --short";
const GATED_CALL = `Antigravity run_command ${GATED_COMMAND}`;
const GATED_ANSWER = "The working tree is clean.";

const POLL_PROMPT = "Run the slow build";
const POLL_THOUGHT = "The build is slow; I will poll the bridge for it.";
const POLL_MIDWAY = "halfway";
const POLL_OUTPUT = "build finished";
const POLL_ANSWER = "The slow build is done.";
const POLL_CARD = "Poll bash (x1)";

const QUOTA_LINE = `75% ${AGY_SIM_QUOTA_BUCKET}`;
const QUOTA_RESET = new RegExp(`75% ${AGY_SIM_QUOTA_BUCKET} · resets \\d\\d:\\d\\d(?: on \\d+ \\w+)?`);
const DOCTOR_VERSION = `agy version: ok (${AGY_SIM_VERSION})`;

const STEPS_SAVED = "Native steps mode set to cards.";
const HANDOFF_SHADOWED = "handoff stays digest.";

const wireMessageSchema = z.object({ role: z.string() });
const lockfileSchema = z.object({ settings: z.record(z.string(), z.record(z.string(), z.unknown())) });

let settingsHome: string | undefined;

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

function assertQuotaResetOnce(text: string, where: string): void {
	assert.match(text, QUOTA_RESET, `${where}: the quota line does not name its reset`);
	assert.doesNotMatch(text, /resets resets/, `${where}: the quota line names its reset twice`);
}

function assertModelConfigured(observations: readonly AgySimObservation[]): void {
	const models = observations.flatMap((entry) => (entry.event === "config" && entry.configId === "model" ? [entry.value] : []));
	assert.ok(models.includes("gemini-4-hydrogen"), `agy was never switched to gemini-4-hydrogen: ${JSON.stringify(models)}`);
}

function assertIsolatedHome(observations: readonly AgySimObservation[]): void {
	const prompts = observations.flatMap((entry) => (entry.event === "prompt" ? [entry] : []));
	assert.ok(prompts.length > 0, "agy never received a prompt");
	for (const prompt of prompts)
		assert.match(prompt.geminiDir, /\/antigravity-bridge\/acp-homes\/acp-home-\d+-/, "agy ran without the staged, isolated home");
}

function promptsMatched(observations: readonly AgySimObservation[]): string[] {
	return observations.flatMap((entry) => (entry.event === "prompt" ? [entry.matched] : []));
}

function assertReadmeTurn(ctx: CommonVerifyContext): void {
	assert.equal(ctx.requests.length, 0, "an Antigravity turn reached the scripted provider");
	const observations = simObservations(ctx);
	assertModelConfigured(observations);
	assertIsolatedHome(observations);
	assert.deepEqual(promptsMatched(observations), [README_PROMPT], "agy did not run the scripted README turn");
	const session = observations.find((entry) => entry.event === "session");
	assert.ok(session?.event === "session" && session.mcpServers.includes("pi-bridge"), "agy got no pi-bridge MCP server");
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

const webPlan: AgySimPlan = {
	turns: [
		{
			match: UNVERIFIED_URL,
			steps: [{ kind: "text", text: "I remember this page without reading it." }],
		},
		{
			match: "search_web for:",
			steps: [
				{ kind: "tool", name: "search_web", toolKind: "search", input: { query: WEB_QUERY }, output: "3 results", holdMs: 0 },
				{ kind: "text", text: WEB_ANSWER },
			],
		},
		{
			match: "read_url_content",
			steps: [
				{ kind: "tool", name: "read_url_content", toolKind: "fetch", input: { Url: READ_URL }, output: "fetched", holdMs: 0 },
				{ kind: "text", text: READ_ANSWER },
			],
		},
	],
};

const gatedPlan: AgySimPlan = {
	turns: [
		{
			match: "Check the repository state",
			steps: [
				{ kind: "thought", text: "I need the git state first." },
				{ kind: "gated", name: "run_command", toolKind: "execute", input: { CommandLine: GATED_COMMAND }, output: "" },
				{ kind: "text", text: GATED_ANSWER },
			],
		},
	],
};

const pollPlan: AgySimPlan = {
	turns: [
		{
			match: POLL_PROMPT,
			steps: [
				{ kind: "thought", text: POLL_THOUGHT },
				{ kind: "bridge", tool: "bash", args: { command: `sleep 10; printf 'half%s\\n' way; sleep 12; echo ${POLL_OUTPUT}` } },
				{ kind: "text", text: POLL_ANSWER },
			],
		},
	],
};

const webTurns: readonly UiE2eTurn[] = [
	{ calls: [{ name: "agy_web_search", arguments: { query: WEB_QUERY, domain: WEB_DOMAIN } }] },
	{ calls: [{ name: "agy_read_url", arguments: { url: READ_URL, focus: READ_FOCUS } }] },
	{ calls: [{ name: "agy_read_url", arguments: { url: UNVERIFIED_URL } }] },
];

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
			assertCommon(ctx) {
				assertIsolatedHome(simObservations(ctx));
			},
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
				assertIsolatedHome(observations);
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
		{
			id: "agy-web-tools-verified",
			covers: [
				{ kind: "tool-render", file: "src/tools/web-tools.ts", name: "agy_web_search" },
				{ kind: "tool-render", file: "src/tools/web-tools.ts", name: "agy_read_url" },
			],
			rows: 60,
			pluginSettings: { [PLUGIN]: { webTools: true } },
			fixture: agyFixture(webPlan),
			provider: {
				kind: "dynamic",
				reply: (request) => webTurns[toolResults(request)] ?? { text: WEB_REPLY },
			},
			steps: [
				{ kind: "type", text: "Research the bridge release" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: WEB_REPLY },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "tern-click", selector: TOOL_ROW(2) },
				{ kind: "tern-click", selector: TOOL_ROW(3) },
				{ kind: "expect-text", text: "✗ agy_read_url error" },
			],
			activationMarkers: [
				"✓ agy_web_search",
				`verified:search_web, domain=${WEB_DOMAIN}, ${WEB_QUERY}`,
				WEB_ANSWER,
				"✓ agy_read_url",
				`verified:read_url_content, ${READ_URL}`,
				READ_ANSWER,
				"✗ agy_read_url error",
				`unverified, ${UNVERIFIED_URL}`,
				UNVERIFIED_REFUSAL,
				WEB_REPLY,
			],
			assertCommon(ctx) {
				const opening = ctx.requests[0];
				assert.ok(opening, "the prompt triggered no model turn");
				for (const name of ["agy_web_search", "agy_read_url"])
					assert.ok(opening.body.includes(`\`${name}\` — `), `${name} is not offered to the model with webTools on`);
				assert.deepEqual(
					promptsMatched(simObservations(ctx)),
					["search_web for:", "read_url_content", UNVERIFIED_URL],
					"agy did not run the three web turns in order",
				);
				assert.ok(ctx.requests.at(-1)?.body.includes(UNVERIFIED_REFUSAL), "the model never saw the unverified refusal");
			},
			assertTui({ screen }) {
				assertStyledApart(
					screen,
					first(screen, "✗ agy_read_url error"),
					first(screen, "✓ agy_read_url"),
					"the refused read and the verified read",
				);
			},
			async assertTern({ screen }) {
				await shown(screen, ".sf-t-success", "✓ agy_web_search");
				await shown(screen, ".sf-t-accent", `verified:search_web, domain=${WEB_DOMAIN}`);
				const refused = await shown(screen, ".sf-t-error", "✗ agy_read_url error");
				assertColoredApart(refused, await shown(screen, ".sf-t-success", "✓ agy_read_url"), "the refused read and the verified read");
				await shown(screen, "span", UNVERIFIED_REFUSAL);
			},
		},
		{
			id: "agy-native-approval-gate",
			covers: [{ kind: "tool-render", file: "src/bridge/approval-tool.ts", name: "antigravity_native_approval" }],
			model: AGY_MODEL,
			pluginSettings: { [PLUGIN]: { approvalsGateMode: "dedicated", approvalsMode: "allow" } },
			fixture: agyFixture(gatedPlan),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "Check the repository state" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: GATED_ANSWER },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "expect-text", text: GATED_CALL },
			],
			activationMarkers: [GATED_CALL, GATED_ANSWER],
			assertCommon(ctx) {
				const hooks = simObservations(ctx).flatMap((entry) => (entry.event === "hook" ? [entry] : []));
				assert.deepEqual(
					hooks.map((entry) => [entry.tool, entry.decision]),
					[["run_command", "allow"]],
					`the approval gate did not decide run_command: ${JSON.stringify(hooks)}`,
				);
			},
			assertTui({ screen }) {
				assertStyledApart(screen, first(screen, GATED_CALL), first(screen, GATED_ANSWER), "the approval call and the answer");
			},
			async assertTern({ screen }) {
				const title = await shown(screen, ".sf-t-strong", "Antigravity run_command");
				assertColoredApart(title, await shown(screen, ".sf-t-muted", GATED_COMMAND), "the approval title and its command");
			},
		},
		{
			id: "agy-bridge-poll-card",
			covers: [{ kind: "message-renderer", file: "src/view/cards.ts", name: "agy-poll-run" }],
			model: AGY_MODEL,
			timeoutMs: 90_000,
			pluginSettings: { [PLUGIN]: { nativeSteps: "cards" } },
			fixture: agyFixture(pollPlan),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: POLL_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: POLL_THOUGHT },
				{ kind: "expect-text", text: POLL_MIDWAY, timeoutMs: 20_000 },
				{ kind: "expect-text", text: POLL_ANSWER, timeoutMs: 20_000 },
				{ kind: "expect-text", text: POLL_CARD },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "expect-text", text: POLL_OUTPUT },
			],
			activationMarkers: [POLL_OUTPUT, POLL_CARD, POLL_ANSWER],
			assertCommon(ctx) {
				const calls = simObservations(ctx).flatMap((entry) => (entry.event === "bridge" ? [entry] : []));
				assert.equal(calls.length, 1, `agy made ${calls.length} bridge calls`);
				const [call] = calls;
				assert.ok(call && call.callId !== "", "the bash bridge call never escalated");
				assert.equal(call.polls, 1, "agy needed more than one poll for a call that settles two seconds after escalation");
				assert.ok(call.result.includes(POLL_OUTPUT), `the poll did not return the bash output: ${call.result}`);
			},
			assertTui({ screen }) {
				assertStyledApart(screen, first(screen, "bridge_poll_result"), first(screen, POLL_CARD), "the poll card's tool name and its run");
			},
			async assertTern({ screen }) {
				const run = await shown(screen, ".sf-t-muted", POLL_CARD);
				assertColoredApart(await shown(screen, "span", "bridge_poll_result"), run, "the poll card's tool name and its run");
			},
		},
		{
			id: "agy-command-quota-doctor",
			covers: [{ kind: "command", file: "src/view/command.ts", name: "agy" }],
			fixture: agyFixture({ turns: [] }),
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "/agy quota" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: QUOTA_LINE },
				{ kind: "type", text: "/agy doctor" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: DOCTOR_VERSION },
			],
			activationMarkers: [AGY_SIM_QUOTA_GROUP, QUOTA_LINE, "Antigravity doctor", DOCTOR_VERSION],
			assertCommon(ctx) {
				assert.equal(ctx.requests.length, 0, "the /agy command reached the model");
				const cli = simObservations(ctx).flatMap((entry) => (entry.event === "cli" ? [entry.argv.join(" ")] : []));
				assert.ok(
					cli.some((argv) => argv.startsWith("--print /usage --output-format json")),
					`agy was not asked for its quota: ${cli.join(" | ")}`,
				);
			},
			assertTui({ screen }) {
				assertQuotaResetOnce(first(screen, QUOTA_LINE).lineText, "TUI");
			},
			async assertTern({ screen }) {
				assertQuotaResetOnce((await shown(screen, ".sf-text", QUOTA_LINE)).tree.text, "Tern");
				await shown(screen, ".sf-text", DOCTOR_VERSION);
			},
		},
		{
			id: "agy-command-settings-saved",
			covers: [{ kind: "command", file: "src/view/command.ts", name: "agy" }],
			pluginSettings: { [PLUGIN]: { handoff: "digest" } },
			async fixture(context) {
				settingsHome = context.homeDir;
				return agyFixture({ turns: [] })(context);
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "/agy steps cards" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: STEPS_SAVED },
				{ kind: "type", text: "/agy handoff sync" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: HANDOFF_SHADOWED },
			],
			activationMarkers: [STEPS_SAVED, HANDOFF_SHADOWED],
			async assertCommon(ctx) {
				assert.equal(ctx.requests.length, 0, "the /agy command reached the model");
				assert.ok(settingsHome !== undefined, "the scenario fixture did not run");
				const lockfile = lockfileSchema.parse(JSON.parse(await readFile(getPluginsLockfile(settingsHome), "utf8")));
				assert.deepEqual(
					lockfile.settings[PLUGIN],
					{ nativeSteps: "cards", handoff: "sync" },
					"the /agy toggles did not land in omp's global plugin settings",
				);
			},
		},
	],
});
