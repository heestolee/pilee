import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "pilee-memory-layer-"));
process.env.HOME = home;
const { default: memoryLayer } = await import("./index.ts");

type Entry = { content: string; kind?: "rule" | "record"; topic?: string };

function writeUserMemories(entries: Entry[]) {
	const dir = join(home, ".pi", "memory", "user");
	mkdirSync(dir, { recursive: true });
	const memories = entries.map((entry, index) => ({ id: `mem_${index}`, scope: "user", topic: entry.topic ?? "general", kind: entry.kind, content: entry.content, createdAt: 1, updatedAt: 1 }));
	writeFileSync(join(dir, "MEMORY.json"), JSON.stringify({ memories }));
}

async function createHarness() {
	const hooks: Record<string, (...args: any[]) => any> = {};
	const tools: Record<string, any> = {};
	const pi = new Proxy({
		on: (name: string, handler: (...args: any[]) => any) => { hooks[name] = handler; },
		registerTool: (tool: any) => { tools[tool.name] = tool; },
		exec: async () => ({ code: 0, stdout: "git@github.com:acme/repo.git", stderr: "" }),
	} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (() => {}) });
	memoryLayer(pi as any);
	await hooks.session_start({ reason: "startup" }, { cwd: home });
	const start = async () => (await hooks.before_agent_start({ systemPrompt: "base" }, {}))?.systemPrompt as string | undefined;
	const call = async (name: string, params: Record<string, unknown>) => (await tools[name].execute("call", params)).content[0].text as string;
	return { hooks, start, call };
}

test("memories stay fixed within a session and refresh after compaction", async () => {
	writeUserMemories([{ content: "first memory" }]);
	const { hooks, start } = await createHarness();

	const first = await start();
	assert.match(first!, /first memory/);

	writeUserMemories([{ content: "first memory" }, { content: "added by another panel" }]);
	assert.equal(await start(), first);

	await hooks.session_compact({}, {});
	assert.match((await start())!, /added by another panel/);
});

test("rules are loaded while work records are only counted", async () => {
	writeUserMemories([
		{ content: "always answer in Korean" },
		{ content: "pilee 0.1.379 deployed with runtime path X", kind: "record", topic: "pilee" },
		{ content: "pilee 0.1.378 deployed", kind: "record", topic: "pilee" },
	]);
	const prompt = (await (await createHarness()).start())!;
	assert.match(prompt, /- always answer in Korean\n/);
	assert.doesNotMatch(prompt, /\(id: mem_/);
	assert.doesNotMatch(prompt, /deployed/);
	assert.match(prompt, /Work records are stored but not loaded[^\n]*pilee 2\. Search them with the recall tool/);
});

test("remember stores the requested kind and recall matches every keyword", async () => {
	writeUserMemories([
		{ content: "pilee runtime was switched to 0.1.379", kind: "record", topic: "pilee" },
		{ content: "runtime notes for lambda" },
	]);
	const { start, call } = await createHarness();
	await call("remember", { content: "worktree prune archived 254 folders", kind: "record", scope: "user", topic: "pilee" });

	assert.doesNotMatch((await start())!, /prune archived/);
	assert.match(await call("recall", { query: "prune archived" }), /\[user\/pilee · record\] worktree prune archived/);

	const both = await call("recall", { query: "pilee runtime" });
	assert.match(both, /switched to 0\.1\.379/);
	assert.doesNotMatch(both, /lambda/);

	assert.match(await call("recall", { query: "runtime unknownword" }), /lambda/);
});
