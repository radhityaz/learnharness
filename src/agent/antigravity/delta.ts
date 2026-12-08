import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

import { QUESTION_TOOLS } from "../../core/pending.ts";
import { PRACTICE_CONCLUDE_TOOL, toLlmMessages, type LhMessage } from "../../core/native-messages.ts";
import type { AcpContentBlock } from "./acp-client.ts";
import { AGY_PROVIDER } from "./constants.ts";
import { APP_PREFIX } from "./prompt.ts";

/**
 * The watermark delta (design B): agy keeps its own history, so each turn
 * sends only the record messages agy has not seen yet, never a replay.
 *
 * - Learner messages go as they are (text and images).
 * - Everything the app adds is marked `[LearnHarness]`: markers (handoffs,
 *   job results, side questions…) with their model-facing text, and the
 *   learner's answers to agy's question calls.
 * - Assistant messages are skipped: agy wrote them, or (app-synthesized)
 *   they have no agy-facing meaning.
 */

/** Assistant messages produced through agy carry this provider. */
export { AGY_PROVIDER };

/** Index of the first message agy has not seen. A watermark that is no
 *  longer in the record (its message was never persisted) falls back to
 *  "everything after agy's last reply". */
export function deliveryStart(messages: readonly LhMessage[], deliveredThrough: string | null): number {
	if (deliveredThrough === null) return 0;
	const index = messages.findIndex((m) => m.id === deliveredThrough);
	if (index >= 0) return index + 1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "assistant" && m.provider === AGY_PROVIDER) return i + 1;
	}
	return 0;
}

function blocksOf(content: string | readonly (TextContent | ImageContent | { type: string })[], prefix: string): AcpContentBlock[] {
	const parts = typeof content === "string" ? [{ type: "text", text: content } as TextContent] : content;
	const blocks: AcpContentBlock[] = [];
	let prefixed = prefix === "";
	for (const part of parts) {
		if (part.type === "text") {
			const text = (part as TextContent).text;
			blocks.push({ type: "text", text: prefixed ? text : `${prefix}${text}` });
			prefixed = true;
		} else if (part.type === "image") {
			const image = part as ImageContent;
			blocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
		}
	}
	if (!prefixed) blocks.unshift({ type: "text", text: prefix.trimEnd() });
	return blocks;
}

/** A practice problem the learner dismissed: the app records it as a
 *  synthesized `conclude` pair (concludedByDismissalPair). agy never made
 *  that call, so it hears an app note instead. */
export const AGY_DISMISSED_PROBLEM_TEXT = `${APP_PREFIX} The learner dismissed the problem without solving it; it is concluded.`;

function isDismissalConclude(message: LhMessage): boolean {
	if (message.role !== "toolResult" || message.toolName !== PRACTICE_CONCLUDE_TOOL || !message.toolCallId.startsWith("call_conc_")) return false;
	return (message.details as { outcome?: unknown } | undefined)?.outcome === "dismissed";
}

/** The learner's answer to a plugin question (not a cancellation). */
function isPluginAnswer(message: LhMessage): boolean {
	return message.role === "toolResult" && (message.details as { kind?: unknown } | undefined)?.kind === "plugin-question";
}

function answerPrefix(toolName: string, toolCallId: string, isError: boolean, answer = false): string {
	const subject = answer || (QUESTION_TOOLS as readonly string[]).includes(toolName)
		? `The learner's answer to your \`${toolName}\` call (${toolCallId})`
		: `Result of your \`${toolName}\` call (${toolCallId})`;
	return `${APP_PREFIX} ${subject}${isError ? " (error)" : ""}: `;
}

/** One undelivered record message as ACP prompt blocks (possibly none). */
export function renderMessage(message: LhMessage): AcpContentBlock[] {
	const role = (message as { role: string }).role;
	if (role === "assistant" || role === "system") return [];
	if (isDismissalConclude(message)) return [{ type: "text", text: AGY_DISMISSED_PROBLEM_TEXT }];
	const answer = isPluginAnswer(message);
	// The model-facing form: citation expansion, marker text, UI-only drops.
	const wire = toLlmMessages([message]);
	const blocks: AcpContentBlock[] = [];
	for (const m of wire) {
		if (m.role === "user") blocks.push(...blocksOf(m.content, role === "custom" ? `${APP_PREFIX} ` : ""));
		else if (m.role === "toolResult") blocks.push(...blocksOf(m.content, answerPrefix(m.toolName, m.toolCallId, m.isError, answer)));
	}
	return blocks;
}

/** The prompt for the undelivered tail. Empty when there is nothing new. */
export function renderDelta(messages: readonly LhMessage[]): AcpContentBlock[] {
	return messages.flatMap(renderMessage);
}
