import * as fs from "node:fs";
import * as path from "node:path";
import type { SlashCommandInfo } from "@oh-my-pi/pi-coding-agent";
import type { SkillEntry } from "../contracts.ts";
import { OMP_DEFAULT_PROMPT_IDENTITY } from "./context.ts";

export const ACTIVATE_SKILL_TOOL_NAME = "activate_skill";

const SKILL_COMMAND_PREFIX = "skill:";
const MAX_SKILL_DESCRIPTION_CHARS = 160;
const MAX_SKILL_BODY_BYTES = 256 * 1024;

export interface SkillCommandsHost {
	getCommands(): readonly SlashCommandInfo[];
}

export interface SkillsVisibilityOptions {
	readonly systemPrompt?: () => string | readonly string[] | undefined;
}

function listedSkillLines(text: string): readonly string[] | undefined {
	const open = text.indexOf("<skills>");
	if (open < 0) return undefined;
	const close = text.indexOf("</skills>", open);
	if (close < 0) return undefined;
	return text.slice(open + "<skills>".length, close).split("\n");
}

export function skillVisibility(options: SkillsVisibilityOptions = {}): ((skill: SkillEntry) => boolean) | undefined {
	if (!options.systemPrompt) return undefined;
	const raw = options.systemPrompt();
	if (raw === undefined) return undefined;
	const text = typeof raw === "string" ? raw : raw.join("\n");
	const listed = listedSkillLines(text);
	if (!listed) {
		return text.trimStart().startsWith(OMP_DEFAULT_PROMPT_IDENTITY) ? () => false : undefined;
	}
	return (skill) => listed.some((line) => line.startsWith(`- ${skill.name}: `));
}

function skillFromCommand(command: SlashCommandInfo): SkillEntry | undefined {
	if (command.source !== "skill") return undefined;
	if (!command.name.startsWith(SKILL_COMMAND_PREFIX)) return undefined;
	const name = command.name.slice(SKILL_COMMAND_PREFIX.length).trim();
	const description = (command.description ?? "").trim();
	const filePath = command.path?.trim() ?? "";
	if (!name || !description || !filePath || !path.isAbsolute(filePath)) return undefined;
	return {
		name,
		description: description.replace(/\s+/g, " ").slice(0, MAX_SKILL_DESCRIPTION_CHARS),
		filePath,
		dir: path.dirname(filePath),
	};
}

export function listVisibleSkills(pi: SkillCommandsHost, options: SkillsVisibilityOptions = {}): SkillEntry[] {
	let commands: readonly SlashCommandInfo[];
	try {
		commands = pi.getCommands();
	} catch {
		return [];
	}
	if (!Array.isArray(commands)) return [];
	const visible = skillVisibility(options);
	const seen = new Set<string>();
	const out: SkillEntry[] = [];
	for (const command of commands) {
		const skill = skillFromCommand(command);
		if (!skill || seen.has(skill.name)) continue;
		if (visible && !visible(skill)) continue;
		seen.add(skill.name);
		out.push(skill);
	}
	return out;
}

export function findSkillByName(skills: readonly SkillEntry[], name: string): SkillEntry | undefined {
	return skills.find((skill) => skill.name === name);
}

export function readSkillBody(skill: SkillEntry): string {
	try {
		const canonicalFile = fs.realpathSync(skill.filePath);
		const canonicalDir = fs.realpathSync(skill.dir);
		const rel = path.relative(canonicalDir, canonicalFile);
		if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
			return "failed to read skill: path escapes skill directory";
		}
		const stats = fs.statSync(canonicalFile);
		if (!stats.isFile()) {
			return "failed to read skill: target is not a regular file";
		}
		if (stats.size > MAX_SKILL_BODY_BYTES) {
			return `failed to read skill: file exceeds ${MAX_SKILL_BODY_BYTES} byte limit`;
		}
		return fs.readFileSync(canonicalFile, "utf8").replace(/^\uFEFF/, "");
	} catch (err) {
		return `failed to read skill: ${err instanceof Error ? err.message : String(err)}`;
	}
}

export function catalogSummary(skills: readonly SkillEntry[]): string {
	return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
}

export function activateSkillSchema(skills: readonly SkillEntry[]): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			name: {
				type: "string",
				enum: skills.map((skill) => skill.name),
				description: "Skill name from the catalog in this tool's description.",
			},
		},
		required: ["name"],
	};
}
