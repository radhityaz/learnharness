import { effectivePromptSegments } from "../prompt-segments.ts";
import type { AgentKind } from "../teacher-agent.ts";

/**
 * What an Antigravity chat tells agy, and when (design B, docs/antigravity.md).
 *
 * agy takes a system-prompt append only once, at `session/new`, and keeps
 * it for the life of the session. A teach chat moves through phases
 * (primer → prober → teacher), each with its own prompt. So the append
 * holds only what every phase of the chat shares (the base prompt and the
 * shared fragments common to all phases) plus the agy fragment below; each
 * phase's own instructions arrive as a `[LearnHarness]` phase brief at the
 * start of the first turn in that phase, and replace the previous phase's.
 */

/** The phases a chat of each kind can be in, in order. */
export function phasesFor(kind: AgentKind): AgentKind[] {
	return kind === "practice" ? ["practice"] : ["primer", "prober", "teacher"];
}

const PHASE_LABEL: Record<AgentKind, string> = {
	primer: "Priming",
	prober: "Probe",
	teacher: "Teach",
	practice: "Practice",
};

/** The prefix that marks a message as coming from the app, not the learner. */
export const APP_PREFIX = "[LearnHarness]";

/** The agy-only rules: how to read app messages, which tools exist, and
 *  when to stop. Appended at `session/new` after the shared prompt. */
export const AGY_FRAGMENT = [
	"# Running inside LearnHarness",
	"",
	`You are running inside LearnHarness through Antigravity. Messages that start with ${APP_PREFIX} come from the app, not from the learner: phase instructions, the learner's answers to your questions, background job results and other events. Any other message is the learner speaking.`,
	"",
	"- Your text replies are shown to the learner as you write them.",
	"- Use only the LearnHarness tools (the `learnharness` MCP server). Never use file, terminal, browser, web search or any other built-in tool; they are refused.",
	"- After a question tool succeeds, end your turn right away. The learner answers in a later message.",
	`- When a ${APP_PREFIX} message names the current phase, follow that phase's instructions from then on. They replace the instructions of any earlier phase, and that phase's tools are the ones available.`,
].join("\n");

/** What a question tool returns to agy once the question is on screen. */
export const AGY_QUESTION_POSED_TEXT = "Question shown to the learner. End your turn now; their answer arrives in a later message.";

/** The Retry request: LearnHarness never resends history, so agy is asked. */
export const AGY_RETRY_NOTE = `${APP_PREFIX} The learner asked for a fresh answer: your previous reply failed or was not useful. Answer again.`;

/** What agy gets for any tool call after a question has been posed. */
export const AGY_AWAITING_ANSWER_TEXT = "A question is waiting for the learner's answer. End your turn now.";

export type AgyPromptParts = {
	/** The `session/new` append: the agy fragment, then the shared prompt. */
	append: string;
	/** This phase's own instructions (phase fragments + plugin instructions). */
	phase: string;
};

function compose(texts: string[]): string {
	return texts.map((t) => t.trim()).filter(Boolean).join("\n\n---\n\n");
}

/**
 * Splits a phase's prompt into the shared append and the phase's own part.
 * `systemPrompt` is the built agent's full prompt; whatever follows the
 * composed builtin prompt (plugin instructions) belongs to the phase.
 */
export function agyPromptParts(kind: AgentKind, switches: Record<string, boolean>, systemPrompt: string): AgyPromptParts {
	const textOf = (segment: { enabled: boolean; overrideText: string | null; sourceText: string }) =>
		segment.enabled ? segment.overrideText! : segment.sourceText;
	const segments = effectivePromptSegments(kind, switches);
	const everyPhase = phasesFor(kind).map((phase) => new Set(effectivePromptSegments(phase, switches).map((s) => s.path)));
	const shared = segments.filter((s) => everyPhase.every((paths) => paths.has(s.path)));
	const own = segments.filter((s) => !shared.includes(s));
	const builtin = compose(segments.map(textOf));
	const extra = systemPrompt.startsWith(builtin) ? systemPrompt.slice(builtin.length) : "";
	return {
		append: compose([AGY_FRAGMENT, ...shared.map(textOf)]),
		phase: compose([...own.map(textOf), ...extra.split("\n\n---\n\n")]),
	};
}

/** The `[LearnHarness]` message that opens a phase. */
export function phaseBrief(kind: AgentKind, phaseInstructions: string): string {
	const head = `${APP_PREFIX} Current phase: ${PHASE_LABEL[kind]}. The instructions below apply from now on and replace those of any earlier phase.`;
	return phaseInstructions.trim() ? `${head}\n\n${phaseInstructions.trim()}` : head;
}
