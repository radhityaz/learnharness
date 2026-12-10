"use client";

import { useSyncExternalStore } from "react";
import { FACTORY_SETTINGS, isTtsVoice, sanitizeUserSettings, type TtsVoice, type UserSettings } from "@/src/core";
import { notifySettingsSaved, onSettingsSaved } from "@/components/settings-signal";

/** The read-aloud voice (owner 2026-12-09): one window-wide preference,
 *  read once, confirmed by each PUT /api/settings/speech. */
type Snapshot = { voice: TtsVoice | undefined; saving: boolean; error: string | null };
const INITIAL: Snapshot = { voice: undefined, saving: false, error: null };

let snapshot = INITIAL;
let reading: Promise<TtsVoice> | null = null;
const listeners = new Set<() => void>();
const publish = (patch: Partial<Snapshot>) => {
	snapshot = { ...snapshot, ...patch };
	for (const listener of listeners) listener();
};

function load(refresh = false): Promise<TtsVoice> {
	if (!refresh && snapshot.voice !== undefined) return Promise.resolve(snapshot.voice);
	if (reading && !refresh) return reading;
	reading = (async () => {
		try {
			const res = await fetch("/api/settings");
			if (!res.ok) throw new Error();
			const body = (await res.json()) as { settings: UserSettings | null };
			const voice = sanitizeUserSettings(body.settings)?.speech?.voice ?? FACTORY_SETTINGS.speech.voice;
			publish({ voice, error: null });
			return voice;
		} catch {
			publish({ error: "Could not load the read-aloud voice." });
			return snapshot.voice ?? FACTORY_SETTINGS.speech.voice;
		} finally {
			reading = null;
		}
	})();
	return reading;
}

async function save(voice: TtsVoice): Promise<boolean> {
	if (snapshot.saving) return false;
	publish({ saving: true, error: null });
	try {
		const res = await fetch("/api/settings/speech", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ voice }),
		});
		if (!res.ok) throw new Error();
		const body = (await res.json()) as { settings: UserSettings };
		const confirmed = body.settings?.speech?.voice;
		publish({ voice: isTtsVoice(confirmed) ? confirmed : voice });
		notifySettingsSaved("speech");
		return true;
	} catch {
		publish({ error: "Could not save the read-aloud voice. Try again." });
		return false;
	} finally {
		publish({ saving: false });
	}
}

let readers = 0;
let stopSignals: (() => void) | undefined;
function subscribe(listener: () => void) {
	listeners.add(listener);
	if (readers++ === 0) {
		stopSignals = onSettingsSaved((section) => {
			if (section === "speech" && !snapshot.saving) void load(true);
		});
		void load();
	}
	return () => {
		listeners.delete(listener);
		if (--readers === 0) {
			stopSignals?.();
			stopSignals = undefined;
		}
	};
}

/** The voice for the next reading (loads on first use). */
export const getSpeechVoice = () => load();

export function useSpeechVoice() {
	const snap = useSyncExternalStore(subscribe, () => snapshot, () => INITIAL);
	return { ...snap, save };
}
