export const TOPIC_INDEX_HEADER = "Topics — read the one a call needs before making it:";

export interface ToolTopic {
	readonly name: string;
	readonly when: string;
	readonly body: string;
}

export interface ToolTopics {
	docTopics(): Readonly<Record<string, string>>;
}

export function describedWithTopics(
	tool: string,
	body: string,
	topics: readonly ToolTopic[],
): { readonly description: string } & ToolTopics {
	const index = topics.map((topic) => `- \`help://${tool}/${topic.name}\` — ${topic.when}`);
	return {
		description: [body, "", TOPIC_INDEX_HEADER, ...index].join("\n"),
		docTopics: () => Object.fromEntries(topics.map((topic) => [topic.name, topic.body])),
	};
}
