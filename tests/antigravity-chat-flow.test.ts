/**
 * Antigravity chats through the real chat handler (design B): a scripted
 * agy runtime stands in for the CLI. Covers the first turn (phase brief,
 * saved session link, persisted reply, usage), a question answered in the
 * next turn (only the answer is sent), Retry (agy is asked, nothing is
 * replayed), the new-chat-only rule, leaving Antigravity, and a practice
 * session (a posed problem ends the turn; a dismissal reaches agy as an
 * app note).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after, type TestContext } from "node:test";

import type { AcpContentBlock, AcpPromptResult, AcpUpdate } from "../src/agent/antigravity/acp-client.ts";
import type { AgyToolCallHandler, AgyToolHost, AgyToolOutcome } from "../src/agent/antigravity/mcp-server.ts";
import type { AgySessionSpec, AgyTurnHooks } from "../src/agent/antigravity/sessions.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-flow-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
// The cached agy catalog the provider lists (read once per data dir).
mkdirSync(join(testData, "antigravity"), { recursive: true });
writeFileSync(join(testData, "antigravity", "models.json"), JSON.stringify([{ id: "gemini-4-neon", name: "Gemini 4 Neon" }]));

const { SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { createPracticeAgent, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { AGY_DISMISSED_PROBLEM_TEXT } = await import("../src/agent/antigravity/delta.ts");
const { AGY_RETRY_NOTE, APP_PREFIX } = await import("../src/agent/antigravity/prompt.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { setAntigravityRuntime } = await import("../src/server/antigravity-runtime.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");

type Turn = {
	blocks: AcpContentBlock[];
	say: (text: string) => void;
	call: (name: string, args: Record<string, unknown>) => Promise<AgyToolOutcome>;
	cancelled: Promise<void>;
};
type Script = (turn: Turn) => Promise<AcpPromptResult>;

function fakeRuntime(t: TestContext, scripts: Script[], options: { failAcquire?: Error } = {}) {
	const sent: string[] = [];
	const specs: AgySessionSpec[] = [];
	const closed: string[] = [];
	let handler: AgyToolCallHandler | null = null;
	let tools: string[] = [];
	const host: AgyToolHost = {
		url: "http://127.0.0.1:1/mcp",
		token: "t",
		get signature() { return tools.join(","); },
		setTools: (next) => { tools = next.map((tool) => tool.name); },
		bind: (next) => { handler = next; },
		toolNames: () => tools,
		close: async () => {},
	};
	let cancel: (() => void) | null = null;
	setAntigravityRuntime({
		sessions: {
			acquire: async (spec: AgySessionSpec) => {
				specs.push(spec);
				if (options.failAcquire) throw options.failAcquire;
				if (!spec.storedSessionId) spec.onSessionCreated("sess-1");
				return {
					chatId: spec.chatId,
					sessionId: spec.storedSessionId ?? "sess-1",
					resumed: spec.storedSessionId !== undefined,
					prompt: async (blocks: AcpContentBlock[], hooks: AgyTurnHooks) => {
						sent.push(blocks.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n"));
						const script = scripts.shift();
						assert.ok(script, "unexpected agy prompt");
						const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
						return script({
							blocks,
							cancelled,
							say: (text) => hooks.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } } as AcpUpdate),
							call: (name, args) => handler!({ name, arguments: args as never }, new AbortController().signal),
						});
					},
					cancel: () => cancel?.(),
				};
			},
			close: async (chatId: string) => { closed.push(chatId); },
			stop: () => {},
			stopAll: () => {},
		},
		hostFor: async () => host,
		closeChat: async (chatId: string) => { closed.push(chatId); },
	});
	t.after(() => setAntigravityRuntime(null));
	return { sent, specs, closed };
}

function enableAntigravity(t: TestContext): void {
	const settings = readSettings();
	writeSettings({ ...(settings ?? { version: 1 }), antigravity: { enabled: true } });
	t.after(() => { if (settings) writeSettings(settings); else rmSync(SETTINGS_FILE, { force: true }); });
	// Satisfy the installation gate; this marker is never executed.
	const dir = mkdtempSync(join(tmpdir(), "agy-bin-"));
	writeFileSync(join(dir, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
	t.after(() => {
		if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
		rmSync(dir, { recursive: true, force: true });
	});
}

function agyChat(): string {
	const chat = chatStore.createChat("Antigravity flow");
	chatStore.saveSettings(chat.id, { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "low" });
	return chat.id;
}

const factory: Parameters<typeof handleChatRequest>[1] = (options) => createTeacherAgent(undefined, options);

async function post(chatId: string, input: object, build: Parameters<typeof handleChatRequest>[1] = factory): Promise<Response> {
	const response = await handleChatRequest(new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	}), build);
	if (response.status !== 200) return response;
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	const deadline = Date.now() + 8000;
	while (isTurnRunning(chatId)) {
		assert.ok(Date.now() < deadline, "turn did not settle");
		await sleep(10);
	}
	return response;
}

test("first turn: phase brief + message to a new agy session; the reply, session link and usage persist", async (t) => {
	enableAntigravity(t);
	const run = fakeRuntime(t, [async ({ say }) => { say("Hi! What do you know already?"); return { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } }; }]);
	const chatId = agyChat();
	assert.equal((await post(chatId, { type: "text", text: "Teach me precision" })).status, 200);
	assert.match(run.sent[0]!, new RegExp(`^\\${APP_PREFIX} Current phase: Probe\\.`));
	assert.match(run.sent[0]!, /Teach me precision$/);
	assert.equal(run.specs[0]?.config.model, "gemini-4-neon");
	assert.equal(run.specs[0]?.config.thought_level, "low");
	const record = chatStore.getChat(chatId)!;
	const reply = record.messages.at(-1)!;
	assert.ok(reply.role === "assistant" && reply.provider === "antigravity");
	assert.deepEqual(record.antigravity, { sessionId: "sess-1", deliveredThrough: reply.id, phase: "prober" });
	assert.equal(record.turns?.[0]?.steps[0]?.inputTokens, 100);
});

test("a question ends the turn; the next turn sends only the learner's answer", async (t) => {
	enableAntigravity(t);
	const run = fakeRuntime(t, [
		async ({ call, cancelled }) => {
			await call("ask_user_question", { question: "What do you know about sockets?" });
			await cancelled;
			return { stopReason: "cancelled" };
		},
		async ({ say }) => { say("Good start."); return { stopReason: "end_turn" }; },
	]);
	const chatId = agyChat();
	await post(chatId, { type: "text", text: "Teach me networking" });
	const asked = chatStore.getChat(chatId)!.messages.at(-1)!;
	assert.ok(asked.role === "assistant");
	const call = asked.role === "assistant" ? asked.content.find((block) => block.type === "toolCall") : undefined;
	assert.ok(call?.type === "toolCall" && call.name === "ask_user_question");
	const answer = { kind: "ask", questionText: "What do you know about sockets?", dontKnow: false, answers: [], text: "They carry bytes", answeredAt: new Date().toISOString() };
	assert.equal((await post(chatId, { type: "answer", toolCallId: call.id, answer })).status, 200);
	assert.equal(run.sent.length, 2);
	assert.match(run.sent[1]!, new RegExp(`^\\${APP_PREFIX} The learner's answer to your \`ask_user_question\` call \\(${call.id}\\)`));
	assert.doesNotMatch(run.sent[1]!, /Teach me networking|Current phase/);
	assert.equal(run.specs[1]?.storedSessionId, "sess-1");
});

test("Retry asks agy for a fresh answer instead of replaying", async (t) => {
	enableAntigravity(t);
	const chatId = agyChat();
	const failing = fakeRuntime(t, [], { failAcquire: new Error("agy crashed") });
	await post(chatId, { type: "text", text: "Explain recall" });
	const failed = chatStore.getChat(chatId)!.messages.at(-1)!;
	assert.ok(failed.role === "assistant" && failed.stopReason === "error");
	assert.equal(failing.specs.length, 1);
	const run = fakeRuntime(t, [async ({ say }) => { say("Recall is TP / (TP + FN)."); return { stopReason: "end_turn" }; }]);
	assert.equal((await post(chatId, { type: "retry" })).status, 200);
	assert.ok(run.sent[0]!.endsWith(AGY_RETRY_NOTE));
	const last = chatStore.getChat(chatId)!.messages.at(-1)!;
	assert.ok(last.role === "assistant" && last.stopReason === "stop");
});

test("a chat already answered by another provider cannot move to Antigravity", async (t) => {
	enableAntigravity(t);
	const run = fakeRuntime(t, []);
	const chat = chatStore.createChat("Started elsewhere");
	chatStore.saveMessages(chat.id, [
		{ id: "u1", role: "user", content: "hello", timestamp: 1 },
		{ id: "a1", role: "assistant", content: [{ type: "text", text: "hi" }], api: "openai-responses", provider: "openai", model: "gpt", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
	]);
	chatStore.saveSettings(chat.id, { model: { provider: "antigravity", id: "gemini-4-neon" } });
	const response = await post(chat.id, { type: "text", text: "continue on agy" });
	assert.equal(response.status, 409);
	assert.equal((await response.json()).code, "antigravity-new-chat-only");
	assert.equal(run.specs.length, 0);
	assert.equal(chatStore.getChat(chat.id)!.messages.length, 2);
});

test("leaving Antigravity closes the agy session and drops the link", async (t) => {
	enableAntigravity(t);
	const run = fakeRuntime(t, [async ({ say }) => { say("hello"); return { stopReason: "end_turn" }; }]);
	const chatId = agyChat();
	await post(chatId, { type: "text", text: "hi" });
	assert.ok(chatStore.getChat(chatId)!.antigravity);
	// Switch the chat to a provider that is not configured: the turn is
	// refused at the key gate, before the leave step runs.
	chatStore.saveSettings(chatId, { model: { provider: "claude-code", id: "sonnet" } });
	assert.equal((await post(chatId, { type: "text", text: "next" })).status, 503);
	assert.ok(chatStore.getChat(chatId)!.antigravity, "a refused turn leaves the link alone");
	// A usable provider (Claude Code, opted in) passes the gate and leaves agy.
	writeSettings({ ...(readSettings() ?? { version: 1 }), claudeCode: { enabled: true } });
	const dir = mkdtempSync(join(tmpdir(), "claude-bin-"));
	writeFileSync(join(dir, process.platform === "win32" ? "claude.exe" : "claude"), "", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
	t.after(() => { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }); });
	await handleChatRequest(new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input: { type: "text", text: "next" } }),
	}), () => { throw new Error("stop after the leave step"); }).catch(() => undefined);
	assert.deepEqual(run.closed, [chatId]);
	assert.equal(chatStore.getChat(chatId)!.antigravity, undefined);
});

const POSE = {
	statement: "Prove that every finite group of prime order is cyclic.",
	mode: "recall",
	target: ["group-order"],
	modelSolution: "Let |G| = p. Any x ≠ e generates a subgroup whose order divides p…",
} as const;

test("practice: a posed problem ends the turn; a dismissal reaches agy as an app note, not a conclude result", async (t) => {
	enableAntigravity(t);
	const run = fakeRuntime(t, [
		async ({ call, cancelled }) => {
			await call("problem", POSE);
			await cancelled;
			return { stopReason: "cancelled" };
		},
		async ({ say }) => { say("Here is an easier one."); return { stopReason: "end_turn" }; },
	]);
	const chat = chatStore.createChat("Antigravity practice", "practice");
	chatStore.saveSettings(chat.id, { model: { provider: "antigravity", id: "gemini-4-neon" } });
	const practice: Parameters<typeof handleChatRequest>[1] = (options) => createPracticeAgent({ chatId: chat.id, chatStore }, options);
	await post(chat.id, { type: "text", text: "practice group theory" }, practice);
	assert.ok(run.sent[0]!.startsWith(`${APP_PREFIX} Current phase: Practice.`));
	const posed = chatStore.getChat(chat.id)!.messages;
	const call = posed.flatMap((m) => (m.role === "assistant" ? m.content : [])).find((block) => block.type === "toolCall");
	assert.ok(call?.type === "toolCall" && call.name === "problem");
	assert.ok(posed.some((m) => m.role === "toolResult" && m.toolCallId === call.id && !m.isError), "the pose ack persisted");

	const dismissRoute = await import("../app/api/chats/[id]/dismiss/route.ts");
	const dismissed = await dismissRoute.POST(new Request(`http://test/api/chats/${chat.id}/dismiss`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId: call.id } }),
	}), { params: Promise.resolve({ id: chat.id }) });
	assert.equal(dismissed.status, 200);

	await post(chat.id, { type: "text", text: "something easier" }, practice);
	assert.equal(run.sent.length, 2);
	assert.equal(run.sent[1], `${AGY_DISMISSED_PROBLEM_TEXT}\nsomething easier`);
	// The record still holds the synthesized pair for other providers.
	assert.ok(chatStore.getChat(chat.id)!.messages.some((m) => m.role === "toolResult" && m.toolName === "conclude"));
});
