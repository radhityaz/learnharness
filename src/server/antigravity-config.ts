import { getAgyBinary } from "../agent/antigravity/binary.ts";
import type { ModelSlot, UserSettings } from "../core/settings.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, read per request (same discipline as Claude Code). */
export function antigravityEnabled(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true;
}

/** Opt-in plus an installed agy; never a sign-in check (agy owns that). */
export function antigravityAvailable(): boolean {
	return antigravityEnabled() && getAgyBinary() !== null;
}

/** The model a new chat is stamped with: in Antigravity mode (switch on,
 *  agy installed) the chosen agy model, else the strong slot. Unset agy
 *  model = the strong slot. */
export function newChatModel(record: UserSettings | null = settingsStore.readSettings(), available = antigravityAvailable): ModelSlot | undefined {
	const agy = record?.antigravity?.newChat;
	if (agy?.model && record?.antigravity?.enabled === true && available()) return agy;
	return record?.models?.strong;
}
