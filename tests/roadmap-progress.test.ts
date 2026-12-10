/** The map's two counts (covered, proven) and the moments the map returns to the chat. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PlanBlockData, PlanTree } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import { progressPercent, roadmapProgress, roadmapProgressLh } from "../src/core/roadmap-progress.ts";
import { projectView } from "../src/core/view.ts";

const TREE: PlanTree = {
	nodes: [{ id: "a", title: "A" }, { id: "b", title: "B" }, { id: "c", title: "C" }],
	edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }],
	version: 1,
};
let seq = 0;
function did(name: string, args: unknown, details: unknown): LhMessage[] {
	const id = `c${++seq}`;
	return [
		{ id: `m${seq}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], api: "x", provider: "x", model: "x", usage: {}, stopReason: "toolUse", timestamp: seq } as never,
		{ id: `r${seq}`, role: "toolResult", toolCallId: id, toolName: name, content: [], details, isError: false, timestamp: seq } as never,
	];
}
const page = (nodeId: string) => did("materi_page", { nodeId, doc: "d", page: 1 }, { snapshotId: "s" });
const ask = (nodeId: string, correct: boolean, confidence: number | undefined, question = `q${seq}`, extra: Record<string, unknown> = {}, tool = "quiz") =>
	did(tool, { nodeId, question }, { kind: "quiz", questionText: question, dontKnow: false, answers: [], correct, confidence, answeredAt: "", ...extra });
const marks = (...m: LhMessage[][]) => roadmapProgressLh(TREE, m.flat()).marks;

describe("roadmap counts", () => {
	it("a page shown covers; it never proves", () => {
		const p = roadmapProgressLh(TREE, page("a"));
		assert.deepEqual([p.covered, p.proven, p.marks.a, p.next], [1, 0, "covered", "b"]);
		assert.equal(marks(did("materi_page", { nodeId: "a" }, null)).a, "none", "a refused page covers nothing");
	});
	it("two different confident correct answers in a row prove; the next wrong one takes it back", () => {
		assert.equal(marks(ask("a", true, 90)).a, "covered");
		assert.equal(marks(ask("a", true, 90, "x"), ask("a", true, 90, "x")).a, "covered", "the same question twice is one proof");
		assert.equal(marks(ask("a", true, 90), ask("a", true, 70)).a, "proven");
		assert.equal(marks(ask("a", true, 90), ask("a", true, 70), ask("a", false, 90)).a, "review");
		assert.equal(marks(ask("a", true, 90), ask("a", true, 50), ask("a", true, 90)).a, "covered", "an unsure answer breaks the row");
	});
	it("predictions and free recall carry no verdict; dismissed answers count for nothing", () => {
		assert.equal(marks(ask("a", false, 90, "x", { questionType: "predict" })).a, "covered");
		assert.equal(marks(did("recall", { nodeId: "a", question: "x" }, { kind: "explain", text: "t" })).a, "none");
		assert.equal(marks(ask("a", true, 90, "x", { dismissed: true })).a, "none");
	});
	it("a probe proves without a page, and a miss asks for another look", () => {
		const p = roadmapProgressLh(TREE, [...ask("a", true, 90, "x", {}, "probe"), ...ask("a", true, 100, "y", {}, "probe"), ...ask("b", false, 90, "z", {}, "probe")]);
		assert.deepEqual([p.covered, p.proven, p.marks.b, p.next], [1, 1, "review", "b"]);
	});
	it("a redraw keeps what still exists and drops the rest", () => {
		assert.equal(roadmapProgressLh({ ...TREE, nodes: TREE.nodes.slice(0, 1), edges: [] }, [...page("a"), ...page("c")]).covered, 1);
	});
	it("client and record agree; 100% only when complete", () => {
		const record = [...page("a"), ...ask("b", true, 90), ...ask("b", true, 90, "other")];
		assert.deepEqual(roadmapProgress(TREE, projectView(record) as never), roadmapProgressLh(TREE, record));
		assert.deepEqual([progressPercent(8, 12), progressPercent(299, 300), progressPercent(3, 3), progressPercent(0, 0)], [67, 99, 100, 0]);
	});
});

describe("the map returns to the chat", () => {
	const blockOf = (m: LhMessage[]) => (m[0] as { details: { block: PlanBlockData } } | undefined)?.details.block;
	const done = (name: string) => did(name, {}, { ok: true });

	it("after priming, after the probe, and when he stops, with the counts of that moment", () => {
		for (const name of ["prime_done", "probe_done", "plan_show"]) {
			const turn = [...page("a"), ...done(name)];
			const blocks = planBlocksFor([], turn, TREE, turn);
			assert.equal(blocks.length, 1, name);
			assert.deepEqual({ ...blockOf(blocks)?.progress, round: undefined }, { total: 3, covered: 1, proven: 0, round: undefined });
			assert.equal(blockOf(blocks)?.progress?.round?.round, 1);
			assert.equal(blockOf(blocks)?.nodes[0]?.mark, "covered");
			const parts = projectView([...turn, ...blocks]).at(-1)!.parts.map((p) => p.type);
			assert.equal(parts.at(-1), "data-plan-block", `${name}: the map is visible`);
			assert.deepEqual(planBlocksFor([...turn, ...blocks], turn, TREE, turn), [], "once per call");
		}
		assert.deepEqual(planBlocksFor([], did("prime_done", {}, { ok: false }), TREE, []), [], "a refusal shows nothing");
	});
	it("once when a round has passed every node, not again after that", () => {
		const before = [...done("probe_done"), ...page("c"), ...ask("a", true, 90), ...ask("b", true, 90)];
		assert.deepEqual(planBlocksFor(before, page("c"), TREE, before), [], "opened is not passed");
		const turn = ask("c", true, 90);
		const blocks = planBlocksFor(before, turn, TREE, [...before, ...turn]);
		assert.deepEqual([blockOf(blocks)?.progress?.covered, blockOf(blocks)?.progress?.round?.passed], [3, 3]);
		const record = [...before, ...turn, ...blocks];
		assert.deepEqual(planBlocksFor(record, ask("a", true, 90), TREE, record), []);
	});
	it("the authored map stays plain", () => {
		const turn = did("plan_init", {}, { ok: true, tree: TREE });
		const block = blockOf(planBlocksFor([], turn, TREE, turn));
		assert.equal(block?.progress, undefined);
		assert.ok(block?.nodes.every((n) => !("mark" in n)));
	});
});
