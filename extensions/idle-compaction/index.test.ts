import assert from "node:assert/strict";
import test from "node:test";
import idleCompaction, { IDLE_COMPACTION_THRESHOLD } from "./index.ts";

function createHarness() {
	let settled: (event: unknown, ctx: unknown) => void = () => {};
	idleCompaction({ on: (name: string, handler: typeof settled) => { if (name === "agent_settled") settled = handler; } } as any);
	const compactions: Array<{ onComplete: () => void; onError: () => void }> = [];
	const settle = (tokens: number | null, hasUI = true) => settled({ aborted: false }, {
		hasUI,
		getContextUsage: () => ({ tokens, contextWindow: 1_000_000, percent: null }),
		compact: (options: { onComplete: () => void; onError: () => void }) => compactions.push(options),
		ui: { notify: () => {} },
	});
	return { settle, compactions };
}

test("compacts once after the run settles above the threshold", () => {
	const { settle, compactions } = createHarness();
	settle(IDLE_COMPACTION_THRESHOLD - 1);
	settle(null);
	assert.equal(compactions.length, 0);

	settle(IDLE_COMPACTION_THRESHOLD + 1);
	settle(IDLE_COMPACTION_THRESHOLD + 2);
	assert.equal(compactions.length, 1);

	compactions[0].onError();
	settle(IDLE_COMPACTION_THRESHOLD + 3);
	assert.equal(compactions.length, 2);
});

test("leaves print-mode and subagent runs alone", () => {
	const { settle, compactions } = createHarness();
	settle(IDLE_COMPACTION_THRESHOLD + 1, false);
	assert.equal(compactions.length, 0);
});
