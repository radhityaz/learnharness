/**
 * Antigravity per-chat sessions (src/agent/antigravity/sessions.ts) and the
 * agy binary lookup (binary.ts), against a scripted fake `agy acp`.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type { AcpChild, AcpSpawn } from "../src/agent/antigravity/acp-client.ts";
import { resolveAgyBinary } from "../src/agent/antigravity/binary.ts";
import { AgyNotInstalledError, AgySessions, chatDir, mcpConfigFor, MCP_SERVER_NAME } from "../src/agent/antigravity/sessions.ts";

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };

/** A fake agy process: answers the ACP calls LearnHarness makes. */
class FakeAgy {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly emitter = new EventEmitter();
	readonly received: Rpc[] = [];
	killed = false;
	private buffer = "";
	onPrompt: (message: Rpc, agy: FakeAgy) => void = (message, agy) => agy.answer(message.id, { stopReason: "end_turn" });

	constructor(readonly args: string[], readonly cwd: string, private readonly nextSessionId: () => string) {
		this.stdin.setEncoding("utf8");
		this.stdin.on("data", (chunk: string) => {
			this.buffer += chunk;
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const message = JSON.parse(this.buffer.slice(0, newline)) as Rpc;
				this.buffer = this.buffer.slice(newline + 1);
				this.received.push(message);
				this.handle(message);
			}
		});
	}

	write(message: object): void {
		this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	answer(id: Rpc["id"], result: unknown): void {
		this.write({ id, result });
	}

	methods(): string[] {
		return this.received.filter((m) => m.method).map((m) => m.method!);
	}

	private handle(message: Rpc): void {
		const config = [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "high" }];
		switch (message.method) {
			case "initialize":
				return this.answer(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, close: {} } } });
			case "session/new":
				return this.answer(message.id, { sessionId: this.nextSessionId(), configOptions: config });
			case "session/load":
				return this.answer(message.id, { configOptions: config });
			case "session/prompt":
				return this.onPrompt(message, this);
			default:
				if (message.id !== undefined) this.answer(message.id, {});
		}
	}

	child(): AcpChild {
		return {
			stdin: this.stdin,
			stdout: this.stdout,
			stderr: null,
			kill: () => {
				this.killed = true;
				this.emitter.emit("exit", null);
			},
			on: (event: string, listener: (...args: unknown[]) => void) => this.emitter.on(event, listener),
		} as AcpChild;
	}
}

async function harness(options: { binary?: string | null; idleMs?: number } = {}) {
	const dataDir = await mkdtemp(path.join(tmpdir(), "lh-agy-"));
	const spawned: FakeAgy[] = [];
	let counter = 0;
	const spawn: AcpSpawn = (_command, args, opts) => {
		const agy = new FakeAgy(args, opts.cwd, () => `sess-${++counter}`);
		spawned.push(agy);
		return agy.child();
	};
	const sessions = new AgySessions({
		binary: () => (options.binary === undefined ? "C:/agy/agy.exe" : options.binary),
		dataDir,
		spawn,
		env: () => ({}) as NodeJS.ProcessEnv,
		...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
	});
	const stored = new Map<string, string>();
	const spec = (chatId: string, overrides: Partial<Parameters<AgySessions["acquire"]>[0]> = {}) => ({
		chatId,
		storedSessionId: stored.get(chatId),
		systemPromptAppend: "Tutor prompt",
		config: { model: "gemini-4-neon" },
		mcp: { url: "http://127.0.0.1:4100/mcp/chat", token: "tok-1" },
		toolsSignature: "tools-a",
		onSessionCreated: (id: string) => stored.set(chatId, id),
		...overrides,
	});
	const cleanup = async () => {
		sessions.stopAll();
		await rm(dataDir, { recursive: true, force: true });
	};
	return { dataDir, spawned, sessions, stored, spec, cleanup };
}

const noHooks = { onUpdate: () => {}, onPermission: () => "reject" as const };

test("mcpConfigFor points agy at the chat endpoint with a bearer token", () => {
	const config = JSON.parse(mcpConfigFor({ url: "http://127.0.0.1:1/mcp/x", token: "t" }));
	assert.deepEqual(config.mcpServers[MCP_SERVER_NAME], {
		type: "http",
		url: "http://127.0.0.1:1/mcp/x",
		headers: { Authorization: "Bearer t" },
		timeoutSeconds: 1800,
	});
});

test("chatDir refuses ids that could escape the data directory", () => {
	assert.throws(() => chatDir("/data", "../etc"));
	assert.equal(chatDir("/data", "abc-123"), path.join("/data", "antigravity", "abc-123"));
});

test("a first acquire creates a session in the chat's own gemini dir and stores its id", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	const live = await h.sessions.acquire(h.spec("chat1"));
	assert.equal(live.sessionId, "sess-1");
	assert.equal(live.resumed, false);
	assert.equal(h.stored.get("chat1"), "sess-1");
	const agy = h.spawned[0]!;
	const dir = chatDir(h.dataDir, "chat1");
	assert.deepEqual(agy.args, ["acp", "--disable-telemetry", "--include-default-customizations=false", "--gemini-dir", dir]);
	assert.equal(agy.cwd, path.join(dir, "workspace"));
	const config = JSON.parse(await readFile(path.join(dir, "config", "mcp_config.json"), "utf8"));
	assert.equal(config.mcpServers[MCP_SERVER_NAME].headers.Authorization, "Bearer tok-1");
	const created = agy.received.find((m) => m.method === "session/new");
	assert.deepEqual(created?.params?._meta, { antigravity: { systemPrompt: { append: "Tutor prompt" } } });
	// model already matches: no config call
	assert.equal(agy.methods().includes("session/set_config_option"), false);
});

test("a live session is reused, and config changes are applied once", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	await h.sessions.acquire(h.spec("chat1"));
	await h.sessions.acquire(h.spec("chat1", { config: { model: "claude-opus-5-5", thought_level: "high" } }));
	await h.sessions.acquire(h.spec("chat1", { config: { model: "claude-opus-5-5", thought_level: "high" } }));
	assert.equal(h.spawned.length, 1);
	const sets = h.spawned[0]!.received.filter((m) => m.method === "session/set_config_option");
	assert.deepEqual(sets.map((m) => m.params), [{ sessionId: "sess-1", configId: "model", value: "claude-opus-5-5" }]);
});

test("concurrent acquires for one chat share a single process", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	const [a, b] = await Promise.all([h.sessions.acquire(h.spec("chat1")), h.sessions.acquire(h.spec("chat1"))]);
	assert.equal(a.sessionId, b.sessionId);
	assert.equal(h.spawned.length, 1);
});

test("a stopped process resumes its stored session with session/load, never session/new", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	await h.sessions.acquire(h.spec("chat1"));
	h.sessions.stop("chat1");
	assert.equal(h.spawned[0]!.killed, true);
	const live = await h.sessions.acquire(h.spec("chat1"));
	assert.equal(live.sessionId, "sess-1");
	assert.equal(live.resumed, true);
	const second = h.spawned[1]!;
	assert.deepEqual(second.methods(), ["initialize", "session/load"]);
	assert.equal(second.received[1]?.params?.sessionId, "sess-1");
});

test("a new MCP endpoint (server restart) restarts the process and resumes", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	await h.sessions.acquire(h.spec("chat1"));
	await h.sessions.acquire(h.spec("chat1", { mcp: { url: "http://127.0.0.1:4200/mcp/chat", token: "tok-2" } }));
	assert.equal(h.spawned.length, 2);
	assert.equal(h.spawned[0]!.killed, true);
	assert.deepEqual(h.spawned[1]!.methods(), ["initialize", "session/load"]);
	const config = JSON.parse(await readFile(path.join(chatDir(h.dataDir, "chat1"), "config", "mcp_config.json"), "utf8"));
	assert.equal(config.mcpServers[MCP_SERVER_NAME].headers.Authorization, "Bearer tok-2");
});

test("prompt routes updates and permissions to that turn's hooks only", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	const live = await h.sessions.acquire(h.spec("chat1"));
	const agy = h.spawned[0]!;
	agy.onPrompt = (message, a) => {
		a.write({ method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } });
		a.write({ id: "perm", method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { title: "MCP Tool quiz" }, options: [{ optionId: "ok", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
		setTimeout(() => a.answer(message.id, { stopReason: "end_turn" }), 5);
	};
	const kinds: string[] = [];
	const result = await live.prompt([{ type: "text", text: "go" }], {
		onUpdate: (update) => kinds.push(update.sessionUpdate),
		onPermission: (request) => (request.toolCall.title === "MCP Tool quiz" ? "allow" : "reject"),
	});
	assert.equal(result.stopReason, "end_turn");
	assert.deepEqual(kinds, ["agent_message_chunk"]);
	assert.deepEqual(agy.received.find((m) => m.id === "perm")?.result, { outcome: { outcome: "selected", optionId: "ok" } });
});

test("an idle process is stopped, and the next turn resumes it", async (t) => {
	const h = await harness({ idleMs: 20 });
	t.after(h.cleanup);
	const live = await h.sessions.acquire(h.spec("chat1"));
	await live.prompt([{ type: "text", text: "go" }], noHooks);
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(h.spawned[0]!.killed, true);
	assert.equal(h.sessions.isLive("chat1"), false);
	await h.sessions.acquire(h.spec("chat1"));
	assert.deepEqual(h.spawned[1]!.methods(), ["initialize", "session/load"]);
});

test("a missing agy binary is a typed error", async (t) => {
	const h = await harness({ binary: null });
	t.after(h.cleanup);
	await assert.rejects(h.sessions.acquire(h.spec("chat1")), AgyNotInstalledError);
});

test("close ends the session in agy and kills the process", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	await h.sessions.acquire(h.spec("chat1"));
	await h.sessions.close("chat1");
	assert.equal(h.spawned[0]!.methods().includes("session/close"), true);
	assert.equal(h.spawned[0]!.killed, true);
});

test("resolveAgyBinary finds agy on PATH, then in %LOCALAPPDATA%\\agy\\bin on Windows", () => {
	const onPath = resolveAgyBinary({
		env: { PATH: "C:\\tools;C:\\bin" },
		platform: "win32",
		homeDir: "C:\\Users\\me",
		cwd: "C:\\",
		isExecutable: (p) => p === "C:\\bin\\agy.exe",
	});
	assert.equal(onPath, "C:\\bin\\agy.exe");
	const installed = resolveAgyBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\me",
		cwd: "C:\\",
		isExecutable: (p) => p === "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe",
	});
	assert.equal(installed, "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe");
	const posix = resolveAgyBinary({ env: { PATH: "" }, platform: "linux", homeDir: "/home/me", cwd: "/", isExecutable: (p) => p === "/home/me/.local/bin/agy" });
	assert.equal(posix, "/home/me/.local/bin/agy");
	assert.equal(resolveAgyBinary({ env: {}, platform: "linux", homeDir: "/home/me", cwd: "/", isExecutable: () => false }), null);
});

test("a new tool set (phase change) restarts the process and resumes the same session", async (t) => {
	const h = await harness();
	t.after(h.cleanup);
	await h.sessions.acquire(h.spec("chat1"));
	const live = await h.sessions.acquire(h.spec("chat1", { toolsSignature: "tools-b" }));
	assert.equal(h.spawned.length, 2);
	assert.equal(h.spawned[0]!.killed, true);
	assert.equal(live.sessionId, "sess-1");
	assert.deepEqual(h.spawned[1]!.methods(), ["initialize", "session/load"]);
});
