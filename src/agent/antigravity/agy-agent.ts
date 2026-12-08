import { randomBytes } from "node:crypto";

import { runToolCall, type Agent, type AgentEvent, type AgentMessage, type AgentState } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";

import type { AntigravityState } from "../../core/contracts.ts";
import { QUESTION_TOOLS } from "../../core/pending.ts";
import { newMessageId, type LhMessage } from "../../core/native-messages.ts";
import { pluginQuestionLedgerFor } from "../plugin-question-tools.ts";
import type { AgentKind } from "../teacher-agent.ts";
import type { AcpPromptResult, AcpUpdate, AcpUsage } from "./acp-client.ts";
import { AGY_API, AGY_PROVIDER } from "./constants.ts";
import { deliveryStart, renderDelta } from "./delta.ts";
import { decidePermission, type AgyToolCall, type AgyToolHost, type AgyToolOutcome } from "./mcp-server.ts";
import { AGY_AWAITING_ANSWER_TEXT, AGY_QUESTION_POSED_TEXT, phaseBrief, type AgyPromptParts } from "./prompt.ts";
import type { AgySessions, AgyLiveSession } from "./sessions.ts";

/**
 * The turn engine for an Antigravity chat (design B, docs/antigravity.md).
 *
 * The chat handler still builds the ordinary LearnHarness agent for the
 * phase (`inner`): its prompt, tools and hooks. Its pi loop never runs.
 * Instead this adapter exposes the slice of the pi `Agent` surface that
 * `runPiTurn`, the steer registry and the jobs use (subscribe, continue,
 * abort, steer, clearSteeringQueue, state), and `continue()`:
 *
 * 1. sends agy only what the chat record holds past the watermark (plus the
 *    phase brief on a phase change), never a replay;
 * 2. turns agy's streamed text and thoughts into assistant messages and the
 *    pi events the UI already understands;
 * 3. runs each LearnHarness tool agy calls over MCP through pi's own
 *    `runToolCall` (argument preparation, schema validation, the agent's
 *    hooks, execution), so a tool behaves exactly as in a pi turn;
 * 4. ends the turn after a posed question (the agent's `finishTurn`), by
 *    cancelling agy's prompt.
 *
 * A steer during a prompt cancels it and sends again with the steer.
 */

export { AGY_API };

export type AgyAgentOptions = {
	/** The phase's ordinary LearnHarness agent: prompt, tools and hooks. */
	inner: Agent;
	kind: AgentKind;
	chatId: string;
	sessions: Pick<AgySessions, "acquire">;
	host: AgyToolHost;
	prompt: AgyPromptParts;
	/** agy config values ("model", "thought_level"). */
	config: Record<string, string>;
	/** The model name stamped on assistant messages. */
	model: string;
	/** The chat's stored agy link, if any. */
	state: AntigravityState | undefined;
	saveState: (state: AntigravityState) => void;
	onUsage?: (usage: Usage) => void;
	/** An app note for agy at the start of this run's first prompt (Retry). */
	note?: string;
};

type Listener = (event: AgentEvent, signal: AbortSignal) => Promise<void> | void;

function zeroUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function usageFromAcp(usage: AcpUsage): Usage {
	const input = usage.inputTokens ?? 0;
	const output = usage.outputTokens ?? 0;
	const cacheRead = usage.cachedReadTokens ?? 0;
	const cacheWrite = usage.cachedWriteTokens ?? 0;
	return {
		...zeroUsage(),
		input,
		output,
		cacheRead,
		cacheWrite,
		...(usage.thoughtTokens === undefined ? {} : { reasoning: usage.thoughtTokens }),
		totalTokens: usage.totalTokens ?? input + output + cacheRead + cacheWrite,
	};
}

function isQuestionPlaceholder(message: LhMessage): boolean {
	return message.role === "toolResult" && (QUESTION_TOOLS as readonly string[]).includes(message.toolName) && !message.isError;
}

/** The last message that will persist: question placeholders never do. */
function lastPersistedId(messages: readonly LhMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.id && !isQuestionPlaceholder(message)) return message.id;
	}
	return null;
}

function newToolCallId(): string {
	return `agy_${randomBytes(8).toString("hex")}`;
}

function snapshot(message: AssistantMessage): AssistantMessage {
	return { ...message, content: message.content.map((block) => ({ ...block })) };
}

export class AgyAgent {
	private readonly listeners = new Set<Listener>();
	private steering: AgentMessage[] = [];
	private agy: AntigravityState | undefined;
	private live: AgyLiveSession | null = null;
	private controller: AbortController | null = null;
	/** The assistant message agy is streaming into, if any. */
	private current: (AssistantMessage & { id: string }) | null = null;
	/** The last assistant message of the running prompt (usage lands there). */
	private lastAssistant: AssistantMessage | null = null;
	private prompting = false;
	private cutForSteer = false;
	private questionPosed = false;
	private runStart = 0;
	private events: Promise<void> = Promise.resolve();
	private tools: Promise<unknown> = Promise.resolve();

	constructor(private readonly options: AgyAgentOptions) {
		this.agy = options.state;
		// Plugin questions track poses through the running agent's events.
		pluginQuestionLedgerFor(options.inner)?.bind(this as unknown as Agent);
	}

	/** This adapter where a pi `Agent` is expected (runPiTurn, the registry). */
	asAgent(): Agent {
		return this as unknown as Agent;
	}

	get state(): AgentState {
		return this.options.inner.state;
	}

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	steer(message: AgentMessage): void {
		this.steering.push(message);
		// Cut the running prompt and send again with the steer. After a posed
		// question the turn is over; the steer waits, as in a pi turn.
		if (this.prompting && !this.questionPosed) {
			this.cutForSteer = true;
			this.live?.cancel();
		}
	}

	clearSteeringQueue(): void {
		this.steering = [];
	}

	abort(): void {
		if (!this.controller || this.controller.signal.aborted) return;
		this.controller.abort();
		this.live?.cancel();
	}

	async continue(): Promise<void> {
		const controller = new AbortController();
		this.controller = controller;
		this.runStart = this.state.messages.length;
		this.emit({ type: "agent_start" });
		try {
			await this.run(controller.signal);
		} catch (error) {
			await this.fail(error, controller.signal.aborted);
		}
		this.emit({ type: "agent_end", messages: [...this.state.messages] });
		try {
			await this.events;
		} finally {
			this.controller = null;
			this.live = null;
		}
	}

	private get signal(): AbortSignal {
		return this.controller?.signal ?? AbortSignal.abort();
	}

	private emit(event: AgentEvent): void {
		const signal = this.signal;
		this.events = this.events.then(async () => {
			for (const listener of this.listeners) await listener(event, signal);
		});
	}

	private record(): LhMessage[] {
		return (this.state.messages as LhMessage[]).filter((m) => (m as { role: string }).role !== "system");
	}

	private append(message: AgentMessage): void {
		this.state.messages = [...this.state.messages, message];
	}

	private save(state: AntigravityState): void {
		this.agy = state;
		this.options.saveState(state);
	}

	private drainSteering(): void {
		const queued = this.steering;
		this.steering = [];
		for (const message of queued) {
			this.emit({ type: "message_start", message });
			this.append(message);
			this.emit({ type: "message_end", message });
		}
	}

	private async run(signal: AbortSignal): Promise<void> {
		const { inner, host, kind } = this.options;
		this.drainSteering();
		host.setTools(inner.state.tools);
		const live = await this.options.sessions.acquire({
			chatId: this.options.chatId,
			storedSessionId: this.agy?.sessionId,
			systemPromptAppend: this.options.prompt.append,
			config: this.options.config,
			mcp: { url: host.url, token: host.token },
			toolsSignature: host.signature,
			// A replacement session keeps the watermark: LearnHarness never
			// replays history, even into a fresh agy session.
			onSessionCreated: (sessionId) => this.save({ sessionId, deliveredThrough: this.agy?.deliveredThrough ?? null, phase: null }),
		});
		this.live = live;
		const agy = (): AntigravityState => this.agy ?? { sessionId: live.sessionId, deliveredThrough: null, phase: null };
		let note = this.options.note;
		while (!signal.aborted) {
			const messages = this.record();
			const blocks = [
				...(agy().phase === kind ? [] : [{ type: "text" as const, text: phaseBrief(kind, this.options.prompt.phase) }]),
				...renderDelta(messages.slice(deliveryStart(messages, agy().deliveredThrough))),
				...(note ? [{ type: "text" as const, text: note }] : []),
			];
			note = undefined;
			if (blocks.length === 0) return;
			this.save({ ...agy(), sessionId: live.sessionId, deliveredThrough: lastPersistedId(messages) ?? agy().deliveredThrough, phase: kind });
			this.cutForSteer = false;
			this.questionPosed = false;
			this.lastAssistant = null;
			host.bind((call, callSignal) => this.onToolCall(call, callSignal));
			this.prompting = true;
			let result: AcpPromptResult;
			try {
				result = await live.prompt(blocks, {
					onUpdate: (update) => this.onUpdate(update),
					onPermission: (request) => decidePermission(request, host.toolNames()),
				});
			} finally {
				this.prompting = false;
				host.bind(null);
			}
			await this.tools;
			this.finishPrompt(result, signal.aborted);
			// agy has seen its own output and every tool result it got.
			this.save({ ...agy(), deliveredThrough: lastPersistedId(this.record()) ?? agy().deliveredThrough });
			// A question posed before the steer's cut landed still ends the
			// turn: the steer waits for the next run, as in a pi turn (the
			// 2026-12-07 E2E race buried a quiz under the steer's reply).
			if (!this.cutForSteer || signal.aborted || this.questionPosed) return;
			this.drainSteering();
		}
	}

	private onUpdate(update: AcpUpdate): void {
		if (this.questionPosed) return; // the turn ended at the question
		const kind = update.sessionUpdate;
		if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return;
		const content = update.content as { type?: string; text?: unknown } | undefined;
		if (content?.type !== "text" || typeof content.text !== "string" || content.text === "") return;
		const message = this.ensureAssistant();
		const last = message.content.at(-1);
		if (kind === "agent_message_chunk") {
			if (last?.type === "text") last.text += content.text;
			else message.content.push({ type: "text", text: content.text });
		} else {
			if (last?.type === "thinking") last.thinking += content.text;
			else message.content.push({ type: "thinking", thinking: content.text });
		}
		const partial = snapshot(message);
		const contentIndex = message.content.length - 1;
		this.emit({
			type: "message_update",
			message: partial,
			assistantMessageEvent: kind === "agent_message_chunk"
				? { type: "text_delta", contentIndex, delta: content.text, partial }
				: { type: "thinking_delta", contentIndex, delta: content.text, partial },
		});
	}

	private ensureAssistant(): AssistantMessage & { id: string } {
		if (this.current) return this.current;
		const message: AssistantMessage & { id: string } = {
			id: newMessageId(),
			role: "assistant",
			content: [],
			api: AGY_API,
			provider: AGY_PROVIDER,
			model: this.options.model,
			usage: zeroUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.current = message;
		this.lastAssistant = message;
		this.emit({ type: "turn_start" });
		this.emit({ type: "message_start", message: snapshot(message) });
		return message;
	}

	/** Ends the streaming assistant message (if any) and returns it. */
	private endAssistant(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage | null {
		const message = this.current;
		if (!message) return null;
		this.current = null;
		message.stopReason = stopReason;
		if (errorMessage !== undefined) message.errorMessage = errorMessage;
		this.append(message);
		this.emit({ type: "message_end", message });
		return message;
	}

	private finishPrompt(result: AcpPromptResult, aborted: boolean): void {
		const reason = result.stopReason;
		const ended = aborted
			? this.endAssistant("aborted")
			: reason === "max_tokens" || reason === "max_turn_requests"
				? this.endAssistant("length")
				: reason === "refusal"
					? this.endAssistant("error", "Antigravity declined to answer.")
					: this.endAssistant("stop");
		if (ended) this.emit({ type: "turn_end", message: ended, toolResults: [] });
		if (result.usage) {
			const usage = usageFromAcp(result.usage);
			if (this.lastAssistant) this.lastAssistant.usage = usage;
			if (!aborted) this.options.onUsage?.(usage);
		}
	}

	private async fail(error: unknown, aborted: boolean): Promise<void> {
		await this.tools;
		const text = error instanceof Error ? error.message : String(error);
		if (aborted) {
			const ended = this.endAssistant("aborted");
			if (ended) this.emit({ type: "turn_end", message: ended, toolResults: [] });
			return;
		}
		this.ensureAssistant();
		const ended = this.endAssistant("error", text);
		if (ended) this.emit({ type: "turn_end", message: ended, toolResults: [] });
	}

	private onToolCall(call: AgyToolCall, callSignal: AbortSignal): Promise<AgyToolOutcome> {
		const run = this.tools.then(() => this.runTool(call, callSignal));
		this.tools = run.catch(() => undefined);
		return run;
	}

	private async runTool(call: AgyToolCall, callSignal: AbortSignal): Promise<AgyToolOutcome> {
		const turnSignal = this.signal;
		if (this.questionPosed) return { content: [{ type: "text", text: AGY_AWAITING_ANSWER_TEXT }], isError: true };
		if (turnSignal.aborted) return { content: [{ type: "text", text: "The turn was stopped. End your turn." }], isError: true };
		const { inner } = this.options;
		const assistant = this.ensureAssistant();
		const toolCall: ToolCall = { type: "toolCall", id: newToolCallId(), name: call.name, arguments: call.arguments };
		assistant.content.push(toolCall);
		this.endAssistant("toolUse");
		this.emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });
		const signal = AbortSignal.any([callSignal, turnSignal]);
		const tools = inner.state.tools;
		const outcome = await runToolCall(toolCall, {
			tools,
			assistantMessage: assistant,
			context: { messages: this.state.messages, tools },
			signal,
			beforeToolCall: inner.beforeToolCall,
			afterToolCall: inner.afterToolCall,
			onUpdate: (partialResult) => this.emit({ type: "tool_execution_update", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments, partialResult }),
		});
		const result: ToolResultMessage & { id: string } = {
			id: newMessageId(),
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: outcome.result.content ?? [],
			details: outcome.result.details,
			isError: outcome.isError,
			...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
			timestamp: Date.now(),
		};
		this.emit({ type: "tool_execution_end", toolCallId: toolCall.id, toolName: toolCall.name, result: outcome.result, isError: outcome.isError, ...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }) });
		this.emit({ type: "message_start", message: result });
		this.append(result);
		this.emit({ type: "message_end", message: result });
		const decision = (await inner.finishTurn?.({
			message: assistant,
			toolResults: [result],
			context: { messages: this.state.messages, tools },
			newMessages: this.state.messages.slice(this.runStart),
		}, signal)) as { action?: string } | undefined;
		this.emit({ type: "turn_end", message: assistant, toolResults: [result] });
		await this.events;
		if (decision?.action === "end" && !turnSignal.aborted) {
			// The question is on screen: the turn ends here. Answer agy first,
			// then cancel its prompt.
			this.questionPosed = true;
			const live = this.live;
			setTimeout(() => live?.cancel(), 0);
			return { content: [{ type: "text", text: AGY_QUESTION_POSED_TEXT }], isError: false };
		}
		return { content: result.content, isError: result.isError };
	}
}
