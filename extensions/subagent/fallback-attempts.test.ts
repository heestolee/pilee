import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentConfig } from "./agents.ts";
import { executeModelFallbackChain } from "./model-fallback.ts";
import { readPersistedSessionSnapshot, resolvePersistedRunExitCode } from "./persisted-session.ts";
import { runSingleAgent } from "./runner.ts";

const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
const user = (text: string) => line({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (stopReason: string, extra: Record<string, unknown> = {}) =>
	line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: stopReason }], stopReason, ...extra } });
const marker = (exitCode: number, extra: Record<string, unknown> = {}) =>
	line({ type: "subagent_done", timestamp: Date.now(), exitCode, runtime: "pi", ...extra });

function withSession(content: string, check: (sessionFile: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "pilee-subagent-attempts-"));
	try {
		const sessionFile = join(dir, "session.jsonl");
		writeFileSync(sessionFile, content);
		check(sessionFile);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("앞 시도가 실패하고 fallback 시도가 도는 동안 실행은 끝나지 않은 것으로 본다", () => {
	const failedAttempt = user("task") + assistant("error", { errorMessage: "usage limit" }) + marker(1, { stopReason: "error", fallbackPending: true });

	// 다음 시도가 아직 시작되기 전
	withSession(failedAttempt, (sessionFile) => {
		const snapshot = readPersistedSessionSnapshot(sessionFile);
		assert.equal(snapshot.completionMarker?.fallbackPending, true);
		assert.equal(resolvePersistedRunExitCode(snapshot, { live: false }), undefined);
	});

	// 다음 시도가 도는 중
	withSession(failedAttempt + user("task") + assistant("toolUse"), (sessionFile) => {
		const snapshot = readPersistedSessionSnapshot(sessionFile);
		assert.equal(snapshot.isTerminal, false);
		assert.equal(resolvePersistedRunExitCode(snapshot, { live: true }), undefined);
	});

	// 다음 시도가 성공
	withSession(failedAttempt + user("task") + assistant("stop") + marker(0, { stopReason: "stop" }), (sessionFile) => {
		assert.equal(resolvePersistedRunExitCode(readPersistedSessionSnapshot(sessionFile), { live: false }), 0);
	});
});

test("마지막 시도가 실패하면 실패로 본다", () => {
	withSession(user("task") + assistant("error") + marker(1, { stopReason: "error" }), (sessionFile) => {
		assert.equal(resolvePersistedRunExitCode(readPersistedSessionSnapshot(sessionFile), { live: true }), 1);
	});
});

test("실행 중인 시도의 오류는 runner 가 완료 표식을 남기기 전까지 실패로 단정하지 않는다", () => {
	withSession(user("task") + assistant("error"), (sessionFile) => {
		const snapshot = readPersistedSessionSnapshot(sessionFile);
		assert.equal(resolvePersistedRunExitCode(snapshot, { live: true }), undefined);
		assert.equal(resolvePersistedRunExitCode(snapshot, { live: false }), 1);
	});
});

test("fallback chain 은 마지막 시도가 아닐 때만 다음 시도가 있다고 알린다", async () => {
	const seen: boolean[] = [];
	await executeModelFallbackChain({
		primaryRuntime: "pi",
		primaryModel: "a",
		fallbackModels: ["b", "c"],
		execute: async (spec) => {
			seen.push(spec.hasNextAttempt);
			return { exitCode: 1 };
		},
	});
	assert.deepEqual(seen, [true, true, false]);
});

// 리미트로 실패한 시도는 agent_end 뒤에도 프로세스가 남아 SIGTERM 을 받은 뒤 세션 기록을 마저 쓰고 끝난다.
// 다음 fallback 시도는 그 프로세스가 끝난 뒤 시작해야 같은 세션 파일을 두 프로세스가 동시에 쓰지 않는다.
const FAKE_PI = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
const model = args[args.indexOf("--model") + 1];
const log = (entry) => fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ ...entry, model, at: Date.now() }) + "\\n");
const write = (entry) => fs.appendFileSync(sessionFile, JSON.stringify(entry) + "\\n");
log({ event: "start" });
write({ type: "message", message: { role: "user", content: [{ type: "text", text: "task" }] } });
const failed = model === "fake/limit";
const message = { role: "assistant", content: [{ type: "text", text: failed ? "" : "done" }], stopReason: failed ? "error" : "stop", ...(failed && { errorMessage: "usage limit" }) };
write({ type: "message", message });
process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
process.stdout.write(JSON.stringify({ type: "agent_end", messages: [message] }) + "\\n");
if (!failed) {
	log({ event: "exit" });
	process.exit(0);
}
setInterval(() => {}, 1000);
process.on("SIGTERM", () => {
	setTimeout(() => {
		write({ type: "session_info", name: "late write after SIGTERM" });
		log({ event: "exit" });
		process.exit(1);
	}, 800);
});
`;

test("실패한 시도의 pi 프로세스가 끝난 뒤 다음 fallback 시도를 시작하고, 그동안 실행을 실패로 보지 않는다", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pilee-subagent-fake-pi-"));
	const previousPath = process.env.PATH;
	const previousLog = process.env.FAKE_PI_LOG;
	try {
		const bin = join(dir, "bin");
		const fakePi = join(bin, "pi");
		mkdirSync(bin);
		writeFileSync(fakePi, FAKE_PI);
		chmodSync(fakePi, 0o755);
		const logFile = join(dir, "log.jsonl");
		appendFileSync(logFile, "");
		process.env.PATH = `${bin}:${previousPath}`;
		process.env.FAKE_PI_LOG = logFile;
		const sessionFile = join(dir, "session.jsonl");
		const agent: AgentConfig = {
			name: "verifier",
			description: "test",
			model: "fake/limit",
			modelFallbacks: ["fake/ok"],
			systemPrompt: "",
			source: "user",
			filePath: join(dir, "verifier.md"),
			runtime: "pi",
		};

		const result = await runSingleAgent(dir, [agent], "verifier", "task", undefined, undefined, undefined, () => ({}) as never, sessionFile);

		assert.equal(result.exitCode, 0);
		const events = readFileSync(logFile, "utf8").trim().split("\n").map((entry) => JSON.parse(entry));
		const limitExit = events.find((entry) => entry.model === "fake/limit" && entry.event === "exit");
		const okStart = events.find((entry) => entry.model === "fake/ok" && entry.event === "start");
		assert.ok(okStart, `fallback 시도가 시작되지 않음: ${JSON.stringify(events)}`);
		assert.ok(
			limitExit && limitExit.at <= okStart.at,
			`fallback 시도가 이전 pi 프로세스가 끝나기 전에 시작됨: ${JSON.stringify(events)}`,
		);

		const markers = readFileSync(sessionFile, "utf8")
			.trim()
			.split("\n")
			.map((entry) => JSON.parse(entry))
			.filter((entry) => entry.type === "subagent_done");
		assert.equal(markers.at(0)?.fallbackPending, true);
		assert.equal(markers.at(-1)?.exitCode, 0);
		assert.equal(markers.at(-1)?.fallbackPending, undefined);
		assert.equal(resolvePersistedRunExitCode(readPersistedSessionSnapshot(sessionFile), { live: false }), 0);
	} finally {
		process.env.PATH = previousPath;
		if (previousLog === undefined) delete process.env.FAKE_PI_LOG;
		else process.env.FAKE_PI_LOG = previousLog;
		rmSync(dir, { recursive: true, force: true });
	}
});
