/** A dead renderer must bring its own page back, never loop tightly, and leave a cause in the log. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const { attachRendererRecovery, retryDelay } = createRequire(import.meta.url)("../electron/renderer-recovery.cjs");

function harness() {
	const state = { now: 0, destroyed: false, crashed: false, reloads: 0, logs: [] as string[], queue: [] as { run: () => void; ms: number }[] };
	const webContents = Object.assign(new EventEmitter(), {
		isCrashed: () => state.crashed,
		reload: () => { state.reloads++; state.crashed = false; },
	});
	attachRendererRecovery({ webContents, isDestroyed: () => state.destroyed }, {
		log: (line: string) => state.logs.push(line), now: () => state.now,
		schedule: (run: () => void, ms: number) => { state.queue.push({ run, ms }); }, freeMemoryMB: () => 512,
	});
	const crash = (reason = "crashed") => { state.crashed = true; webContents.emit("render-process-gone", {}, { reason, exitCode: 5 }); };
	return { state, crash };
}

describe("renderer recovery", () => {
	it("reloads after the event, and logs the reason", () => {
		const { state, crash } = harness();
		crash("oom");
		assert.equal(state.reloads, 0, "must not reload inside the event");
		assert.equal(state.queue[0]!.ms, 0);
		state.queue[0]!.run();
		assert.equal(state.reloads, 1);
		assert.match(state.logs[0]!, /reason=oom exitCode=5 recent=1 freeMemoryMB=512/);
	});
	it("waits longer while crashes keep coming, then starts over after a quiet minute", () => {
		const { state, crash } = harness();
		for (let i = 0; i < 7; i++) { crash(); const job = state.queue.at(-1)!; state.now += job.ms; job.run(); }
		assert.deepEqual(state.queue.map(job => job.ms), [0, 2000, 4000, 8000, 16000, 30000, 30000]);
		assert.equal(state.reloads, 7);
		state.now += 60_001; crash();
		assert.equal(state.queue.at(-1)!.ms, 0);
		assert.equal(retryDelay(50), 30_000);
	});
	it("leaves a closed window and a manually reloaded page alone", () => {
		const closed = harness();
		closed.crash(); closed.state.destroyed = true; closed.state.queue[0]!.run();
		assert.equal(closed.state.reloads, 0);
		const manual = harness();
		manual.crash(); manual.state.crashed = false; manual.state.queue[0]!.run();
		assert.equal(manual.state.reloads, 0);
	});
	it("keeps one reload pending at a time", () => {
		const { state, crash } = harness();
		crash(); crash();
		assert.equal(state.queue.length, 1);
	});
});
