import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LeanAgentSpec } from "../contracts.ts";

const PI_BRIDGE_KEY = /^pi-bridge(?:-\d+)?$/;
const STAGED_HOME_DIR_RE = /^(?:acp|agy)-home-(\d+)-/;
const SEP = String.raw`[\\/]`;
const PATH_CHAR = String.raw`[^\\/\s"'\`<>]`;
const SEGMENT = `${PATH_CHAR}+`;
const PATH_KEY = /(?:path|paths|file|files|dir|directory|cwd|uri|uris)$/i;
const COMMAND_KEY = /^(?:command|cmd)$/i;
const PATH_TAIL = /^[^\s"'`<>]*/;
const PARENT_SEGMENT = /(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?![\w.~-])/i;

let cachedPattern: { readonly key: string; readonly re: RegExp } | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${label} must contain a JSON object`);
	return value;
}

function isErrno(err: unknown, code: string): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

function linkDirectory(source: string, target: string): void {
	fs.symlinkSync(source, target, "junction");
}

function readJsonObjectFile(filePath: string): Record<string, unknown> {
	const raw = fs
		.readFileSync(filePath, "utf8")
		.replace(/^\uFEFF/, "")
		.trim();
	if (raw.length === 0) return {};
	return asRecord(JSON.parse(raw), filePath);
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return isErrno(err, "EPERM");
	}
}

export function defaultAgentDir(): string {
	return process.env.OMP_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent");
}

export function acpHomeStagingDir(agentDir: string = defaultAgentDir()): string {
	return path.join(agentDir, "antigravity-bridge", "acp-homes");
}

export interface StageAgyHomeOptions {
	readonly geminiHome?: string;
	readonly parentDir?: string;
	readonly agentDir?: string;
	readonly prefix?: string;
	readonly leanAgent?: LeanAgentSpec;
	readonly onStageConfigDir?: (stagedHome: string) => void;
	readonly onHomeStaged?: (stagedHome: string) => void;
}

export function stageAgyHome(opts: StageAgyHomeOptions = {}): string {
	const geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
	const globalConfigDir = path.join(geminiHome, "config");
	const globalMcpPath = path.join(globalConfigDir, "mcp_config.json");
	let config: Record<string, unknown> = { mcpServers: {} };
	try {
		config = readJsonObjectFile(globalMcpPath);
	} catch (err) {
		if (!isErrno(err, "ENOENT")) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(`Cannot isolate inherited MCP config ${globalMcpPath}: ${msg}`);
		}
	}
	const servers = asRecord(config.mcpServers ?? {}, `${globalMcpPath} mcpServers`);
	const filtered: Record<string, unknown> = Object.fromEntries(
		Object.entries(servers).filter(([name, entry]) => {
			if (PI_BRIDGE_KEY.test(name)) return false;
			return !(isRecord(entry) && entry.disabled === true);
		}),
	);

	const parentDir = opts.parentDir ?? acpHomeStagingDir(opts.agentDir);
	const prefix = opts.prefix ?? "acp-home";
	fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
	const staged = fs.mkdtempSync(path.join(parentDir, `${prefix}-${process.pid}-`));
	try {
		fs.mkdirSync(path.join(staged, "config"), { mode: 0o700 });
		fs.writeFileSync(path.join(staged, "config", "mcp_config.json"), JSON.stringify({ ...config, mcpServers: filtered }), {
			mode: 0o600,
		});

		const appData = path.join(geminiHome, "antigravity-cli");
		if (fs.existsSync(appData)) linkDirectory(appData, path.join(staged, "antigravity-cli"));
		const instructions = path.join(geminiHome, "GEMINI.md");
		if (fs.existsSync(instructions)) fs.copyFileSync(instructions, path.join(staged, "GEMINI.md"));

		if (fs.existsSync(globalConfigDir)) {
			for (const entry of fs.readdirSync(globalConfigDir, { withFileTypes: true })) {
				if (entry.name === "mcp_config.json") continue;
				const source = path.join(globalConfigDir, entry.name);
				const target = path.join(staged, "config", entry.name);
				let stat: fs.Stats | fs.Dirent = entry;
				if (entry.isSymbolicLink()) {
					try {
						stat = fs.statSync(source);
					} catch (err) {
						if (isErrno(err, "ENOENT")) continue;
						throw err;
					}
				}
				if (stat.isDirectory()) linkDirectory(source, target);
				else if (stat.isFile()) fs.copyFileSync(source, target);
			}
		}

		opts.onStageConfigDir?.(staged);
		if (opts.leanAgent) {
			stageLeanAgentInHome({
				stagedHome: staged,
				name: opts.leanAgent.name,
				body: opts.leanAgent.body,
				geminiHome,
			});
		}
		opts.onHomeStaged?.(staged);
		return staged;
	} catch (err) {
		fs.rmSync(staged, { recursive: true, force: true });
		throw err;
	}
}

export function leanAgentMarkdown(name: string, body: string): string {
	return [
		"---",
		`name: ${name}`,
		'description: "pi-bridge lean agent (omp tools only)"',
		"mainAgent: true",
		"model: inherit",
		"subagent: false",
		"agents: []",
		"excludeDefaultComponents: true",
		"inheritCustomizations: false",
		"mcpServers:",
		"  - name: pi-bridge",
		"---",
		"",
		body,
	].join("\n");
}

export interface StageLeanAgentOptions {
	readonly stagedHome: string;
	readonly name: string;
	readonly body: string;
	readonly geminiHome?: string;
}

export function stageLeanAgentInHome(opts: StageLeanAgentOptions): void {
	const configDir = path.join(opts.stagedHome, "config");
	const stagedAgents = path.join(configDir, "agents");
	const globalAgents = path.join(opts.geminiHome ?? path.join(os.homedir(), ".gemini"), "config", "agents");
	fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
	try {
		if (fs.lstatSync(stagedAgents).isSymbolicLink()) fs.unlinkSync(stagedAgents);
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
	}
	fs.mkdirSync(stagedAgents, { recursive: true, mode: 0o700 });
	let userEntries: fs.Dirent[] = [];
	try {
		userEntries = fs.readdirSync(globalAgents, { withFileTypes: true });
	} catch {
		userEntries = [];
	}
	for (const entry of userEntries) {
		if (entry.name === opts.name) continue;
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const target = path.join(stagedAgents, entry.name);
		if (fs.existsSync(target)) continue;
		linkDirectory(path.join(globalAgents, entry.name), target);
	}
	const leanDir = path.join(stagedAgents, opts.name);
	fs.mkdirSync(leanDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(leanDir, "agent.md"), leanAgentMarkdown(opts.name, opts.body), { mode: 0o600 });
}

export function sweepStagedAgyHomes(baseDir: string = acpHomeStagingDir(), alive: (pid: number) => boolean = isPidAlive): number {
	let entries: string[];
	try {
		entries = fs.readdirSync(baseDir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of entries) {
		const match = STAGED_HOME_DIR_RE.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (pid === process.pid || alive(pid)) continue;
		removeStagedAgyHome(path.join(baseDir, name));
		removed += 1;
	}
	return removed;
}

export function removeStagedAgyHome(staged: string): void {
	const base = path.basename(staged);
	if (!base.startsWith("acp-home-") && !base.startsWith("agy-home-")) return;
	try {
		if (!fs.lstatSync(staged).isDirectory()) return;
		fs.rmSync(staged, { recursive: true, force: true });
	} catch {
		return;
	}
}

function stagedHomePattern(stagingDir: string): RegExp {
	if (cachedPattern?.key === stagingDir) return cachedPattern.re;
	const root = stagingDir
		.split(/[\\/]+/)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join(SEP);
	const re = new RegExp(
		`(?:(?<![\\w.~$\\-\\\\/])|(?<=file:\\/\\/\\/?))${root}${SEP}((?:acp|agy)-home-${SEGMENT})${SEP}(antigravity-cli|config${SEP}${SEGMENT})(?=${SEP}${PATH_CHAR})`,
		"g",
	);
	cachedPattern = { key: stagingDir, re };
	return re;
}

function isLinkedConfigDir(geminiHome: string, name: string): boolean {
	if (name === "mcp_config.json" || name === "." || name === "..") return false;
	try {
		return fs.statSync(path.join(geminiHome, "config", name)).isDirectory();
	} catch {
		return false;
	}
}

function mapPathArgs(value: unknown, fn: (text: string) => string, namesFiles = false): unknown {
	if (typeof value === "string") return namesFiles ? fn(value) : value;
	if (Array.isArray(value)) {
		let out: unknown[] | undefined;
		for (let i = 0; i < value.length; i += 1) {
			const item: unknown = value[i];
			const next = mapPathArgs(item, fn, namesFiles);
			if (next !== item) {
				if (!out) out = value.slice();
				out[i] = next;
			}
		}
		return out ?? value;
	}
	if (!isRecord(value)) return value;
	let out: Record<string, unknown> | undefined;
	for (const [key, item] of Object.entries(value)) {
		const next = mapPathArgs(item, fn, PATH_KEY.test(key) || COMMAND_KEY.test(key));
		if (next !== item) {
			if (!out) out = { ...value };
			out[key] = next;
		}
	}
	return out ?? value;
}

export interface CanonicalizeStagedHomeOptions {
	readonly geminiHome?: string;
	readonly stagingDir?: string;
	readonly onRewrite?: (from: string, to: string) => void;
}

export function canonicalizeStagedHomePath<T>(value: T, activeHomes?: ReadonlySet<string>, opts: CanonicalizeStagedHomeOptions = {}): T {
	const geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
	const stagingDir = opts.stagingDir ?? acpHomeStagingDir();
	const re = stagedHomePattern(stagingDir);
	const isActive = (homeName: string): boolean => {
		const fullHome = path.join(stagingDir, homeName);
		if (activeHomes !== undefined) {
			return activeHomes.has(fullHome) || activeHomes.has(homeName);
		}
		return fs.existsSync(fullHome);
	};
	const rewrite = (text: string): string => {
		if (!text.includes("-home-")) return text;
		return text.replace(re, (match, home: string, sub: string, offset: number) => {
			const rest = text.slice(offset + match.length);
			if (PARENT_SEGMENT.test(rest) || isActive(home)) return match;
			const tail = PATH_TAIL.exec(rest)?.[0] ?? "";
			let target: string;
			if (sub === "antigravity-cli") {
				target = path.join(geminiHome, "antigravity-cli");
			} else {
				const name = sub.slice("config".length + 1);
				if (!isLinkedConfigDir(geminiHome, name)) return match;
				target = path.join(geminiHome, "config", name);
			}
			opts.onRewrite?.(match + tail, target + tail);
			return target;
		});
	};
	return (typeof value === "string" ? rewrite(value) : mapPathArgs(value, rewrite)) as T;
}
