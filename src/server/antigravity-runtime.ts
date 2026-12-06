import { PATHS } from "../../config.ts";
import { getAgyBinary } from "../agent/antigravity/binary.ts";
import { createAgyToolHost, type AgyToolHost } from "../agent/antigravity/mcp-server.ts";
import { AgySessions } from "../agent/antigravity/sessions.ts";

/**
 * The process-wide Antigravity runtime (design B, docs/antigravity.md):
 * one AgySessions (one agy process per active chat) and one MCP tool host
 * per Antigravity chat. A chat's host lives as long as the server: agy's
 * process key includes the host's url and token, so a stable host lets a
 * chat's process survive from turn to turn.
 */

export type AntigravityRuntime = {
	sessions: Pick<AgySessions, "acquire" | "close" | "stop" | "stopAll">;
	/** The chat's tool host, created on first use. */
	hostFor(chatId: string): Promise<AgyToolHost>;
	/** Ends the chat's agy session for good and frees its host (the chat
	 *  left Antigravity or was deleted). */
	closeChat(chatId: string): Promise<void>;
};

function createRuntime(): AntigravityRuntime {
	const sessions = new AgySessions({
		binary: getAgyBinary,
		dataDir: PATHS.data,
		onStderr: (chatId, chunk) => {
			if (process.env.LH_AGY_STDERR === "1") console.error(`[agy ${chatId}] ${chunk.trimEnd()}`);
		},
	});
	const hosts = new Map<string, Promise<AgyToolHost>>();
	return {
		sessions,
		hostFor(chatId) {
			let host = hosts.get(chatId);
			if (!host) {
				host = createAgyToolHost();
				hosts.set(chatId, host);
				host.catch(() => hosts.delete(chatId));
			}
			return host;
		},
		async closeChat(chatId) {
			await sessions.close(chatId);
			const host = hosts.get(chatId);
			hosts.delete(chatId);
			if (host) await (await host).close();
		},
	};
}

const RUNTIME_KEY = Symbol.for("learnharness.antigravity.runtime");
const store = globalThis as typeof globalThis & { [RUNTIME_KEY]?: AntigravityRuntime };

/** The shared runtime (one per server process, across module instances). */
export function antigravityRuntime(): AntigravityRuntime {
	return (store[RUNTIME_KEY] ??= createRuntime());
}

/** Test seam: install a scripted runtime (null restores the real one). */
export function setAntigravityRuntime(runtime: AntigravityRuntime | null): void {
	if (runtime) store[RUNTIME_KEY] = runtime;
	else delete store[RUNTIME_KEY];
}
