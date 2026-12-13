import * as fs from "node:fs";
import * as path from "node:path";

export const PROMPT_APPEND_FILENAME = "prompt-append.md";
export const PROMPT_APPEND_MAX_BYTES = 16 * 1024;

export function promptAppendPath(agentDir: string): string {
	return path.join(agentDir, "antigravity-bridge", PROMPT_APPEND_FILENAME);
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const buf = Buffer.from(text, "utf8");
	let end = maxBytes;
	while (end > 0) {
		const byte = buf[end];
		if (byte === undefined || (byte & 0xc0) !== 0x80) break;
		end -= 1;
	}
	return buf.subarray(0, end).toString("utf8");
}

export function readPromptAppend(agentDir: string, maxBytes: number = PROMPT_APPEND_MAX_BYTES): string | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(promptAppendPath(agentDir), "utf8").replace(/^\uFEFF/, "");
	} catch {
		return undefined;
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const capped = truncateUtf8(trimmed, maxBytes).trimEnd();
	return capped.length > 0 ? capped : undefined;
}
