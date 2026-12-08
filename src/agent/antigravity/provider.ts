import { createProvider, type Api, type Model, type Provider, type StreamFunction } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";

import type { AgyCatalogEntry } from "./catalog.ts";
import { AGY_API, AGY_PROVIDER } from "./constants.ts";

/**
 * The `antigravity` provider in LearnHarness's model catalog (design B).
 *
 * It exists so the picker can list agy's models and the chat handler can
 * build the phase's ordinary agent (prompt, tools, hooks) around one. Its
 * stream is never used: an Antigravity chat runs on agy's own agent loop
 * (agy-agent.ts), so a pi call that reaches it is a wiring bug and fails.
 */

const SHARED_MODEL_FIELDS = {
	api: AGY_API,
	provider: AGY_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Placeholders, not prices: agy's own Google sign-in pays for its use.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// agy's thought_level values; it has no off switch.
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
	// agy manages its own context; these are display placeholders only.
	contextWindow: 1_000_000,
	maxTokens: 64_000,
} satisfies Omit<Model<Api>, "id" | "name">;

export function agyModels(entries: readonly AgyCatalogEntry[]): Model<Api>[] {
	return entries.map((entry) => ({ ...SHARED_MODEL_FIELDS, id: entry.id, name: entry.name }));
}

export const AGY_NO_PI_LOOP = "Antigravity chats run on agy's own agent loop, not through a model stream.";

const refuse: StreamFunction = (model) => lazyStream(model, async () => {
	throw new Error(AGY_NO_PI_LOOP);
});

/** The provider; its models follow the cached catalog on every read. */
export function createAgyProvider(catalog: () => readonly AgyCatalogEntry[]): Provider {
	const provider = createProvider({
		id: AGY_PROVIDER,
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: [],
		api: { stream: refuse, streamSimple: refuse },
	});
	return {
		...provider,
		getModels: () => agyModels(catalog()),
		getAllModels: () => agyModels(catalog()),
	};
}
