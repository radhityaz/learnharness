/**
 * Antigravity gemini dirs on disk (design B, docs/antigravity.md): a chat's
 * data/antigravity/<chatId>/ goes when the chat is deleted or leaves agy,
 * and a sweep at server start removes leftovers from chats that are gone
 * or no longer on Antigravity. The model catalog cache stays.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-cleanup-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { removeAgyChatDir, sweepAgyChatDirs } = await import("../src/agent/antigravity/sessions.ts");
const { antigravityRuntime, sweepAntigravityLeftovers } = await import("../src/server/antigravity-runtime.ts");
const { deleteChatSession } = await import("../src/server/chats.ts");
const { chatStore } = await import("../src/store/chats.ts");

const agyRoot = join(testData, "antigravity");

/** A gemini dir with a file in it, like agy leaves behind. */
function geminiDir(name: string): string {
	const dir = join(agyRoot, name);
	mkdirSync(join(dir, "antigravity-cli", "conversations"), { recursive: true });
	writeFileSync(join(dir, "antigravity-cli", "conversations", "session.db"), "x");
	return dir;
}

async function gone(dir: string): Promise<boolean> {
	for (let i = 0; i < 50 && existsSync(dir); i++) await sleep(20);
	return !existsSync(dir);
}

test("removeAgyChatDir deletes the dir and accepts a missing one", async () => {
	const dir = geminiDir("chat_remove_me");
	await removeAgyChatDir(testData, "chat_remove_me");
	assert.equal(existsSync(dir), false);
	await removeAgyChatDir(testData, "chat_never_existed");
	await assert.rejects(removeAgyChatDir(testData, "../escape"), /Invalid chat id/);
});

test("sweepAgyChatDirs keeps what keep() accepts, the catalog cache and non-ids", async () => {
	const kept = geminiDir("chat_sweep_kept");
	const dropped = geminiDir("chat_sweep_dropped");
	const catalog = geminiDir("_catalog");
	writeFileSync(join(agyRoot, "models.json"), "[]");
	const removed = await sweepAgyChatDirs(testData, (id) => id === "chat_sweep_kept");
	assert.deepEqual(removed, ["chat_sweep_dropped"]);
	assert.equal(existsSync(kept), true);
	assert.equal(existsSync(dropped), false);
	assert.equal(existsSync(catalog), true);
	assert.equal(existsSync(join(agyRoot, "models.json")), true);
	rmSync(kept, { recursive: true, force: true });
	assert.deepEqual(await sweepAgyChatDirs(join(testData, "no-such-data-dir"), () => false), []);
});

test("closeChat deletes the chat's gemini dir (deleting a chat or leaving agy)", async () => {
	const dir = geminiDir("chat_close_me");
	await antigravityRuntime().closeChat("chat_close_me");
	assert.equal(existsSync(dir), false);
	await antigravityRuntime().closeChat("chat_close_me"); // nothing left: still fine
});

test("deleting an Antigravity chat removes its gemini dir", async () => {
	const chat = chatStore.createChat("Antigravity chat to delete");
	chatStore.saveAntigravityState(chat.id, { sessionId: "s-1", deliveredThrough: null, phase: "teacher" });
	const dir = geminiDir(chat.id);
	const outcome = await deleteChatSession(chat.id, "preserve-graph");
	assert.equal(outcome.ok, true);
	assert.equal(await gone(dir), true);
});

test("the startup sweep keeps live Antigravity chats and removes the rest", async () => {
	const live = chatStore.createChat("Still on agy");
	chatStore.saveAntigravityState(live.id, { sessionId: "s-live", deliveredThrough: null, phase: "teacher" });
	const left = chatStore.createChat("Left agy");
	const liveDir = geminiDir(live.id);
	const leftDir = geminiDir(left.id);
	const orphanDir = geminiDir("chat_deleted_long_ago");
	const catalog = geminiDir("_catalog");
	const removed = await sweepAntigravityLeftovers();
	assert.deepEqual(removed.sort(), [left.id, "chat_deleted_long_ago"].sort());
	assert.equal(existsSync(liveDir), true);
	assert.equal(existsSync(leftDir), false);
	assert.equal(existsSync(orphanDir), false);
	assert.equal(existsSync(catalog), true);
});
