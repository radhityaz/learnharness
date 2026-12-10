import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { PlanToolResult, PlanTree } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";
import { roadmapProgressLh } from "../../core/roadmap-progress.ts";
import { createTree, PlanTreeError } from "../../core/plan-tree.ts";
import { parseMermaidPlan } from "./mermaid-plan.ts";

/** The binding-id reminder riding plan_init's slim content (owner,
 *  2026-10-09): plan_init is the exact moment the node ids become
 *  load-bearing — every later quiz/explain call must reference one. The
 *  field-drop incidents (tools_fails_2) showed the turn's tail is where
 *  discipline slips; the reminder lands right there. */
const PLAN_NODE_IDS_REMINDER =
	"These are the plan's node ids — the only valid nodeId values for every quiz and explain call from here on. Reference them exactly.";

/** What the plan tools close over (the plan-tree half of the tool context). */
export interface PlanToolContext {
	chatId: string;
	/** The storage port plan tools persist through. */
	chatStore: ChatStore;
}

/**
 * The plan tool — AUTHOR-ONCE protocol (2026-09-03 design pass): the teacher
 * WRITES the map and never tracks progress. One tool, plan_init, takes the
 * whole dependency map as a mermaid `graph TD` block:
 *
 *   - call it ONCE right after the probe concludes, to present the map (the
 *     LEARNER'S ACCEPTANCE of the presented plan, not this call, ends
 *     planning — docs/archive/probe-teach-split.md §4)
 *   - statuses (current / visited / upcoming) are DERIVED from the quiz
 *     nodeId tags the teacher fires (contracts.ts derivePlanStatuses) — the
 *     teacher never declares them, and there is no "done" bookkeeping
 *   - re-call it any time the map is wrong: the new block replaces the tree
 *     wholesale. Node slugs are permanent — the map tracks nothing between
 *     rewrites
 *   - checks name the node they assess (quiz nodeId, validated against the
 *     live tree at the call boundary) — that tag is the only thing statuses
 *     derive from
 *
 * The former mutation tools (add/update/remove node/edge, set_current,
 * mark_done) are gone by design: restructuring is a rewrite, tracking is
 * derived. SERVER-SIDE with execute: parse → validate → persist. The
 * result is CONTEXT-SLIM (owner, context diet 2026-10-09): the model
 * WROTE the mermaid one message ago, so content never echoes the tree —
 * it carries the validated nodeIds + the binding-nodeId reminder (the
 * exact moment the ids become load-bearing); `details` keeps the full
 * tree for the record and the plan popup (latestTree reads it — the
 * agent-invisible channel, serializer-verified).
 */
const planInitInput = Type.Object({
	mermaid: Type.String({
		minLength: 1,
		description:
			"A mermaid graph block (any direction), e.g.:\ngraph TD\n  primitives[Number primitives] --> operators[Arithmetic operators] --> expressions[Evaluating expressions]\n" +
			"The only strict rule: ids are permanent lowercase slugs (a-z, 0-9, hyphens/underscores) — checks reference them via nodeId. " +
			"Titles are free single-line text; `-->` means 'from = prerequisite' (chains fine). " +
			"When the session covers several parts, put each part in `subgraph Part Title` … `end` (not nested). No styles or classes.",
	}),
});

const OPENING_DESCRIPTION =
	"Draw or REDRAW the session's roadmap: the map of everything this session will cover, which the learner sees beside your message and must agree to before anything starts. " +
	"Build it from his course pages (search first), not from memory. " +
	"A mermaid graph block (any direction): one node per line (`slug[Short Title]`; slugs are permanent lowercase ids: a-z, 0-9, hyphens/underscores), " +
	"`-->` edges meaning 'from must be understood before to' (chains fine). Put nodes in the order you will teach them, and each part of a larger scope in its own `subgraph Part Title` … `end`. " +
	"Redrawing it needs his agreement again.";

/** `opening` is the roadmap drawn before the lesson (the primer's); `onSaved`
 *  tells the caller a new map was stored in this turn. */
export function planTools(ctx: PlanToolContext, options: { opening?: boolean; onSaved?: () => void } = {}): Record<string, AgentTool<any>> {
	return {
		plan_init: {
			name: "plan_init",
			label: "plan_init",
			description: options.opening ? OPENING_DESCRIPTION :
				"Write or REWRITE this session's plan map — the dependency graph the learner follows live in the plan window. " +
				"Call once right after the probe concludes, to present the map; re-call whenever the map is wrong (the new block replaces the old tree). " +
				"A mermaid graph block (any direction): one node per line (`slug[Short Title]` — slugs are permanent lowercase ids: a-z, 0-9, hyphens/underscores), " +
				"`-->` edges meaning 'from must be understood before to' (chains fine). Cover everything the session is meant to cover, not just the first part, and put each part in `subgraph Part Title` … `end`: the rounds go across the whole map. " +
				"Every check you fire names the node it assesses via `nodeId`; where the lesson stands derives from those tags.",
			parameters: planInitInput,
			execute: serverExecute("plan_init", planInitInput, async ({ mermaid }) => {
				const { chatId, chatStore } = ctx;
				const record = chatStore.getChat(chatId);
				if (!record) return { ok: false, error: `Chat not found: ${chatId}` };

				const parsed = parseMermaidPlan(mermaid);
				if (!parsed.ok || !parsed.plan) {
					// The parser collects every problem; the teacher fixes and retries.
					// No tree echo — the model needs the problems, not a restatement of
					// the map it is rewriting (owner, context diet 2026-10-09).
					return { ok: false, error: parsed.problems.join("\n") };
				}
				try {
					// createTree validates the structure (duplicate ids, missing
					// edge endpoints, self-loops, cycles → PlanTreeError).
					const next = createTree(parsed.plan.nodes, parsed.plan.edges);
					chatStore.saveTree(chatId, next);
					options.onSaved?.();
					// Context diet: content = the validated nodeIds + the reminder (the
				// ids just became binding for every quiz/explain call); details =
					// the full tree for the record/UI — the plan popup's latestTree
					// seam, agent-invisible (the serializer sends content only).
					return {
						text: JSON.stringify({
							ok: true,
							nodeIds: next.nodes.map((n) => n.id),
							reminder: PLAN_NODE_IDS_REMINDER,
						}),
						details: { ok: true, tree: next },
					};
				} catch (err) {
					if (err instanceof PlanTreeError) return { ok: false, error: err.message };
					throw err;
				}
			}),
		},
		...planShowTool(ctx),
	};
}

const planShowInput = Type.Object({});

/** plan_show: put the map with its current counts into the chat. The block
 *  itself is attached when the turn is saved (core/plan-blocks.ts). */
export function planShowTool(ctx: PlanToolContext): Record<string, AgentTool<any>> {
	return {
		plan_show: {
			name: "plan_show",
			label: "plan_show",
			description:
				"Show the learner his map again with how far he is: which nodes are covered, which are proven, which need another look. " +
				"Call it when he says he is stopping for now, or asks how far he is. Returns the same counts and the node to continue with. Takes no input.",
			parameters: planShowInput,
			execute: serverExecute("plan_show", planShowInput, async () => {
				const record = ctx.chatStore.getChat(ctx.chatId);
				if (!record?.tree?.nodes.length) return { ok: false, error: "There is no map in this session yet." };
				const { covered, proven, total, marks, next } = roadmapProgressLh(record.tree, record.messages);
				return { text: JSON.stringify({ ok: true, covered: `${covered}/${total}`, proven: `${proven}/${total}`, nodes: marks, next }), details: { ok: true } };
			}),
		},
	};
}