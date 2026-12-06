/**
 * Antigravity tool host (src/agent/antigravity/mcp-server.ts): a real MCP
 * SDK client talks to it over loopback HTTP the way agy does, so auth,
 * listing, execution through the bound turn, and the permission rule are
 * exercised end to end.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { Tool } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";

import {
	createAgyToolHost,
	decidePermission,
	mcpToolNameFromTitle,
	NO_TURN_TEXT,
	toolSignature,
	UNKNOWN_TOOL_TEXT,
	type AgyToolHost,
} from "../src/agent/antigravity/mcp-server.ts";

const QUIZ: Tool = { name: "quiz", description: "Ask a graded question", parameters: Type.Object({ question: Type.String() }) };
const EXPLAIN: Tool = { name: "explain", description: "Ask the learner to explain", parameters: Type.Object({ prompt: Type.String() }) };

async function connect(host: AgyToolHost, token = host.token): Promise<Client> {
	const transport = new StreamableHTTPClientTransport(new URL(host.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
	const client = new Client({ name: "agy-test", version: "0" });
	await client.connect(transport);
	return client;
}

async function withHost(t: test.TestContext, tools: Tool[] = [QUIZ, EXPLAIN]): Promise<AgyToolHost> {
	const host = await createAgyToolHost();
	host.setTools(tools);
	t.after(() => host.close());
	return host;
}

test("tools/list serves the current tool set with its JSON schema", async (t) => {
	const host = await withHost(t);
	const client = await connect(host);
	t.after(() => client.close());
	const { tools } = await client.listTools();
	assert.deepEqual(tools.map((tool) => tool.name), ["quiz", "explain"]);
	assert.deepEqual(tools[0]?.inputSchema, { type: "object", properties: { question: { type: "string" } }, required: ["question"] });
});

test("a call runs through the bound turn handler with its arguments", async (t) => {
	const host = await withHost(t);
	const seen: unknown[] = [];
	host.bind(async (call) => {
		seen.push(call);
		return { content: [{ type: "text", text: "Question shown." }], isError: false };
	});
	const client = await connect(host);
	t.after(() => client.close());
	const result = await client.callTool({ name: "quiz", arguments: { question: "What is precision?" } });
	assert.deepEqual(result.content, [{ type: "text", text: "Question shown." }]);
	assert.equal(result.isError, false);
	assert.deepEqual(seen, [{ name: "quiz", arguments: { question: "What is precision?" } }]);
});

test("handler errors and failures come back as tool errors, not transport errors", async (t) => {
	const host = await withHost(t);
	const client = await connect(host);
	t.after(() => client.close());
	host.bind(async () => ({ content: [{ type: "text", text: "Invalid input: question is required" }], isError: true }));
	const invalid = await client.callTool({ name: "quiz", arguments: {} });
	assert.equal(invalid.isError, true);
	host.bind(async () => { throw new Error("disk full"); });
	const thrown = await client.callTool({ name: "quiz", arguments: { question: "x" } });
	assert.deepEqual(thrown.content, [{ type: "text", text: "The tool failed." }]);
	assert.equal(thrown.isError, true);
});

test("with no turn bound, or for a tool outside the set, the call is refused as a tool error", async (t) => {
	const host = await withHost(t);
	const client = await connect(host);
	t.after(() => client.close());
	const idle = await client.callTool({ name: "quiz", arguments: { question: "x" } });
	assert.deepEqual(idle.content, [{ type: "text", text: NO_TURN_TEXT }]);
	host.bind(async () => ({ content: [{ type: "text", text: "ran" }], isError: false }));
	const unknown = await client.callTool({ name: "probe", arguments: {} });
	assert.deepEqual(unknown.content, [{ type: "text", text: UNKNOWN_TOOL_TEXT }]);
	assert.equal(unknown.isError, true);
});

test("a client reconnecting (agy restarted) initializes again without trouble", async (t) => {
	const host = await withHost(t);
	const first = await connect(host);
	await first.listTools();
	await first.close();
	const second = await connect(host);
	t.after(() => second.close());
	assert.equal((await second.listTools()).tools.length, 2);
});

test("POST needs the token; GET is refused with 405 before any auth", async (t) => {
	const host = await withHost(t);
	await assert.rejects(connect(host, "wrong-token"));
	const noAuth = await fetch(host.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	assert.equal(noAuth.status, 401);
	const get = await fetch(host.url, { method: "GET" });
	assert.equal(get.status, 405);
});

test("the signature changes with the tool set and ignores order", async (t) => {
	const host = await withHost(t, [QUIZ, EXPLAIN]);
	const before = host.signature;
	assert.equal(toolSignature([EXPLAIN, QUIZ]), before);
	host.setTools([QUIZ]);
	assert.notEqual(host.signature, before);
	assert.deepEqual(host.toolNames(), ["quiz"]);
	const changedDescription = { ...QUIZ, description: "Ask a question" };
	assert.notEqual(toolSignature([changedDescription]), toolSignature([QUIZ]));
});

test("only this host's tools are allowed; built-in agy tools are rejected", () => {
	const ask = (title: string) => ({ sessionId: "s", toolCall: { title }, options: [] });
	assert.equal(mcpToolNameFromTitle("MCP Tool quiz"), "quiz");
	assert.equal(mcpToolNameFromTitle("Read file"), null);
	assert.equal(decidePermission(ask("MCP Tool quiz"), ["quiz", "explain"]), "allow");
	assert.equal(decidePermission(ask("MCP Tool probe"), ["quiz", "explain"]), "reject");
	assert.equal(decidePermission(ask("Run terminal command"), ["quiz"]), "reject");
	assert.equal(decidePermission({ sessionId: "s", toolCall: {}, options: [] }, ["quiz"]), "reject");
});
