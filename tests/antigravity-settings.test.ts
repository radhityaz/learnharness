/**
 * Antigravity settings (design B, step 6 + Antigravity mode): the
 * `antigravity` section (switch, new-chat model, side-question model), "no
 * slot holds agy", new chats stamped from Antigravity mode, the
 * new-chat-only rule at the per-chat picker, side-question resolution for
 * agy chats, and the /api/antigravity status/refresh seam.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-settings-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
mkdirSync(join(testData, "antigravity"), { recursive: true });
writeFileSync(join(testData, "antigravity", "models.json"), JSON.stringify([{ id: "gemini-4-neon", name: "Gemini 4 Neon" }]));

const { SETTINGS_FILE } = await import("../config.ts");
const { PUT: putSection } = await import("../app/api/settings/[section]/route.ts");
const { PUT: putChatSettings } = await import("../app/api/chats/[id]/settings/route.ts");
const { POST: createChatRoute } = await import("../app/api/chats/route.ts");
const { newChatModel } = await import("../src/server/antigravity-config.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { resolveSideQuestionSpec } = await import("../src/core/settings-resolution.ts");
const { antigravityLocked, ANTIGRAVITY_NEW_CHAT_ONLY } = await import("../src/core/antigravity.ts");
const { parseAgentSettingsBody, parseAntigravitySettingsBody, parseModelsSettingsBody } = await import("../src/server/settings-body.ts");
const { antigravityResponse, refreshAntigravityModels } = await import("../src/server/antigravity.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { chatStore } = await import("../src/store/chats.ts");

const AGY = { provider: "antigravity", id: "gemini-4-neon" };
const HAIKU = { provider: "claude-code", id: "haiku" };

/** Antigravity and Claude Code switched on, both binaries "installed". */
function setup(t: TestContext, extra: Record<string, unknown> = {}) {
	const previous = readSettings();
	const path = process.env.PATH;
	const dir = mkdtempSync(join(tmpdir(), "agy-settings-bin-"));
	// Never executed: only installation discovery observes these markers.
	for (const name of ["agy", "claude"]) writeFileSync(join(dir, process.platform === "win32" ? `${name}.exe` : name), "", { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
	t.after(() => {
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
		if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1, antigravity: { enabled: true }, claudeCode: { enabled: true }, ...extra });
}

function saveSection(section: string, body: unknown) {
	return putSection(new Request(`http://test/api/settings/${section}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section }) });
}

function pickChatModel(chatId: string, model: { provider: string; id: string }) {
	return putChatSettings(new Request(`http://test/api/chats/${chatId}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }) }),
		{ params: Promise.resolve({ id: chatId }) });
}

function assistantFrom(provider: string) {
	return {
		role: "assistant", id: `a-${provider}`, content: [{ type: "text", text: "hi" }], api: "x", provider, model: "m",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 1,
	} as never;
}

test("the antigravity section parses strictly; its side-question model is never agy", () => {
	assert.deepEqual(parseAntigravitySettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(parseAntigravitySettingsBody({ enabled: true, sideQuestion: { model: HAIKU, thinkingLevel: "low" } }),
		{ ok: true, settings: { enabled: true, sideQuestion: { model: HAIKU, thinkingLevel: "low" } } });
	assert.deepEqual(parseAntigravitySettingsBody({ enabled: true, newChat: { model: AGY, thinkingLevel: "low" } }),
		{ ok: true, settings: { enabled: true, newChat: { model: AGY, thinkingLevel: "low" } } });
	for (const raw of [null, [], "on", { enabled: "true" }, { sideQuestion: "x" }, { sideQuestion: { model: { provider: "p" } } }, { newChat: { model: HAIKU } }, { newChat: { thinkingLevel: "low" } }]) {
		assert.equal(parseAntigravitySettingsBody(raw).ok, false, JSON.stringify(raw));
	}
	const agy = parseAntigravitySettingsBody({ sideQuestion: { model: AGY } });
	assert.equal(agy.ok, false);
	assert.match((agy as { error: string }).error, /sideQuestion cannot use an Antigravity model/);
	// A stored agy side-question model (hand-edited) is dropped on read.
	assert.deepEqual(sanitizeUserSettings({ version: 1, antigravity: { enabled: true, sideQuestion: { model: AGY } } })?.antigravity, { enabled: true });
	assert.deepEqual(sanitizeUserSettings({ version: 1, antigravity: { sideQuestion: { model: HAIKU }, junk: 1 } })?.antigravity, { sideQuestion: { model: HAIKU } });
	assert.deepEqual(sanitizeUserSettings({ version: 1, antigravity: "on" })?.antigravity, {});
	// newChat is always agy; a non-agy one is dropped.
	assert.deepEqual(sanitizeUserSettings({ version: 1, antigravity: { newChat: { model: AGY } } })?.antigravity, { newChat: { model: AGY } });
	assert.deepEqual(sanitizeUserSettings({ version: 1, antigravity: { newChat: { model: HAIKU } } })?.antigravity, {});
	// No slot holds agy (a stored one from before Antigravity mode is dropped).
	assert.deepEqual(sanitizeUserSettings({ version: 1, models: { strong: { model: AGY, thinkingLevel: "low" }, cheap: { model: HAIKU } } })?.models,
		{ strong: { thinkingLevel: "low" }, cheap: { model: HAIKU } });
});

test("Antigravity is refused in every slot and background role (it runs only through Antigravity mode)", () => {
	for (const slot of ["strong", "cheap", "vision"]) {
		const verdict = parseModelsSettingsBody({ [slot]: { model: AGY } });
		assert.equal(verdict.ok, false, slot);
		assert.match((verdict as { error: string }).error, new RegExp(`slot "${slot}" cannot use an Antigravity model`));
	}
	for (const role of ["researcher", "sideQuestion"]) {
		assert.equal(parseAgentSettingsBody({ models: { [role]: { model: AGY } } }).ok, false, role);
	}
	assert.equal(parseAgentSettingsBody({ models: { researcher: { model: HAIKU } } }).ok, true);
});

test("the section route checks the new-chat and side-question models against the catalog and keeps the switch", async (t) => {
	setup(t);
	const ok = await saveSection("antigravity", { enabled: true, sideQuestion: { model: HAIKU } });
	assert.equal(ok.status, 200);
	assert.deepEqual(readSettings()?.antigravity, { enabled: true, sideQuestion: { model: HAIKU } });
	const unknown = await saveSection("antigravity", { enabled: true, sideQuestion: { model: { provider: "claude-code", id: "nope" } } });
	assert.equal(unknown.status, 400);
	assert.equal((await saveSection("antigravity", { enabled: true, sideQuestion: { model: AGY } })).status, 400);
	assert.equal((await saveSection("models", { strong: { model: AGY } })).status, 400);
	assert.equal((await saveSection("models", { strong: { model: HAIKU }, cheap: { model: AGY } })).status, 400);
	assert.equal((await saveSection("antigravity", { enabled: true, newChat: { model: AGY, thinkingLevel: "low" } })).status, 200);
	assert.deepEqual(readSettings()?.antigravity, { enabled: true, newChat: { model: AGY, thinkingLevel: "low" } });
	assert.equal((await saveSection("antigravity", { enabled: true, newChat: { model: { provider: "antigravity", id: "nope" } } })).status, 400);
	assert.equal((await saveSection("antigravity", { enabled: true, newChat: { model: HAIKU } })).status, 400);
	// Switching off keeps the side-question choice.
	assert.equal((await saveSection("antigravity", { enabled: false, sideQuestion: { model: HAIKU } })).status, 200);
	assert.deepEqual(readSettings()?.antigravity, { enabled: false, sideQuestion: { model: HAIKU } });
});

test("a chat another provider answered can't move to Antigravity; a fresh or agy chat can", async (t) => {
	setup(t);
	assert.equal(antigravityLocked({ messages: [] }), false);
	assert.equal(antigravityLocked({ messages: [assistantFrom("antigravity")] }), false);
	assert.equal(antigravityLocked({ messages: [assistantFrom("claude-code")] }), true);
	assert.equal(antigravityLocked({ messages: [assistantFrom("claude-code")], antigravity: { sessionId: "s", deliveredThrough: null, phase: null } }), false,
		"a chat that started on agy may come back");

	const fresh = chatStore.createChat("fresh");
	assert.equal((await pickChatModel(fresh.id, AGY)).status, 200);
	assert.deepEqual(chatStore.getChat(fresh.id)?.settings?.model, AGY);

	const answered = chatStore.createChat("answered");
	chatStore.saveMessages(answered.id, [assistantFrom("claude-code")]);
	const refused = await pickChatModel(answered.id, AGY);
	assert.equal(refused.status, 400);
	assert.deepEqual(await refused.json(), { code: "antigravity-new-chat-only", error: ANTIGRAVITY_NEW_CHAT_ONLY });
	assert.equal((await pickChatModel(answered.id, HAIKU)).status, 200, "other providers stay pickable");
});

test("side questions in agy chats use their own model, else the cheap slot; other chats are unchanged", () => {
	const cheap = { model: HAIKU, thinkingLevel: "low" as const };
	const record = { version: 1, models: { cheap }, agent: { models: { sideQuestion: { model: { provider: "x", id: "y" } } } } };
	assert.deepEqual(resolveSideQuestionSpec({ model: AGY }, record), { provider: "claude-code", id: "haiku", thinkingLevel: "low" },
		"unset → cheap slot; agent.models.sideQuestion does not apply");
	const own = { ...record, antigravity: { sideQuestion: { model: { provider: "claude-code", id: "sonnet" }, thinkingLevel: "high" as const } } };
	assert.deepEqual(resolveSideQuestionSpec({ model: AGY }, own), { provider: "claude-code", id: "sonnet", thinkingLevel: "high" });
	assert.equal(resolveSideQuestionSpec({ model: AGY }, { version: 1 }), null, "no cheap slot → not configured");
	assert.deepEqual(resolveSideQuestionSpec({ model: HAIKU }, own), { provider: "x", id: "y", thinkingLevel: undefined }, "non-agy chats keep the old chain");
});

test("/api/antigravity: same-origin only, off → 403, GET reports status, POST refreshes", async () => {
	const status = { installed: true, models: [{ id: "m", name: "M" }], updatedAt: null };
	const request = (method: string, headers: Record<string, string> = {}) =>
		new Request("http://localhost/api/antigravity", { method, headers: { "x-learnharness-antigravity": "1", ...headers } });
	let refreshed = 0;
	const deps = { enabled: () => true, status: () => status, refresh: async () => { refreshed++; } };

	assert.equal((await antigravityResponse(new Request("http://localhost/api/antigravity"), deps)).status, 403, "intent header required");
	assert.equal((await antigravityResponse(request("GET", { "sec-fetch-site": "cross-site" }), deps)).status, 403);
	assert.equal((await antigravityResponse(request("POST"), deps)).status, 403, "POST needs a same-origin Origin");
	assert.equal((await antigravityResponse(request("GET"), { ...deps, enabled: () => false })).status, 403);
	assert.equal(refreshed, 0);

	const got = await antigravityResponse(request("GET"), deps);
	assert.equal(got.status, 200);
	assert.deepEqual(await got.json(), status);
	assert.equal(refreshed, 0, "GET never spawns agy");

	const posted = await antigravityResponse(request("POST", { origin: "http://localhost" }), deps);
	assert.equal(posted.status, 200);
	assert.equal(refreshed, 1);

	const failed = await antigravityResponse(request("POST", { origin: "http://localhost" }), { ...deps, refresh: async () => { throw new Error("no login"); } });
	assert.equal(failed.status, 502);
	const body = await failed.json() as { error: string; status: unknown };
	assert.match(body.error, /no login/);
	assert.deepEqual(body.status, status);
});

test("a second refresh joins the running one; a missing binary fails without spawning", async () => {
	let calls = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const refresh = async () => { calls++; await gate; return [{ id: "m", name: "M" }]; };
	const first = refreshAntigravityModels(testData, () => "agy", refresh);
	const second = refreshAntigravityModels(testData, () => "agy", refresh);
	release();
	assert.deepEqual(await first, await second);
	assert.equal(calls, 1);
	await assert.rejects(refreshAntigravityModels(testData, () => null, refresh), /not found/);
	assert.equal(calls, 1);
});

test("Antigravity mode: new chats start on the chosen agy model; off or unset → the strong slot", async (t) => {
	const strong = { model: HAIKU, thinkingLevel: "low" as const };
	const newChat = { model: AGY, thinkingLevel: "high" as const };
	const installed = () => true;
	assert.deepEqual(newChatModel({ version: 1, models: { strong }, antigravity: { enabled: true, newChat } }, installed), newChat);
	assert.deepEqual(newChatModel({ version: 1, models: { strong }, antigravity: { enabled: false, newChat } }, installed), strong, "switch off");
	assert.deepEqual(newChatModel({ version: 1, models: { strong }, antigravity: { enabled: true, newChat } }, () => false), strong, "agy not installed");
	assert.deepEqual(newChatModel({ version: 1, models: { strong }, antigravity: { enabled: true } }, installed), strong, "no agy model chosen");
	assert.equal(newChatModel({ version: 1, antigravity: { enabled: false } }, installed), undefined);

	const create = async (kind?: string) => {
		const response = await createChatRoute(new Request("http://test/api/chats", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "mode", ...(kind ? { kind } : {}) }) }));
		const { id } = await response.json() as { id: string };
		return chatStore.getChat(id)?.settings;
	};
	setup(t, { models: { strong }, antigravity: { enabled: true, newChat } });
	assert.deepEqual(await create(), newChat);
	assert.deepEqual(await create("practice"), newChat, "practice sessions too");
	writeSettings({ ...readSettings()!, antigravity: { enabled: false, newChat } });
	assert.deepEqual(await create(), strong);
});
