import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
	OPENAI_CHUNK_FRAMES, OPENAI_CUT_WINDOW_FRAMES, OPENAI_TRANSCRIBE_LANGUAGES, OPENAI_TRANSCRIBE_MODEL,
	encodeWav, frameRms, isDictationEngine, quietestCut,
} from "../src/core/dictation.ts";
import { TTS_MODEL, TTS_VOICES, isTtsVoice, markdownToSpeech } from "../src/core/speech.ts";
import { FACTORY_SETTINGS, sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { parseDictationSettingsBody, parseSpeechSettingsBody } from "../src/server/settings-body.ts";

describe("OpenAI voice decisions (owner 2026-12-09)", () => {
	it("pins the newest models, Indonesian + English hints, OpenAI-first defaults", () => {
		assert.equal(OPENAI_TRANSCRIBE_MODEL, "gpt-transcribe");
		assert.deepEqual([...OPENAI_TRANSCRIBE_LANGUAGES], ["id", "en"]);
		assert.equal(TTS_MODEL, "gpt-realtime-2.1");
		assert.equal(FACTORY_SETTINGS.dictation.engine, "openai");
		assert.equal(FACTORY_SETTINGS.speech.voice, "marin");
		assert.deepEqual([...TTS_VOICES], ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"]);
	});

	it("cuts ~5-minute chunks (under the 25 MB upload cap)", () => {
		const bytes = 44 + OPENAI_CHUNK_FRAMES * 2048 * 2;
		assert.ok(Math.abs(OPENAI_CHUNK_FRAMES * 2048 / 16000 - 300) < 1);
		assert.ok(bytes < 25 * 1024 * 1024);
	});
});

describe("chunk helpers", () => {
	it("quietestCut picks the quietest frame of the trailing window, latest on ties", () => {
		assert.equal(quietestCut([]), -1);
		assert.equal(quietestCut([0.5, 0.5, 0.5]), 2);
		assert.equal(quietestCut([0.5, 0.1, 0.5, 0.2], 3), 1);
		// A quieter frame outside the window is ignored.
		const levels = [0, ...new Array(OPENAI_CUT_WINDOW_FRAMES).fill(0.3)];
		assert.equal(quietestCut(levels), levels.length - 1);
	});

	it("frameRms measures linear16 loudness", () => {
		assert.equal(frameRms(new Int16Array(0)), 0);
		assert.equal(frameRms(new Int16Array(8)), 0);
		assert.ok(Math.abs(frameRms(new Int16Array(8).fill(16384)) - 0.5) < 1e-9);
	});

	it("encodeWav writes a canonical 16 kHz mono linear16 header + samples", () => {
		const wav = new DataView(encodeWav([Int16Array.of(1, -2), Int16Array.of(3)]));
		const ascii = (o: number) => String.fromCharCode(...new Uint8Array(wav.buffer, o, 4));
		assert.equal(wav.byteLength, 44 + 6);
		assert.equal(ascii(0), "RIFF");
		assert.equal(wav.getUint32(4, true), 36 + 6);
		assert.equal(ascii(8), "WAVE");
		assert.equal(ascii(12), "fmt ");
		assert.equal(wav.getUint16(20, true), 1);
		assert.equal(wav.getUint16(22, true), 1);
		assert.equal(wav.getUint32(24, true), 16000);
		assert.equal(wav.getUint32(28, true), 32000);
		assert.equal(wav.getUint16(34, true), 16);
		assert.equal(ascii(36), "data");
		assert.equal(wav.getUint32(40, true), 6);
		assert.deepEqual([wav.getInt16(44, true), wav.getInt16(46, true), wav.getInt16(48, true)], [1, -2, 3]);
	});
});

describe("settings: dictation.engine + speech.voice", () => {
	it("sanitizes and resolves both, keeping valid siblings", () => {
		const record = sanitizeUserSettings({ version: 1, dictation: { language: "id", engine: "deepgram" }, speech: { voice: "cedar" } });
		assert.deepEqual(record?.dictation, { language: "id", engine: "deepgram" });
		assert.deepEqual(record?.speech, { voice: "cedar" });
		const junk = sanitizeUserSettings({ version: 1, dictation: { language: "id", engine: "whisper" }, speech: { voice: "nova" } });
		assert.deepEqual(junk?.dictation, { language: "id" });
		assert.deepEqual(junk?.speech, {});
		const resolved = resolveSettings(junk);
		assert.equal(resolved.dictation.engine, "openai");
		assert.equal(resolved.speech.voice, "marin");
	});

	it("parses the section bodies strictly", () => {
		assert.deepEqual(parseDictationSettingsBody({ language: "en", engine: "openai" }), { ok: true, settings: { language: "en", engine: "openai" } });
		assert.deepEqual(parseDictationSettingsBody({ engine: "deepgram" }), { ok: true, settings: { engine: "deepgram" } });
		assert.equal(parseDictationSettingsBody({ engine: "whisper" }).ok, false);
		assert.deepEqual(parseSpeechSettingsBody({ voice: "marin" }), { ok: true, settings: { voice: "marin" } });
		assert.deepEqual(parseSpeechSettingsBody({}), { ok: true, settings: {} });
		assert.equal(parseSpeechSettingsBody({ voice: "onyx" }).ok, false);
		assert.equal(isDictationEngine("openai"), true);
		assert.equal(isTtsVoice("fable"), false);
	});
});

describe("markdownToSpeech (all text reads, syntax drops)", () => {
	it("keeps prose, code, tables and math content without markdown syntax", () => {
		const md = [
			"## Rumus **utama**",
			"",
			"Ini *penting*: lihat [dokumen](https://x.test) dan `npm test`.",
			"",
			"- poin satu",
			"1. poin dua",
			"> kutipan",
			"",
			"```python",
			"print(1)",
			"```",
			"",
			"| A | B |",
			"|---|:-:|",
			"| 1 | 2 |",
			"",
			"$x^2 + y$ dan $$E = mc^2$$",
			"---",
		].join("\n");
		assert.equal(markdownToSpeech(md), [
			"Rumus utama",
			"",
			"Ini penting: lihat dokumen dan npm test.",
			"",
			"poin satu",
			"poin dua",
			"kutipan",
			"",
			"print(1)",
			"",
			"A, B",
			"1, 2",
			"",
			"x^2 + y dan E = mc^2",
		].join("\n"));
	});

	it("leaves snake_case and multiplication alone", () => {
		assert.equal(markdownToSpeech("pakai snake_case_name dan 2 * 3 * 4"), "pakai snake_case_name dan 2 * 3 * 4");
	});
});

describe("openaiKey(): env → keys store → ~/openai.key", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-openai-key-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = { env: process.env.OPENAI_API_KEY, file: process.env.OPENAI_KEY_FILE, auth: process.env.LH_AUTH_FILE };
	after(() => {
		for (const [k, v] of [["OPENAI_API_KEY", saved.env], ["OPENAI_KEY_FILE", saved.file], ["LH_AUTH_FILE", saved.auth]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it("prefers the env var, then falls back to the key file, else undefined", async () => {
		const { openaiKey } = await import("../src/server/openai-key.ts");
		const file = path.join(dir, "openai.key");
		process.env.OPENAI_KEY_FILE = file;
		delete process.env.OPENAI_API_KEY;
		// The keys store may hold a real key on a developer machine: only
		// assert the file/absent paths when the store has none.
		const { keyValue } = await import("../src/server/keys.ts");
		const stored = keyValue("OPENAI_API_KEY");
		if (stored === undefined) {
			assert.equal(openaiKey(), undefined);
			writeFileSync(file, "  file-key\n");
			assert.equal(openaiKey(), "file-key");
		}
		process.env.OPENAI_API_KEY = " env-key ";
		assert.equal(openaiKey(), "env-key");
	});
});
