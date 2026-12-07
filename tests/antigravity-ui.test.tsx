/**
 * Antigravity mode in the UI: the draft model picker binds the agy
 * new-chat model while the switch is on (agy models only) and Strong
 * without agy while it is off; switching Antigravity on reads agy's models
 * once without a status read cancelling that refresh.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true, localStorage: { getItem: () => null, setItem() {} } });
installModalDom(dom);

const { ModelControl } = await import("../components/model-picker.tsx");
const { AntigravitySettingsGroup } = await import("../components/settings/antigravity-status.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { notifySettingsSaved } = await import("../components/settings-signal.ts");

const originalFetch = globalThis.fetch;
let root: Root | undefined, host: HTMLDivElement | undefined;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined; globalThis.fetch = originalFetch; });

async function mount(children: React.ReactNode) {
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<InteractionLayersProvider>{children}</InteractionLayersProvider>));
}
const byTest = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function click(element: HTMLElement | null) { assert(element); await act(async () => element.click()); }
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });

const entry = (provider: string, id: string, name: string) => ({ provider, id, name, reasoning: true, input: ["text"], supportedLevels: ["low", "high"], cost: null, contextWindow: null, maxTokens: null });
const CATALOG = {
	models: [entry("antigravity", "gemini-4-neon", "Gemini 4 Neon"), entry("antigravity", "gemini-4-carbon", "Gemini 4 Carbon"), entry("chatgpt", "gpt-6", "GPT 6")],
	defaults: null, rolePins: {}, slots: {}, providers: [],
};
const STRONG = { model: { provider: "chatgpt", id: "gpt-6" }, thinkingLevel: "high" };

type Call = { url: string; method: string; body?: unknown };
function serve(antigravity: Record<string, unknown>) {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input), method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ url, method, body });
		if (url === "/api/models") return Response.json(CATALOG);
		if (url === "/api/settings") return Response.json({ settings: { version: 1, models: { strong: STRONG }, antigravity } });
		if (url === "/api/settings/antigravity" && method === "PUT") return Response.json({ settings: { version: 1, antigravity: body } });
		throw new Error(`unexpected request ${method} ${url}`);
	}) as typeof fetch;
	return calls;
}
const options = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="model-option-"]')].map((el) => el.dataset.testid);

test("Antigravity mode on: the draft picker shows and writes the agy new-chat model, agy models only", async () => {
	const calls = serve({ enabled: true, newChat: { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "low" } });
	await mount(<ModelControl />);
	await settle();
	assert.match(byTest("stats-model")!.textContent!, /neon/i);
	await click(byTest("stats-model"));
	assert.deepEqual(options(), ["model-option-gemini-4-carbon", "model-option-gemini-4-neon"]);
	assert.match(document.body.textContent!, /Antigravity — the default for new sessions/);
	await click(byTest("model-option-gemini-4-carbon"));
	await settle();
	const put = calls.find((c) => c.method === "PUT");
	assert.equal(put?.url, "/api/settings/antigravity");
	assert.deepEqual(put?.body, { enabled: true, newChat: { model: { provider: "antigravity", id: "gemini-4-carbon" }, thinkingLevel: "low" } });
	assert.ok(!calls.some((c) => c.url === "/api/settings/models"), "Strong is untouched");
});

test("a catalog reload keeps the draft picker on the agy model (no flip back to Strong)", async () => {
	serve({ enabled: true, newChat: { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "low" } });
	await mount(<ModelControl />);
	await settle();
	let release!: () => void;
	const reloaded = new Promise<void>((resolve) => { release = resolve; });
	const served = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input) === "/api/models") { await reloaded; }
		return served(input, init);
	}) as typeof fetch;
	// A connection change clears the cached catalog while it reloads.
	await act(async () => notifySettingsSaved("keys"));
	await settle();
	assert.match(byTest("stats-model")!.textContent!, /neon/i);
	release();
	await settle();
	assert.match(byTest("stats-model")!.textContent!, /neon/i);
});

test("Antigravity mode on without a chosen model shows Strong; off hides agy models", async () => {
	serve({ enabled: true });
	await mount(<ModelControl />);
	await settle();
	assert.match(byTest("stats-model")!.textContent!, /gpt/i, "unset → new chats use Strong");
	await act(async () => root!.unmount());
	host!.remove();

	serve({ enabled: false, newChat: { model: { provider: "antigravity", id: "gemini-4-neon" } } });
	await mount(<ModelControl />);
	await settle();
	assert.match(byTest("stats-model")!.textContent!, /gpt/i);
	await click(byTest("stats-model"));
	assert.deepEqual(options(), ["model-option-gpt-6"]);
	assert.match(document.body.textContent!, /Strong tier — the default for new sessions/);
});

test("switching Antigravity on reads agy's models once; the status read does not cancel it", async () => {
	let enabled = false;
	let release!: () => void;
	const refreshed = new Promise<void>((resolve) => { release = resolve; });
	const aborted: string[] = [];
	const calls: Call[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input), method = init?.method ?? "GET";
		calls.push({ url, method });
		init?.signal?.addEventListener("abort", () => aborted.push(`${method} ${url}`));
		if (url === "/api/models") return Response.json(CATALOG);
		if (url === "/api/settings") return Response.json({ settings: { version: 1, antigravity: { enabled } } });
		if (url === "/api/settings/antigravity") { enabled = true; return Response.json({ settings: { version: 1, antigravity: { enabled } } }); }
		if (url === "/api/antigravity" && method === "POST") {
			await refreshed;
			return Response.json({ installed: true, models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }], updatedAt: null });
		}
		if (url === "/api/antigravity") return Response.json({ installed: true, models: [], updatedAt: null });
		throw new Error(`unexpected request ${method} ${url}`);
	}) as typeof fetch;
	await mount(<AntigravitySettingsGroup />);
	await settle();
	await click(document.querySelector<HTMLElement>('[role="switch"]'));
	await settle();
	assert.equal(byTest("antigravity-status")!.textContent, "Reading models from agy…");
	release();
	await settle();
	assert.deepEqual(aborted, []);
	assert.equal(calls.filter((c) => c.url === "/api/antigravity" && c.method === "POST").length, 1);
	assert.equal(byTest("antigravity-status")!.textContent, "Installed · 1 model");
});
