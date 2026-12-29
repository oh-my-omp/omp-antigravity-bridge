export const ASK_PROMPT_DESCRIPTION = [
	"Plain text for a reader who has not seen this conversation. Ask an open question and let the reader find the answer: write only neutral statements and your own doubts. Leave out every possible solution, also the ones that the user, the code or the docs name, anywhere in the text, and do not hint at one through a preference, a comparison, a risk or a leading question. Follow these rules without repeating them to the reader.",
	"Write complete sentences with explicit subjects, and keep names, errors and quotes in their original wording. Cover:",
	"- Where things stand: the current facts, each with a source the reader can check (`path:line`, a command and its output, a URL) and what that source shows. A proposed solution is not a fact: when a source lists some, leave that part out.",
	"- What is wanted: the open question or the task, why code and docs do not settle it, and what counts as done.",
	"- What follows: what depends on the answer, and the constraints it must meet.",
	"- Risks: what goes wrong if the problem stays or a constraint is broken, not the drawbacks of a solution.",
	"- Doubts: which of the facts above you are unsure of, have not checked or may have wrong.",
	"A follow-up in the same conversation only needs what is new.",
].join("\n");
