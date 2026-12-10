import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { PlanTree } from "../../core/contracts.ts";
import type { TaggedCall } from "../../core/roadmap-progress.ts";
import { CORE_ROUNDS, learnerSpokeLast, roundName, roundStateLh, type RoundState } from "../../core/rounds.ts";
import type { PlanToolContext } from "./plan.ts";

/** This turn's view of the rounds: the record, plus what the turn has already
 *  done that the record does not show yet. One per registry (one per turn). */
export interface RoundSession {
	read(): { tree: PlanTree; state: RoundState } | null;
	note(call: TaggedCall): void;
}

export function roundSession(ctx: Pick<PlanToolContext, "chatId" | "chatStore">): RoundSession {
	const turn: TaggedCall[] = [];
	return {
		read() {
			const record = ctx.chatStore.getChat(ctx.chatId);
			if (!record?.tree?.nodes.length) return null;
			return { tree: record.tree, state: roundStateLh(record.tree, record.messages ?? [], turn) };
		},
		note: (call) => { turn.push(call); },
	};
}

const LIST_CAP = 30;
function list(ids: readonly string[]): string[] {
	return ids.length > LIST_CAP ? [...ids.slice(0, LIST_CAP), `… ${ids.length - LIST_CAP} more`] : [...ids];
}

/** The round as the model reads it. */
export function describeRound(state: RoundState): Record<string, unknown> {
	return {
		round: state.round,
		name: state.name,
		level: state.level,
		...(state.optional ? { optional: true } : {}),
		passed: `${state.passed.length}/${state.total}`,
		...(state.parts.length > 0 ? { parts: Object.fromEntries(state.parts.map((p) => [p.title, `${p.passed}/${p.total}`])) } : {}),
		next: state.next,
		waiting: list(state.open),
		tryAgain: list(state.missed),
		...(state.ungraded ? { ungraded: state.ungraded } : {}),
		complete: state.complete,
	};
}

const NO_MAP = "There is no map in this session yet.";
const noInput = Type.Object({});
const gradeInput = Type.Object({
	passed: Type.Array(Type.String(), { description: "Node ids his answer got right, judged strictly against the committed answer. May be empty." }),
	missed: Type.Array(Type.String(), { description: "Node ids his answer got wrong or left out. May be empty." }),
});
const nextInput = Type.Object({
	skipRemaining: Type.Optional(
		Type.Boolean({ description: "true only when he himself asked to move on while topics in this round are still unfinished." }),
	),
});

/** round_status, grade_answer and round_next: the teacher's side of the rounds. */
export function roundTools(ctx: PlanToolContext, session: RoundSession): Record<string, AgentTool<any>> {
	let moved = false;
	const titles = (tree: PlanTree, ids: readonly string[]) => ids.map((id) => ({ id, title: tree.nodes.find((n) => n.id === id)?.title ?? id }));
	return {
		round_status: {
			name: "round_status",
			label: "round_status",
			description:
				"Where the breadth-first round stands: its level, how many nodes passed, the next node, the nodes still waiting, and the ones to try again. " +
				"Nothing is shown to the learner. Takes no input.",
			parameters: noInput,
			execute: serverExecute("round_status", noInput, async () => {
				const at = session.read();
				return at ? { text: JSON.stringify({ ok: true, ...describeRound(at.state) }), details: { ok: true } } : { ok: false, error: NO_MAP };
			}),
		},
		grade_answer: {
			name: "grade_answer",
			label: "grade_answer",
			description:
				"Record your verdict on his latest written answer, node by node. Every node of that question (its nodeId and alsoCovers) goes in exactly one list. " +
				"Judge only what he wrote against the answer you committed to. The learner sees it as your judgment; it counts for the round, never as proven.",
			parameters: gradeInput,
			execute: serverExecute("grade_answer", gradeInput, async ({ passed, missed }) => {
				const at = session.read();
				if (!at) return { ok: false, error: NO_MAP };
				const wanted = at.state.ungraded;
				if (!wanted) return { ok: false, error: "No written answer is waiting for a verdict." };
				const given = [...passed, ...missed];
				const odd = given.filter((id) => !wanted.includes(id));
				const left = wanted.filter((id) => !given.includes(id));
				if (odd.length > 0 || left.length > 0 || new Set(given).size !== given.length) {
					return { ok: false, error: `Put each of these nodes in exactly one list: ${wanted.join(", ")}.` };
				}
				const details = { ok: true, passed, missed, passedTitles: titles(at.tree, passed), missedTitles: titles(at.tree, missed) };
				session.note({ tool: "grade_answer", input: { passed, missed }, details });
				return { text: JSON.stringify({ ok: true, ...describeRound(session.read()!.state) }), details };
			}),
		},
		round_next: {
			name: "round_next",
			label: "round_next",
			description:
				"Start the next round: the whole map again, one level higher. Call it only after the learner said he wants to go on. " +
				`Refused while topics in this round are unfinished, unless he asked to move on anyway (skipRemaining). Rounds after ${CORE_ROUNDS} are optional.`,
			parameters: nextInput,
			execute: serverExecute("round_next", nextInput, async ({ skipRemaining }) => {
				const at = session.read();
				if (!at) return { ok: false, error: NO_MAP };
				const { state } = at;
				if (moved) return { ok: false, error: "A new round already started in this turn." };
				if (state.ungraded) return { ok: false, error: `Grade his last written answer first (grade_answer: ${state.ungraded.join(", ")}).` };
				if (!state.complete && !skipRemaining) {
					return { ok: false, error: `Round ${state.round} is not finished. Waiting: ${list(state.open).join(", ") || "none"}. To try again: ${list(state.missed).join(", ") || "none"}.` };
				}
				if (!learnerSpokeLast(ctx.chatStore.getChat(ctx.chatId)?.messages ?? [])) {
					return { ok: false, error: "He has not said he wants the next round. Show the map (plan_show), offer it in one line, and end your turn." };
				}
				moved = true;
				const round = state.round + 1;
				const details = { ok: true, round, name: roundName(round), optional: round > CORE_ROUNDS, passed: state.passed.length, total: state.total };
				session.note({ tool: "round_next", input: {}, details });
				return { text: JSON.stringify({ ok: true, ...describeRound(session.read()!.state) }), details };
			}),
		},
	};
}
