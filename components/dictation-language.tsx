"use client";

import { useEffect, useRef, useState } from "react";
import { DICTATION_ENGINES, DICTATION_LANGUAGES, FACTORY_SETTINGS, TTS_VOICES, isTtsVoice, type DictationLanguage } from "@/src/core";
import { MenuShell } from "@/components/menu-shell";
import { useInteractionLayers } from "@/components/interaction-layers";
import { Hint } from "@/components/ui/hint";
import { SettingsMenuTrigger, SettingsRow, SettingsSegmentedControl, ThinSelect } from "@/components/settings/controls";
import { SearchMenuList } from "@/components/settings/search-menu-list";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";
import { useSpeechVoice } from "@/components/speech-preference";

type LanguagePreference = ReturnType<typeof useDictationLanguage>;

/** Which service transcribes (owner 2026-12-09): OpenAI by default. */
export function DictationEngineSetting() {
	const { engine, language, saving, error, saveEngine } = useDictationLanguage();
	const active = useDictationActive();
	return <SettingsRow label="Engine" hint={error ?? undefined} testid="row-dictation-engine" dimmed={active}>
		<SettingsSegmentedControl
			label="Dictation engine"
			options={DICTATION_ENGINES.map(({ id, label }) => ({ value: id, label }))}
			value={engine ?? FACTORY_SETTINGS.dictation.engine}
			disabled={active || saving || language === undefined}
			testidPrefix="dictation-engine"
			onChange={(next) => { void saveEngine(next); }}
		/>
	</SettingsRow>;
}

/** The read-aloud voice (owner 2026-12-09): default marin. */
export function SpeechVoiceSetting() {
	const { voice, saving, error, save } = useSpeechVoice();
	return <SettingsRow label="Voice" hint={error ?? "Read-aloud uses an AI-generated voice."} testid="row-speech-voice">
		<ThinSelect
			value={voice ?? FACTORY_SETTINGS.speech.voice}
			ariaLabel="Read-aloud voice"
			testid="speech-voice"
			disabled={saving || voice === undefined}
			onChange={(next) => { if (isTtsVoice(next)) void save(next); }}
		>
			{TTS_VOICES.map((v) => <option key={v} value={v}>{v}</option>)}
		</ThinSelect>
	</SettingsRow>;
}

export function DictationLanguageSetting() {
	const preference = useDictationLanguage();
	const active = useDictationActive();
	// The language picker steers Deepgram only; OpenAI always hints
	// Indonesian + English (owner 2026-12-09).
	if (preference.engine === "openai") {
		return <SettingsRow label="Language" testid="row-dictation-language" dimmed={active}>
			<span data-testid="dictation-language-fixed" className="font-ui text-xs text-muted-foreground">Indonesian + English</span>
		</SettingsRow>;
	}
	return <SettingsRow label="Language" testid="row-dictation-language" dimmed={active}>
		<DictationLanguagePicker preference={preference} disabled={active} />
	</SettingsRow>;
}

function DictationLanguagePicker({ preference, disabled }: {
	preference: LanguagePreference;
	disabled: boolean;
}) {
	const { language, saving, error, load, save } = preference;
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const interactions = useInteractionLayers();
	const label = DICTATION_LANGUAGES.find((item) => item.code === language)?.label ?? "—";

	useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			const popup = interactions.getTopLayer();
			if (popup?.kind !== "popup" || popup.anchorRef?.current !== triggerRef.current || !interactions.isElementEligible(popup.rootRef.current)) return;
			const target = event.target as Element;
			if (target instanceof Element && target.closest('[data-testid="dictation-language-menu"]')) return;
			if (!triggerRef.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, interactions]);
	const pick = async (code: DictationLanguage) => {
		if (disabled || saving || language === undefined) return;
		if (await save(code)) {
			setOpen(false);
			if (interactions.isElementEligible(triggerRef.current) || interactions.isPopupOrigin(triggerRef.current)) triggerRef.current?.focus();
		}
	};

	return <>
		<Hint label={error ?? `Dictation language: ${label}`} side="top">
			<SettingsMenuTrigger
				ref={triggerRef}
				value={label}
				data-testid="dictation-language"
				aria-label={`Dictation language: ${label}`}
				aria-expanded={open && !disabled}
				disabled={disabled || saving}
				onClick={() => {
					setOpen((value) => !value);
					if (language === undefined) void load().catch(() => {});
				}}
				className="min-w-20 max-w-[65%]"
			/>
		</Hint>
		{open && !disabled && <MenuShell
			anchorRef={triggerRef}
			testid="dictation-language-menu"
			onClose={(reason) => { setOpen(false); if (reason === "escape") triggerRef.current?.focus(); return "closed"; }}
			preferredSide="down"
			menuClass="flex w-72 max-w-[calc(100vw-1rem)] flex-col rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
		>
			<div onKeyDown={(event) => {
				if (event.key === "Enter") {
					// Empty search results must not submit the composer, but a
					// focused option button still needs Enter's native click.
					if (event.target instanceof HTMLInputElement) event.preventDefault();
					event.stopPropagation();
				}
			}}>
				{error && <div role="alert" className="mb-1.5 text-destructive">{error}</div>}
				<SearchMenuList
					items={DICTATION_LANGUAGES}
					itemKey={(item) => item.code}
					searchTerms={(item) => [item.code, item.label]}
					isSelected={(item) => item.code === language}
					onPick={(item) => { void pick(item.code); }}
					disabled={saving || language === undefined}
					searchTestid="dictation-language-search"
					listTestid="dictation-language-list"
					optionTestid={(item) => `dictation-language-${item.code}`}
					ariaLabel="Search dictation languages"
					placeholder="Search languages…"
					empty="No languages match."
					renderItem={(item) => <span className="text-card-foreground">{item.label}</span>}
				/>
			</div>
		</MenuShell>}
	</>;
}
