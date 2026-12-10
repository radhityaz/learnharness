/**
 * How far the learner is on the session's map, derived from the transcript on
 * every read (never stored, never reported by the model).
 *
 * Two counts, kept apart on purpose: a page that was read is not yet a page
 * that was understood.
 *   covered: the node's course page was shown, or a teaching question on it
 *            was answered, or it is proven;
 *   proven:  two DIFFERENT graded questions on it answered correctly and
 *            confidently in a row. A later wrong answer takes it back.
 * Predictions never count either way (they come before the teaching).
 * A question may stand for several nodes (`alsoCovers`): a right answer speaks
 * for all of them, a wrong one only for its own node.
 * Written answers carry no automatic verdict. The tutor's grade (grade_answer)
 * can mark a node for another look or clear that mark, but never proves it.
 */

import type { LhMessage } from "./native-messages.ts";
import type { NodeMark, PlanTree } from "./contracts/plan.ts";
import { normalizeQuizType, type QuestionAnswerData } from "./question-core.ts";

/** Stated confidence (0-100) from which a correct answer counts as confident:
 *  the slider's first stop above its untouched middle. */
export const CONFIDENT_FROM = 70;
/** Different confident correct answers in a row that prove a node. */
export const PROVEN_STREAK = 2;

export interface RoadmapProgress {
	total: number;
	covered: number;
	proven: number;
	marks: Record<string, NodeMark>;
	/** Where to go next: the first node in map order that still needs work and
	 *  whose prerequisites are covered; null when nothing does. */
	next: string | null;
}

interface NodeState { covered: boolean; proven: boolean; wrong: boolean; streak: Set<string> }
export interface TaggedCall { tool: string; input: unknown; details: unknown }
export interface ViewCallCarrier { parts: ReadonlyArray<{ type: string; state?: string; input?: unknown; output?: unknown }> }

/** The nodes a call is about: its own first, then the ones it also covers.
 *  The list may be persisted as a JSON string (the model's raw arguments). */
export function taggedNodes(input: unknown): string[] {
	const args = input as { nodeId?: unknown; alsoCovers?: unknown } | null | undefined;
	if (typeof args?.nodeId !== "string" || !args.nodeId) return [];
	let also = args.alsoCovers;
	if (typeof also === "string") {
		try {
			also = JSON.parse(also);
		} catch {
			also = [];
		}
	}
	return [...new Set([args.nodeId, ...(Array.isArray(also) ? also.filter((x): x is string => typeof x === "string") : [])])];
}

/** Whole percent; 100 only when every node is in. */
export function progressPercent(count: number, total: number): number {
	if (total <= 0) return 0;
	return count >= total ? 100 : Math.min(99, Math.round((count / total) * 100));
}

function fold(tree: PlanTree, calls: Iterable<TaggedCall>): RoadmapProgress {
	const states = new Map<string, NodeState>(
		tree.nodes.map((n) => [n.id, { covered: false, proven: false, wrong: false, streak: new Set<string>() }]),
	);
	for (const { tool, input, details } of calls) {
		if (tool === "grade_answer") {
			const verdict = details as { ok?: unknown; passed?: unknown; missed?: unknown } | null | undefined;
			if (verdict?.ok !== true) continue;
			for (const [ids, wrong] of [[verdict.passed, false], [verdict.missed, true]] as const) {
				for (const id of Array.isArray(ids) ? ids : []) {
					const state = states.get(id as string);
					if (state) state.wrong = wrong;
				}
			}
			continue;
		}
		const args = input as { question?: unknown; type?: unknown } | null | undefined;
		const tagged = taggedNodes(input).flatMap((id) => states.get(id) ?? []);
		const state = tagged[0];
		if (!state) continue;
		if (tool === "materi_page") {
			if (typeof (details as { snapshotId?: unknown } | null | undefined)?.snapshotId === "string") for (const t of tagged) t.covered = true;
			continue;
		}
		const answer = details as Partial<QuestionAnswerData> | null | undefined;
		if (!answer || typeof answer !== "object" || answer.dismissed) continue;
		if (tool === "quiz" || tool === "explain") for (const t of tagged) t.covered = true;
		if (tool !== "quiz" && tool !== "probe") continue;
		if (typeof answer.correct !== "boolean" || normalizeQuizType(answer.questionType ?? args?.type) === "predict") continue;
		if (!answer.correct) {
			state.wrong = true;
			state.proven = false;
			state.streak.clear();
			continue;
		}
		const confident = (answer.confidence ?? 0) >= CONFIDENT_FROM;
		for (const t of tagged) {
			t.wrong = false;
			if (!confident) {
				t.streak.clear();
				continue;
			}
			t.streak.add(String(answer.questionText ?? args?.question ?? ""));
			if (t.streak.size >= PROVEN_STREAK) t.proven = true;
		}
	}
	const marks: Record<string, NodeMark> = {};
	let covered = 0;
	let proven = 0;
	for (const [id, s] of states) {
		if (s.proven) proven++;
		if (s.covered || s.proven) covered++;
		marks[id] = s.proven ? "proven" : s.wrong ? "review" : s.covered ? "covered" : "none";
	}
	const held = (id: string) => states.get(id)?.covered || states.get(id)?.proven;
	const next = tree.nodes.find(
		(n) => (marks[n.id] === "none" || marks[n.id] === "review") && tree.edges.every((e) => e.to !== n.id || held(e.from)),
	);
	return { total: tree.nodes.length, covered, proven, marks, next: next?.id ?? null };
}

/** Concluded calls of the client's view messages, in order. */
export function callsOfView(messages: readonly ViewCallCarrier[]): TaggedCall[] {
	const calls: TaggedCall[] = [];
	for (const m of messages) {
		for (const part of m.parts) {
			if (part.state !== "output-available" || !part.type.startsWith("tool-")) continue;
			calls.push({ tool: part.type.slice("tool-".length), input: part.input, details: part.output });
		}
	}
	return calls;
}

/** Concluded calls of the native record, in order. */
export function callsOfRecord(messages: readonly LhMessage[]): TaggedCall[] {
	const posed = new Map<string, { tool: string; input: unknown }>();
	const calls: TaggedCall[] = [];
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type === "toolCall") posed.set(block.id, { tool: block.name, input: block.arguments });
			}
		} else if (m.role === "toolResult" && !m.isError) {
			const call = posed.get(m.toolCallId);
			if (call) calls.push({ ...call, details: m.details });
		}
	}
	return calls;
}

/** Over the client's view messages. */
export function roadmapProgress(tree: PlanTree, messages: readonly ViewCallCarrier[]): RoadmapProgress {
	return fold(tree, callsOfView(messages));
}

/** The same count over the native record. */
export function roadmapProgressLh(tree: PlanTree, messages: readonly LhMessage[]): RoadmapProgress {
	return fold(tree, callsOfRecord(messages));
}
