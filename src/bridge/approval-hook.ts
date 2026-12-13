import fs from "node:fs";
import path from "node:path";
import { isMainThread, threadId } from "node:worker_threads";
import type { ApprovalRequestPayload } from "../contracts.ts";

export const GATE_GROUP_PREFIX = "pi-bridge-gate";

export const GATED_AGY_TOOLS = "create_file|write_to_file|write_file|replace_file_content|multi_replace_file_content|edit_file|run_command";

export const GATED_AGY_TOOL_SET: ReadonlySet<string> = new Set(GATED_AGY_TOOLS.split("|"));

export interface HookScriptOptions {
	readonly port: number;
	readonly token: string;
	readonly deadlineMs: number;
	readonly pollIntervalMs?: number;
}

export interface StageHookOptions {
	readonly port: number;
	readonly token: string;
	readonly scriptPath: string;
	readonly parkBudgetMs: number;
	readonly tag?: number | string;
}

export interface StageResult {
	readonly wrote: boolean;
	readonly reason?: string;
}

export interface NativeEditChunk {
	readonly oldText: string;
	readonly newText: string;
}

export interface MappedNativeApproval {
	readonly kind: "exec" | "write" | "edit";
	readonly tool: string;
	readonly input: Readonly<Record<string, unknown>>;
}

function defaultProcessTag(): string {
	return isMainThread ? String(process.pid) : `${process.pid}-t${threadId}`;
}

export function gateGroupKey(tag: number | string = defaultProcessTag()): string {
	return `${GATE_GROUP_PREFIX}-${tag}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isErrnoWithCode(error, "EPERM");
	}
}

function isErrnoWithCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

function gateGroupPid(group: unknown): number | null {
	const match = /approval-hook-(\d+)(?:-t\d+)?\.js/.exec(JSON.stringify(group));
	return match?.[1] !== undefined ? Number(match[1]) : null;
}

function atomicWriteFile(filePath: string, content: string, mode: number): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, content, { mode });
		fs.renameSync(tmp, filePath);
	} catch (error) {
		try {
			fs.unlinkSync(tmp);
		} catch {}
		throw error;
	}
}

export function stagedTimeoutSeconds(parkBudgetMs: number): number {
	return Math.max(60, Math.ceil(parkBudgetMs / 1000) + 60);
}

export function hookScriptSource(opts: HookScriptOptions): string {
	const pollIntervalMs = Math.max(25, Math.floor(opts.pollIntervalMs ?? 200));
	return `#!/usr/bin/env node
try {
const PORT = ${opts.port};
const TOKEN = ${JSON.stringify(opts.token)};
const DEADLINE = Date.now() + ${opts.deadlineMs};
const POST_TIMEOUT_MS = Math.min(10_000, Math.max(1, ${opts.deadlineMs}));
const POLL_INTERVAL_MS = ${pollIntervalMs};
const isDecision = (d) => d === "allow" || d === "deny";
let body = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) body += chunk;
let ticket = "";
try {
	const res = await fetch(\`http://127.0.0.1:\${PORT}/approval\`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-bridge-token": TOKEN },
		body,
		signal: AbortSignal.timeout(POST_TIMEOUT_MS),
	});
	const json = await res.json();
	if (json && typeof json === "object" && isDecision(json.decision)) {
		console.log(JSON.stringify(json));
		process.exit(0);
	}
	ticket = typeof json?.ticket === "string" ? json.ticket : "";
} catch {}
if (!ticket) {
	console.log(JSON.stringify({ decision: "deny", reason: "approval gate unreachable (bridge down?)" }));
	process.exit(0);
}
while (Date.now() < DEADLINE) {
	try {
		const remaining = Math.max(1, DEADLINE - Date.now());
		const res = await fetch(\`http://127.0.0.1:\${PORT}/approval/\${encodeURIComponent(ticket)}\`, {
			headers: { "x-bridge-token": TOKEN },
			signal: AbortSignal.timeout(remaining),
		});
		const json = await res.json();
		if (json && typeof json === "object" && json.status !== "pending") {
			if (isDecision(json.decision)) {
				console.log(JSON.stringify(json));
			} else {
				console.log(JSON.stringify({ decision: "deny", reason: "gate returned no decision" }));
			}
			process.exit(0);
		}
	} catch {}
	const left = DEADLINE - Date.now();
	if (left <= 0) break;
	await new Promise((r) => setTimeout(r, Math.min(POLL_INTERVAL_MS, left)));
}
console.log(JSON.stringify({ decision: "deny", reason: "approval gate deadline exceeded" }));
process.exit(0);
} catch {
	console.log(JSON.stringify({ decision: "deny", reason: "approval gate hook error" }));
	process.exit(0);
}
`;
}

export function writeApprovalHookScript(scriptPath: string, opts: HookScriptOptions): void {
	atomicWriteFile(scriptPath, hookScriptSource(opts), 0o600);
}

export function buildGateGroup(opts: StageHookOptions): Record<string, unknown> {
	const command = `node ${JSON.stringify(opts.scriptPath)}`;
	return {
		enabled: true,
		PreToolUse: [
			{
				matcher: GATED_AGY_TOOLS,
				hooks: [
					{
						type: "command",
						command,
						timeout: stagedTimeoutSeconds(opts.parkBudgetMs),
					},
				],
			},
		],
	};
}

export function gateHooksFile(dir: string): string {
	return path.join(dir, ".agents", "hooks.json");
}

export function gateHooksStaged(dir: string): boolean {
	return fs.existsSync(gateHooksFile(dir));
}

export function stageGateHooks(dir: string, opts: StageHookOptions): StageResult {
	const file = gateHooksFile(dir);
	const key = gateGroupKey(opts.tag);
	const next = `${JSON.stringify({ [key]: buildGateGroup(opts) }, null, 2)}\n`;
	try {
		if (fs.readFileSync(file, "utf8") === next) return { wrote: false, reason: "already staged" };
	} catch {}
	atomicWriteFile(file, next, 0o600);
	return { wrote: true };
}

export function mergeGateGroupIntoAcpHome(stagedHome: string, sourceDir: string, tag?: number | string): StageResult {
	const key = gateGroupKey(tag);
	let parsedSource: unknown;
	try {
		parsedSource = JSON.parse(fs.readFileSync(gateHooksFile(sourceDir), "utf8"));
	} catch (error) {
		if (isErrnoWithCode(error, "ENOENT")) return { wrote: false, reason: "no staged gate" };
		throw error;
	}
	if (!isPlainRecord(parsedSource) || !isPlainRecord(parsedSource[key])) {
		throw new Error(`staged approval-gate file has no usable group for this session (${key}); failing closed`);
	}
	const target = path.join(stagedHome, "config", "hooks.json");
	let merged: Record<string, unknown> = {};
	try {
		const existing: unknown = JSON.parse(fs.readFileSync(target, "utf8"));
		if (isPlainRecord(existing)) merged = { ...existing };
	} catch {}
	merged[key] = parsedSource[key];
	atomicWriteFile(target, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
	return { wrote: true };
}

export function removeGateHooks(dir: string): StageResult {
	const file = gateHooksFile(dir);
	if (!fs.existsSync(file)) return { wrote: false, reason: "no hooks.json" };
	try {
		fs.rmSync(file, { force: true });
		return { wrote: true };
	} catch {
		return { wrote: false, reason: "remove failed" };
	}
}

export function sweepWorkspaceGateGroups(workspaceDir: string, alive: (pid: number) => boolean = defaultPidAlive): number {
	const file = path.join(workspaceDir, ".agents", "hooks.json");
	let current: Record<string, unknown>;
	try {
		if (fs.lstatSync(file).isSymbolicLink()) return 0;
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isPlainRecord(parsed)) return 0;
		current = { ...parsed };
	} catch {
		return 0;
	}
	let swept = 0;
	for (const key of Object.keys(current)) {
		const isGateGroup = key === GATE_GROUP_PREFIX || key.startsWith(`${GATE_GROUP_PREFIX}-`);
		if (!isGateGroup) continue;
		const pid = gateGroupPid(current[key]);
		if (pid === null || alive(pid)) continue;
		delete current[key];
		swept += 1;
	}
	if (swept === 0) return 0;
	try {
		fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
	} catch {
		return 0;
	}
	return swept;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function pickNonEmptyString(...values: readonly unknown[]): string {
	for (const value of values) {
		const text = asString(value);
		if (text !== "") return text;
	}
	return "";
}

function pickTargetPath(args: Readonly<Record<string, unknown>>): string | null {
	for (const candidate of [args.Path, args.TargetFile, args.path]) {
		if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
	}
	return null;
}

function mapEditChunks(raw: unknown): readonly NativeEditChunk[] | null {
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const edits: NativeEditChunk[] = [];
	for (const item of raw) {
		if (!isPlainRecord(item)) return null;
		const oldText = pickNonEmptyString(item.Target, item.SearchText, item.oldText);
		const newText = pickNonEmptyString(item.Replacement, item.ReplacementContent, item.newText);
		if (oldText === "" && newText === "") return null;
		edits.push({ oldText, newText });
	}
	return edits;
}

export function mapNativeToolToApproval(name: string, args: Readonly<Record<string, unknown>>): MappedNativeApproval | null {
	switch (name) {
		case "run_command": {
			const command = pickNonEmptyString(args.CommandLine, args.command);
			if (command.trim() === "") return null;
			const cwd = pickNonEmptyString(args.Cwd, args.cwd);
			const input: Record<string, unknown> = cwd !== "" ? { command, cwd } : { command };
			return { kind: "exec", tool: name, input };
		}
		case "write_to_file":
		case "write_file":
		case "create_file": {
			const targetPath = pickTargetPath(args);
			if (targetPath === null) return null;
			const content = pickNonEmptyString(args.Content, args.CodeContent, args.content);
			return { kind: "write", tool: name, input: { path: targetPath, content } };
		}
		case "replace_file_content":
		case "edit_file": {
			const targetPath = pickTargetPath(args);
			if (targetPath === null) return null;
			const oldText = pickNonEmptyString(args.Target, args.SearchText, args.oldText);
			const newText = pickNonEmptyString(args.Replacement, args.ReplacementContent, args.newText);
			const hasSingleEdit = oldText !== "" || newText !== "";
			if (name === "edit_file" && args.Edits !== undefined && (args.Edits !== null || !hasSingleEdit)) {
				const edits = mapEditChunks(args.Edits);
				return edits ? { kind: "edit", tool: name, input: { path: targetPath, edits } } : null;
			}
			if (!hasSingleEdit) return null;
			return { kind: "edit", tool: name, input: { path: targetPath, edits: [{ oldText, newText }] } };
		}
		case "multi_replace_file_content": {
			const targetPath = pickTargetPath(args);
			if (targetPath === null) return null;
			const edits = mapEditChunks(args.ReplacementChunks);
			return edits ? { kind: "edit", tool: name, input: { path: targetPath, edits } } : null;
		}
		default:
			return null;
	}
}

export function parseApprovalRequestBody(raw: unknown): ApprovalRequestPayload | null {
	if (!isPlainRecord(raw)) return null;
	const conversationId = typeof raw.conversationId === "string" && raw.conversationId.length > 0 ? raw.conversationId : undefined;
	const cwd = typeof raw.cwd === "string" && raw.cwd.length > 0 ? raw.cwd : undefined;
	if (isPlainRecord(raw.toolCall)) {
		const name = raw.toolCall.name;
		if (typeof name !== "string" || name.length === 0) return null;
		const input = isPlainRecord(raw.toolCall.args) ? raw.toolCall.args : {};
		return {
			tool: name,
			input,
			...(conversationId !== undefined ? { conversationId } : {}),
			...(cwd !== undefined ? { cwd } : {}),
		};
	}
	if (typeof raw.tool === "string" && raw.tool.length > 0) {
		const input = isPlainRecord(raw.input) ? raw.input : {};
		return {
			tool: raw.tool,
			input,
			...(conversationId !== undefined ? { conversationId } : {}),
			...(cwd !== undefined ? { cwd } : {}),
		};
	}
	return null;
}
