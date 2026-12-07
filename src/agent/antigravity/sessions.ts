import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { externalCliEnv } from "../../core/auth-env.ts";
import {
	AcpClient,
	type AcpConfigOption,
	type AcpContentBlock,
	type AcpPermissionRequest,
	type AcpPromptResult,
	type AcpSpawn,
	type AcpUpdate,
} from "./acp-client.ts";

/**
 * One live `agy acp` process per active Antigravity chat (design B,
 * docs/antigravity.md).
 *
 * Each chat gets its own gemini dir, data/antigravity/<chatId>/:
 *  - config/mcp_config.json points agy at this chat's LearnHarness MCP
 *    endpoint (rewritten before every spawn: the port and token change
 *    with each server start);
 *  - workspace/ is the session cwd, kept stable so `session/load` finds
 *    the session again after a restart.
 *
 * A process idles out after LIVE_IDLE_MS; the next turn spawns a fresh one
 * and resumes with `session/load`, agy's own persistence. LearnHarness
 * never replays history into agy.
 */

export const LIVE_IDLE_MS = 10 * 60_000;

/** agy's name for LearnHarness's MCP server in mcp_config.json. */
export const MCP_SERVER_NAME = "learnharness";

/** A held MCP call (a long tool) must outlast agy's default tool timeout. */
export const MCP_TIMEOUT_SECONDS = 30 * 60;

export type AgyMcpEndpoint = { url: string; token: string };

export type AgySessionSpec = {
	chatId: string;
	/** The session id stored on the chat, if agy already created one. */
	storedSessionId: string | undefined;
	/** Used only when a new session is created. */
	systemPromptAppend: string;
	/** agy config values: "model" (e.g. "gemini-4-neon") and "thought_level". */
	config: Record<string, string>;
	mcp: AgyMcpEndpoint;
	/** The served tool set's signature (mcp-server.ts): agy lists tools only at
	 *  startup, so a different set needs a fresh process. */
	toolsSignature: string;
	/** Persists a newly created session id on the chat. */
	onSessionCreated: (sessionId: string) => void;
};

export type AgyTurnHooks = {
	onUpdate: (update: AcpUpdate) => void;
	onPermission: (request: AcpPermissionRequest) => "allow" | "reject";
};

export type AgyLiveSession = {
	readonly chatId: string;
	readonly sessionId: string;
	/** True when this acquire resumed a stored session (not created one). */
	readonly resumed: boolean;
	prompt(blocks: AcpContentBlock[], hooks: AgyTurnHooks): Promise<AcpPromptResult>;
	cancel(): void;
};

type Live = {
	client: AcpClient;
	sessionId: string;
	mcpKey: string;
	config: Record<string, string>;
	hooks: AgyTurnHooks | null;
	idle: ReturnType<typeof setTimeout> | undefined;
};

export type AgySessionsOptions = {
	binary: () => string | null;
	dataDir: string;
	idleMs?: number;
	spawn?: AcpSpawn;
	env?: () => NodeJS.ProcessEnv;
	onStderr?: (chatId: string, chunk: string) => void;
};

export class AgyNotInstalledError extends Error {
	constructor() {
		super("Antigravity CLI (agy) was not found");
		this.name = "AgyNotInstalledError";
	}
}

/** The mcp_config.json body for one chat. Pure. */
export function mcpConfigFor(endpoint: AgyMcpEndpoint): string {
	return JSON.stringify({
		mcpServers: {
			[MCP_SERVER_NAME]: {
				type: "http",
				url: endpoint.url,
				headers: { Authorization: `Bearer ${endpoint.token}` },
				timeoutSeconds: MCP_TIMEOUT_SECONDS,
			},
		},
	}, null, 2);
}

const CHAT_ID = /^[A-Za-z0-9_-]+$/;

export function chatDir(dataDir: string, chatId: string): string {
	if (!CHAT_ID.test(chatId)) throw new Error(`Invalid chat id for an Antigravity session: ${chatId}`);
	return path.join(dataDir, "antigravity", chatId);
}

/** Deletes a chat's gemini dir (agy's own conversation store, logs and MCP
 *  config). A missing dir is fine. The retries cover Windows, where an agy
 *  process that was just killed can hold its sqlite files a moment longer. */
export async function removeAgyChatDir(dataDir: string, chatId: string): Promise<void> {
	await rm(chatDir(dataDir, chatId), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Deletes the gemini dir of every chat `keep` rejects (the chat is gone or
 *  left Antigravity). Names starting with "_" (the model catalog cache) and
 *  names that are not chat ids are left alone. Returns the removed ids. */
export async function sweepAgyChatDirs(dataDir: string, keep: (chatId: string) => boolean): Promise<string[]> {
	let names: string[];
	try {
		names = (await readdir(path.join(dataDir, "antigravity"), { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const removed: string[] = [];
	for (const name of names) {
		if (name.startsWith("_") || !CHAT_ID.test(name) || keep(name)) continue;
		await removeAgyChatDir(dataDir, name);
		removed.push(name);
	}
	return removed;
}

export class AgySessions {
	private readonly live = new Map<string, Live>();
	private readonly starting = new Map<string, Promise<Live>>();

	constructor(private readonly options: AgySessionsOptions) {}

	/** The live (or freshly started/resumed) session for a chat. */
	async acquire(spec: AgySessionSpec): Promise<AgyLiveSession> {
		const mcpKey = `${spec.mcp.url} ${spec.mcp.token} ${spec.toolsSignature}`;
		let live = this.live.get(spec.chatId);
		// A new MCP endpoint (server restart) or tool set (phase change) needs
		// a new process: agy reads mcp_config.json and lists tools only at
		// startup. The new process resumes the same session.
		if (live && (!live.client.running || live.mcpKey !== mcpKey)) {
			this.stop(spec.chatId);
			live = undefined;
		}
		let resumed = false;
		if (!live) {
			let starting = this.starting.get(spec.chatId);
			if (!starting) {
				starting = this.start(spec, mcpKey);
				this.starting.set(spec.chatId, starting);
			}
			try {
				live = await starting;
			} finally {
				this.starting.delete(spec.chatId);
			}
			resumed = spec.storedSessionId === live.sessionId;
		}
		clearTimeout(live.idle);
		live.idle = undefined;
		await this.applyConfig(live, spec.config);
		const current = live;
		return {
			chatId: spec.chatId,
			sessionId: current.sessionId,
			resumed,
			prompt: async (blocks, hooks) => {
				current.hooks = hooks;
				try {
					return await current.client.prompt(current.sessionId, blocks);
				} finally {
					current.hooks = null;
					this.armIdle(spec.chatId, current);
				}
			},
			cancel: () => current.client.cancel(current.sessionId),
		};
	}

	/** Ends a chat's agy session for good (the chat left Antigravity). */
	async close(chatId: string): Promise<void> {
		const live = this.live.get(chatId);
		if (!live) return;
		try {
			await live.client.closeSession(live.sessionId);
		} catch {
			/* closing is best effort; the process goes either way */
		}
		this.stop(chatId);
	}

	/** Kills a chat's process; its session stays resumable. */
	stop(chatId: string): void {
		const live = this.live.get(chatId);
		if (!live) return;
		clearTimeout(live.idle);
		this.live.delete(chatId);
		live.client.kill();
	}

	stopAll(): void {
		for (const chatId of [...this.live.keys()]) this.stop(chatId);
	}

	isLive(chatId: string): boolean {
		return this.live.get(chatId)?.client.running === true;
	}

	private async start(spec: AgySessionSpec, mcpKey: string): Promise<Live> {
		const binary = this.options.binary();
		if (!binary) throw new AgyNotInstalledError();
		const dir = chatDir(this.options.dataDir, spec.chatId);
		const workspace = path.join(dir, "workspace");
		await mkdir(path.join(dir, "config"), { recursive: true });
		await mkdir(workspace, { recursive: true });
		await writeFile(path.join(dir, "config", "mcp_config.json"), mcpConfigFor(spec.mcp), { mode: 0o600 });

		let live: Live | undefined;
		const client = new AcpClient({
			command: binary,
			args: ["acp", "--disable-telemetry", "--include-default-customizations=false", "--gemini-dir", dir],
			cwd: workspace,
			env: (this.options.env ?? externalCliEnv)(),
			spawn: this.options.spawn,
			onUpdate: (_sessionId, update) => live?.hooks?.onUpdate(update),
			onPermission: (request) => live?.hooks?.onPermission(request) ?? "reject",
			onStderr: (chunk) => this.options.onStderr?.(spec.chatId, chunk),
			onExit: () => {
				if (live && this.live.get(spec.chatId) === live) {
					clearTimeout(live.idle);
					this.live.delete(spec.chatId);
				}
			},
		});
		try {
			const caps = await client.start();
			let sessionId: string;
			let configOptions: AcpConfigOption[];
			if (spec.storedSessionId && caps.loadSession) {
				({ sessionId, configOptions } = await client.loadSession(spec.storedSessionId, workspace));
			} else {
				({ sessionId, configOptions } = await client.newSession(workspace, spec.systemPromptAppend));
				spec.onSessionCreated(sessionId);
			}
			const config = Object.fromEntries(configOptions.filter((o) => typeof o.currentValue === "string").map((o) => [o.id, o.currentValue as string]));
			live = { client, sessionId, mcpKey, config, hooks: null, idle: undefined };
			this.live.set(spec.chatId, live);
			return live;
		} catch (error) {
			client.kill();
			throw error;
		}
	}

	private async applyConfig(live: Live, wanted: Record<string, string>): Promise<void> {
		for (const [configId, value] of Object.entries(wanted)) {
			if (live.config[configId] === value) continue;
			await live.client.setConfigOption(live.sessionId, configId, value);
			live.config[configId] = value;
		}
	}

	private armIdle(chatId: string, live: Live): void {
		clearTimeout(live.idle);
		live.idle = setTimeout(() => {
			if (this.live.get(chatId) === live) this.stop(chatId);
		}, this.options.idleMs ?? LIVE_IDLE_MS);
		(live.idle as { unref?: () => void }).unref?.();
	}
}
