/**
 * The OpenAI key for voice (dictation + read-aloud) — owner decision,
 * 2026-12-09. Lookup order: the OPENAI_API_KEY env var, then the keys store
 * (Settings → Keys, auth.json) — both through keyValue — then a key file,
 * OPENAI_KEY_FILE or ~/openai.key (the voyageKey() pattern). The user
 * supplies the key; nothing here writes it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyValue } from "./keys.ts";

export const OPENAI_KEY_ID = "OPENAI_API_KEY";

export function openaiKeyFile(): string {
	return process.env.OPENAI_KEY_FILE?.trim() || path.join(os.homedir(), "openai.key");
}

/** The key, or undefined when none of the three sources has one. */
export function openaiKey(): string | undefined {
	const stored = keyValue(OPENAI_KEY_ID)?.trim();
	if (stored) return stored;
	try {
		const key = fs.readFileSync(openaiKeyFile(), "utf8").trim();
		if (key) return key;
	} catch {
		// no file: no key
	}
	return undefined;
}

export const OPENAI_KEYLESS_MESSAGE = "No OpenAI key. Set OPENAI_API_KEY, add it in Settings → Keys, or put it in ~/openai.key.";
