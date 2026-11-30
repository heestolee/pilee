import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after } from "node:test";

// 레지스트리·profile·세션이 사용자 상태를 건드리지 않도록 HOME을 먼저 격리한 뒤 불러온다.
const home = realpathSync(mkdtempSync(join(tmpdir(), "pilee-wt-branch-model-")));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
const { default: extension, __worktreeForTests } = await import("./index.ts");
const { SessionManager } = await import("@mariozechner/pi-coding-agent");
after(() => rmSync(home, { recursive: true, force: true }));
const execAsync = promisify(execFile);

function setupRepo(name: string, worktreeConfig: Record<string, string>) {
	const repo = join(home, name);
	const rootDir = join(home, `${name}-worktrees`);
	mkdirSync(repo); mkdirSync(rootDir);
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(repo, "init", "-b", "main"); git(repo, "config", "user.email", "test@example.invalid"); git(repo, "config", "user.name", "Test");
	git(repo, "config", "core.hooksPath", "/dev/null");
	writeFileSync(join(repo, "file.txt"), "base\n"); git(repo, "add", "file.txt"); git(repo, "commit", "-m", "base");
	git(home, "clone", "--bare", repo, join(home, `${name}-remote.git`));
	git(repo, "remote", "add", "origin", join(home, `${name}-remote.git`));
	git(repo, "fetch", "origin");
	mkdirSync(join(repo, ".pi"));
	writeFileSync(join(repo, ".pi", "worktree.json"), JSON.stringify({ rootDir, ...worktreeConfig }));
	const sourceSession = join(home, `${name}-source.jsonl`);
	writeFileSync(sourceSession, JSON.stringify({ type: "session", version: 3, id: `${name}-source`, timestamp: new Date().toISOString(), cwd: repo }) + "\n");
	return { repo, rootDir, git, sourceSession };
}

function loadWt() {
	let command: any;
	extension({
		on() {}, registerTool() {}, registerShortcut() {}, registerMessageRenderer() {},
		registerCommand(name: string, definition: any) { if (name === "wt") command = definition; },
		async exec(cmd: string, args: string[], options: any = {}) {
			assert.equal(cmd, "git", "no real host/panel automation may run");
			try { return { ...await execAsync(cmd, args, { ...options, encoding: "utf8" }), code: 0, killed: false }; }
			catch (error: any) { return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message, killed: false }; }
		},
	} as any);
	return command;
}

function context(repo: string, sourceSession: string, notifications: string[]) {
	return {
		cwd: repo, hasUI: true,
		sessionManager: SessionManager.open(sourceSession),
		ui: {
			notify: (text: string) => notifications.push(text),
			select: async () => "현재 패널",
			confirm: async () => true,
		},
		switchSession: async () => ({ cancelled: false }),
	};
}

test("trunk 저장소의 /wt new --hotfix는 기준 브랜치와 일반 접두사로 만들고 알린다", async () => {
	const { repo, rootDir, git, sourceSession } = setupRepo("trunk-new", { baseBranch: "main", productionBranch: "main" });
	const notifications: string[] = [];
	await loadWt().handler("new --hotfix --minimal-context --ticket TEST-1", context(repo, sourceSession, notifications));

	const [name] = readdirSync(rootDir);
	assert.ok(name, notifications.join("\n"));
	const meta = JSON.parse(readFileSync(join(rootDir, name, ".pi", "worktree-meta.json"), "utf8"));
	assert.equal(meta.baseBranch, "main");
	assert.equal(meta.branch, `feature/TEST-1/${name}`);
	assert.equal(git(repo, "config", "--get", `branch.${meta.branch}.gh-merge-base`), "main");
	assert.ok(notifications.some((text) => /trunk 방식이라 hotfix 구분이 없습니다/.test(text)), notifications.join("\n"));
});

test("release 저장소는 핫픽스 의도에 --hotfix가 없으면 만들지 않는다", async () => {
	const { repo, rootDir, sourceSession } = setupRepo("release-new", { baseBranch: "main" });
	const notifications: string[] = [];
	await loadWt().handler("new --note 핫픽스 --minimal-context", context(repo, sourceSession, notifications));

	assert.deepEqual(readdirSync(rootDir), []);
	assert.ok(notifications.some((text) => /핫픽스\/production 의도/.test(text)), notifications.join("\n"));
});

test("/wt config show는 브랜치 방식을 보여 준다", async () => {
	const { repo, sourceSession } = setupRepo("trunk-config", { baseBranch: "main", productionBranch: "main" });
	const notifications: string[] = [];
	await loadWt().handler("config show", context(repo, sourceSession, notifications));
	assert.match(notifications.join("\n"), /브랜치 방식: trunk — main 하나로 배포/);
});

test("/wt prune은 --dry-run에서 목록만 보여 주고, 확인 뒤에는 머지된 것만 지운다", async () => {
	const { repo, rootDir, git, sourceSession } = setupRepo("trunk-prune", { baseBranch: "main", productionBranch: "main" });
	const merged = join(rootDir, "merged");
	git(repo, "worktree", "add", "-b", "feature/merged", merged, "origin/main");
	writeFileSync(join(merged, "done.txt"), "done\n"); git(merged, "add", "done.txt"); git(merged, "commit", "-m", "done");
	git(merged, "push", "origin", "HEAD:main");
	const dirty = join(rootDir, "dirty");
	git(repo, "worktree", "add", "-b", "feature/dirty", dirty, "origin/main");
	writeFileSync(join(dirty, "wip.txt"), "wip\n");

	const dryRun: string[] = [];
	await loadWt().handler("prune --dry-run", context(repo, sourceSession, dryRun));
	const listing = dryRun.join("\n");
	assert.match(listing, /정리 {2}merged\s+커밋이 모두 origin\/main에 들어감/);
	assert.match(listing, /유지 {2}dirty\s+미커밋 변경 1개/);
	assert.match(listing, /--dry-run이라 지우지 않았습니다/);
	assert.equal(existsSync(merged), true);

	const notifications: string[] = [];
	const confirms: string[] = [];
	const ctx = context(repo, sourceSession, notifications);
	ctx.ui.confirm = async (_title: string, message: string) => { confirms.push(message); return true; };
	await loadWt().handler("prune", ctx);
	assert.equal(confirms.length, 1);
	assert.match(confirms[0]!, /정리 대상 1개, 유지 1개/);
	assert.doesNotMatch(confirms[0]!, /merged|dirty/, "긴 목록은 확인 창이 아니라 알림으로 보여 준다");
	assert.equal(existsSync(merged), false, notifications.join("\n"));
	assert.equal(existsSync(dirty), true);
	assert.equal(git(repo, "branch", "--list", "feature/merged"), "");
	assert.match(notifications.join("\n"), /1개 정리 · 작업 기록·캡처 0개 파일을 .*worktree-archive\/trunk-prune에 보관/);
	const manifest = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "worktree-archive", "trunk-prune", "merged", "prune.json"), "utf8"));
	assert.equal(manifest.branch, "feature/merged");
});

test("bootstrap은 생성 당시 기준 브랜치가 원격에서 사라졌으면 저장소의 현재 기준으로 바뀐 파일을 찾는다", async () => {
	const { repo, git } = setupRepo("stale-base", { baseBranch: "main", productionBranch: "main" });
	git(repo, "switch", "-c", "feature/stale", "origin/main");
	mkdirSync(join(repo, "frontend")); writeFileSync(join(repo, "frontend", "page.tsx"), "x\n");
	git(repo, "add", "frontend/page.tsx"); git(repo, "commit", "-m", "page");
	const pi = { async exec(cmd: string, args: string[], options: any = {}) {
		try { return { ...await execAsync(cmd, args, { ...options, encoding: "utf8" }), code: 0, killed: false }; }
		catch (error: any) { return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message, killed: false }; }
	} };
	const profile = { name: "stale-base", baseBranch: "main", bootstrap: { changedPathRules: [{ domain: "frontend", regex: "^frontend/" }] } };
	const meta = { name: "stale", branch: "feature/stale", baseBranch: "development", createdAt: 0 };
	const paths = await __worktreeForTests.collectBootstrapChangedPaths(pi as any, repo, profile as any, meta as any);
	assert.ok(paths.includes("frontend/page.tsx"), paths.join(", "));
});
