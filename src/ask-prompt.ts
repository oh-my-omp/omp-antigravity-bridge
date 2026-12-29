export const ASK_PROMPT_DESCRIPTION = [
	"Plain text for a reader who has not seen this conversation. Write complete sentences with explicit subjects, and keep names, errors and quotes in their original wording. Cover:",
	"- Where things stand: the current facts, each with a source the reader can check (`path:line`, a command and its output, a URL) and what that source shows.",
	"- What is wanted: the decision or the task, why code and docs do not settle it, and what counts as done.",
	"- What follows: what depends on the answer, and the constraints that decide it.",
	"- Options, when there is a choice: what each one gains, what it costs and when it fits, plus the one you lean towards and why.",
	"- Risks: what could go wrong.",
	"A follow-up in the same conversation only needs what is new.",
].join("\n");
