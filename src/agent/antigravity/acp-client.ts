import { spawn as spawnChild } from "node:child_process";
import type { Readable, Writable } from "node:stream";

/**
 * A client for Antigravity's ACP server (`agy acp`): newline-delimited
 * JSON-RPC 2.0 over the child's stdio (docs/antigravity.md).
 *
 * Design B (owner, 2026-12-03): agy owns the session and its history. This
 * client only creates, loads, prompts and cancels sessions; it never sends
 * a transcript. Session updates stream to `onUpdate`; permission requests
 * go to `onPermission`, which decides allow or reject per tool call.
 *
 * Probed facts (agy 1.5.22): protocolVersion 1; `session/new` accepts
 * `_meta.antigravity.systemPrompt.append`; `session/load` replays the
 * session's history as `session/update` notifications before it answers,
 * so those updates are dropped here, never forwarded.
 */

export const ACP_PROTOCOL_VERSION = 1;

/** Error codes this client reports itself (agy's own errors keep theirs). */
export const ACP_EXITED = -32099;
export const ACP_NOT_SUPPORTED = -32601;

export class AcpError extends Error {
	constructor(message: string, readonly code: number, readonly data?: unknown) {
		super(message);
		this.name = "AcpError";
	}
}

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string; data: string };

/** One `session/update` payload: `sessionUpdate` names its kind. */
export type AcpUpdate = { sessionUpdate: string } & Record<string, unknown>;

export type AcpPermissionOption = { optionId: string; kind: string; name?: string };

export type AcpToolCallInfo = {
	toolCallId?: string;
	title?: string;
	kind?: string;
	rawInput?: unknown;
} & Record<string, unknown>;

export type AcpPermissionRequest = {
	sessionId: string;
	toolCall: AcpToolCallInfo;
	options: AcpPermissionOption[];
};

export type AcpConfigOption = {
	id: string;
	name?: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: { value: string; name?: string }[];
};

export type AcpSessionInfo = {
	sessionId: string;
	configOptions: AcpConfigOption[];
};

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | (string & {});

export type AcpUsage = {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
};

export type AcpPromptResult = { stopReason: AcpStopReason; usage?: AcpUsage };

export type AcpCapabilities = {
	loadSession: boolean;
	closeSession: boolean;
	systemPromptAppend: boolean;
	images: boolean;
};

/** The child-process surface this client needs (a test seam). */
export type AcpChild = {
	stdin: Writable;
	stdout: Readable;
	stderr?: Readable | null;
	kill(): void;
	on(event: "exit", listener: (code: number | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
};

export type AcpSpawn = (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => AcpChild;

export type AcpClientOptions = {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	onUpdate: (sessionId: string, update: AcpUpdate) => void;
	onPermission: (request: AcpPermissionRequest) => "allow" | "reject";
	onExit?: (code: number | null) => void;
	onStderr?: (chunk: string) => void;
	spawn?: AcpSpawn;
};

type JsonRpcMessage = {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const defaultSpawn: AcpSpawn = (command, args, options) =>
	spawnChild(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Reads the capabilities LearnHarness relies on from an `initialize` result. Pure. */
export function readCapabilities(result: unknown): AcpCapabilities {
	const caps = record(record(result).agentCapabilities);
	const session = record(caps.sessionCapabilities);
	const prompt = record(caps.promptCapabilities);
	const antigravity = record(record(caps._meta).antigravity);
	return {
		loadSession: caps.loadSession === true || "load" in session,
		closeSession: "close" in session,
		systemPromptAppend: record(antigravity.systemPrompt).append === true,
		images: prompt.image === true,
	};
}

/** Picks the option for a decision: allow_once / reject_once, else any of the same family. Pure. */
export function pickPermissionOption(options: AcpPermissionOption[], decision: "allow" | "reject"): AcpPermissionOption | undefined {
	const exact = decision === "allow" ? "allow_once" : "reject_once";
	return options.find((option) => option.kind === exact) ?? options.find((option) => option.kind.startsWith(decision));
}

export class AcpClient {
	private child: AcpChild | null = null;
	private nextId = 1;
	private readonly pending = new Map<number | string, Pending>();
	/** Sessions being loaded: their replayed history is not forwarded. */
	private readonly loading = new Set<string>();
	private buffer = "";
	private exited = false;
	capabilities: AcpCapabilities = { loadSession: false, closeSession: false, systemPromptAppend: false, images: false };

	constructor(private readonly options: AcpClientOptions) {}

	get running(): boolean {
		return this.child !== null && !this.exited;
	}

	/** Spawns `agy acp` and runs `initialize`. */
	async start(): Promise<AcpCapabilities> {
		if (this.child) throw new Error("ACP client already started");
		const child = (this.options.spawn ?? defaultSpawn)(this.options.command, this.options.args, { cwd: this.options.cwd, env: this.options.env });
		this.child = child;
		child.stdout.setEncoding?.("utf8");
		child.stdout.on("data", (chunk: string | Buffer) => this.receive(String(chunk)));
		child.stderr?.on("data", (chunk: string | Buffer) => this.options.onStderr?.(String(chunk)));
		child.on("error", (error) => this.fail(new AcpError(`agy failed to start: ${error.message}`, ACP_EXITED)));
		child.on("exit", (code) => {
			this.fail(new AcpError(`agy exited (code ${code ?? "none"})`, ACP_EXITED));
			this.options.onExit?.(code);
		});
		const result = await this.request("initialize", {
			protocolVersion: ACP_PROTOCOL_VERSION,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "learnharness", version: "1" },
		});
		this.capabilities = readCapabilities(result);
		return this.capabilities;
	}

	async newSession(cwd: string, systemPromptAppend: string): Promise<AcpSessionInfo> {
		const result = record(await this.request("session/new", {
			cwd,
			mcpServers: [],
			_meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } },
		}));
		if (typeof result.sessionId !== "string") throw new AcpError("session/new returned no sessionId", -32603, result);
		return { sessionId: result.sessionId, configOptions: Array.isArray(result.configOptions) ? (result.configOptions as AcpConfigOption[]) : [] };
	}

	/** Resumes a stored session; its replayed history is dropped. */
	async loadSession(sessionId: string, cwd: string): Promise<AcpSessionInfo> {
		this.loading.add(sessionId);
		try {
			const result = record(await this.request("session/load", { sessionId, cwd, mcpServers: [] }));
			return { sessionId, configOptions: Array.isArray(result.configOptions) ? (result.configOptions as AcpConfigOption[]) : [] };
		} finally {
			this.loading.delete(sessionId);
		}
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		await this.request("session/set_config_option", { sessionId, configId, value });
	}

	async prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> {
		const result = record(await this.request("session/prompt", { sessionId, prompt }));
		return {
			stopReason: typeof result.stopReason === "string" ? result.stopReason : "end_turn",
			...(result.usage ? { usage: result.usage as AcpUsage } : {}),
		};
	}

	/** Asks agy to stop the running turn; its `session/prompt` then answers "cancelled". */
	cancel(sessionId: string): void {
		this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	async closeSession(sessionId: string): Promise<void> {
		if (!this.capabilities.closeSession) return;
		await this.request("session/close", { sessionId });
	}

	kill(): void {
		if (!this.child) return;
		this.child.kill();
		this.fail(new AcpError("agy was stopped", ACP_EXITED));
	}

	private request(method: string, params: unknown): Promise<unknown> {
		if (this.exited || !this.child) return Promise.reject(new AcpError(`agy is not running (${method})`, ACP_EXITED));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	private send(message: JsonRpcMessage): void {
		if (this.exited || !this.child) return;
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	private fail(error: AcpError): void {
		if (this.exited) return;
		this.exited = true;
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		let newline: number;
		while ((newline = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line) continue;
			let message: JsonRpcMessage;
			try {
				message = JSON.parse(line) as JsonRpcMessage;
			} catch {
				continue; // agy logs non-JSON lines on stdout at times
			}
			this.dispatch(message);
		}
	}

	private dispatch(message: JsonRpcMessage): void {
		if (message.method === undefined && message.id !== undefined) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.error) pending.reject(new AcpError(message.error.message, message.error.code, message.error.data));
			else pending.resolve(message.result);
			return;
		}
		if (message.method === "session/update") {
			const params = record(message.params);
			const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
			const update = record(params.update);
			if (typeof update.sessionUpdate !== "string" || this.loading.has(sessionId)) return;
			this.options.onUpdate(sessionId, update as AcpUpdate);
			return;
		}
		if (message.method === "session/request_permission" && message.id !== undefined) {
			const params = record(message.params);
			const request: AcpPermissionRequest = {
				sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
				toolCall: record(params.toolCall) as AcpToolCallInfo,
				options: Array.isArray(params.options) ? (params.options as AcpPermissionOption[]) : [],
			};
			let decision: "allow" | "reject" = "reject";
			try {
				decision = this.options.onPermission(request);
			} catch {
				decision = "reject";
			}
			const option = pickPermissionOption(request.options, decision);
			this.send({
				jsonrpc: "2.0",
				id: message.id,
				result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } },
			});
			return;
		}
		// Any other request from agy (fs/*, terminal/*): this client offers none.
		if (message.method !== undefined && message.id !== undefined)
			this.send({ jsonrpc: "2.0", id: message.id, error: { code: ACP_NOT_SUPPORTED, message: `${message.method} is not supported` } });
	}
}
