"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ANTIGRAVITY_PROVIDER, type AntigravitySettings, type AntigravityStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { useModelCatalog } from "@/components/model-catalog";
import { useInteractionLayers } from "@/components/interaction-layers";
import { MenuShell } from "@/components/menu-shell";
import { prettyModel } from "@/components/usage-format";
import { defaultOrderLevel, populateLevel } from "@/components/thinking-default";
import { Button } from "@/components/ui/button";
import { ModelMenuList, ThinkingMenuList } from "./model-menu";
import { SettingsMenuTrigger, Toggle } from "./controls";

/** The same-origin intent header the /api/antigravity route requires. */
const REQUEST_HEADERS = { "x-learnharness-antigravity": "1" };

export function antigravityStatusLabel(status: AntigravityStatus | null): string {
	if (!status) return "Status could not be checked";
	if (!status.installed) return "agy not found";
	if (status.models.length === 0) return "Installed · models not read yet";
	return `Installed · ${status.models.length} model${status.models.length === 1 ? "" : "s"}`;
}

/**
 * Antigravity (design B, docs/antigravity.md): the app-wide switch, agy's
 * installation and cached model list, and the side-question model for
 * Antigravity chats (agy can't answer side questions; unset = cheap slot).
 */
export function AntigravitySettingsGroup() {
	const [section, setSection] = useState<AntigravitySettings>({});
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<AntigravityStatus | null>(null);
	const [busy, setBusy] = useState<"checking" | "refreshing" | null>(null);
	const [openMenu, setOpenMenu] = useState<"model" | "thinking" | null>(null);
	const anchorRef = useRef<HTMLSpanElement>(null);
	const statusRequest = useRef<AbortController | null>(null);
	const interactions = useInteractionLayers();
	const { catalog } = useModelCatalog();
	const enabled = section.enabled === true;

	const read = useCallback(async () => {
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store" });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			setSection(body.settings?.antigravity ?? {});
			setLoaded(true);
			setError(null);
		} catch {
			setError("Could not load Antigravity settings.");
		}
	}, []);
	useEffect(() => { void read(); }, [read]);
	useSettingsSaved((saved) => { if (saved === "antigravity") void read(); });

	const save = async (next: AntigravitySettings): Promise<boolean> => {
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/antigravity", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
			const body = await response.json().catch(() => null) as { settings?: UserSettings; error?: string } | null;
			if (!response.ok || !body?.settings) throw new Error(body?.error ?? "Could not save Antigravity settings.");
			setSection(body.settings.antigravity ?? {});
			notifySettingsSaved("antigravity");
			return true;
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not save Antigravity settings.");
			return false;
		} finally {
			setSaving(false);
		}
	};

	const call = useCallback(async (method: "GET" | "POST") => {
		statusRequest.current?.abort();
		const controller = new AbortController();
		statusRequest.current = controller;
		setBusy(method === "GET" ? "checking" : "refreshing");
		if (method === "POST") setError(null);
		try {
			const response = await fetch("/api/antigravity", { method, cache: "no-store", signal: controller.signal, headers: REQUEST_HEADERS });
			const body = await response.json().catch(() => null) as (AntigravityStatus & { error?: string; status?: AntigravityStatus }) | null;
			if (controller.signal.aborted) return;
			if (!response.ok) {
				setStatus(body?.status ?? null);
				if (method === "POST") setError(body?.error ?? "Could not read Antigravity's models.");
				return;
			}
			setStatus(body);
			// New models: the pickers re-read the catalog.
			if (method === "POST") notifySettingsSaved("antigravity");
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(null);
		}
	}, []);
	useEffect(() => {
		if (enabled) void call("GET");
		else { statusRequest.current?.abort(); setStatus(null); setBusy(null); }
		return () => statusRequest.current?.abort();
	}, [enabled, call]);

	const toggle = async (next: boolean) => {
		const ok = await save({ ...section, enabled: next });
		// Turning it on reads agy's models once (the cache serves later starts).
		if (ok && next) void call("POST");
	};

	// Outside clicks inside the settings dialog close the open menu.
	useEffect(() => {
		if (openMenu === null) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>(`[data-testid="antigravity-side-${openMenu}-menu"]`))) return;
			const target = e.target as Node;
			if (anchorRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (target instanceof Element && target.closest('[role="dialog"]')) setOpenMenu(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [openMenu, interactions]);

	const side = section.sideQuestion;
	const sideModels = catalog?.models?.filter((m) => m.provider !== ANTIGRAVITY_PROVIDER);
	const chosen = side?.model ? catalog?.models?.find((m) => m.provider === side.model!.provider && m.id === side.model!.id) : undefined;
	const levels = chosen?.supportedLevels ?? [];
	const shownLevel = side?.thinkingLevel ?? (chosen ? defaultOrderLevel(levels) : undefined);

	return <div className="space-y-2" data-testid="antigravity-settings">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Antigravity</span>
			<Toggle label="Antigravity" checked={enabled} disabled={!loaded || saving} onChange={(next) => void toggle(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground" data-testid="antigravity-status">
					{busy === "refreshing" ? "Reading models from agy…" : busy === "checking" ? "Checking…" : antigravityStatusLabel(status)}
				</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed"
					disabled={busy !== null || status?.installed === false} onClick={() => void call("POST")} data-testid="antigravity-refresh">Refresh models</Button>
			</div>
			<div className="flex items-center justify-between gap-4 py-1" data-testid="antigravity-side-question">
				<span className="min-w-0">
					<span className="block text-xs text-foreground">Side questions in Antigravity chats</span>
					<span className="block text-xs text-muted-foreground/70">Antigravity can&apos;t answer side questions. Unset uses the Cheap model.</span>
				</span>
				<span ref={anchorRef} className="relative flex shrink-0 items-center gap-2">
					<SettingsMenuTrigger value={side?.model ? prettyModel(side.model.id) : "Cheap model"} aria-label="Side question model" aria-expanded={openMenu === "model"}
						data-testid="antigravity-side-model" onClick={() => setOpenMenu(openMenu === "model" ? null : "model")} className="min-w-20" />
					<SettingsMenuTrigger value={side?.model ? shownLevel ?? "—" : "—"} aria-label="Side question thinking" aria-expanded={openMenu === "thinking"}
						data-testid="antigravity-side-thinking" unavailable={!side?.model}
						onClick={() => { if (side?.model) setOpenMenu(openMenu === "thinking" ? null : "thinking"); }} className="w-20" />
					{side?.model && <Button type="button" size="xs" variant="ghost" className="cursor-pointer" disabled={saving}
						onClick={() => void save({ ...section, sideQuestion: undefined })} data-testid="antigravity-side-clear">Use Cheap</Button>}
					{openMenu === "model" && <MenuShell preferredSide="down" anchorTestid="antigravity-side-model" testid="antigravity-side-model-menu"
						onClose={() => { setOpenMenu(null); return "closed"; }}
						menuClass="flex w-[22rem] flex-col rounded-xl border border-border bg-card p-2 text-xs shadow-xl">
						<ModelMenuList models={sideModels} effectiveId={side?.model?.id} effectiveProvider={side?.model?.provider}
							onPick={(entry) => {
								setOpenMenu(null);
								void save({ ...section, sideQuestion: { model: { provider: entry.provider, id: entry.id }, thinkingLevel: populateLevel(side?.thinkingLevel, entry.supportedLevels) } });
							}}
							footer={sideModels && sideModels.length === 0 ? "No models — add a provider key in Keys" : "Answers side questions in Antigravity chats"} />
					</MenuShell>}
					{openMenu === "thinking" && side?.model && <MenuShell preferredSide="down" anchorTestid="antigravity-side-thinking" testid="antigravity-side-thinking-menu"
						onClose={() => { setOpenMenu(null); return "closed"; }}
						menuClass="flex w-44 flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl">
						<ThinkingMenuList levels={levels.map(String)} effectiveLevel={shownLevel}
							onPick={(level) => {
								setOpenMenu(null);
								void save({ ...section, sideQuestion: { ...side, thinkingLevel: level as NonNullable<typeof side.thinkingLevel> } });
							}} />
					</MenuShell>}
				</span>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">Install Antigravity and sign in to it once in your terminal, then pick an Antigravity model as the Strong model or in a new chat.</strong> Antigravity runs its own agent with LearnHarness&apos;s tools; it can only be picked at the start of a chat.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Checks installation only—not sign-in, model access, or quota. Your Antigravity account controls usage.</p>
		</>}
	</div>;
}
