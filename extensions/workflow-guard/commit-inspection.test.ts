import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import workflowGuard from "./index.ts";

function execute(command: string, args: string[], options: { cwd?: string } = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd, encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});
	return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: result.signal !== null };
}
function git(cwd: string, ...args: string[]) {
	const result = execute("git", args, { cwd });
	assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}
async function fixture(t: any, conflict = false, merge = true) {
	const cwd = await mkdtemp(join(tmpdir(), "commit-inspection-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-b", "main");
	git(cwd, "config", "user.email", "test@example.invalid");
	git(cwd, "config", "user.name", "Synthetic Test");
	git(cwd, "config", "commit.gpgsign", "false");
	await writeFile(join(cwd, "note.txt"), "base\n");
	git(cwd, "add", "."); git(cwd, "commit", "-m", "base");
	git(cwd, "checkout", "-b", "upstream");
	for (let i = 0; i < 12; i++) {
		const area = join(cwd, `area-${i % 4}`);
		await mkdir(area, { recursive: true });
		await writeFile(join(area, `file-${i}.txt`), "upstream\n".repeat(70));
	}
	if (conflict) await writeFile(join(cwd, "note.txt"), "upstream\n");
	git(cwd, "add", "."); git(cwd, "commit", "-m", "upstream");
	const upstream = git(cwd, "rev-parse", "HEAD");
	git(cwd, "checkout", "main");
	await writeFile(join(cwd, conflict ? "note.txt" : "local.txt"), "local\n");
	git(cwd, "add", "."); git(cwd, "commit", "-m", "local");
	const head = git(cwd, "rev-parse", "HEAD");
	if (merge) assert.equal(execute("git", ["merge", "--no-commit", "--no-ff", "upstream"], { cwd }).code, conflict ? 1 : 0);
	return { cwd, head, upstream };
}

type ExecResult = { code: number; stdout: string; stderr: string; killed?: boolean };
let sequence = 0;
function harness(cwd: string, override?: (args: string[]) => ExecResult | undefined) {
	const hooks: Record<string, any> = {}, tools: Record<string, any> = {}, entries: any[] = [];
	const pi = {
		on: (name: string, handler: any) => { hooks[name] = handler; },
		registerTool: (tool: any) => { tools[tool.name] = tool; },
		exec: async (command: string, args: string[], options: any) => override?.(args) ?? execute(command, args, options),
		getThinkingLevel: () => "high",
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	};
	workflowGuard(pi as any, { trustedInternalPullRequestRepositories: [] });
	const sessionFile = join(cwd, `session-${++sequence}.jsonl`);
	const ctx = { cwd, sessionManager: { getSessionFile: () => sessionFile, getBranch: () => entries } };
	return {
		hooks, tools, ctx,
		start: async (prompt = "변경을 커밋해줘") => {
			const result = await hooks.before_agent_start({ prompt, systemPrompt: "base" }, ctx);
			if (result?.message) entries.push({ type: "custom_message", ...structuredClone(result.message) });
			return result;
		},
		check: (command = "git commit -m merge", toolCallId = "commit") => hooks.tool_call({ toolName: "bash", toolCallId, input: { command } }, ctx),
	};
}
const approval = "정상 병합 커밋만 저장해. push는 하지 마.";

test("큰 upstream의 정상 병합은 신규 대규모 변경으로 차단하지 않는다", async (t) => {
	// given
	const repo = await fixture(t); const h = harness(repo.cwd); await h.start();
	const index = git(repo.cwd, "ls-files", "--stage");
	// when
	const result = await h.check();
	// then
	assert.equal(result, undefined);
	assert.equal(git(repo.cwd, "ls-files", "--stage"), index);
	git(repo.cwd, "commit", "-m", "merge");
	assert.equal(git(repo.cwd, "show", "-s", "--format=%P"), `${repo.head} ${repo.upstream}`);
});

test("작은 충돌 해결은 Git의 conflicted 자동 tree와 비교한다", async (t) => {
	// given
	const repo = await fixture(t, true);
	await writeFile(join(repo.cwd, "note.txt"), "resolved\n"); git(repo.cwd, "add", "note.txt");
	const h = harness(repo.cwd); await h.start();
	// when
	const result = await h.check();
	// then
	assert.equal(result, undefined);
	assert.equal(git(repo.cwd, "rev-parse", "MERGE_HEAD"), repo.upstream);
});

for (const merge of [false, true]) {
	test(`${merge ? "병합 중 추가" : "일반"} 대규모 변경은 계속 차단한다`, async (t) => {
		// given
		const repo = await fixture(t, false, merge);
		await writeFile(join(repo.cwd, "large.txt"), "extra\n".repeat(1000)); git(repo.cwd, "add", ".");
		const h = harness(repo.cwd); await h.start();
		// when
		const result = await h.check();
		// then
		assert.equal(result?.block, true); assert.match(result.reason, /large/);
	});
}

for (const prompt of [
	"일단 충돌나는거 해결 + update branch 부터 해볼까? 나한테 제발 다시 되묻지 않아도 되니 병합커밋 푸시까지 해줘",
	"그럼 메인에서 이어서 마무리해줘. 검증하고 병합커밋 푸시까지 진행해줘.",
]) {
	test("명시 승인된 큰 병합 snapshot은 한 번만 저장한다: " + prompt, async (t) => {
		const repo = await fixture(t, true);
		await writeFile(join(repo.cwd, "note.txt"), "resolved\n".repeat(774));
		git(repo.cwd, "add", "note.txt");
		const h = harness(repo.cwd); await h.start(prompt);
		assert.equal(await h.check(), undefined);
		assert.equal((await h.check(undefined, "again"))?.block, true);
	});
}

test("큰 병합 승인 후 index 변경은 재사용할 수 없다", async (t) => {
	const repo = await fixture(t, true);
	await writeFile(join(repo.cwd, "note.txt"), "resolved\n".repeat(774));
	git(repo.cwd, "add", "note.txt");
	const h = harness(repo.cwd); await h.start(approval);
	await writeFile(join(repo.cwd, "note.txt"), "different\n".repeat(774));
	git(repo.cwd, "add", "note.txt");
	assert.equal((await h.check())?.block, true);
});

test("명시 병합 승인은 일반 큰 커밋에 적용되지 않는다", async (t) => {
	const repo = await fixture(t, false, false);
	await writeFile(join(repo.cwd, "note.txt"), "extra\n".repeat(774));
	git(repo.cwd, "add", "note.txt");
	const h = harness(repo.cwd); await h.start(approval);
	assert.equal((await h.check())?.block, true);
});

test("정상 병합 커밋 명시 승인은 push 금지와 별도로 한 번만 적용된다", async (t) => {
	// given
	const repo = await fixture(t); const h = harness(repo.cwd); await h.start(approval);
	// when
	const commit = await h.check();
	const reused = await h.check(undefined, "reused");
	const push = await h.hooks.tool_call({ toolName: "bash", input: { command: "git push" } }, h.ctx);
	// then
	assert.equal(commit, undefined);
	assert.equal(reused?.block, true);
	assert.equal(push?.block, true);
});

for (const prompt of [
	"병합 커밋하지 마. 상태만 확인해.", "정상 병합 커밋이 맞는지 확인해", "merge commit 대신 변경을 분리해서 저장해.",
	"정상 병합 커밋은 승인하지 않는다.", "정상 병합 커밋을 저장해도 되는지 설명해", "정상 병합 커밋만 저장해. 커밋은 하지 마.",
	"정상 병합 커밋만 저장해. 이 승인은 철회한다.",
]) {
	test(`${prompt}는 정상 병합 승인으로 해석하지 않는다`, async (t) => {
		// given
		const repo = await fixture(t); const h = harness(repo.cwd); await h.start(prompt);
		// when
		const result = await h.check();
		// then
		assert.equal(result?.block, true);
	});
}

for (const prompt of ["정상 병합 커밋을 승인합니다. push는 하지 마.", "please save this merge commit. do not push.", "create this merge commit"]) {
	test(`${prompt}는 현재 정상 병합의 저장 권한으로 처리한다`, async (t) => {
		// given
		const repo = await fixture(t); const h = harness(repo.cwd); await h.start(prompt);
		// when
		const result = await h.check();
		const reused = await h.check(undefined, "reused");
		// then
		assert.equal(result, undefined);
		assert.equal(reused?.block, true);
	});
}

for (const change of ["index", "branch", "parents", "request", "expiry", "session-tree"] as const) {
	test(`정상 병합 승인 후 ${change} 변경은 이전 승인으로 실행하지 않는다`, async (t) => {
		// given
		const repo = await fixture(t); const h = harness(repo.cwd); await h.start(approval);
		if (change === "index") { await writeFile(join(repo.cwd, "note.txt"), "changed\n"); git(repo.cwd, "add", "note.txt"); }
		if (change === "branch") git(repo.cwd, "symbolic-ref", "HEAD", "refs/heads/upstream");
		if (change === "parents") await writeFile(join(repo.cwd, ".git/MERGE_HEAD"), `${repo.head}\n`);
		if (change === "request") await h.start("병합 상태만 확인해");
		if (change === "expiry") { const now = Date.now(); t.mock.method(Date, "now", () => now + 20 * 60_000); }
		if (change === "session-tree") await h.hooks.session_tree({}, h.ctx);
		// when
		const result = await h.check();
		// then
		assert.equal(result?.block, true);
	});
}

test("git-C 명시 승인은 현재 세션과 다른 저장소로 확장되지 않는다", async (t) => {
	// given
	const repo = await fixture(t); const other = await fixture(t);
	const h = harness(repo.cwd); await h.start(approval);
	// when
	const result = await h.check(`git -C '${other.cwd}' commit -m merge`);
	// then
	assert.equal(result?.block, true);
	assert.equal(git(other.cwd, "rev-parse", "HEAD"), other.head);
});

for (const command of ["git add note.txt && git commit -m merge", "git commit -am merge", "GIT_INDEX_FILE=alternate git commit -m merge", "git commit -m merge && git push"]) {
	test(`${command}는 index-only 병합 승인을 사용할 수 없다`, async (t) => {
		// given
		const repo = await fixture(t); const h = harness(repo.cwd); await h.start(approval);
		const index = git(repo.cwd, "ls-files", "--stage");
		// when
		const result = await h.check(command);
		// then
		assert.equal(result?.block, true);
		assert.equal(git(repo.cwd, "ls-files", "--stage"), index);
	});
}

for (const failure of [
	{ name: "write-tree", args: "write-tree", result: { code: 128, stdout: "", stderr: "fatal: cannot write index", killed: false } },
	{ name: "killed with zero exit", args: "write-tree", result: { code: 0, stdout: "", stderr: "", killed: true } },
	{ name: "merge-tree", args: "merge-tree", result: { code: 129, stdout: "", stderr: "unsupported option --write-tree", killed: false } },
	{ name: "killed merge-tree", args: "merge-tree", result: { code: 1, stdout: "0".repeat(40), stderr: "", killed: true } },
]) {
	test(`${failure.name} 검사 실패는 code·killed·stderr를 남겨 안전 차단한다`, async (t) => {
		// given
		const repo = await fixture(t);
		const h = harness(repo.cwd, (args) => args[0] === failure.args ? failure.result : undefined);
		await h.start(approval);
		// when
		const result = await h.check();
		// then
		assert.equal(result?.block, true);
		assert.match(result.reason, new RegExp(`git ${failure.args}`));
		assert.match(result.reason, new RegExp(`code=${failure.result.code}`));
		assert.match(result.reason, new RegExp(`killed=${failure.result.killed}`));
		assert.ok(result.reason.includes(failure.result.stderr || "stderr=(empty)"));
		assert.match(result.reason, /No command.*executed/);
		assert.equal(git(repo.cwd, "rev-parse", "HEAD"), repo.head);
		assert.equal(git(repo.cwd, "rev-parse", "MERGE_HEAD"), repo.upstream);
	});
}

test("exec 예외는 원래 오류를 보존하고 정상 병합 승인으로 우회하지 않는다", async (t) => {
	// given
	const repo = await fixture(t);
	const h = harness(repo.cwd, (args) => { if (args[0] === "write-tree") throw new Error("spawn git ENOENT"); return undefined; });
	await h.start(approval);
	// when
	const result = await h.check();
	// then
	assert.equal(result?.block, true); assert.match(result.reason, /spawn git ENOENT/);
	assert.match(result.reason, /code=unknown/); assert.match(result.reason, /killed=unknown/);
});

test("미해결 충돌은 명시 단일 커밋 요청이어도 차단한다", async (t) => {
	// given
	const repo = await fixture(t, true); const h = harness(repo.cwd); await h.start("단일 커밋으로 커밋해줘");
	const index = await readFile(join(repo.cwd, ".git/index"));
	// when
	const result = await h.check();
	// then
	assert.equal(result?.block, true); assert.match(result.reason, /unresolved/);
	assert.deepEqual(await readFile(join(repo.cwd, ".git/index")), index);
});

test("agent adopt 문구만으로 정상 병합 승인을 새로 만들지 않는다", async (t) => {
	// given
	const repo = await fixture(t); const h = harness(repo.cwd); await h.start("병합 상태만 확인해");
	await h.tools.workflow_guard.execute("adopt", { action: "adopt", prompt: approval, reason: "agent replacement prose" }, undefined, undefined, h.ctx);
	// when
	const result = await h.check();
	// then
	assert.equal(result?.block, true);
});
