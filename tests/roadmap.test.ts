/**
 * The roadmap opening: a Teach session draws its roadmap first, the learner
 * agrees to it, and only then do pages and questions open. Covers the record
 * gate (core/roadmap.ts), the opener's and the prober's tools, and the flow
 * through the real chat handler with a scripted model and no course index.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createPrimerAgent, createTeacherAgent, composeInstructions } from "../src/agent/teacher-agent.ts";
import { createPrimerTools, createProberTools } from "../src/agent/tools.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { HANDOFF_TEXT, ROADMAP_HANDOFF_TEXT, buildProbeHandoffSteer, derivePlanStatusesLh } from "../src/core/contracts.ts";
import type { MateriSearchPort } from "../src/core/materi.ts";
import { newAnswerResult, newUserMessage, primingOpen, type LhMessage } from "../src/core/native-messages.ts";
import { phaseAt3Lh } from "../src/core/phases.ts";
import { parseQuestionInput } from "../src/core/tool-parts.ts";
import { isRoadmapGoAhead, openedNodes, roadmapState } from "../src/core/roadmap.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { PATHS } from "../config.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";
fs.mkdirSync(PATHS.data, { recursive: true });
const created: string[] = [];
after(() => {
	for (const id of created) fs.rmSync(path.join(PATHS.chats, `${id}.json`), { force: true });
});
function newChat(opening?: "roadmap"): string {
	const chat = chatStore.createChat("Roadmap", undefined, opening);
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	created.push(chat.id);
	return chat.id;
}

let seq = 0;
function call(name: string, args: unknown = {}): LhMessage & { role: "assistant" } {
	seq++;
	return {
		id: `a${seq}`, role: "assistant", content: [{ type: "toolCall", id: `call_${seq}`, name, arguments: args }],
		api: "openai-completions", provider: "openrouter", model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "toolUse", timestamp: 1,
	} as never;
}
function result(m: LhMessage, details: unknown): LhMessage {
	const block = (m as { content: Array<{ id: string; name: string }> }).content[0]!;
	return { id: `r_${block.id}`, role: "toolResult", toolCallId: block.id, toolName: block.name, content: [{ type: "text", text: "" }], details, isError: false, timestamp: 1 } as never;
}
const MAP = "graph TD\n  network[Network] --> slack[Slack]";
const OPTIONS = [{ label: "Setuju", value: "agree" }, { label: "Ubah dulu", value: "change" }];
const drew = () => { const c = call("plan_init", { mermaid: MAP }); return [c, result(c, { ok: true })]; };
function card(pick: number | string, args: Record<string, unknown> = {}): LhMessage[] {
	const c = call("ask_user_question", { question: "Setuju?", options: OPTIONS, roadmapApproval: true, ...args });
	const id = (c.content[0] as { id: string }).id;
	const answer = typeof pick === "string"
		? { kind: "ask", questionText: "", dontKnow: false, answers: [], other: pick }
		: { kind: "ask", questionText: "", dontKnow: false, answers: [{ ...OPTIONS[pick]!, index: pick + 1 }] };
	return [c, newAnswerResult(id, "ask_user_question", answer)];
}
function page(nodeId: string, shown = true): LhMessage[] {
	const c = call("materi_page", { nodeId, doc: "d", page: 1 });
	return [c, result(c, shown ? { snapshotId: "s" } : null)];
}
const port: MateriSearchPort = {
	courses: () => [{ matkul: "mr4062", rows: 1 }],
	semantic: async () => [],
	exact: async () => ({ hits: [], match: "all" }),
	page: async () => ({ png: new Uint8Array([1, 2, 3]), width: 1, height: 1, highlighted: [1], blocks: [] }),
};
const said = (r: { content: unknown[] } | undefined) => ((r?.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? "").join("");

describe("roadmapState: only the learner's own input agrees", () => {
	it("none → pending → approved by the first option", () => {
		assert.equal(roadmapState([]), "none");
		assert.equal(roadmapState(drew()), "pending");
		assert.equal(roadmapState([...drew(), ...card(0)]), "approved");
	});
	it("the change option, a dismissal, or an unmarked card agrees to nothing", () => {
		assert.equal(roadmapState([...drew(), ...card(1)]), "pending");
		assert.equal(roadmapState([...drew(), ...card(0, { roadmapApproval: undefined })]), "pending");
		const c = card(0);
		(c[1] as { details: unknown }).details = { dismissed: true, answers: [] };
		assert.equal(roadmapState([...drew(), ...c]), "pending");
	});
	it("typed replies count only as a plain go-ahead", () => {
		assert.equal(roadmapState([...drew(), newUserMessage("oke setuju")]), "approved");
		assert.equal(roadmapState([...drew(), ...card("setuju")]), "approved");
		assert.equal(roadmapState([...drew(), ...card("hapus slack")]), "pending");
		for (const no of ["ok tapi hapus slack", "slack itu apa?", "ya ganti urutannya", "kenapa network dulu", ""]) assert.equal(isRoadmapGoAhead(no), false, no);
	});
	it("a go-ahead before any map agrees to nothing, and a redraw needs agreement again", () => {
		assert.equal(roadmapState([newUserMessage("ok"), ...drew()]), "pending");
		assert.equal(roadmapState([...drew(), ...card(0), ...drew()]), "pending");
	});
	it("reads options persisted as a JSON string", () => {
		assert.equal(roadmapState([...drew(), ...card(0, { options: JSON.stringify(OPTIONS) })]), "approved");
	});
	it("openedNodes counts shown pages only", () => {
		assert.deepEqual(openedNodes([...page("network"), ...page("slack", false), ...page("network")]), ["network"]);
	});
});

describe("the opener's tools hold the rules", () => {
	const tools = (chatId: string) => createPrimerTools({ chatId, chatStore, deliver: () => {}, materi: () => port });
	const show = { nodeId: "network", doc: "d.md", page: 1, highlight: [1] };

	it("no page and no ending before agreement", async () => {
		const id = newChat("roadmap");
		const t = tools(id);
		assert.match(said(await t.materi_page!.execute("a", show)), /refused: the learner has not agreed/);
		assert.equal(((await t.prime_done!.execute("b", { pages: [], summary: "x" })).details as { ok: boolean }).ok, false);
	});
	it("agreement opens one page per turn, on the map only", async () => {
		const id = newChat("roadmap");
		await tools(id).plan_init!.execute("p", { mermaid: MAP });
		chatStore.saveMessages(id, [...drew(), ...card(0)]);
		const t = tools(id);
		assert.match(said(await t.materi_page!.execute("a", { ...show, nodeId: "pert" })), /not on the roadmap/);
		assert.match(said(await t.materi_page!.execute("b", show)), /^Shown to the learner/);
		assert.match(said(await t.materi_page!.execute("c", { ...show, nodeId: "slack" })), /one page per turn/);
		assert.match(said(await tools(id).materi_page!.execute("d", { ...show, nodeId: "slack" })), /^Shown to the learner/, "the next turn opens again");
	});
	it("a redraw in the same turn closes the pages again", async () => {
		const id = newChat("roadmap");
		chatStore.saveMessages(id, [...drew(), ...card(0)]);
		const t = tools(id);
		await t.plan_init!.execute("p", { mermaid: MAP });
		assert.match(said(await t.materi_page!.execute("a", show)), /has not agreed/);
	});
	it("the approval card needs a map and two options", async () => {
		const id = newChat("roadmap");
		const ask = { question: "Setuju?", options: OPTIONS, roadmapApproval: true };
		const t = tools(id);
		assert.match(said(await t.ask_user_question!.execute("a", ask)), /no roadmap to agree to/);
		await t.plan_init!.execute("p", { mermaid: MAP });
		assert.match(said(await t.ask_user_question!.execute("b", { ...ask, options: [...OPTIONS, { label: "x", value: "x" }] })), /exactly two/);
		assert.doesNotMatch(said(await t.ask_user_question!.execute("c", ask)), /no roadmap|exactly two/);
		assert.ok(parseQuestionInput("ask_user_question", ask), "the card still renders");
	});
	it("works without an index, and never shows pages with Priming off", () => {
		const bare = createPrimerTools({ chatId: "x", chatStore, deliver: () => {}, materi: () => null });
		assert.ok("plan_init" in bare && "prime_done" in bare && !("materi_page" in bare));
		const off = createPrimerTools({ chatId: "x", chatStore, deliver: () => {}, materi: () => port, showPages: false });
		assert.ok("materi_search" in off && !("materi_page" in off));
	});
});

describe("probing follows the agreed roadmap", () => {
	const q = { question: "q", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], explanation: "e", correctAnswer: "a" };
	const done = () => { const c = call("prime_done", { pages: [], summary: "s" }); return [c, result(c, { ok: true })]; };
	const prober = (chatId: string) =>
		createProberTools({ chatId, chatStore, deliver: () => {}, jobStore: {} as never, spawn: () => {} });

	it("refuses nodes off the map and nodes not opened yet", async () => {
		const id = newChat("roadmap");
		await createPrimerTools({ chatId: id, chatStore, deliver: () => {}, materi: () => port }).plan_init!.execute("p", { mermaid: MAP });
		chatStore.saveMessages(id, [...drew(), ...card(0), ...page("network"), ...done()]);
		const probe = prober(id).probe!;
		assert.match(said(await probe.execute("a", { ...q, nodeId: "pert" })), /not on the roadmap/);
		assert.match(said(await probe.execute("b", { ...q, nodeId: "slack" })), /Not opened with the learner yet: slack/);
		assert.doesNotMatch(said(await probe.execute("c", { ...q, nodeId: "network" })), /roadmap|opened/i);
		assert.ok(parseQuestionInput("probe", { ...q, nodeId: "network" }));
	});
	it("with no pages shown the whole map is open", async () => {
		const id = newChat("roadmap");
		await createPrimerTools({ chatId: id, chatStore, deliver: () => {}, materi: () => port }).plan_init!.execute("p", { mermaid: MAP });
		chatStore.saveMessages(id, [...drew(), ...card(0), ...done()]);
		assert.doesNotMatch(said(await prober(id).probe!.execute("a", { ...q, nodeId: "slack" })), /roadmap|opened/i);
	});
	it("a session without a roadmap keeps the plain probe", () => {
		const properties = (t: { parameters: unknown }) => Object.keys((t.parameters as { properties: object }).properties);
		assert.ok(!properties(prober(newChat()).probe!).includes("nodeId"));
	});
	it("pages and probes move the position on the map; the teacher keeps the map", () => {
		const tree = { nodes: [{ id: "network", title: "N" }, { id: "slack", title: "S" }], edges: [], version: 1 };
		const at = derivePlanStatusesLh(tree, [...page("network"), call("probe", { ...q, nodeId: "slack" })]);
		assert.equal(at.current, "slack");
		assert.deepEqual([...at.visited], ["network"]);
		assert.equal(buildProbeHandoffSteer("c", true).content, ROADMAP_HANDOFF_TEXT);
		assert.equal(buildProbeHandoffSteer("c").content, HANDOFF_TEXT);
	});
});

describe("the opening through the chat handler", () => {
	it("the record stays with the primer even when it opens with a question", () => {
		const asked = [call("ask_user_question", { question: "Which chapter?" })];
		assert.equal(primingOpen(asked, true, true), true);
		assert.equal(primingOpen(asked, true), false, "older records read as before");
		assert.equal(primingOpen([...drew(), call("probe", {})], true, true), false);
		assert.equal(chatStore.createChat("p", "practice", "roadmap").opening, undefined);
	});
	it("with no course index, a roadmap session still opens with the map", async () => {
		const saved = process.env.LH_MATERI_INDEX_DIR;
		process.env.LH_MATERI_INDEX_DIR = path.join(PATHS.data, "no-such-index");
		try {
			const id = newChat("roadmap");
			const builds: string[] = [];
			const faux = createFauxCore({});
			faux.setResponses([
				() => fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: MAP }, { id: "c-map" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage([fauxText("Ini petanya."), fauxToolCall("ask_user_question", { question: "Setuju?", options: OPTIONS, roadmapApproval: true }, { id: "c-ask" })], { stopReason: "toolUse" }),
			] as FauxResponseStep[]);
			const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
			const res = await handleChatRequest(
				new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: id, input: { type: "text", text: "ajarin slack" } }) }),
				(opts) => {
					builds.push(opts.priming ? "primer" : "other");
					return opts.priming
						? createPrimerAgent({ chatId: id, chatStore, deliver: () => {}, materi: () => null }, { engine, messages: opts.messages })
						: createTeacherAgent(undefined, { engine, messages: opts.messages });
				},
			);
			assert.equal(res.status, 200);
			const handle = runningTurn(id);
			if (handle) await new Response(handle.subscribe()).text();
			const record = chatStore.getChat(id)!;
			assert.deepEqual(builds, ["primer"]);
			assert.equal(record.tree?.nodes.length, 2);
			assert.equal(roadmapState(record.messages), "pending");
			assert.equal(phaseAt3Lh(record.messages), "prime");
			assert.ok(record.messages.some((m) => (m as { customType?: string }).customType === "plan-block"), "the map is presented in the chat");
		} finally {
			if (saved === undefined) delete process.env.LH_MATERI_INDEX_DIR;
			else process.env.LH_MATERI_INDEX_DIR = saved;
		}
	});
	it("the prompts carry the new order", () => {
		const primer = composeInstructions("primer");
		assert.ok(primer.indexOf("# The roadmap — first, always") < primer.indexOf("# Priming — build each idea"));
		assert.match(composeInstructions("prober"), /## When he agreed to a roadmap/);
		assert.match(composeInstructions("teacher"), /New ground starts on his own page/);
	});
});
