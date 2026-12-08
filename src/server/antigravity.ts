import { statSync } from "node:fs";

import { PATHS } from "../../config.ts";
import type { AntigravityStatus } from "../core/antigravity.ts";
import { getAgyBinary } from "../agent/antigravity/binary.ts";
import { agyCatalogFile, readAgyCatalog, refreshAgyCatalog, type AgyCatalogEntry } from "../agent/antigravity/catalog.ts";
import { antigravityEnabled } from "./antigravity-config.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

/**
 * The Settings seam for Antigravity (design B, docs/antigravity.md):
 * GET reports whether agy is installed and what the cached model list
 * holds; POST re-reads the model list from agy. Neither checks agy's
 * Google sign-in: agy itself asks for it on first use.
 */

export const ANTIGRAVITY_REQUEST_HEADER = "x-learnharness-antigravity";

export function antigravityStatus(dataDir = PATHS.data, binary = getAgyBinary): AntigravityStatus {
	let updatedAt: string | null = null;
	try {
		updatedAt = statSync(agyCatalogFile(dataDir)).mtime.toISOString();
	} catch {
		/* never refreshed */
	}
	return { installed: binary() !== null, models: readAgyCatalog(dataDir), updatedAt };
}

const INFLIGHT_KEY = Symbol.for("learnharness.antigravity.refresh");
const inflight = globalThis as typeof globalThis & { [INFLIGHT_KEY]?: Promise<AgyCatalogEntry[]> };

/** One refresh at a time: a second press joins the running one. */
export function refreshAntigravityModels(
	dataDir = PATHS.data,
	binary = getAgyBinary,
	refresh: typeof refreshAgyCatalog = refreshAgyCatalog,
): Promise<AgyCatalogEntry[]> {
	const running = inflight[INFLIGHT_KEY];
	if (running) return running;
	const path = binary();
	if (!path) return Promise.reject(new Error("Antigravity (agy) was not found on this machine."));
	initAuthEnv();
	const next = refresh({ binary: path, dataDir }).finally(() => {
		if (inflight[INFLIGHT_KEY] === next) delete inflight[INFLIGHT_KEY];
	});
	inflight[INFLIGHT_KEY] = next;
	return next;
}

export type AntigravityRouteDeps = {
	enabled?: () => boolean;
	status?: () => AntigravityStatus;
	refresh?: () => Promise<unknown>;
};

/** Same-origin browser intent, not user authentication (as the Claude Code
 *  route). 403 while Antigravity is switched off. */
export async function antigravityResponse(request: Request, deps: AntigravityRouteDeps = {}): Promise<Response> {
	const enabled = deps.enabled ?? antigravityEnabled;
	const status = deps.status ?? (() => antigravityStatus());
	const refresh = deps.refresh ?? (() => refreshAntigravityModels());
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if ((request.method !== "GET" && request.method !== "POST") || !origin
		|| request.headers.get(ANTIGRAVITY_REQUEST_HEADER) !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (request.method === "POST" ? supplied !== origin : supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Antigravity checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "Antigravity is disabled." }, { status: 403, headers });
	if (request.method === "POST") {
		try {
			await refresh();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return Response.json({ error: `Could not read Antigravity's models: ${message}`, status: status() }, { status: 502, headers });
		}
	}
	return Response.json(status(), { headers });
}
