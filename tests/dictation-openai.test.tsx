import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { DICTATION_KEYLESS_OPENAI, useDictation, type Dictation } from "../components/dictation.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { useDictationLanguage } from "../components/dictation-preference.ts";
import { OPENAI_CHUNK_FRAMES, type UserSettings } from "../src/core/index.ts";

/* The OpenAI engine (owner 2026-12-09): no socket; frames buffer, chunks
 * upload to /api/stt/transcribe, Stop joins the texts in order. */

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

class AudioGraph {
	state = "running";
	destination = {};
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class Worklet {
	static last: Worklet | undefined;
	port: { onmessage?: (e: { data: unknown }) => void } = {};
	constructor() { Worklet.last = this; }
	connect() {}
	disconnect() {}
}
class NoSocket { constructor() { throw new Error("the OpenAI engine must not open a socket"); } }

function frame(level = 1000) {
	const samples = new Int16Array(2048).fill(level);
	Worklet.last!.port.onmessage!({ data: { type: "audio", buffer: samples.buffer } });
}

const globals = globalThis as Record<string, unknown>;
let restore: (() => void) | undefined;
let dispose: (() => Promise<void>) | undefined;

async function fixture() {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const state = {
		record: { version: 1, dictation: { language: "en", engine: "openai" } } as UserSettings,
		appends: [] as string[],
		probes: 0,
		keyless: false,
		uploads: [] as { bytes: Uint8Array; reply: (text: string, status?: number) => void }[],
		stops: 0,
	};
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		React, window: dom.window, document: dom.document, CustomEvent: dom.window.CustomEvent,
		navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { state.stops++; } }] }) } },
		WebSocket: NoSocket, AudioContext: AudioGraph, AudioWorkletNode: Worklet,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init?: RequestInit) => {
			if (url === "/api/settings") return Response.json({ settings: state.record });
			if (url === "/api/stt/token") return Response.json({ token: "unused" });
			assert.equal(url, "/api/stt/transcribe");
			if (!init?.method || init.method === "GET") {
				state.probes++;
				return state.keyless ? Response.json({ message: "no key" }, { status: 503 }) : new Response(null, { status: 204 });
			}
			assert.equal(init.method, "POST");
			const reply = deferred<Response>();
			state.uploads.push({
				bytes: new Uint8Array(init.body as ArrayBuffer),
				reply: (text, status = 200) => reply.resolve(status === 200 ? Response.json({ text }) : Response.json({ message: text }, { status })),
			});
			init.signal?.addEventListener("abort", () => reply.resolve(Response.json({ message: "aborted" }, { status: 499 })));
			return reply.promise;
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restore = () => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	};
	const { createRoot } = await import("react-dom/client");
	let latest!: Dictation;
	let setting!: ReturnType<typeof useDictationLanguage>;
	function Harness() {
		latest = useDictation({ append: (text) => state.appends.push(text) });
		setting = useDictationLanguage();
		return null;
	}
	const root = createRoot(document.getElementById("root")!);
	await act(async () => { root.render(<Harness />); });
	// Window-lifetime preference cache: re-read this fixture's record.
	await act(async () => { notifySettingsSaved("dictation"); });
	dispose = async () => { await act(async () => { root.unmount(); }); };
	return { state, get dictation() { return latest; }, get setting() { return setting; } };
}

afterEach(async () => { await dispose?.(); restore?.(); dispose = undefined; restore = undefined; });

test("OpenAI engine records without a socket and transcribes one WAV at stop", async () => {
	const f = await fixture();
	assert.equal(f.setting.engine, "openai");
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "recording");
	assert.equal(f.state.probes, 1);
	await act(async () => { frame(); frame(); frame(); });
	await act(async () => { f.dictation.stop(); });
	assert.equal(f.dictation.phase, "stopping");
	assert.equal(f.state.stops, 1, "the mic dies first");
	assert.equal(f.state.uploads.length, 1);
	const wav = f.state.uploads[0]!.bytes;
	assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
	assert.equal(wav.length, 44 + 3 * 2048 * 2);
	await act(async () => { f.state.uploads[0]!.reply("halo, this is a test"); });
	assert.deepEqual(f.state.appends, ["halo, this is a test"]);
	assert.equal(f.dictation.phase, "idle");
});

test("a keyless OpenAI engine fails at the click, before any speech", async () => {
	const f = await fixture();
	f.state.keyless = true;
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.dictation.error, DICTATION_KEYLESS_OPENAI);
	assert.equal(f.state.uploads.length, 0);
});

test("long runs upload ~5-minute chunks in the background and join them in order", async () => {
	const f = await fixture();
	await act(async () => { f.dictation.toggle(); });
	await act(async () => {
		for (let i = 0; i < OPENAI_CHUNK_FRAMES; i++) frame(i === OPENAI_CHUNK_FRAMES - 5 ? 0 : 1000);
	});
	assert.equal(f.state.uploads.length, 1, "the first chunk leaves while recording continues");
	// Cut after the quietest frame of the last ~2s: 4 frames carry over.
	assert.equal(f.state.uploads[0]!.bytes.length, 44 + (OPENAI_CHUNK_FRAMES - 4) * 2048 * 2);
	assert.equal(f.dictation.phase, "recording");
	await act(async () => { frame(); f.dictation.stop(); });
	assert.equal(f.state.uploads.length, 2);
	assert.equal(f.state.uploads[1]!.bytes.length, 44 + 5 * 2048 * 2);
	await act(async () => { f.state.uploads[1]!.reply("second part"); });
	assert.deepEqual(f.state.appends, [], "nothing lands until every chunk is back");
	await act(async () => { f.state.uploads[0]!.reply("first part"); });
	assert.deepEqual(f.state.appends, ["first part second part"]);
});

test("a failed chunk keeps the others and reports its error", async () => {
	const f = await fixture();
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { for (let i = 0; i < OPENAI_CHUNK_FRAMES; i++) frame(); });
	await act(async () => { frame(); f.dictation.stop(); });
	await act(async () => {
		f.state.uploads[0]!.reply("OpenAI transcription failed (500)", 502);
		f.state.uploads[1]!.reply("kept text");
	});
	assert.deepEqual(f.state.appends, ["kept text"]);
	assert.equal(f.dictation.error, "OpenAI transcription failed (500)");
});

test("Esc while transcribing discards the speech and aborts the uploads", async () => {
	const f = await fixture();
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { frame(); f.dictation.stop(); });
	assert.equal(f.dictation.phase, "stopping");
	await act(async () => { f.dictation.cancel(); });
	assert.equal(f.dictation.phase, "idle");
	await act(async () => { f.state.uploads[0]!.reply("late text"); });
	assert.deepEqual(f.state.appends, []);
});
