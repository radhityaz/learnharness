/** Breadth-first rounds: what passes, what is refused, when a round ends. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PlanBlockData, PlanTree } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import { roadmapProgressLh } from "../src/core/roadmap-progress.ts";
import { learnerSpokeLast, roundQuestionProblem, roundState, roundStateLh, roundSummary } from "../src/core/rounds.ts";
import { projectView } from "../src/core/view.ts";
import { parseMermaidPlan } from "../src/agent/tools/mermaid-plan.ts";
import { roundSession, roundTools } from "../src/agent/tools/rounds.ts";
import { teachExplainToolFor, teachQuizToolFor } from "../src/agent/tools.ts";

// CPM: a → b → c, d alone. PERT: e → f.
const parsed = parseMermaidPlan("graph TD\n subgraph CPM\n  a[A] --> b[B] --> c[C]\n  d[D]\n end\n subgraph p[\"PERT\"]\n  e[E] --> f[F]\n end\n");
const TREE: PlanTree = { ...parsed.plan!, version: 1 };

let seq = 0;
function did(name: string, args: unknown, details: unknown): LhMessage[] {
	const id = `c${++seq}`;
	return [
		{ id: `m${seq}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], api: "x", provider: "x", model: "x", usage: {}, stopReason: "toolUse", timestamp: seq } as never,
		{ id: `r${seq}`, role: "toolResult", toolCallId: id, toolName: name, content: [], details, isError: false, timestamp: seq } as never,
	];
}
const says = (text: string): LhMessage[] => [{ id: `u${++seq}`, role: "user", content: text, timestamp: seq } as never];
const quiz = (nodeId: string, correct: boolean, extra: Record<string, unknown> = {}, tool = "quiz") =>
	did(tool, { nodeId, question: `q${seq}`, level: "understand", ...extra }, { kind: "quiz", questionText: `q${seq}`, dontKnow: false, answers: [], correct, confidence: 90, answeredAt: "", ...(extra.type === "predict" ? { questionType: "predict" } : {}) });
const written = (nodeId: string, level: string, alsoCovers: string[] = []) =>
	did("explain", { nodeId, level, alsoCovers, question: "q" }, { kind: "explain", questionText: "q", text: "t", answeredAt: "" });
const grade = (passed: string[], missed: string[]) => did("grade_answer", { passed, missed }, { ok: true, passed, missed });
const next = (round: number) => did("round_next", {}, { ok: true, round });
const all = quiz("a", true, { alsoCovers: ["b", "c", "d", "e", "f"] });
const at = (...m: LhMessage[][]) => roundStateLh(TREE, m.flat());
const refused = (m: LhMessage[], nodeId: string, level = "understand", alsoCovers: string[] = []) => roundQuestionProblem(TREE, roundStateLh(TREE, m), { nodeId, level, alsoCovers });

describe("rounds from the transcript", () => {
	it("subgraphs become the parts of the map", () => {
		assert.deepEqual(parsed.problems, []);
		assert.deepEqual(at().parts, [{ title: "CPM", passed: 0, total: 4 }, { title: "PERT", passed: 0, total: 2 }]);
	});
	it("starts in round 1; one right answer passes a node and what it also covers; next goes breadth first", () => {
		assert.deepEqual([at().round, at().name, at().next], [1, "Paham", "a"]);
		const s = at(quiz("a", true, { alsoCovers: ["b"] }), quiz("c", false));
		assert.deepEqual([s.passed, s.missed, s.next], [["a", "b"], ["c"], "d"]);
		assert.equal(at(quiz("a", true, { alsoCovers: '["b"]' })).passed.length, 2, "a list persisted as a string still counts");
	});
	it("a wrong answer counts only against its own node", () => {
		const s = at(quiz("b", false, { alsoCovers: ["a"] }));
		assert.deepEqual([s.missed, s.open.includes("a")], [["b"], true]);
	});
	it("predictions count for nothing; probe answers count for round 1; questions without a level are round 1", () => {
		assert.equal(at(quiz("a", true, { type: "predict" })).passed.length, 0);
		assert.equal(at(quiz("a", true, { level: undefined }, "probe")).passed.length, 1);
		assert.equal(at(quiz("a", true, { level: undefined })).passed.length, 1);
	});
	it("a new round starts empty; repairs at a lower level don't pass the new one", () => {
		const s = at(all, next(2), quiz("a", true, { level: "apply" }), quiz("b", true));
		assert.deepEqual([s.round, s.name, s.passed, s.optional], [2, "Terapkan", ["a"], false]);
		assert.equal(at(next(2), next(3), next(4)).optional, true);
		assert.deepEqual([at(next(2), next(3), next(4), next(5), next(6), next(7)).name, at(next(7)).round], ["Di atas ujian", 7]);
	});
	it("a written answer waits for its grade; the grade never proves", () => {
		const m = [...next(2), ...next(3), ...written("a", "exam", ["b"])];
		assert.deepEqual(roundStateLh(TREE, m).ungraded, ["a", "b"]);
		assert.match(refused(m, "c", "exam")!, /grade_answer first \(nodes: a, b\)/);
		const done = [...m, ...grade(["a"], ["b"])];
		assert.deepEqual([roundStateLh(TREE, done).passed, roundStateLh(TREE, done).missed], [["a"], ["b"]]);
		const marks = roadmapProgressLh(TREE, [...done, ...written("a", "exam"), ...grade(["a"], [])]).marks;
		assert.deepEqual([marks.a, marks.b], ["covered", "review"]);
	});
	it("client and record agree", () => {
		const record = [...quiz("a", true, { alsoCovers: ["b"] }), ...quiz("c", false), ...written("d", "understand"), ...grade(["d"], [])];
		assert.deepEqual(roundState(TREE, projectView(record) as never), roundStateLh(TREE, record));
	});
});

describe("questions that don't fit the round", () => {
	it("no higher level; a lower one only to repair a miss", () => {
		assert.match(refused([], "a", "apply")!, /Round 1 asks at level "understand"/);
		assert.equal(refused([], "a"), null);
		assert.match(refused([...all, ...next(2)], "a")!, /lower level is only for repairing/);
		assert.equal(refused([...all, ...next(2), ...quiz("a", false, { level: "apply" })], "a"), null);
	});
	it("no second question on a passed node while others wait; free once all have passed", () => {
		assert.match(refused(quiz("a", true), "a")!, /already passed "a".*Go on with "b"/);
		assert.equal(refused(quiz("a", true), "b", "understand", ["a"]), null);
		assert.equal(refused(all, "a"), null);
	});
	it("a miss waits for the end of the round, unless the next topics rest on it", () => {
		assert.match(refused(quiz("d", false), "d")!, /end of this round/);
		assert.equal(refused(quiz("a", false), "a"), null, "b and c rest on a");
		assert.match(refused([...quiz("a", false), ...quiz("a", false), ...quiz("a", false)], "a")!, /3 tries/);
		assert.equal(refused([...quiz("a", true, { alsoCovers: ["b", "c", "e", "f"] }), ...quiz("d", false)], "d"), null, "everyone had a turn");
	});
	it("alsoCovers: real ids, and one part at a time in rounds 1 and 2", () => {
		assert.match(refused([], "a", "understand", ["zz"])!, /not on the map: zz/);
		assert.match(refused([], "a", "understand", ["e"])!, /outside "CPM": e/);
		assert.equal(refused([...next(2), ...next(3)], "a", "exam", ["e"]), null);
	});
});

describe("the tools", () => {
	const ctxOf = (messages: LhMessage[]) => ({ chatId: "x", chatStore: { getChat: () => ({ tree: TREE, messages }) } }) as never;
	const run = async (tool: { execute: (...a: never[]) => Promise<unknown> }, args: unknown) =>
		(await tool.execute("t" as never, args as never, undefined as never, undefined as never)) as { details?: { ok?: boolean; error?: string; round?: number; optional?: boolean }; isError?: boolean; content: { text: string }[] };
	const tools = (messages: LhMessage[]) => roundTools(ctxOf(messages), roundSession(ctxOf(messages)));

	it("round_next: finished round, his go-ahead, once per turn", async () => {
		const call = (m: LhMessage[], args = {}) => run(tools(m).round_next as never, args);
		assert.match((await call([...quiz("a", true), ...says("lanjut")])).content[0]!.text, /not finished/);
		assert.match((await call(all)).content[0]!.text, /has not said/);
		assert.equal((await call([...quiz("a", true), ...says("langsung ronde berikutnya")], { skipRemaining: true })).details?.round, 2);
		const t = tools([...all, ...says("lanjut")]);
		assert.equal((await run(t.round_next as never, {})).details?.round, 2);
		assert.match((await run(t.round_next as never, {})).content[0]!.text, /already started/);
		assert.equal((await run(tools([...next(2), ...next(3), ...says("lanjut")]).round_next as never, { skipRemaining: true })).details?.optional, true);
	});
	it("grade_answer: every node of the question exactly once; then questions are open again in the same turn", async () => {
		const m = [...next(2), ...next(3), ...written("a", "exam", ["b"])];
		const session = roundSession(ctxOf(m));
		const { grade_answer } = roundTools(ctxOf(m), session);
		assert.match((await run(grade_answer as never, { passed: ["a"], missed: [] })).content[0]!.text, /exactly one list: a, b/);
		assert.match((await run(grade_answer as never, { passed: ["a", "b"], missed: ["b"] })).content[0]!.text, /exactly one list/);
		assert.equal((await run(grade_answer as never, { passed: ["a"], missed: ["b"] })).details?.ok, true);
		assert.deepEqual([session.read()!.state.ungraded, session.read()!.state.passed], [null, ["a"]]);
		assert.match((await run(grade_answer as never, { passed: ["a"], missed: ["b"] })).content[0]!.text, /No written answer/);
	});
	it("the question tools enforce it; a prediction passes", async () => {
		const body = { question: "Q?", options: [{ label: "one" }, { label: "two" }], explanation: "e", correctAnswer: "one" };
		const ask = (args: object) => run(teachQuizToolFor(ctxOf(quiz("a", true))) as never, { type: "check", nodeId: "a", level: "understand", ...body, ...args });
		assert.match((await ask({})).content[0]!.text, /already passed "a"/);
		assert.equal((await ask({ nodeId: "b" })).isError ?? false, false);
		assert.equal((await ask({ type: "predict" })).isError ?? false, false);
		const early = await run(teachExplainToolFor(ctxOf([]), undefined, true) as never, { type: "check", nodeId: "a", level: "understand", question: "Q?", correctAnswer: "A" });
		assert.match(early.content[0]!.text, /start in round 3/);
	});
	it("his own words, not an answer, move the round", () => {
		assert.equal(learnerSpokeLast([...all]), false);
		assert.equal(learnerSpokeLast([...all, ...says("lanjut"), ...did("round_status", {}, { ok: true })]), true);
	});
});

describe("the map at the end of a round", () => {
	it("comes back once per round, with the round's count", () => {
		const turn = [...did("probe_done", {}, { ok: true, probe: true }), ...all];
		const atProbe = planBlocksFor([], turn, TREE, turn);
		assert.equal(atProbe.length, 1);
		const blocks = planBlocksFor([], all, TREE, turn);
		const data = (blocks[0] as { details: { block: PlanBlockData } } | undefined)?.details.block;
		assert.deepEqual(data?.progress?.round, roundSummary(roundStateLh(TREE, turn)));
		const record = [...turn, ...blocks];
		const more = quiz("a", true);
		assert.deepEqual(planBlocksFor(record, more, TREE, [...record, ...more]), []);
		const second = [...record, ...next(2)];
		const answer = quiz("a", true, { level: "apply", alsoCovers: ["b", "c", "d", "e", "f"] });
		assert.equal(planBlocksFor(second, answer, TREE, [...second, ...answer]).length, 1);
	});
});
