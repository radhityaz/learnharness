/** Nova-3 monolingual language codes, including documented locale aliases.
 * Source: https://developers.deepgram.com/docs/models-languages-overview
 * Multilingual is a separate mode; its supported language set differs.
 */
const NOVA_3_LANGUAGES = [
	["Afrikaans", ["af", "af-ZA"]],
	["Arabic", ["ar", "ar-AE", "ar-SA", "ar-QA", "ar-KW", "ar-SY", "ar-LB", "ar-PS", "ar-JO", "ar-EG", "ar-SD", "ar-TD", "ar-MA", "ar-DZ", "ar-TN", "ar-IQ", "ar-IR"]],
	["Armenian", ["hy"]],
	["Assamese", ["as", "as-IN"]],
	["Belarusian", ["be"]],
	["Bengali", ["bn"]],
	["Bosnian", ["bs"]],
	["Bulgarian", ["bg"]],
	["Catalan", ["ca"]],
	["Chinese (Cantonese, Traditional)", ["zh-HK"]],
	["Chinese (Mandarin, Simplified)", ["zh", "zh-CN", "zh-Hans"]],
	["Chinese (Mandarin, Traditional)", ["zh-TW", "zh-Hant"]],
	["Croatian", ["hr"]],
	["Czech", ["cs", "cs-CZ"]],
	["Danish", ["da", "da-DK"]],
	["Dutch", ["nl"]],
	["English", ["en", "en-US", "en-AU", "en-GB", "en-IN", "en-NZ"]],
	["Estonian", ["et"]],
	["Finnish", ["fi"]],
	["Flemish", ["nl-BE"]],
	["French", ["fr", "fr-CA"]],
	["Georgian", ["ka", "ka-GE"]],
	["German", ["de"]],
	["German (Switzerland)", ["de-CH"]],
	["Greek", ["el"]],
	["Gujarati", ["gu", "gu-IN"]],
	["Hebrew", ["he"]],
	["Hindi", ["hi"]],
	["Hungarian", ["hu"]],
	["Indonesian", ["id"]],
	["Italian", ["it"]],
	["Japanese", ["ja"]],
	["Kannada", ["kn"]],
	["Kazakh", ["kk", "kk-KZ"]],
	["Korean", ["ko", "ko-KR"]],
	["Latvian", ["lv"]],
	["Lithuanian", ["lt"]],
	["Macedonian", ["mk"]],
	["Malay", ["ms"]],
	["Marathi", ["mr"]],
	["Mongolian", ["mn"]],
	["Nepali", ["ne"]],
	["Norwegian", ["no"]],
	["Pashto", ["ps", "ps-AF"]],
	["Persian", ["fa"]],
	["Polish", ["pl"]],
	["Portuguese", ["pt", "pt-BR", "pt-PT"]],
	["Punjabi", ["pa", "pa-IN"]],
	["Romanian", ["ro"]],
	["Russian", ["ru"]],
	["Serbian", ["sr"]],
	["Slovak", ["sk"]],
	["Slovenian", ["sl"]],
	["Spanish", ["es", "es-419"]],
	["Swedish", ["sv", "sv-SE"]],
	["Tagalog", ["tl"]],
	["Tamil", ["ta"]],
	["Telugu", ["te"]],
	["Thai", ["th", "th-TH"]],
	["Turkish", ["tr", "tr-TR"]],
	["Ukrainian", ["uk"]],
	["Urdu", ["ur"]],
	["Vietnamese", ["vi"]],
] as const;

export type DictationLanguage = "multi" | (typeof NOVA_3_LANGUAGES)[number][1][number];

export const DICTATION_LANGUAGES: readonly { code: DictationLanguage; label: string }[] = [
	{ code: "multi", label: "Multilingual" },
	...NOVA_3_LANGUAGES.flatMap(([name, codes]) =>
		codes.map((code, i) => ({ code, label: i === 0 ? name : `${name} (${code})` })),
	).sort((a, b) => a.label.localeCompare(b.label, "en")),
];

export function isDictationLanguage(value: unknown): value is DictationLanguage {
	return DICTATION_LANGUAGES.some(({ code }) => code === value);
}

/** Only language varies. Keep the owner's tuned streaming parameters. */
export function deepgramListenUrl(language: DictationLanguage): string {
	return "wss://api.deepgram.com/v1/listen" +
		"?model=nova-3&encoding=linear16&sample_rate=16000&channels=1" +
		"&smart_format=true&punctuate=true&endpointing=300" +
		`&language=${encodeURIComponent(language)}`;
}

/** Which speech-to-text service runs a dictation (owner, 2026-12-09):
 * OpenAI is the default; Deepgram stays selectable in Settings. */
export const DICTATION_ENGINES = [
	{ id: "openai", label: "OpenAI" },
	{ id: "deepgram", label: "Deepgram" },
] as const;

export type DictationEngine = (typeof DICTATION_ENGINES)[number]["id"];

export function isDictationEngine(value: unknown): value is DictationEngine {
	return DICTATION_ENGINES.some(({ id }) => id === value);
}

/* OpenAI batch transcription (owner decisions, 2026-12-09): the newest file
 * model, fixed Indonesian + English hints for code-switching, and a short
 * fixed context prompt. The language picker applies to Deepgram only. */
export const OPENAI_TRANSCRIBE_MODEL = "gpt-transcribe";
export const OPENAI_TRANSCRIBE_LANGUAGES = ["id", "en"] as const;
export const OPENAI_TRANSCRIBE_PROMPT =
	"Mahasiswa Teknik Industri ITB berbicara campur bahasa Indonesia dan Inggris tentang materi kuliah. " +
	"Tulis setiap kata dalam bahasa aslinya, jangan diterjemahkan.";

/** The capture worklet's format: linear16 mono at 16 kHz, 2048-sample frames. */
export const DICTATION_SAMPLE_RATE = 16000;
export const DICTATION_FRAME_SAMPLES = 2048;
/** One upload per ~5 minutes of speech (owner): 25 MB is the API's file cap;
 * 5 minutes of 16 kHz linear16 WAV is ~9.6 MB. */
export const OPENAI_CHUNK_FRAMES = Math.round((5 * 60 * DICTATION_SAMPLE_RATE) / DICTATION_FRAME_SAMPLES);
/** The cut lands on the quietest frame of the chunk's last ~2 seconds. */
export const OPENAI_CUT_WINDOW_FRAMES = Math.round((2 * DICTATION_SAMPLE_RATE) / DICTATION_FRAME_SAMPLES);

/** Index of the quietest frame among the last `window` frames (ties → the
 * latest one). The chunk ends AFTER this frame. */
export function quietestCut(levels: readonly number[], window = OPENAI_CUT_WINDOW_FRAMES): number {
	if (levels.length === 0) return -1;
	const from = Math.max(0, levels.length - window);
	let best = levels.length - 1;
	for (let i = levels.length - 1; i >= from; i--) if (levels[i]! < levels[best]!) best = i;
	return best;
}

/** RMS (0..1) of one linear16 frame. */
export function frameRms(frame: Int16Array): number {
	if (frame.length === 0) return 0;
	let sum = 0;
	for (let i = 0; i < frame.length; i++) {
		const s = frame[i]! / 0x8000;
		sum += s * s;
	}
	return Math.sqrt(sum / frame.length);
}

/** Wrap linear16 mono frames in a canonical 44-byte RIFF/WAVE header. */
export function encodeWav(frames: readonly Int16Array[], sampleRate = DICTATION_SAMPLE_RATE): ArrayBuffer {
	const samples = frames.reduce((n, f) => n + f.length, 0);
	const dataBytes = samples * 2;
	const buffer = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true); // PCM fmt chunk size
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	ascii(36, "data");
	view.setUint32(40, dataBytes, true);
	let offset = 44;
	for (const frame of frames) {
		for (let i = 0; i < frame.length; i++, offset += 2) view.setInt16(offset, frame[i]!, true);
	}
	return buffer;
}
