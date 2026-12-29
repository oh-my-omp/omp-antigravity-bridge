import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createAntigravityBridgeExtension } from "../index.ts";
import { resetRealmForTests } from "../src/bridge/realm.ts";
import { FALLBACK_MODELS } from "../src/provider/models.ts";

const AGENT_FILE = path.resolve(import.meta.dir, "..", "agents", "agy.md");
const ROLE = "omp-antigravity-bridge";
const PARENT_MODEL = "antigravity/parent-model";

let root: string;
let authStorage: AuthStorage;

beforeEach(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "agy-agent-"));
	authStorage = await AuthStorage.create(path.join(root, "auth.db"));
});

afterEach(async () => {
	await resetRealmForTests();
	authStorage.close();
	await rm(root, { recursive: true, force: true });
});

async function spawn(boundModel: string | undefined, agentName?: string) {
	const agent = parseAgent(AGENT_FILE, await Bun.file(AGENT_FILE).text(), "user");
	const settings = Settings.isolated(boundModel === undefined ? {} : { modelRoles: { [ROLE]: boundModel } });
	const { patterns, role } = resolveAgentModelSelection({
		agentModel: agent.model,
		settings,
		activeModelPattern: PARENT_MODEL,
	});
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		createAntigravityBridgeExtension({ agentDir: root, models: FALLBACK_MODELS, skipSetupCheck: true }),
		root,
		new EventBus(),
		runtime,
		"agy-agent-test",
	);
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		root,
		SessionManager.inMemory(root),
		new ModelRegistry(authStorage, path.join(root, "models.yml")),
		undefined,
		settings,
	);
	const result = await runner.emitBeforeSubagentSpawn({
		type: "before_subagent_spawn",
		agent: agentName ?? agent.name,
		invocationKind: "task",
		modelRole: role,
		patterns,
	});
	return { patterns, result };
}

describe("agy agent spawn", () => {
	test("is refused while its role is unbound, even under an antigravity parent, naming the role and /model", async () => {
		const { result } = await spawn(undefined);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain(`@${ROLE}`);
		expect(result?.reason).toContain("/model");
	});

	test("is allowed once its role is bound to an antigravity model", async () => {
		const { patterns, result } = await spawn("antigravity/bound-model");
		expect(patterns).toEqual(["antigravity/bound-model"]);
		expect(result?.block).not.toBe(true);
	});

	test("is refused when its role is bound to another provider", async () => {
		const { result } = await spawn("openai/other-model");
		expect(result?.block).toBe(true);
	});

	test("is refused when only one entry of the resolved list is antigravity", async () => {
		const { patterns, result } = await spawn("antigravity/bound-model,openai/other-model");
		expect(patterns).toEqual(["antigravity/bound-model", "openai/other-model"]);
		expect(result?.block).toBe(true);
	});

	test("leaves other agents with the same patterns alone", async () => {
		const { result } = await spawn("openai/other-model", "another-agent");
		expect(result?.block).not.toBe(true);
	});

	test("keeps its report result when the host turns task.structured off", async () => {
		const agent = {
			...parseAgent(AGENT_FILE, await Bun.file(AGENT_FILE).text(), "user"),
			name: "agy-under-test",
		};
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			settings: Settings.isolated({ "task.structured": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [agent],
		};
		const policy = await resolveEffectiveSubagentPolicy({
			session,
			invocationKind: "task",
			assignment: "Report back.",
			agent: agent.name,
			structured: false,
		});
		expect(policy.structured).toBe(true);
		expect(policy.schema.schema).toMatchObject({ properties: { report: { type: "string" } } });
	});
});
