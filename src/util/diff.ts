import { diffLines } from "diff";

export const DEFAULT_MAX_DIFF_LINES = 100;

function isBinaryContent(text: string): boolean {
	return text.includes("\u0000");
}

export function formatInlineDiff(oldContent: string, newContent: string, maxLines = DEFAULT_MAX_DIFF_LINES, contextLines = 4): string {
	if (oldContent === newContent) return "";
	if (isBinaryContent(oldContent) || isBinaryContent(newContent)) return "";
	const width = String(Math.max(oldContent.split("\n").length, newContent.split("\n").length)).length;
	const parts = diffLines(oldContent, newContent);
	const output: string[] = [];
	const num = (n: number): string => String(n).padStart(width, " ");
	const gap = ` ${"".padStart(width, " ")} ...`;
	let oldLine = 1;
	let newLine = 1;
	let lastWasChange = false;

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (!part) continue;
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		if (part.added || part.removed) {
			for (const line of raw) {
				if (part.added) {
					output.push(`+${num(newLine)} ${line}`);
					newLine += 1;
				} else {
					output.push(`-${num(oldLine)} ${line}`);
					oldLine += 1;
				}
			}
			lastWasChange = true;
			continue;
		}
		const next = parts[i + 1];
		const trailingChange = next !== undefined && (next.added === true || next.removed === true);
		const pushContext = (lines: readonly string[]): void => {
			for (const line of lines) {
				output.push(` ${num(oldLine)} ${line}`);
				oldLine += 1;
				newLine += 1;
			}
		};
		const pushSkip = (count: number): void => {
			output.push(gap);
			oldLine += count;
			newLine += count;
		};
		if (lastWasChange && trailingChange) {
			if (raw.length <= contextLines * 2) {
				pushContext(raw);
			} else {
				pushContext(raw.slice(0, contextLines));
				pushSkip(raw.length - contextLines * 2);
				pushContext(raw.slice(raw.length - contextLines));
			}
		} else if (lastWasChange) {
			pushContext(raw.slice(0, contextLines));
			if (raw.length > contextLines) pushSkip(raw.length - contextLines);
		} else if (trailingChange) {
			const skipped = Math.max(0, raw.length - contextLines);
			if (skipped > 0) pushSkip(skipped);
			pushContext(raw.slice(skipped));
		} else {
			oldLine += raw.length;
			newLine += raw.length;
		}
		lastWasChange = false;
	}

	if (output.length === 0) return "";
	if (maxLines > 0 && output.length > maxLines) {
		const omitted = output.length - maxLines;
		return [...output.slice(0, maxLines), `... (+${omitted} more diff lines)`].join("\n");
	}
	return output.join("\n");
}
