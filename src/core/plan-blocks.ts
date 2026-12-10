/**
 * Plan-block emission (docs/archive/probe-teach-split.md §6): the INTERIM plan
 * presentation seam. The plan renders IN FLOW once, at authoring — a
 * frozen snapshot attached right after the assistant group carrying the
 * successful plan_init call. It is the presentation moment for the plan
 * (and the popup's entry point) — statuses on it are accurate at that
 * instant (current = null, everything upcoming — unless the authoring is
 * a mid-lesson rewrite, in which case the snapshot shows what was true
 * then).
 *
 * Wave B (owner-approved 2026-09-26): the block is a native plan-block
 * MARKER appended at the turn's persist (idempotent per plan_init call);
 * the projection splices its data part into the assistant group IN FLOW,
 * exactly where the UIMessage-era attach put it. The neighborhood-block
 * machinery stays retired: position derives live from the transcript.
 */

import type { PlanBlockData, PlanTree } from "./contracts.ts";
import { derivePlanStatusesLh } from "./contracts.ts";
import { roadmapProgressLh } from "./roadmap-progress.ts";
import { roundStateLh, roundSummary } from "./rounds.ts";
import type { LhMessage } from "./native-messages.ts";
import { hasProbeDone, newPlanBlockMessage } from "./native-messages.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** The message part the chat renderer consumes (TeacherUIDataParts key
 *  "plan-block" — the SDK strips the `data-` prefix). Kept for the client
 *  renderers; the projection emits this shape. */
export interface PlanBlockPart {
	type: "data-plan-block";
	id: string;
	data: PlanBlockData;
}

/** The snapshot payload (unchanged since wave 4): statuses derived AT
 *  EMISSION time from the transcript — the block never re-derives. Wave D:
 *  the derivation reads the NATIVE transcript (quiz CALLS only — results
 *  feed nothing, contracts/plan.ts derivePlanStatusesLh). */
function snapshot(tree: PlanTree, messages: readonly LhMessage[], withProgress = false): PlanBlockData {
	const statuses = derivePlanStatusesLh(tree, messages);
	const progress = withProgress ? roadmapProgressLh(tree, messages) : null;
	return {
		kind: "full",
		at: new Date().toISOString(),
		current: statuses.current,
		nodes: tree.nodes.map((n) => ({
			id: n.id,
			title: n.title,
			status: statuses.current === n.id ? "current" : statuses.visited.has(n.id) ? "visited" : "upcoming",
			...(progress ? { mark: progress.marks[n.id] ?? "none" } : {}),
		})),
		edges: tree.edges.map((e) => ({ from: e.from, to: e.to })),
		...(progress ? { progress: { total: progress.total, covered: progress.covered, proven: progress.proven, round: roundSummary(roundStateLh(tree, messages)) } } : {}),
	};
}

/** The record's plan-block markers, keyed by the plan_init call they
 *  present — the idempotency set for emission. */
export function emittedPlanBlockCalls(messages: readonly LhMessage[]): Set<string> {
	const out = new Set<string>();
	for (const m of messages) {
		if ((m as { role?: string }).role !== "custom") continue;
		const marker = m as { customType?: string; details?: { planCallId?: unknown } };
		if (marker.customType === "plan-block" && typeof marker.details?.planCallId === "string") {
			out.add(marker.details.planCallId);
		}
	}
	return out;
}

/**
 * The native emission seam (pure): ONE plan-block marker per TURN — for
 *  the turn's LAST successful plan_init call (a same-turn rewrite presents
 *  once; a later turn's rewrite gets its own block — the golden-master
 *  rule the UIMessage-era attach had) that the record hasn't already
 *  emitted. `tree` is the record's current tree (the plan tool saved it
 *  during the turn); `transcript` is the full NATIVE transcript the status
 *  derivation reads.
 */
export function planBlocksFor(
	record: readonly LhMessage[],
	newMessages: readonly LhMessage[],
	tree: PlanTree | null | undefined,
	transcript: readonly LhMessage[],
): LhMessage[] {
	if (!tree || tree.nodes.length === 0) return [];
	const emitted = emittedPlanBlockCalls(record);
	let last: { toolCallId: string } | null = null;
	for (const m of newMessages) {
		if ((m as { role?: string }).role !== "toolResult") continue;
		const result = m as ToolResultMessage & { id: string };
		if (result.toolName !== "plan_init") continue;
		const ok = (result.details as { ok?: unknown } | undefined)?.ok;
		if (ok !== true) continue;
		if (emitted.has(result.toolCallId)) continue;
		last = { toolCallId: result.toolCallId };
	}
	if (last) return [newPlanBlockMessage(last.toolCallId, snapshot(tree, transcript))];
	return progressBlockFor(record, newMessages, tree, transcript, emitted);
}

/** Calls that end a stage, or show the map because the learner is stopping. */
const STAGE_CALLS: ReadonlySet<string> = new Set(["prime_done", "probe_done", "plan_show"]);

/**
 * The map again, with its counts: after priming, after the probe, when the
 * learner stops (plan_show), and once when a round has passed every node.
 * At most one per turn, and none in a turn that drew the map itself.
 */
function progressBlockFor(
	record: readonly LhMessage[],
	newMessages: readonly LhMessage[],
	tree: PlanTree,
	transcript: readonly LhMessage[],
	emitted: ReadonlySet<string>,
): LhMessage[] {
	const stage = newMessages.findLast(
		(m) => m.role === "toolResult" && STAGE_CALLS.has(m.toolName) && !emitted.has(m.toolCallId) && (m.details as { ok?: unknown } | undefined)?.ok === true,
	);
	if (stage?.role === "toolResult") return [newPlanBlockMessage(stage.toolCallId, snapshot(tree, transcript, true))];
	if (!hasProbeDone(transcript)) return [];
	const state = roundStateLh(tree, transcript);
	if (!state.complete) return [];
	// Once per round and map: a block since the last authored map already showed it complete.
	for (const m of record.toReversed()) {
		if (m.role !== "custom" || m.customType !== "plan-block") continue;
		const shown = (m.details as { block?: PlanBlockData } | undefined)?.block;
		if (!shown?.progress) break;
		const round = shown.progress.round;
		if (round && round.round === state.round && round.passed >= round.total) return [];
	}
	return [newPlanBlockMessage("", snapshot(tree, transcript, true))];
}
