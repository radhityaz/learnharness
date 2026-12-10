/**
 * Breadth-first rounds: the whole map at one level, then the whole map at the
 * next. A topic is never taken all the way up while others are still untouched.
 *
 * Everything is derived from the transcript, never stored:
 *   - the active round is 1 until a round_next call succeeds;
 *   - a node passes the round with one right answer at the round's level (a
 *     graded question, or a written answer the tutor graded per node);
 *   - a wrong answer marks the question's own node for another try.
 * One question may stand for several connected nodes (`alsoCovers`).
 *
 * Rounds 1-3 are the programme; from round 4 on they are the learner's choice,
 * and from round 6 they repeat above exam level for as long as he wants.
 */

import type { PlanTree } from "./contracts/plan.ts";
import type { LhMessage } from "./native-messages.ts";
import { normalizeQuizType, type QuestionAnswerData } from "./question-core.ts";
import { callsOfRecord, callsOfView, taggedNodes, type TaggedCall, type ViewCallCarrier } from "./roadmap-progress.ts";

export const QUESTION_LEVELS = ["understand", "apply", "exam", "evaluate", "create", "beyond"] as const;
export type QuestionLevel = (typeof QUESTION_LEVELS)[number];
/** Rounds every topic goes through; later ones are optional. */
export const CORE_ROUNDS = 3;
/** The first round whose questions may be answered in writing when the learner
 *  otherwise uses multiple choice. */
export const WRITTEN_FROM_ROUND = 3;
/** Wrong answers in one round after which a prerequisite stops holding the
 *  others back; it returns at the end of the round. */
const REPAIR_TRIES = 3;

const LEVEL_NAMES: Record<QuestionLevel, string> = {
	understand: "Paham", apply: "Terapkan", exam: "Setara ujian", evaluate: "Evaluasi", create: "Cipta", beyond: "Di atas ujian",
};

export function roundLevel(round: number): QuestionLevel {
	return QUESTION_LEVELS[Math.min(Math.max(1, round), QUESTION_LEVELS.length) - 1]!;
}
export function roundName(round: number): string {
	return LEVEL_NAMES[roundLevel(round)];
}
/** Most nodes one question may stand for (its own included). */
export function roundSpan(round: number): number {
	return round <= 1 ? 6 : round === 2 ? 12 : 20;
}

export interface RoundPart { title: string; passed: number; total: number }
export interface RoundState {
	round: number;
	level: QuestionLevel;
	name: string;
	optional: boolean;
	total: number;
	passed: readonly string[];
	/** Last answered wrong in this round, not passed since. */
	missed: readonly string[];
	/** Not asked about in this round yet. */
	open: readonly string[];
	complete: boolean;
	parts: RoundPart[];
	/** The node to go to next: breadth first, then the missed ones. */
	next: string | null;
	/** A written answer still waiting for its verdict. */
	ungraded: readonly string[] | null;
	tries: Readonly<Record<string, number>>;
}

/** The slim form stored with a map block and shown by the UI. */
export type RoundSummary = Pick<RoundState, "round" | "name" | "optional" | "total" | "parts"> & { passed: number };
export function roundSummary(s: RoundState): RoundSummary {
	return { round: s.round, name: s.name, optional: s.optional, total: s.total, passed: s.passed.length, parts: s.parts };
}

function levelIndex(raw: unknown): number {
	const i = QUESTION_LEVELS.indexOf(raw as QuestionLevel);
	return i < 0 ? 1 : i + 1; // questions older than rounds asked for understanding
}
function idList(raw: unknown): string[] {
	return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

function fold(tree: PlanTree, calls: Iterable<TaggedCall>): RoundState {
	const ids = new Set(tree.nodes.map((n) => n.id));
	let round = 1;
	let passed = new Set<string>();
	let missed = new Set<string>();
	let tries: Record<string, number> = {};
	let ungraded: { nodes: string[]; level: number } | null = null;
	const pass = (id: string) => { if (ids.has(id)) { passed.add(id); missed.delete(id); } };
	const miss = (id: string) => { if (ids.has(id)) { missed.add(id); passed.delete(id); tries[id] = (tries[id] ?? 0) + 1; } };
	for (const { tool, input, details } of calls) {
		if (tool === "round_next") {
			const to = (details as { ok?: unknown; round?: unknown } | null | undefined);
			if (to?.ok === true && typeof to.round === "number" && to.round > round) {
				round = to.round;
				passed = new Set();
				missed = new Set();
				tries = {};
				ungraded = null;
			}
			continue;
		}
		if (tool === "grade_answer") {
			const verdict = details as { ok?: unknown; passed?: unknown; missed?: unknown } | null | undefined;
			if (verdict?.ok !== true || !ungraded) continue;
			if (ungraded.level === Math.min(round, QUESTION_LEVELS.length)) {
				idList(verdict.passed).forEach(pass);
				idList(verdict.missed).forEach(miss);
			}
			ungraded = null;
			continue;
		}
		if (tool !== "quiz" && tool !== "probe" && tool !== "explain") continue;
		const args = input as { type?: unknown; level?: unknown } | null | undefined;
		const answer = details as Partial<QuestionAnswerData> | null | undefined;
		if (!answer || typeof answer !== "object" || answer.dismissed) continue;
		if (normalizeQuizType(answer.questionType ?? args?.type) === "predict") continue;
		const nodes = taggedNodes(input).filter((id) => ids.has(id));
		if (nodes.length === 0) continue;
		const level = tool === "probe" ? 1 : levelIndex(args?.level);
		if (tool === "explain") {
			ungraded = { nodes, level };
			continue;
		}
		if (typeof answer.correct !== "boolean" || level !== Math.min(round, QUESTION_LEVELS.length)) continue;
		if (answer.correct) nodes.forEach(pass);
		else miss(nodes[0]!);
	}
	const open = tree.nodes.filter((n) => !passed.has(n.id) && !missed.has(n.id)).map((n) => n.id);
	const parts = new Map<string, RoundPart>();
	for (const n of tree.nodes) {
		if (!n.part) continue;
		const part = parts.get(n.part) ?? { title: n.part, passed: 0, total: 0 };
		part.total++;
		if (passed.has(n.id)) part.passed++;
		parts.set(n.part, part);
	}
	const touched = (id: string) => passed.has(id) || missed.has(id);
	const next =
		open.find((id) => tree.edges.every((e) => e.to !== id || touched(e.from))) ??
		open[0] ??
		tree.nodes.find((n) => missed.has(n.id))?.id ??
		null;
	return {
		round, level: roundLevel(round), name: roundName(round), optional: round > CORE_ROUNDS,
		total: tree.nodes.length, passed: [...passed], missed: [...missed], open,
		complete: tree.nodes.length > 0 && passed.size === tree.nodes.length,
		parts: [...parts.values()], next, ungraded: ungraded?.nodes ?? null, tries,
	};
}

/** Over the native record; `turn` holds what this turn already did and the
 *  record does not show yet. */
export function roundStateLh(tree: PlanTree, messages: readonly LhMessage[], turn: readonly TaggedCall[] = []): RoundState {
	return fold(tree, [...callsOfRecord(messages), ...turn]);
}
/** Over the client's view messages. */
export function roundState(tree: PlanTree, messages: readonly ViewCallCarrier[]): RoundState {
	return fold(tree, callsOfView(messages));
}

/** Does any node still waiting in this round rest (directly or not) on `id`? */
function holdsUp(tree: PlanTree, id: string, open: ReadonlySet<string>): boolean {
	const stack = [id];
	const seen = new Set<string>();
	while (stack.length > 0) {
		const at = stack.pop()!;
		for (const e of tree.edges) {
			if (e.from !== at || seen.has(e.to)) continue;
			if (open.has(e.to)) return true;
			seen.add(e.to);
			stack.push(e.to);
		}
	}
	return false;
}

/** `alsoCovers` on its own terms: real nodes, not too many, one part early on. */
export function coverageProblem(tree: PlanTree, nodeId: string, alsoCovers: readonly string[], round: number): string | null {
	if (alsoCovers.length === 0) return null;
	const byId = new Map(tree.nodes.map((n) => [n.id, n]));
	const unknown = alsoCovers.filter((id) => !byId.has(id));
	if (unknown.length > 0) return `alsoCovers names ids that are not on the map: ${unknown.join(", ")}.`;
	const all = new Set([nodeId, ...alsoCovers]);
	if (all.size > roundSpan(round)) return `One question may stand for at most ${roundSpan(round)} nodes in this round (got ${all.size}). List only nodes the answer really depends on.`;
	const part = byId.get(nodeId)?.part;
	const outside = round <= 2 ? alsoCovers.filter((id) => byId.get(id)?.part !== part) : [];
	if (outside.length > 0) return `In rounds 1 and 2 a question stays inside one part of the map; outside "${part ?? "this part"}": ${outside.join(", ")}.`;
	return null;
}

/** Why a teaching question does not fit the active round (null = it fits). */
export function roundQuestionProblem(
	tree: PlanTree,
	state: RoundState,
	q: { type?: string; nodeId: string; alsoCovers?: readonly string[]; level: string },
): string | null {
	if (state.ungraded) return `His last written answer has no verdict yet. Call grade_answer first (nodes: ${state.ungraded.join(", ")}).`;
	const also = q.alsoCovers ?? [];
	// A prediction opens a step and is never counted, so the round leaves it alone.
	if (q.type === "predict") return null;
	const coverage = coverageProblem(tree, q.nodeId, also, state.round);
	if (coverage) return coverage;
	const asked = levelIndex(q.level);
	const active = Math.min(state.round, QUESTION_LEVELS.length);
	const goOn = state.next ? ` Go on with "${state.next}".` : "";
	if (asked > active) return `Round ${state.round} asks at level "${state.level}"; "${q.level}" belongs to a later round. Every topic passes this level first.`;
	const wasMissed = state.missed.includes(q.nodeId);
	if (asked < active && !wasMissed) return `Round ${state.round} asks at level "${state.level}". A lower level is only for repairing a node he just got wrong.`;
	const waiting = state.open.length > 0;
	if (wasMissed && waiting) {
		if (!holdsUp(tree, q.nodeId, new Set(state.open))) return `"${q.nodeId}" is noted for another try at the end of this round; other topics come first.${goOn}`;
		if ((state.tries[q.nodeId] ?? 0) >= REPAIR_TRIES) return `"${q.nodeId}" has had ${REPAIR_TRIES} tries in this round. Leave it for the end of the round.${goOn}`;
		return null;
	}
	if (!state.complete && [q.nodeId, ...also].every((id) => state.passed.includes(id))) {
		return `He already passed "${q.nodeId}" in this round, and other topics are still waiting.${goOn}`;
	}
	return null;
}

/** Did the learner himself speak (a typed message or an ask answer) after his
 *  last graded answer? Moving to another round is his call. */
export function learnerSpokeLast(messages: readonly LhMessage[]): boolean {
	for (const m of messages.toReversed()) {
		if (m.role === "user") return true;
		if (m.role !== "toolResult") continue;
		if (m.toolName === "ask_user_question") return !m.isError && (m.details as { dismissed?: unknown } | null | undefined)?.dismissed !== true;
		if (m.toolName === "quiz" || m.toolName === "explain" || m.toolName === "probe" || m.toolName === "recall") return false;
	}
	return false;
}
