/**
 * The roadmap gate: a Teach session opens with a roadmap the learner agrees
 * to BEFORE any course page, probing question or teaching.
 *
 * Everything here is derived from the transcript, never stored:
 *   - the roadmap is the latest successful plan_init call;
 *   - agreement is the learner's own input after it: the first option of the
 *     approval card (an ask_user_question call carrying roadmapApproval), or a
 *     short typed go-ahead;
 *   - an opened node is one whose course page was shown (materi_page nodeId).
 *
 * A rewrite of the roadmap needs agreement again. Pure: safe on both sides.
 */

import type { LhMessage } from "./native-messages.ts";
import { taggedNodes } from "./roadmap-progress.ts";

export type RoadmapState = "none" | "pending" | "approved";

const AGREES = /^(setuju|sepakat|ok|oke|okay|okey|sip|gas|lanjut|ya|iya|yes|yep|agree|agreed|approve|approved|looks good|go ahead)\b/i;
const HEDGES = /\b(tapi|tp|cuma|kecuali|ubah|ganti|tambah|tambahin|hapus|kurang|jangan|belum|ga|gak|nggak|tidak|but|except|change|add|remove|not|don't|without)\b/i;

/** A short typed go-ahead with no change request in it. */
export function isRoadmapGoAhead(text: string): boolean {
	const t = text.trim();
	return t.length > 0 && t.length <= 60 && !t.includes("?") && AGREES.test(t) && !HEDGES.test(t);
}

type Block = { type?: string; id?: string; name?: string; arguments?: unknown; text?: string };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Block[]).map((b) => (b.type === "text" ? b.text ?? "" : "")).join("\n");
}

/** Options may be persisted as a JSON string (the model's raw arguments). */
function firstOption(args: unknown): { value?: unknown; label?: unknown } | null {
	let options = (args as { options?: unknown } | null | undefined)?.options;
	if (typeof options === "string") {
		try {
			options = JSON.parse(options);
		} catch {
			return null;
		}
	}
	const first: unknown = Array.isArray(options) ? options[0] : null;
	if (typeof first === "string") return { label: first };
	return first && typeof first === "object" ? first : null;
}

function isApprovalCall(args: unknown): boolean {
	const flag = (args as { roadmapApproval?: unknown } | null | undefined)?.roadmapApproval;
	return flag === true || flag === "true";
}

function choseFirst(args: unknown, details: unknown): boolean {
	const answer = details as { dismissed?: boolean; answers?: Array<{ value?: unknown; label?: unknown }>; other?: unknown; text?: unknown } | null;
	if (!answer || answer.dismissed) return false;
	for (const typed of [answer.other, answer.text]) {
		if (typeof typed === "string" && typed.trim()) return isRoadmapGoAhead(typed);
	}
	const first = firstOption(args);
	if (!first || !Array.isArray(answer.answers) || answer.answers.length !== 1) return false;
	const picked = answer.answers[0]!;
	return first.value !== undefined ? picked.value === first.value : picked.label === first.label;
}

/** Where the session's roadmap stands, from the record alone. */
export function roadmapState(messages: readonly LhMessage[]): RoadmapState {
	const calls = new Map<string, { name: string; args: unknown }>();
	let state: RoadmapState = "none";
	for (const m of messages) {
		if (m.role === "assistant") {
			if (m.stopReason === "error" || m.stopReason === "aborted") continue;
			for (const block of m.content as Block[]) {
				if (block.type === "toolCall" && block.id && block.name) calls.set(block.id, { name: block.name, args: block.arguments });
			}
		} else if (m.role === "toolResult") {
			const call = calls.get(m.toolCallId);
			if (!call || m.isError) continue;
			if (call.name === "plan_init") {
				if ((m.details as { ok?: unknown } | null | undefined)?.ok === true) state = "pending";
			} else if (call.name === "ask_user_question" && state === "pending" && isApprovalCall(call.args) && choseFirst(call.args, m.details)) {
				state = "approved";
			}
		} else if (m.role === "user" && state === "pending" && isRoadmapGoAhead(textOf(m.content))) {
			state = "approved";
		}
	}
	return state;
}

/** Roadmap nodes whose course page the learner has been shown, in order. */
export function openedNodes(messages: readonly LhMessage[]): string[] {
	const pages = new Map<string, string[]>();
	const opened: string[] = [];
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const block of m.content as Block[]) {
				if (block.type !== "toolCall" || block.name !== "materi_page" || !block.id) continue;
				pages.set(block.id, taggedNodes(block.arguments));
			}
		} else if (m.role === "toolResult") {
			const shown = typeof (m.details as { snapshotId?: unknown } | null | undefined)?.snapshotId === "string";
			if (!shown || m.isError) continue;
			for (const id of pages.get(m.toolCallId) ?? []) if (!opened.includes(id)) opened.push(id);
		}
	}
	return opened;
}
