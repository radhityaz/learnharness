import { getAgyBinary } from "../agent/antigravity/binary.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, read per request (same discipline as Claude Code). */
export function antigravityEnabled(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true;
}

/** Opt-in plus an installed agy; never a sign-in check (agy owns that). */
export function antigravityAvailable(): boolean {
	return antigravityEnabled() && getAgyBinary() !== null;
}
