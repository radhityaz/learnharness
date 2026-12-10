/**
 * Read-aloud (TTS) — owner decisions, 2026-12-09.
 *
 * OpenAI's /v1/audio/speech models (tts-1, gpt-4o-mini-tts) shut down on
 * 2027-01-06; the owner chose the newest Realtime model instead, driven
 * server-side as a verbatim reader (app/api/tts/route.ts). Every text block
 * reads in full: markdown syntax is dropped, its content (code, tables,
 * math) is kept. PURE, browser-safe.
 */

export const TTS_MODEL = "gpt-realtime-2.1";
/** The Realtime output format the route streams back: linear16 mono. */
export const TTS_SAMPLE_RATE = 24000;

/** The Realtime voices (OpenAI recommends marin or cedar). */
export const TTS_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"] as const;
export type TtsVoice = (typeof TTS_VOICES)[number];

export function isTtsVoice(value: unknown): value is TtsVoice {
	return typeof value === "string" && (TTS_VOICES as readonly string[]).includes(value);
}

/** The approved verbatim-reader instructions. */
export const TTS_INSTRUCTIONS =
	"You are a text-to-speech engine. Read the user's text aloud exactly as written, word for word, " +
	"in its original language (Indonesian, English, or a mix of both). Do not translate, summarize, " +
	"answer, comment on, add to, or omit anything. Read code, symbols and math notation aloud naturally.";

/** Longest text one read-aloud request accepts (characters). */
export const TTS_MAX_CHARS = 20000;

/** Markdown → the text to speak: syntax out, content in. */
export function markdownToSpeech(markdown: string): string {
	return markdown
		.replace(/\r\n?/g, "\n")
		// Fence lines (```lang / ~~~) go; the code inside stays.
		.replace(/^[ \t]*(```|~~~).*$/gm, "")
		// Images keep their alt text, links their label.
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		// HTML tags.
		.replace(/<\/?[a-zA-Z][^>]*>/g, "")
		// Table separator rows, then the remaining pipes.
		.replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$\n?/gm, "")
		.replace(/[ \t]*\|[ \t]*/g, ", ")
		// Headings, blockquotes, list markers, horizontal rules.
		.replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
		.replace(/^[ \t]*>[ \t]?/gm, "")
		.replace(/^[ \t]*([-*+]|\d+[.)])[ \t]+(\[[ xX]\][ \t]+)?/gm, "")
		.replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, "")
		// Emphasis, inline code, math delimiters.
		.replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
		.replace(/(^|[^\w*])[*_](?=\S)([^*_\n]*?\S)[*_](?=[^\w*]|$)/g, "$1$2")
		.replace(/`+/g, "")
		.replace(/\$\$?/g, "")
		.replace(/\\\(|\\\)|\\\[|\\\]/g, "")
		// Tidy: trim line edges, collapse blank runs.
		.replace(/^, |, $/gm, "")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
