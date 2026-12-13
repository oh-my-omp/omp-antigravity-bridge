import * as fs from "node:fs";
import * as path from "node:path";

export const DIRECT_TOOLS_FILENAME = "direct-tools.txt";

export function directToolsPath(agentDir: string): string {
	return path.join(agentDir, "antigravity-bridge", DIRECT_TOOLS_FILENAME);
}

export function readDirectTools(agentDir: string): ReadonlySet<string> {
	const out = new Set<string>();
	let text: string;
	try {
		text = fs.readFileSync(directToolsPath(agentDir), "utf8").replace(/^\uFEFF/, "");
	} catch {
		return out;
	}
	for (const line of text.split(/\r?\n/)) {
		const name = line.trim();
		if (name === "" || name.startsWith("#")) continue;
		out.add(name);
	}
	return out;
}
