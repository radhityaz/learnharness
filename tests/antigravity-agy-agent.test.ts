/**
 * The Antigravity turn engine (src/agent/antigravity/agy-agent.ts) against a
 * scripted agy session: watermark delivery and the phase brief, streamed
 * text into pi events, LearnHarness tools run through pi's runToolCall
 * (validation included), the question stop, steer, abort and failures.
 * Also the delta renderer and the prompt split.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { AgentEvent, AgentTool } from "@earendil-works/pi-agent-core";
import { createFauxCore, type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { AgyAgent } from "../src/agent/antigravity/agy-agent.ts";
import type { AcpContentBlock, AcpPromptResult, AcpUpdate } from "../src/agent/antigravity/acp-client.ts";
import { AGY_DISMISSED_PROBLEM_TEXT, AGY_PROVIDER, deliveryStart, renderDelta } from "../src/agent/antigravity/delta.ts";
import type { AgyToolCallHandler, AgyToolHost, AgyToolOutcome } from "../src/agent/antigravity/mcp-server.ts";
import { AGY_FRAGMENT, AGY_QUESTION_POSED_TEXT, agyPromptParts, APP_PREFIX } from "../src/agent/antigravity/prompt.ts";
import type { AgySessionSpec, AgyTurnHooks } from "../src/agent/antigravity/sessions.ts";
import { composeInstructions, createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { questionResult } from "../src/agent/tool-execute.ts";
import { runPiTurn } from "../src/server/pi/ui-stream.ts";
import type { AntigravityState } from "../src/core/contracts.ts";
import { concludedByDismissalPair, newHandoffMessage, newMessageId, newProblemDismissedMarker, newUserMessage, type LhMessage } from "../src/core/native-messages.ts";

const quiz: AgentTool<any> = {
	name: "quiz",
	label: "quiz",
	description: "Ask a graded question.",
	parameters: Type.Object({ question: Type.String(), answer: Type.String() }),
	execute: async () => questionResult(),
};
const note: AgentTool<any> = {
	name: "note",
	label: "note",
	description: "Write a note.",
	parameters: Type.Object({ text: Type.String() }),
	execute: async (_id, input: { text: string }) => ({ content: [{ type: "text", text: `noted: ${input.text}` }], details: { text: input.text } }),
};

type Turn = {
	blocks: AcpContentBlock[];
	hooks: AgyTurnHooks;
	/** Resolves when the prompt is cancelled. */
	cancelled: Promise<void>;
	/** Calls a LearnHarness tool the way agy does over MCP. */
	call: (name: string, args: Record<string, unknown>) => Promise<AgyToolOutcome>;
	say: (text: string) => void;
	think: (text: string) => void;
};
type Script = (turn: Turn) => Promise<AcpPromptResult>;

function fakeHost(): AgyToolHost & { handler: AgyToolCallHandler | null; tools: readonly Tool[] } {
	const host = {
		url: "http://127.0.0.1:1/mcp",
		token: "t",
		handler: null as AgyToolCallHandler | null,
		tools: [] as readonly Tool[],
		get signature() { return host.tools.map((t) => t.name).join(","); },
		setTools(tools: readonly Tool[]) { host.tools = tools; },
		bind(handler: AgyToolCallHandler | null) { host.handler = handler; },
		toolNames: () => host.tools.map((t) => t.name),
		close: async () => {},
	};
	return host;
}

function harness(options: { messages: LhMessage[]; scripts: Script[]; state?: AntigravityState; kind?: "primer" | "prober" | "teacher"; failAcquire?: Error }) {
	const faux = createFauxCore({});
	const inner = createTeacherAgent(undefined, { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, tools: { quiz, note }, messages: options.messages as never });
	const host = fakeHost();
	const specs: AgySessionSpec[] = [];
	const sent: AcpContentBlock[][] = [];
	const saved: AntigravityState[] = [];
	let cancels = 0;
	let cancelCurrent: (() => void) | null = null;
	const sessions = {
		acquire: async (spec: AgySessionSpec) => {
			specs.push(spec);
			if (options.failAcquire) throw options.failAcquire;
			if (!spec.storedSessionId) spec.onSessionCreated("sess-1");
			return {
				chatId: spec.chatId,
				sessionId: spec.storedSessionId ?? "sess-1",
				resumed: spec.storedSessionId !== undefined,
				prompt: async (blocks: AcpContentBlock[], hooks: AgyTurnHooks) => {
					sent.push(blocks);
					const script = options.scripts.shift();
					assert.ok(script, "an unexpected prompt was sent");
					const cancelled = new Promise<void>((resolve) => { cancelCurrent = resolve; });
					const update = (sessionUpdate: string, text: string) => hooks.onUpdate({ sessionUpdate, content: { type: "text", text } } as AcpUpdate);
					return script({
						blocks,
						hooks,
						cancelled,
						call: (name, args) => {
							assert.ok(host.handler, "no turn is bound");
							return host.handler({ name, arguments: args as never }, new AbortController().signal);
						},
						say: (text) => update("agent_message_chunk", text),
						think: (text) => update("agent_thought_chunk", text),
					});
				},
				cancel: () => { cancels++; cancelCurrent?.(); },
			};
		},
	};
	const agent = new AgyAgent({
		inner,
		kind: options.kind ?? "teacher",
		chatId: "chat_1",
		sessions,
		host,
		prompt: { append: "APPEND", phase: "PHASE RULES" },
		config: { thought_level: "low" },
		model: "gemini-4-neon",
		state: options.state,
		saveState: (state) => saved.push(state),
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => { events.push(event); });
	return { agent, inner, host, specs, sent, saved, events, cancels: () => cancels };
}

const textOf = (blocks: AcpContentBlock[]) => blocks.map((b) => (b.type === "text" ? b.text : `[image ${b.mimeType}]`)).join("\n");
const stored = (messages: readonly unknown[]) => (messages as LhMessage[]).filter((m) => (m as { role: string }).role !== "system");

test("first turn: new session with the shared append, phase brief plus the learner's message, streamed reply", async () => {
	const hello = newUserMessage("What is precision?");
	const h = harness({
		messages: [hello],
		scripts: [async ({ say, think }) => { think("Plan: define it."); say("Precision is "); say("TP / (TP + FP)."); return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } }; }],
	});
	await h.agent.continue();
	assert.equal(h.specs[0]?.systemPromptAppend, "APPEND");
	assert.equal(h.specs[0]?.storedSessionId, undefined);
	const sent = textOf(h.sent[0]!);
	assert.match(sent, new RegExp(`^\\${APP_PREFIX} Current phase: Teach\\.`));
	assert.match(sent, /PHASE RULES/);
	assert.match(sent, /What is precision\?$/);
	const reply = stored(h.agent.state.messages).at(-1)!;
	assert.equal(reply.role, "assistant");
	if (reply.role !== "assistant") return;
	assert.equal(reply.provider, AGY_PROVIDER);
	assert.equal(reply.stopReason, "stop");
	assert.deepEqual(reply.content, [{ type: "thinking", thinking: "Plan: define it." }, { type: "text", text: "Precision is TP / (TP + FP)." }]);
	assert.equal(reply.usage.input, 10);
	assert.equal(h.events[0]?.type, "agent_start");
	assert.equal(h.events.at(-1)?.type, "agent_end");
	assert.ok(h.events.some((e) => e.type === "message_update"));
	assert.deepEqual(h.saved.at(-1), { sessionId: "sess-1", deliveredThrough: reply.id, phase: "teacher" });
});

test("later turns send only what follows the watermark; app items are marked, assistant messages skipped", async () => {
	const first = newUserMessage("old question");
	const old: LhMessage = { id: newMessageId(), role: "assistant", content: [{ type: "text", text: "old reply" }], api: "x", provider: AGY_PROVIDER, model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 };
	const handoff = newHandoffMessage("chat_1");
	const next = newUserMessage("next question");
	const h = harness({
		messages: [first, old, handoff, next],
		state: { sessionId: "sess-1", deliveredThrough: old.id, phase: "teacher" },
		scripts: [async ({ say }) => { say("ok"); return { stopReason: "end_turn" }; }],
	});
	await h.agent.continue();
	assert.equal(h.specs[0]?.storedSessionId, "sess-1");
	const sent = textOf(h.sent[0]!);
	assert.doesNotMatch(sent, /old question|old reply|Current phase/);
	assert.match(sent, new RegExp(`^\\${APP_PREFIX} `));
	assert.match(sent, /next question$/);
});

test("a phase change sends the new phase's brief once", async () => {
	const msg = newUserMessage("go on");
	const h = harness({
		messages: [msg],
		kind: "prober",
		state: { sessionId: "sess-1", deliveredThrough: null, phase: "primer" },
		scripts: [async () => ({ stopReason: "end_turn" })],
	});
	await h.agent.continue();
	assert.match(textOf(h.sent[0]!), /Current phase: Probe\./);
	assert.equal(h.saved.at(-1)?.phase, "prober");
});

test("tools run through runToolCall: invalid input goes back to agy as an error, valid calls return their result", async () => {
	const outcomes: AgyToolOutcome[] = [];
	const h = harness({
		messages: [newUserMessage("hi")],
		scripts: [async ({ call, say }) => {
			say("Let me note that.");
			outcomes.push(await call("note", {}));
			outcomes.push(await call("note", { text: "precision" }));
			say("Done.");
			return { stopReason: "end_turn" };
		}],
	});
	await h.agent.continue();
	assert.equal(outcomes[0]?.isError, true);
	assert.deepEqual(outcomes[1], { content: [{ type: "text", text: "noted: precision" }], isError: false });
	const messages = stored(h.agent.state.messages);
	const roles = messages.map((m) => m.role);
	assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant", "toolResult", "assistant"]);
	const firstCall = messages[1]!;
	assert.ok(firstCall.role === "assistant" && firstCall.stopReason === "toolUse");
	assert.ok(firstCall.role === "assistant" && firstCall.content[0]?.type === "text" && firstCall.content[1]?.type === "toolCall");
	assert.equal(h.events.filter((e) => e.type === "tool_execution_end").length, 2);
});

test("a posed question ends the turn: agy is told to stop and its prompt is cancelled", async () => {
	let afterQuestion: AgyToolOutcome | undefined;
	const h = harness({
		messages: [newUserMessage("quiz me")],
		scripts: [async ({ call, say, cancelled }) => {
			const posed = await call("quiz", { question: "What is recall?", answer: "TP / (TP + FN)" });
			assert.deepEqual(posed, { content: [{ type: "text", text: AGY_QUESTION_POSED_TEXT }], isError: false });
			say("ignored chatter");
			afterQuestion = await call("note", { text: "x" });
			await cancelled;
			return { stopReason: "cancelled" };
		}],
	});
	await h.agent.continue();
	assert.equal(h.cancels(), 1);
	assert.equal(afterQuestion?.isError, true);
	const messages = stored(h.agent.state.messages);
	assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "toolResult"]);
	// The watermark skips the question placeholder (it never persists).
	assert.equal(h.saved.at(-1)?.deliveredThrough, messages[1]!.id);
});

test("a steer during a prompt cuts it and sends again with the steer", async () => {
	const steer = newUserMessage("actually, explain recall");
	let h!: ReturnType<typeof harness>;
	h = harness({
		messages: [newUserMessage("explain precision")],
		scripts: [
			async ({ say, cancelled }) => { say("Precision is"); h.agent.steer(steer); await cancelled; return { stopReason: "cancelled" }; },
			async ({ say }) => { say("Recall is TP / (TP + FN)."); return { stopReason: "end_turn" }; },
		],
	});
	await h.agent.continue();
	assert.equal(h.sent.length, 2);
	assert.equal(textOf(h.sent[1]!), "actually, explain recall");
	const messages = stored(h.agent.state.messages);
	assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
	assert.ok(messages[1]!.role === "assistant" && messages[1]!.stopReason === "stop");
});

test("a question posed while a steer's cut is landing still ends the turn; the steer waits", async () => {
	const steer = newUserMessage("use a spam example");
	let h!: ReturnType<typeof harness>;
	h = harness({
		messages: [newUserMessage("teach me")],
		scripts: [async ({ call, cancelled }) => {
			h.agent.steer(steer);
			await call("quiz", { question: "What is recall?", answer: "TP / (TP + FN)" });
			await cancelled;
			return { stopReason: "cancelled" };
		}],
	});
	await h.agent.continue();
	assert.equal(h.sent.length, 1, "no second prompt buries the question");
	const messages = stored(h.agent.state.messages);
	assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "toolResult"]);
	assert.ok(!messages.some((m) => m.id === steer.id), "the steer rides the next run");
});

test("abort cancels agy and marks the partial reply aborted", async () => {
	let h!: ReturnType<typeof harness>;
	h = harness({
		messages: [newUserMessage("long answer please")],
		scripts: [async ({ say, cancelled }) => { say("Part one"); h.agent.abort(); await cancelled; return { stopReason: "cancelled" }; }],
	});
	await h.agent.continue();
	const last = stored(h.agent.state.messages).at(-1)!;
	assert.ok(last.role === "assistant" && last.stopReason === "aborted");
});

test("a failure to reach agy becomes an error reply", async () => {
	const h = harness({ messages: [newUserMessage("hi")], scripts: [], failAcquire: new Error("Antigravity CLI (agy) was not found") });
	await h.agent.continue();
	const last = stored(h.agent.state.messages).at(-1)!;
	assert.ok(last.role === "assistant" && last.stopReason === "error");
	assert.ok(last.role === "assistant" && last.errorMessage === "Antigravity CLI (agy) was not found");
	assert.equal(h.events.at(-1)?.type, "agent_end");
});

test("the delta renderer: images pass through, UI-only markers drop, a lost watermark falls back to agy's last reply", () => {
	const image = newUserMessage("look", [{ type: "image", mimeType: "image/png", data: "AAAA" }]);
	const plan: LhMessage = { id: "plan1", role: "custom", customType: "plan-block", content: "", display: true, details: {}, timestamp: 1 };
	assert.deepEqual(renderDelta([image, plan]), [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "AAAA" }]);
	const answer: LhMessage = { id: "a1", role: "toolResult", toolCallId: "agy_1", toolName: "quiz", content: [{ type: "text", text: "{\"choice\":\"B\"}" }], details: null, isError: false, timestamp: 1 };
	assert.equal(textOf(renderDelta([answer])), `${APP_PREFIX} The learner's answer to your \`quiz\` call (agy_1): {"choice":"B"}`);
	const reply = { id: "r1", role: "assistant", provider: AGY_PROVIDER } as LhMessage;
	assert.equal(deliveryStart([image, reply, answer], "gone"), 2);
	assert.equal(deliveryStart([image, reply, answer], null), 0);
	assert.equal(deliveryStart([image, reply, answer], "r1"), 2);
});

test("the delta renderer: a dismissed problem is an app note; plugin answers read as the learner's answer", () => {
	// The synthesized conclude pair: agy never made that call.
	const pair = concludedByDismissalPair("agy_p1");
	const next = newUserMessage("something easier");
	assert.equal(textOf(renderDelta([newProblemDismissedMarker("agy_p1"), ...pair, next])), `${AGY_DISMISSED_PROBLEM_TEXT}\nsomething easier`);
	// agy's own conclude result keeps the ordinary wording.
	const own: LhMessage = { id: "c1", role: "toolResult", toolCallId: "agy_c1", toolName: "conclude", content: [{ type: "text", text: "ok" }], details: { outcome: "solved" }, isError: false, timestamp: 1 };
	assert.equal(textOf(renderDelta([own])), `${APP_PREFIX} Result of your \`conclude\` call (agy_c1): ok`);
	const answer: LhMessage = { id: "p1", role: "toolResult", toolCallId: "agy_q1", toolName: "flash_check", content: [{ type: "text", text: "{\"answer\":\"4\"}" }],
		details: { kind: "plugin-question", answer: "4" } as never, isError: false, timestamp: 1 };
	assert.equal(textOf(renderDelta([answer])), `${APP_PREFIX} The learner's answer to your \`flash_check\` call (agy_q1): {"answer":"4"}`);
	const cancelled: LhMessage = { ...answer, id: "p2", content: [{ type: "text", text: "The learner dismissed this question without submitting an answer." }],
		details: { kind: "plugin-question-cancelled", reason: "dismissed" } as never };
	assert.match(textOf(renderDelta([cancelled])), /^\[LearnHarness\] Result of your `flash_check` call/);
});

test("the prompt split: shared segments in the append, the phase's own fragments and plugin text in the brief", () => {
	const primer = agyPromptParts("primer", {}, "");
	assert.ok(primer.append.startsWith(AGY_FRAGMENT));
	const teacher = agyPromptParts("teacher", {}, "");
	// Every phase of a teach chat shares the same append.
	assert.equal(teacher.append, primer.append);
	assert.notEqual(teacher.phase, primer.phase);
	assert.ok(teacher.phase.length > 0 && primer.phase.length > 0);
	// Plugin instructions follow the builtin prompt and belong to the phase.
	const withPlugin = agyPromptParts("teacher", {}, `${composeInstructions("teacher")}

---

PLUGIN RULE`);
	assert.equal(withPlugin.phase, `${teacher.phase}

---

PLUGIN RULE`);
	assert.equal(withPlugin.append, teacher.append);
	const practice = agyPromptParts("practice", {}, "");
	assert.equal(practice.phase, "");
});

test("runPiTurn drives the adapter like a pi agent: the stream and the settled messages", async () => {
	const h = harness({
		messages: [newUserMessage("hi")],
		scripts: [async ({ say, call }) => { say("Hello."); await call("note", { text: "greeted" }); say("Bye."); return { stopReason: "end_turn" }; }],
	});
	const settled = new Promise<{ messages: unknown[]; aborted: boolean }>((resolve) => {
		const handle = runPiTurn({ agent: h.agent.asAgent(), onFinish: (messages, aborted) => resolve({ messages, aborted }), updateFlushMs: 1 });
		void new Response(handle.subscribe()).text();
	});
	const { messages, aborted } = await settled;
	assert.equal(aborted, false);
	assert.deepEqual(stored(messages).map((m) => m.role), ["user", "assistant", "toolResult", "assistant"]);
});
