import assert from "node:assert/strict";
import test from "node:test";
import registerQueued from "./index.ts";

function fixture() {
	const hooks = new Map<string, Function>();
	const notices: string[] = [];
	let stale = false;
	let staleAccesses = 0;
	const ctx = { get hasUI() { if (stale) { staleAccesses++; throw new Error("ctx is stale"); } return true; },
		isIdle: () => false, hasPendingMessages: () => true,
		ui: { notify: (text: string) => notices.push(text), setWidget() {} } };
	registerQueued({ on: (name: string, fn: Function) => hooks.set(name, fn) } as any);
	return { emit: (name: string, event = {}) => hooks.get(name)!(event, ctx), notices, makeStale: () => { stale = true; }, get staleAccesses() { return staleAccesses; } };
}

test("watchdog reads current toolName and command/path, survives replacement and stops on settlement", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const f = fixture();
	await f.emit("session_start");
	await f.emit("agent_start");
	await f.emit("tool_execution_start", { toolCallId: "install", toolName: "bash", args: { command: "pnpm install --frozen-lockfile" } });
	t.mock.timers.tick(300_000);
	assert.match(f.notices.at(-1)!, /⏳ 5분째 명령 실행 중 — pnpm install --frozen-lockfile/);
	assert.match(f.notices.at(-1)!, /패키지 설치 중/);
	await f.emit("agent_end");
	t.mock.timers.tick(300_000);
	assert.equal(f.notices.length, 2, "agent_end must not stop watchdog during recovery");
	await f.emit("agent_settled");
	t.mock.timers.tick(300_000);
	assert.equal(f.notices.length, 2);
	for (const reason of ["reload", "new", "resume", "fork"]) {
		await f.emit("session_shutdown", { reason });
		await f.emit("session_shutdown", { reason });
		await f.emit("session_start", { reason });
		await f.emit("agent_start");
		await f.emit("tool_execution_start", { toolCallId: `read-${reason}`, toolName: "read", args: { path: "/fixture/target.ts" } });
		t.mock.timers.tick(300_000);
		assert.match(f.notices.at(-1)!, /read 도구 실행 중 — \/fixture\/target.ts/);
	}
	await f.emit("agent_end");
	await f.emit("session_shutdown", { reason: "reload" });
	f.makeStale();
	t.mock.timers.tick(600_000);
	assert.equal(f.staleAccesses, 0, "disposed delayed sync and intervals must not read old ctx");
});

test("idle notice says what is in progress from title, narration, tool output and model wait", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const f = fixture();
	await f.emit("session_start");
	await f.emit("agent_start");
	await f.emit("message_end", { message: { role: "assistant", content: [
		{ type: "text", text: "빌드를 올렸습니다.\nTestFlight 처리 완료까지 1분 간격으로 확인하겠습니다." },
		{ type: "toolCall", id: "poll", name: "bash", arguments: {} },
	] } });
	await f.emit("tool_execution_start", { toolCallId: "poll", toolName: "bash", args: {
		title: "TestFlight 빌드 처리 상태 반복 확인",
		command: "cd ~ && for i in $(seq 1 18); do timeout 60 playwright-cli -s=store goto https://appstoreconnect.apple.com > /dev/null 2>&1; sleep 60; done",
	} });
	t.mock.timers.tick(330_000);
	let notice = f.notices.at(-1)!;
	assert.match(notice, /^⏳ 5분째 명령 실행 중 — TestFlight 빌드 처리 상태 반복 확인$/m);
	assert.match(notice, /반복 확인 루프\(최대 18회\)/);
	assert.match(notice, /아직 명령 출력 없음/);
	assert.match(notice, /💬 직전 안내: TestFlight 처리 완료까지 1분 간격으로 확인하겠습니다\./);
	assert.doesNotMatch(notice, /playwright-cli/, "title replaces the raw command");

	await f.emit("tool_execution_update", { toolCallId: "poll", toolName: "bash", partialResult: { content: [{ type: "text", text: "try 7: processing\n\n" }] } });
	t.mock.timers.tick(300_000);
	notice = f.notices.at(-1)!;
	assert.match(notice, /📤 마지막 출력\(\d분 전\): try 7: processing/);

	await f.emit("tool_execution_end", { toolCallId: "poll", toolName: "bash", result: {}, isError: false });
	t.mock.timers.tick(300_000);
	notice = f.notices.at(-1)!;
	assert.match(notice, /^⚠️ 5분째 모델 응답 대기 중 — bash\(TestFlight 빌드 처리 상태 반복 확인\) 결과를 넘긴 뒤/m);
	assert.doesNotMatch(notice, /⏳/);
	await f.emit("session_shutdown", { reason: "reload" });
});

test("idle notice lists parallel tools separately", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const f = fixture();
	await f.emit("session_start");
	await f.emit("agent_start");
	await f.emit("tool_execution_start", { toolCallId: "a", toolName: "subagent", args: { command: "subagent run worker -- 조사" } });
	await f.emit("tool_execution_start", { toolCallId: "b", toolName: "web_search", args: { query: "TestFlight processing time" } });
	t.mock.timers.tick(300_000);
	const notice = f.notices.at(-1)!;
	assert.match(notice, /^⏳ 도구 2개 실행 중$/m);
	assert.match(notice, /^• 5분째 서브에이전트 작업 중 — subagent run worker -- 조사$/m);
	assert.match(notice, /^• 5분째 웹 검색 중 — TestFlight processing time$/m);
	await f.emit("session_shutdown", { reason: "reload" });
});

test("idle watchdog contains stale hasUI failures", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const f = fixture();
	await f.emit("session_start");
	await f.emit("agent_start");
	f.makeStale();
	assert.doesNotThrow(() => t.mock.timers.tick(600_000));
	assert.equal(f.staleAccesses, 1);
	await f.emit("session_shutdown", { reason: "reload" });
});
