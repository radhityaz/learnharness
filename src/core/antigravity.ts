import type { AntigravityState } from "./contracts/chat.ts";
import { ANTIGRAVITY_PROVIDER } from "./settings.ts";

/** What GET /api/antigravity reports (Settings → External CLI). */
export type AntigravityStatus = {
	/** agy was found on this machine. */
	installed: boolean;
	/** Models in the cache (empty until the first refresh). */
	models: { id: string; name: string }[];
	/** When the cache was last written (ISO), or null. */
	updatedAt: string | null;
};

/** Why a chat cannot move to Antigravity, shown in the model picker. */
export const ANTIGRAVITY_NEW_CHAT_ONLY = "Antigravity can only be used from the start of a new chat.";

/**
 * True when a chat cannot move to Antigravity (design B, docs/antigravity.md):
 * agy runs its own agent loop and LearnHarness never replays history into
 * it, so a chat another provider has already answered stays off agy. A chat
 * that already has an agy session (it started there) may always return.
 */
export function antigravityLocked(chat: {
	messages: readonly { role: string; provider?: string }[];
	antigravity?: AntigravityState;
}): boolean {
	if (chat.antigravity) return false;
	return chat.messages.some((m) => m.role === "assistant" && m.provider !== ANTIGRAVITY_PROVIDER);
}
