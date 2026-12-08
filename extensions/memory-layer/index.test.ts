import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "pilee-memory-layer-"));
process.env.HOME = home;
const { default: memoryLayer } = await import("./index.ts");

function writeUserMemories(contents: string[]) {
	const dir = join(home, ".pi", "memory", "user");
	mkdirSync(dir, { recursive: true });
	const memories = contents.map((content, index) => ({ id: `mem_${index}`, scope: "user", topic: "general", content, createdAt: 1, updatedAt: 1 }));
	writeFileSync(join(dir, "MEMORY.json"), JSON.stringify({ memories }));
}

function createHarness() {
	const hooks: Record<string, (...args: any[]) => any> = {};
	const pi = new Proxy({
		on: (name: string, handler: (...args: any[]) => any) => { hooks[name] = handler; },
		exec: async () => ({ code: 0, stdout: "git@github.com:acme/repo.git", stderr: "" }),
	} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (() => {}) });
	memoryLayer(pi as any);
	return hooks;
}

test("memories stay fixed within a session and refresh after compaction", async () => {
	writeUserMemories(["first memory"]);
	const hooks = createHarness();
	await hooks.session_start({ reason: "startup" }, { cwd: home });

	const first = await hooks.before_agent_start({ systemPrompt: "base" }, {});
	assert.match(first.systemPrompt, /first memory/);

	writeUserMemories(["first memory", "added by another panel"]);
	const second = await hooks.before_agent_start({ systemPrompt: "base" }, {});
	assert.equal(second.systemPrompt, first.systemPrompt);

	await hooks.session_compact({}, {});
	const afterCompact = await hooks.before_agent_start({ systemPrompt: "base" }, {});
	assert.match(afterCompact.systemPrompt, /added by another panel/);
});
