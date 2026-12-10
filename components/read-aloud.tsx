"use client";

/**
 * Read-aloud (owner decisions, 2026-12-09 and 2026-12-10): an always visible
 * speaker beside each tutor text block. Click reads the whole block (markdown
 * syntax dropped, content kept) with the chosen voice; click again stops. One reading at a time,
 * window-wide — starting another stops the current one.
 *
 * /api/tts streams raw linear16 mono PCM at 24 kHz; chunks are scheduled
 * back to back on one AudioContext, so playback starts with the first chunk.
 */
import { useEffect, useSyncExternalStore } from "react";
import { Loader2Icon, SquareIcon, Volume2Icon } from "lucide-react";
import { TTS_SAMPLE_RATE, markdownToSpeech } from "@/src/core";
import { getSpeechVoice } from "@/components/speech-preference";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";

type PlayerState = { id: string | null; phase: "idle" | "loading" | "playing"; error: { id: string; message: string } | null };

let state: PlayerState = { id: null, phase: "idle", error: null };
const listeners = new Set<() => void>();
function publish(next: Partial<PlayerState>) {
	state = { ...state, ...next };
	for (const listener of listeners) listener();
}

let ctx: AudioContext | null = null;
let run: { abort: AbortController; sources: AudioBufferSourceNode[] } | null = null;

export function stopReadAloud() {
	if (!run) return;
	run.abort.abort();
	for (const source of run.sources) {
		try {
			source.stop();
		} catch {}
	}
	run = null;
	publish({ id: null, phase: "idle" });
}

/** Little-endian linear16 → Float32, carrying an odd trailing byte. */
function pcmToFloat(bytes: Uint8Array): Float32Array<ArrayBuffer> {
	const samples = new Float32Array(bytes.length >> 1);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length - (bytes.length & 1));
	for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 0x8000;
	return samples;
}

async function readAloud(id: string, markdown: string) {
	stopReadAloud();
	const text = markdownToSpeech(markdown);
	if (!text) return;
	if (!ctx) ctx = new AudioContext();
	if (ctx.state === "suspended") await ctx.resume();
	const audio = ctx;
	const current = { abort: new AbortController(), sources: [] as AudioBufferSourceNode[] };
	run = current;
	publish({ id, phase: "loading", error: null });
	const live = () => run === current;
	try {
		const voice = await getSpeechVoice();
		const res = await fetch("/api/tts", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, voice }),
			signal: current.abort.signal,
		});
		if (!res.ok || !res.body) {
			const data = (await res.json().catch(() => ({}))) as { message?: string };
			throw new Error(res.status === 503 ? "Read aloud needs an OpenAI key" : data.message ?? `read-aloud ${res.status}`);
		}
		const reader = res.body.getReader();
		let carry = new Uint8Array(0);
		let at = audio.currentTime + 0.05;
		let last: AudioBufferSourceNode | null = null;
		for (;;) {
			const { done, value } = await reader.read();
			if (!live()) return;
			if (done) break;
			let bytes = value;
			if (carry.length) {
				const joined = new Uint8Array(carry.length + value.length);
				joined.set(carry);
				joined.set(value, carry.length);
				bytes = joined;
			}
			carry = bytes.length & 1 ? bytes.slice(bytes.length - 1) : new Uint8Array(0);
			const samples = pcmToFloat(bytes);
			if (samples.length === 0) continue;
			const buffer = audio.createBuffer(1, samples.length, TTS_SAMPLE_RATE);
			buffer.copyToChannel(samples, 0);
			const source = audio.createBufferSource();
			source.buffer = buffer;
			source.connect(audio.destination);
			at = Math.max(at, audio.currentTime + 0.02);
			source.start(at);
			at += buffer.duration;
			current.sources.push(source);
			last = source;
			if (state.phase !== "playing") publish({ phase: "playing" });
		}
		if (!last) throw new Error("OpenAI returned no audio");
		last.addEventListener("ended", () => {
			if (live()) {
				run = null;
				publish({ id: null, phase: "idle" });
			}
		});
	} catch (e) {
		if (!live()) return; // stopped or superseded
		run = null;
		const message = e instanceof Error ? e.message : "Read aloud failed";
		publish({ id: null, phase: "idle", error: { id, message } });
	}
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The speaker. The consumer places it (chat: globals.css .lh-read-aloud-rail). */
export function ReadAloudButton({ id, markdown, className }: { id: string; markdown: string; className?: string }) {
	const snap = useSyncExternalStore(subscribe, () => state, () => state);
	const mine = snap.id === id;
	const error = snap.error?.id === id ? snap.error.message : null;
	// Leaving the transcript (unmount of the reading block) stops the audio.
	useEffect(() => () => {
		if (state.id === id) stopReadAloud();
	}, [id]);
	const label = mine ? "Stop reading" : error ?? "Read aloud (AI voice)";
	return (
		<Hint label={label} side="top">
			<button
				type="button"
				aria-label={label}
				data-testid="read-aloud"
				data-state={mine ? snap.phase : error ? "error" : "idle"}
				className={cn(
					"flex size-8 items-center justify-center rounded-md border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
					mine && "text-foreground",
					error && "text-destructive",
					className,
				)}
				onClick={(e) => {
					blurAfterPointerClick(e);
					if (mine) stopReadAloud();
					else void readAloud(id, markdown);
				}}
			>
				{mine && snap.phase === "loading" ? <Loader2Icon className="size-4 animate-spin" />
					: mine ? <SquareIcon className="size-3 fill-current" />
						: <Volume2Icon className="size-4" />}
			</button>
		</Hint>
	);
}
