import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import * as omptypeZod from "@oh-my-pi/omptype/zod";
import type { FileOperations, SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as piAi from "@oh-my-pi/pi-ai";
import * as piAiWire from "@oh-my-pi/pi-ai/utils/schema/wire";
import type {
	CustomMessagePayload,
	ExtensionAPI,
	ExtensionContext,
	MessageRenderer,
	ProviderConfig,
	Settings,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import * as internalUrls from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as agentRegistry from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import * as piTui from "@oh-my-pi/pi-tui";
import * as piUtils from "@oh-my-pi/pi-utils";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";
import { resetRealmForTests } from "../src/bridge/realm.ts";
import { ANTIGRAVITY_API } from "../src/provider/models.ts";
import { NATIVE_EVENT_CARD } from "../src/view/cards.ts";

type Holds<A, B> = [A] extends [B] ? true : false;

function holds<T extends true>(): T | undefined {
	return undefined;
}

type ProbeTarget = Readonly<{ owner: string; target: object; members: Readonly<Record<string, MemberKind>> }>;

const REPOSITORY = path.resolve(import.meta.dir, "..");

const HOST_TARGETS: readonly ProbeTarget[] = [
	{
		owner: "@oh-my-pi/pi-ai",
		target: piAi,
		members: {
			createAssistantMessageEventStream: "function",
			validateToolArguments: "function",
			STANDARD_EFFORTS: "object",
		},
	},
	{
		owner: "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader",
		target: pluginLoader,
		members: { getPluginSettings: "function" },
	},
	{
		owner: "@oh-my-pi/pi-ai/utils/schema/wire",
		target: piAiWire,
		members: { toolWireSchema: "function" },
	},
	{
		owner: "@oh-my-pi/pi-coding-agent/internal-urls",
		target: internalUrls,
		members: { InternalUrlRouter: "function" },
	},
	{
		owner: "InternalUrlRouter",
		target: internalUrls.InternalUrlRouter,
		members: { instance: "function" },
	},
	{
		owner: "InternalUrlRouter.prototype",
		target: internalUrls.InternalUrlRouter.prototype,
		members: { write: "function" },
	},
	{
		owner: "@oh-my-pi/pi-coding-agent/registry/agent-registry",
		target: agentRegistry,
		members: { AgentRegistry: "function" },
	},
	{
		owner: "AgentRegistry",
		target: agentRegistry.AgentRegistry,
		members: { global: "function" },
	},
	{
		owner: "@oh-my-pi/pi-utils",
		target: piUtils,
		members: { getAgentDir: "function" },
	},
	{
		owner: "@oh-my-pi/pi-tui",
		target: piTui,
		members: { jsx: "function" },
	},
	{
		owner: "@oh-my-pi/omptype/zod",
		target: omptypeZod,
		members: { z: "object" },
	},
];

async function extensionApi(): Promise<ExtensionAPI> {
	const { promise, resolve } = Promise.withResolvers<ExtensionAPI>();
	await loadExtensionFromFactory(resolve, REPOSITORY, new EventBus(), new ExtensionRuntime(), "host-internals-probe");
	return promise;
}

async function apiTargets(): Promise<ProbeTarget[]> {
	const api = await extensionApi();
	return [
		{
			owner: "ExtensionAPI",
			target: api,
			members: {
				registerProvider: "function",
				registerTool: "function",
				registerMessageRenderer: "function",
				sendMessage: "function",
				appendEntry: "function",
				on: "function",
				getAllTools: "function",
				logger: "object",
				pi: "object",
			},
		},
		{
			owner: "ExtensionAPI.logger",
			target: api.logger,
			members: { debug: "function", warn: "function", error: "function" },
		},
		{
			owner: "ExtensionAPI.pi",
			target: api.pi,
			members: { settings: "object" },
		},
	];
}

function gapsOf(owner: string, target: object, members: Readonly<Record<string, MemberKind>>): string {
	return describeProbeGaps(owner, probeMembers(target, members));
}

function replacing(target: object, member: string, value: unknown): object {
	return new Proxy(target, { get: (real, key, receiver) => (key === member ? value : Reflect.get(real, key, receiver)) });
}

afterEach(async () => {
	await resetRealmForTests();
});

describe("host internals", () => {
	test("every host module, instance and member production code uses exists in the installed omp", async () => {
		const gaps: string[] = [];
		for (const { owner, target, members } of [...HOST_TARGETS, ...(await apiTargets())]) {
			const found = gapsOf(owner, target, members);
			if (found !== "") gaps.push(found);
		}
		expect(gaps).toEqual([]);
	});

	test("a host member that goes missing or changes kind fails probeMembers by name", async () => {
		for (const { owner, target, members } of [...HOST_TARGETS, ...(await apiTargets())]) {
			for (const [member, kind] of Object.entries(members)) {
				expect(gapsOf(owner, replacing(target, member, undefined), members)).toBe(`${owner}.${member}: expected ${kind}, found undefined`);
				const drifted = kind === "string" ? 0 : "drifted";
				expect(gapsOf(owner, replacing(target, member, drifted), members)).toBe(
					`${owner}.${member}: expected ${kind}, found ${typeof drifted}`,
				);
			}
		}
	});

	test("the real host loader binds provider, AskAntigravity tool, and message renderers", async () => {
		const previousBinary = process.env.AGY_BIN;
		process.env.AGY_BIN = path.join(REPOSITORY, "tests", "no-such-agy");
		try {
			const { extensions, errors, runtime } = await loadExtensions([path.join(REPOSITORY, "index.ts")], REPOSITORY);
			expect(errors).toEqual([]);
			const [extension] = extensions;
			expect(extension).toBeDefined();
			if (!extension) return;

			expect(extension.registersProviders).toBe(true);
			const provider = runtime.pendingProviderRegistrations.find((entry) => entry.name === "antigravity");
			expect(provider).toBeDefined();
			expect(provider?.config.api).toBe(ANTIGRAVITY_API);
			expect(typeof provider?.config.streamSimple).toBe("function");
			expect((provider?.config.models?.length ?? 0) > 0).toBe(true);

			expect([...extension.tools.keys()]).toEqual(["AskAntigravity"]);
			expect([...extension.messageRenderers.keys()]).toEqual([NATIVE_EVENT_CARD]);
		} finally {
			if (previousBinary === undefined) delete process.env.AGY_BIN;
			else process.env.AGY_BIN = previousBinary;
		}
	});

	test("the host types the plugin is written against keep the shapes it relies on", () => {
		type Notify = ExtensionContext["ui"]["notify"];
		type Confirm = ExtensionContext["ui"]["confirm"];
		type SetStatus = ExtensionContext["ui"]["setStatus"];
		type RouterWrite = internalUrls.InternalUrlRouter["write"];
		type TextDelta = Extract<AssistantMessageEvent, { type: "text_delta" }>;
		type ThinkingDelta = Extract<AssistantMessageEvent, { type: "thinking_delta" }>;
		type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;

		const contracts = [
			holds<Holds<ReturnType<typeof piAi.createAssistantMessageEventStream>, AssistantMessageEventStream>>(),
			holds<Holds<[string, ProviderConfig], Parameters<ExtensionAPI["registerProvider"]>>>(),
			holds<Holds<[ToolDefinition], Parameters<ExtensionAPI["registerTool"]>>>(),
			holds<Holds<[string, MessageRenderer], Parameters<ExtensionAPI["registerMessageRenderer"]>>>(),
			holds<Holds<[CustomMessagePayload], [Parameters<ExtensionAPI["sendMessage"]>[0]]>>(),
			holds<Holds<[string, unknown], Parameters<ExtensionAPI["appendEntry"]>>>(),
			holds<Holds<ReturnType<ExtensionAPI["getAllTools"]>[number], string | { name: string }>>(),
			holds<Holds<ExtensionAPI["pi"]["settings"], Settings>>(),
			holds<Holds<[string, Record<string, unknown>], Parameters<ExtensionAPI["logger"]["debug"]>>>(),
			holds<Holds<[string, Record<string, unknown>], Parameters<ExtensionAPI["logger"]["warn"]>>>(),
			holds<Holds<[string, Record<string, unknown>], Parameters<ExtensionAPI["logger"]["error"]>>>(),
			holds<Holds<ExtensionContext["cwd"], string>>(),
			holds<Holds<ExtensionContext["hasUI"], boolean>>(),
			holds<Holds<ReturnType<ExtensionContext["sessionManager"]["getSessionId"]>, string>>(),
			holds<Holds<[string, "info" | "warning" | "error"], Parameters<Notify>>>(),
			holds<Holds<[string, string], Parameters<Confirm>>>(),
			holds<Holds<ExtensionContext["agent"], { id: string; depth: number; parentId?: string }>>(),
			holds<Holds<ReturnType<typeof piAiWire.toolWireSchema>, Record<string, unknown>>>(),
			holds<Holds<ReturnType<typeof agentRegistry.AgentRegistry.global>, agentRegistry.AgentRegistryApi>>(),
			holds<Holds<ReturnType<typeof internalUrls.InternalUrlRouter.instance>, internalUrls.InternalUrlRouter>>(),
			holds<Holds<[string, string], [Parameters<RouterWrite>[0], Parameters<RouterWrite>[1]]>>(),
			holds<Holds<[string, string | undefined], Parameters<SetStatus>>>(),
			holds<Holds<[string, string], Parameters<typeof pluginLoader.getPluginSettings>>>(),
			holds<Holds<ReturnType<typeof piTui.jsx>, JSXNode>>(),
			holds<Holds<FileOperations, { read: Set<string>; written: Set<string>; edited: Set<string> }>>(),
			holds<Holds<SessionEntry["type"], string>>(),
			holds<Holds<[Model<Api>, Context, SimpleStreamOptions | undefined], Parameters<NonNullable<ProviderConfig["streamSimple"]>>>>(),
			holds<Holds<TextDelta, { delta: string }>>(),
			holds<Holds<ThinkingDelta, { delta: string }>>(),
			holds<Holds<DoneEvent, { reason: string; message: { usage: { contextTokens?: number } } }>>(),
		];
		expect(contracts.length).toBe(30);
	});

	test("the type contract rejects drifted host shapes", () => {
		const drifted = [
			// @ts-expect-error notify level not accepted by host UI
			holds<Holds<[string, "fatal"], Parameters<ExtensionContext["ui"]["notify"]>>>(),
			// @ts-expect-error the URL router writes text content, not a number
			holds<Holds<number, Parameters<internalUrls.InternalUrlRouter["write"]>[1]>>(),
			// @ts-expect-error provider registration requires ProviderConfig not a string
			holds<Holds<[string, string], Parameters<ExtensionAPI["registerProvider"]>>>(),
			// @ts-expect-error FileOperations requires read, written, and edited sets
			holds<Holds<{ read: Set<string> }, FileOperations>>(),
			// @ts-expect-error registerMessageRenderer requires a MessageRenderer function
			holds<Holds<[string, string], Parameters<ExtensionAPI["registerMessageRenderer"]>>>(),
		];
		expect(drifted.length).toBe(5);
	});
});
