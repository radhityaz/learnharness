"use client";

import type { ArtifactPartProps } from "@/src/core";

/** The tutor's verdict on a written answer, node by node. Named as his
 *  judgment: unlike a multiple-choice answer, no answer key was checked. */
export function GradeCard({ part }: ArtifactPartProps) {
	const verdict = part.output as { ok?: boolean; passedTitles?: { id: string; title: string }[]; missedTitles?: { id: string; title: string }[] } | undefined;
	if (!verdict?.ok) return null;
	const passed = verdict.passedTitles ?? [];
	const missed = verdict.missedTitles ?? [];
	return (
		<div data-testid="grade-card" className="my-3 rounded-xl border bg-card/60 p-3 font-ui text-xs">
			<p className="font-medium text-muted-foreground">Dinilai tutor · {passed.length} dari {passed.length + missed.length} topik sudah</p>
			<ul className="mt-2 space-y-1">
				{missed.map((n) => <li key={n.id}><span aria-hidden className="mr-2 text-warning">!</span>{n.title} <span className="text-muted-foreground">(belum)</span></li>)}
				{passed.map((n) => <li key={n.id}><span aria-hidden className="mr-2 text-success">✓</span>{n.title} <span className="text-muted-foreground">(sudah)</span></li>)}
			</ul>
		</div>
	);
}

/** Where a new round begins in the transcript. */
export function RoundCard({ part }: ArtifactPartProps) {
	const next = part.output as { ok?: boolean; round?: number; name?: string; optional?: boolean } | undefined;
	if (!next?.ok) return null;
	return (
		<p data-testid="round-card" className="my-4 text-center font-ui text-xs font-medium text-muted-foreground">
			Ronde {next.round} · {next.name}{next.optional ? " (opsional)" : ""}
		</p>
	);
}
