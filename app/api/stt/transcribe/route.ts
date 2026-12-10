/**
 * POST /api/stt/transcribe — one dictation chunk → text (OpenAI engine,
 * owner 2026-12-09). Body: a 16 kHz linear16 mono WAV (audio/wav), at most
 * ~5 minutes (the client cuts longer runs). The key stays server-side
 * (openaiKey(): env → Settings → Keys → ~/openai.key). Forwards to
 * /v1/audio/transcriptions with gpt-transcribe, the fixed Indonesian +
 * English hints and the fixed context prompt.
 */
import { OPENAI_TRANSCRIBE_LANGUAGES, OPENAI_TRANSCRIBE_MODEL, OPENAI_TRANSCRIBE_PROMPT } from "@/src/core";
import { OPENAI_KEYLESS_MESSAGE, openaiKey } from "@/src/server";

export const dynamic = "force-dynamic";

/** The API's upload cap. */
const MAX_BYTES = 25 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;

/** Readiness probe for the start path: 204 when a key is present, 503 when
 *  not — so a keyless dictation fails at the click, not after the speech. */
export async function GET() {
	if (!openaiKey()) return Response.json({ message: OPENAI_KEYLESS_MESSAGE }, { status: 503 });
	return new Response(null, { status: 204 });
}

export async function POST(request: Request) {
	const key = openaiKey();
	if (!key) return Response.json({ message: OPENAI_KEYLESS_MESSAGE }, { status: 503 });

	const audio = await request.arrayBuffer().catch(() => null);
	if (!audio || audio.byteLength <= 44) return Response.json({ message: "Empty audio" }, { status: 400 });
	if (audio.byteLength > MAX_BYTES) return Response.json({ message: "Audio chunk exceeds 25 MB" }, { status: 413 });

	const form = new FormData();
	form.append("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
	form.append("model", OPENAI_TRANSCRIBE_MODEL);
	for (const language of OPENAI_TRANSCRIBE_LANGUAGES) form.append("languages[]", language);
	form.append("prompt", OPENAI_TRANSCRIBE_PROMPT);
	form.append("response_format", "json");

	try {
		const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: `Bearer ${key}` },
			body: form,
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			return Response.json(
				{ message: `OpenAI transcription failed (${res.status}): ${detail.slice(0, 300)}` },
				{ status: 502 },
			);
		}
		const data = (await res.json()) as { text?: unknown };
		return Response.json({ text: typeof data.text === "string" ? data.text.trim() : "" });
	} catch (e) {
		if (request.signal.aborted) return new Response(null, { status: 499 });
		const timedOut = e instanceof DOMException && e.name === "TimeoutError";
		return Response.json({ message: timedOut ? "OpenAI transcription timed out" : "OpenAI unreachable" }, { status: 502 });
	}
}
