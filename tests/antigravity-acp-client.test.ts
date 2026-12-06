/**
 * Antigravity ACP client (src/agent/antigravity/acp-client.ts) against a
 * scripted in-process agent: JSON-RPC framing, the initialize handshake,
 * session lifecycle, permission decisions, dropped load replays, and
 * failure when agy exits.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
	AcpClient,
	AcpError,
	ACP_EXITED,
	pickPermissionOption,
	readCapabilities,
	type AcpChild,
	type AcpPermissionRequest,
	type AcpUpdate,
} from "../src/agent/antigravity/acp-client.ts";

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
type Script = (message: Rpc, agent: FakeAgent) => void;

const INIT_RESULT = {
	protocolVersion: 1,
	agentCapabilities: {
		loadSession: true,
		promptCapabilities: { image: true },
		sessionCapabilities: { load: {}, close: {}, resume: {} },
		_meta: { antigravity: { systemPrompt: { append: true } } },
	},
};

class FakeAgent {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly received: Rpc[] = [];
	readonly emitter = new EventEmitter();
	killed = false;
	private buffer = "";

	constructor(private readonly script: Script) {
		this.stdin.setEncoding("utf8");
		this.stdin.on("data", (chunk: string) => {
			this.buffer += chunk;
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				const message = JSON.parse(line) as Rpc;
				this.received.push(message);
				this.script(message, this);
			}
		});
	}

	write(message: object): void {
		this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	answer(id: Rpc["id"], result: unknown): void {
		this.write({ id, result });
	}

	exit(code: number): void {
		this.emitter.emit("exit", code);
	}

	child(): AcpChild {
		return {
			stdin: this.stdin,
			stdout: this.stdout,
			stderr: null,
			kill: () => {
				this.killed = true;
			},
			on: (event: string, listener: (...args: unknown[]) => void) => this.emitter.on(event, listener),
		} as AcpChild;
	}
}

function startClient(script: Script, hooks: { onUpdate?: (sessionId: string, update: AcpUpdate) => void; onPermission?: (request: AcpPermissionRequest) => "allow" | "reject" } = {}) {
	const agent = new FakeAgent(script);
	const client = new AcpClient({
		command: "agy",
		args: ["acp"],
		cwd: ".",
		onUpdate: hooks.onUpdate ?? (() => {}),
		onPermission: hooks.onPermission ?? (() => "reject"),
		spawn: () => agent.child(),
	});
	return { agent, client };
}

const basicScript: Script = (message, agent) => {
	if (message.method === "initialize") agent.answer(message.id, INIT_RESULT);
	else if (message.method === "session/new") agent.answer(message.id, { sessionId: "s-1", configOptions: [{ id: "model", currentValue: "gemini-4-neon" }] });
	else if (message.id !== undefined && message.method) agent.answer(message.id, {});
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("readCapabilities reads load, close, system-prompt append and images", () => {
	assert.deepEqual(readCapabilities(INIT_RESULT), { loadSession: true, closeSession: true, systemPromptAppend: true, images: true });
	assert.deepEqual(readCapabilities({}), { loadSession: false, closeSession: false, systemPromptAppend: false, images: false });
});

test("pickPermissionOption prefers the _once options", () => {
	const options = [
		{ optionId: "a", kind: "allow_always" },
		{ optionId: "b", kind: "allow_once" },
		{ optionId: "c", kind: "reject_once" },
	];
	assert.equal(pickPermissionOption(options, "allow")?.optionId, "b");
	assert.equal(pickPermissionOption(options, "reject")?.optionId, "c");
	assert.equal(pickPermissionOption([{ optionId: "x", kind: "allow_always" }], "allow")?.optionId, "x");
	assert.equal(pickPermissionOption([{ optionId: "x", kind: "allow_always" }], "reject"), undefined);
});

test("start initializes and newSession sends the system-prompt append with no MCP servers", async () => {
	const { agent, client } = startClient(basicScript);
	const caps = await client.start();
	assert.equal(caps.loadSession, true);
	const session = await client.newSession("C:/work", "Be a tutor.");
	assert.equal(session.sessionId, "s-1");
	assert.equal(session.configOptions[0]?.id, "model");
	const init = agent.received.find((m) => m.method === "initialize");
	assert.equal(init?.params?.protocolVersion, 1);
	assert.deepEqual(init?.params?.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
	const created = agent.received.find((m) => m.method === "session/new");
	assert.deepEqual(created?.params, { cwd: "C:/work", mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "Be a tutor." } } } });
});

test("prompt forwards updates and resolves with the stop reason and usage", async () => {
	const updates: AcpUpdate[] = [];
	const { client } = startClient((message, agent) => {
		if (message.method === "session/prompt") {
			agent.write({ method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } } } });
			agent.answer(message.id, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } });
		} else basicScript(message, agent);
	}, { onUpdate: (_sessionId, update) => updates.push(update) });
	await client.start();
	const result = await client.prompt("s-1", [{ type: "text", text: "hello" }]);
	assert.deepEqual(result, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } });
	assert.equal(updates.length, 1);
	assert.equal(updates[0]?.sessionUpdate, "agent_message_chunk");
});

test("loadSession drops the replayed history updates", async () => {
	const updates: AcpUpdate[] = [];
	const { client } = startClient((message, agent) => {
		if (message.method === "session/load") {
			agent.write({ method: "session/update", params: { sessionId: "s-9", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } } } });
			agent.answer(message.id, { configOptions: [] });
		} else if (message.method === "session/prompt") {
			agent.write({ method: "session/update", params: { sessionId: "s-9", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new" } } } });
			agent.answer(message.id, { stopReason: "end_turn" });
		} else basicScript(message, agent);
	}, { onUpdate: (_sessionId, update) => updates.push(update) });
	await client.start();
	await client.loadSession("s-9", "C:/work");
	await client.prompt("s-9", [{ type: "text", text: "next" }]);
	assert.deepEqual(updates.map((u) => (u.content as { text: string }).text), ["new"]);
});

test("permission requests are answered with the decided option", async () => {
	const seen: AcpPermissionRequest[] = [];
	const { agent, client } = startClient(basicScript, {
		onPermission: (request) => {
			seen.push(request);
			return request.toolCall.title === "MCP Tool quiz" ? "allow" : "reject";
		},
	});
	await client.start();
	const options = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
	agent.write({ id: "p1", method: "session/request_permission", params: { sessionId: "s-1", toolCall: { title: "MCP Tool quiz" }, options } });
	agent.write({ id: "p2", method: "session/request_permission", params: { sessionId: "s-1", toolCall: { title: "Run terminal command" }, options } });
	await tick();
	await tick();
	const answers = agent.received.filter((m) => m.id === "p1" || m.id === "p2");
	assert.deepEqual(answers.map((m) => m.result), [
		{ outcome: { outcome: "selected", optionId: "yes" } },
		{ outcome: { outcome: "selected", optionId: "no" } },
	]);
	assert.equal(seen.length, 2);
});

test("a throwing permission handler rejects, and unknown agent requests get method-not-found", async () => {
	const { agent, client } = startClient(basicScript, { onPermission: () => { throw new Error("boom"); } });
	await client.start();
	agent.write({ id: "p", method: "session/request_permission", params: { sessionId: "s-1", toolCall: {}, options: [{ optionId: "no", kind: "reject_once" }] } });
	agent.write({ id: "f", method: "fs/read_text_file", params: { path: "x" } });
	await tick();
	await tick();
	assert.deepEqual(agent.received.find((m) => m.id === "p")?.result, { outcome: { outcome: "selected", optionId: "no" } });
	assert.equal((agent.received.find((m) => m.id === "f")?.error as { code: number }).code, -32601);
});

test("cancel is a notification and agy errors keep their code", async () => {
	const { agent, client } = startClient((message, a) => {
		if (message.method === "session/set_config_option") a.write({ id: message.id, error: { code: -32602, message: "bad value" } });
		else basicScript(message, a);
	});
	await client.start();
	client.cancel("s-1");
	await assert.rejects(client.setConfigOption("s-1", "model", "nope"), (error: unknown) => error instanceof AcpError && error.code === -32602);
	const cancel = agent.received.find((m) => m.method === "session/cancel");
	assert.equal(cancel?.id, undefined);
	assert.deepEqual(cancel?.params, { sessionId: "s-1" });
});

test("pending requests fail when agy exits, and later requests fail fast", async () => {
	const { agent, client } = startClient((message, a) => {
		if (message.method === "session/prompt") return; // never answers
		basicScript(message, a);
	});
	await client.start();
	const running = client.prompt("s-1", [{ type: "text", text: "x" }]);
	await tick();
	agent.exit(1);
	await assert.rejects(running, (error: unknown) => error instanceof AcpError && error.code === ACP_EXITED);
	assert.equal(client.running, false);
	await assert.rejects(client.newSession(".", ""), (error: unknown) => error instanceof AcpError && error.code === ACP_EXITED);
});

test("non-JSON stdout lines are ignored", async () => {
	const { agent, client } = startClient((message, a) => {
		if (message.method === "initialize") {
			a.stdout.write("agy: warming up\n");
			a.answer(message.id, INIT_RESULT);
		}
	});
	const caps = await client.start();
	assert.equal(caps.images, true);
	client.kill();
	assert.equal(agent.killed, true);
});
