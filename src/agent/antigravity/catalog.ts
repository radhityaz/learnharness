import { mkdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { externalCliEnv } from "../../core/auth-env.ts";
import { AcpClient, type AcpSpawn } from "./acp-client.ts";

/**
 * The Antigravity model list (design B). agy reports its models only as a
 * session's "model" config option, so the list is read once from a
 * throwaway session (in its own gemini dir, with no MCP servers) when the
 * user turns Antigravity on or presses Refresh, and cached in
 * data/antigravity/models.json. Server starts read the cache; nothing
 * spawns agy until the user asks.
 */

export type AgyCatalogEntry = { id: string; name: string };

const CACHE_KEY = Symbol.for("learnharness.antigravity.catalog");
const memo = globalThis as typeof globalThis & { [CACHE_KEY]?: Map<string, AgyCatalogEntry[]> };

export function agyCatalogFile(dataDir: string): string {
	return path.join(dataDir, "antigravity", "models.json");
}

function parseCatalog(raw: unknown): AgyCatalogEntry[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((entry) => {
		const e = entry as { id?: unknown; name?: unknown } | null;
		return e && typeof e.id === "string" && e.id ? [{ id: e.id, name: typeof e.name === "string" && e.name ? e.name : e.id }] : [];
	});
}

/** The cached list; empty when agy's models were never read. */
export function readAgyCatalog(dataDir: string): AgyCatalogEntry[] {
	const cache = (memo[CACHE_KEY] ??= new Map());
	const hit = cache.get(dataDir);
	if (hit) return hit;
	let entries: AgyCatalogEntry[] = [];
	try {
		entries = parseCatalog(JSON.parse(readFileSync(agyCatalogFile(dataDir), "utf-8")));
	} catch {
		/* no cache yet, or unreadable: no models */
	}
	cache.set(dataDir, entries);
	return entries;
}

export type RefreshAgyCatalogOptions = {
	binary: string;
	dataDir: string;
	spawn?: AcpSpawn;
	env?: () => NodeJS.ProcessEnv;
};

/** Reads agy's model list from a throwaway session and caches it. */
export async function refreshAgyCatalog(options: RefreshAgyCatalogOptions): Promise<AgyCatalogEntry[]> {
	const dir = path.join(options.dataDir, "antigravity", "_catalog");
	const workspace = path.join(dir, "workspace");
	await mkdir(path.join(dir, "config"), { recursive: true });
	await mkdir(workspace, { recursive: true });
	await writeFile(path.join(dir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: {} }, null, 2));
	const client = new AcpClient({
		command: options.binary,
		args: ["acp", "--disable-telemetry", "--include-default-customizations=false", "--gemini-dir", dir],
		cwd: workspace,
		env: (options.env ?? externalCliEnv)(),
		spawn: options.spawn,
		onUpdate: () => {},
		onPermission: () => "reject",
	});
	let entries: AgyCatalogEntry[];
	try {
		await client.start();
		const session = await client.newSession(workspace, "");
		const option = session.configOptions.find((o) => o.id === "model");
		entries = parseCatalog((option?.options ?? []).map((o) => ({ id: o.value, name: o.name })));
		try {
			await client.closeSession(session.sessionId);
		} catch {
			/* the throwaway session may stay on disk */
		}
	} finally {
		client.kill();
	}
	if (entries.length === 0) throw new Error("Antigravity reported no models");
	mkdirSync(path.dirname(agyCatalogFile(options.dataDir)), { recursive: true });
	await writeFile(agyCatalogFile(options.dataDir), JSON.stringify(entries, null, 2));
	(memo[CACHE_KEY] ??= new Map()).set(options.dataDir, entries);
	return entries;
}
