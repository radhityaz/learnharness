/**
 * POST /api/tts — read one text aloud (owner decisions, 2026-12-09).
 * Body: { text, voice }. The text arrives already stripped of markdown
 * (markdownToSpeech, client side). The server drives the newest Realtime
 * model as a verbatim reader over a WebSocket (the key never reaches the
 * renderer) and streams the audio back as raw linear16 mono PCM at 24 kHz
 * (audio/L16), chunk by chunk, so playback starts before the reading ends.
 * A browser abort (the Stop click) closes the upstream socket.
 */
import { TTS_INSTRUCTIONS, TTS_MAX_CHARS, TTS_MODEL, TTS_SAMPLE_RATE, isTtsVoice } from "@/src/core";
import { OPENAI_KEYLESS_MESSAGE, openaiKey } from "@/src/server";

export const dynamic = "force-dynamic";

/** No audio within this window → give up (handshake + first delta). */
const FIRST_AUDIO_TIMEOUT_MS = 30_000;

type RealtimeEvent = {
	type?: string;
	delta?: string;
	error?: { message?: string };
	response?: { status?: string; status_details?: { error?: { message?: string } } };
};

export async function POST(request: Request) {
	const key = openaiKey();
	if (!key) return Response.json({ message: OPENAI_KEYLESS_MESSAGE }, { status: 503 });

	const body = (await request.json().catch(() => null)) as { text?: unknown; voice?: unknown } | null;
	const text = typeof body?.text === "string" ? body.text.trim() : "";
	if (!text) return Response.json({ message: "Nothing to read" }, { status: 400 });
	if (text.length > TTS_MAX_CHARS) return Response.json({ message: "Text is too long to read aloud" }, { status: 413 });
	if (!isTtsVoice(body?.voice)) return Response.json({ message: "Unsupported voice" }, { status: 400 });
	const voice = body.voice;

	// Node's WebSocket (undici) accepts request headers; the DOM typing does not.
	const ws = new WebSocket(
		`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(TTS_MODEL)}`,
		{ headers: { Authorization: `Bearer ${key}` } } as unknown as string[],
	);

	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let finished = false;
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
		cancel() {
			finish();
		},
	});
	let settleFirst!: (outcome: { ok: true } | { ok: false; message: string }) => void;
	const first = new Promise<{ ok: true } | { ok: false; message: string }>((resolve) => {
		settleFirst = resolve;
	});
	const timer = setTimeout(() => fail("OpenAI read-aloud timed out"), FIRST_AUDIO_TIMEOUT_MS);

	function finish() {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		try {
			ws.close();
		} catch {}
		try {
			controller.close();
		} catch {}
	}
	function fail(message: string) {
		settleFirst({ ok: false, message });
		if (!finished) {
			try {
				controller.error(new Error(message));
			} catch {}
			finished = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {}
		}
	}
	const onAbort = () => fail("aborted");
	request.signal.addEventListener("abort", onAbort, { once: true });

	ws.addEventListener("open", () => {
		ws.send(JSON.stringify({
			type: "session.update",
			session: {
				type: "realtime",
				output_modalities: ["audio"],
				instructions: TTS_INSTRUCTIONS,
				audio: {
					input: { turn_detection: null },
					output: { format: { type: "audio/pcm", rate: TTS_SAMPLE_RATE }, voice },
				},
			},
		}));
		ws.send(JSON.stringify({
			type: "conversation.item.create",
			item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
		}));
		ws.send(JSON.stringify({ type: "response.create" }));
	});
	ws.addEventListener("message", (ev) => {
		if (finished) return;
		let msg: RealtimeEvent;
		try {
			msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as RealtimeEvent;
		} catch {
			return;
		}
		if (msg.type === "response.output_audio.delta" && msg.delta) {
			clearTimeout(timer);
			settleFirst({ ok: true });
			controller.enqueue(Buffer.from(msg.delta, "base64"));
		} else if (msg.type === "error") {
			fail(`OpenAI read-aloud failed: ${msg.error?.message ?? "unknown error"}`);
		} else if (msg.type === "response.done") {
			const status = msg.response?.status;
			if (status && status !== "completed") {
				fail(`OpenAI read-aloud ${status}: ${msg.response?.status_details?.error?.message ?? ""}`.trim());
			} else {
				settleFirst({ ok: false, message: "OpenAI returned no audio" }); // no-op once audio started
				finish();
			}
		}
	});
	ws.addEventListener("error", () => fail("OpenAI unreachable"));
	ws.addEventListener("close", (ev) => {
		if (!finished) fail(`OpenAI connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`);
	});

	const outcome = await first;
	if (!outcome.ok) {
		request.signal.removeEventListener("abort", onAbort);
		return Response.json({ message: outcome.message }, { status: 502 });
	}
	return new Response(stream, {
		headers: {
			"Content-Type": `audio/L16; rate=${TTS_SAMPLE_RATE}; channels=1`,
			"Cache-Control": "no-store",
		},
	});
}
