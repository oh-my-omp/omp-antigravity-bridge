export const ASK_PROMPT_DESCRIPTION = [
	"Plain text for a reader who has not seen this conversation. Write complete sentences with explicit subjects, and keep names, errors and quotes in their original wording. Cover:",
	"- Where things stand: the current facts, each with a source the reader can check (`path:line`, a command and its output, a URL) and what that source shows.",
	"- What is wanted: the open question or the task, why code and docs do not settle it, and what counts as done.",
	"- What follows: what depends on the answer, and the constraints it must meet.",
	"- Risks: what could go wrong.",
	"- Doubts: what you are unsure of, have not checked or may have wrong.",
	"Write only neutral statements and your own doubts. Never preset an answer or a stance: list no options or candidate solutions, even ones found in the sources, state no preference or recommendation, and ask no leading question. The reader works out the answer alone.",
	"A follow-up in the same conversation only needs what is new.",
].join("\n");
