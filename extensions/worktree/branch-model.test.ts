import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { branchModelOf, DEFAULT_BRANCH_SETTINGS, planWorktreeBranch, readBranchSettings, resolveRepoBranchContext } from "./branch-model.ts";

const trunk = { baseBranch: "main", productionBranch: "main", branchPrefix: "feature" };
const release = { baseBranch: "development", productionBranch: "production", branchPrefix: "feature" };

function gitRepo(t: { after: (fn: () => void) => void }, worktreeConfig?: Record<string, string>) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilee-branch-model-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repoRoot = join(dir, "branch-model-fixture");
	mkdirSync(repoRoot);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-b", "main");
	git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
	writeFileSync(join(repoRoot, "file.txt"), "base\n");
	git("add", "file.txt"); git("commit", "-m", "base");
	if (worktreeConfig) {
		mkdirSync(join(repoRoot, ".pi"));
		writeFileSync(join(repoRoot, ".pi", "worktree.json"), JSON.stringify(worktreeConfig));
	}
	return { dir, repoRoot, git };
}

test("trunk는 production 브랜치가 없거나 기준 브랜치와 같을 때다", () => {
	assert.equal(branchModelOf(trunk), "trunk");
	assert.equal(branchModelOf({ baseBranch: "main", productionBranch: "" }), "trunk");
	assert.equal(branchModelOf({ baseBranch: "main" }), "trunk");
	assert.equal(branchModelOf(release), "release");
	assert.equal(branchModelOf(DEFAULT_BRANCH_SETTINGS), "release", "profile 없는 저장소는 기존 방식을 유지한다");
});

test("trunk 저장소는 --hotfix를 받아도 기준 브랜치와 일반 접두사로 만들고 알린다", () => {
	const plan = planWorktreeBranch(trunk, { hotfix: true }, "/wt new");
	assert.equal(plan.ok, true);
	assert.ok(plan.ok);
	assert.equal(plan.baseBranch, "main");
	assert.equal(plan.prefix, "feature");
	assert.match(plan.notice ?? "", /trunk 방식이라 hotfix 구분이 없습니다/);

	const hotfeature = planWorktreeBranch(trunk, { hotfeature: true }, "/wt fork");
	assert.ok(hotfeature.ok);
	assert.equal(hotfeature.prefix, "feature");
});

test("trunk 저장소는 핫픽스 의도 문구가 있어도 막지 않는다", () => {
	const plan = planWorktreeBranch(trunk, { note: "운영 핫픽스" }, "worktree_create");
	assert.ok(plan.ok);
	assert.equal(plan.baseBranch, "main");
	assert.equal(plan.notice, undefined);
});

test("trunk 저장소도 --from은 그대로 따른다", () => {
	const plan = planWorktreeBranch(trunk, { from: "feature/other", hotfix: true }, "/wt new");
	assert.ok(plan.ok);
	assert.equal(plan.baseBranch, "feature/other");
	assert.equal(plan.prefix, "feature");
});

test("release 저장소는 기존처럼 hotfix·hotfeature를 production 기준으로 만든다", () => {
	const hotfix = planWorktreeBranch(release, { hotfix: true }, "/wt new");
	assert.deepEqual(hotfix, { ok: true, model: "release", baseBranch: "production", prefix: "hotfix" });
	const hotfeature = planWorktreeBranch(release, { hotfeature: true }, "/wt new");
	assert.deepEqual(hotfeature, { ok: true, model: "release", baseBranch: "production", prefix: "hotfeature" });
	const normal = planWorktreeBranch(release, {}, "/wt new");
	assert.deepEqual(normal, { ok: true, model: "release", baseBranch: "development", prefix: "feature" });
});

test("release 저장소는 핫픽스 의도가 있는데 --hotfix가 없으면 막는다", () => {
	for (const request of [{ note: "production 장애 핫픽스" }, { branch: "hotfix/foo" }]) {
		const plan = planWorktreeBranch(release, request, "worktree_fork");
		assert.equal(plan.ok, false);
		assert.ok(!plan.ok);
		assert.match(plan.reason, /^worktree_fork: 핫픽스\/production 의도/);
	}
	assert.ok(planWorktreeBranch(release, { note: "핫픽스", from: "production" }, "x").ok);
});

test("저장소 .pi/worktree.json이 profile보다 우선한다", (t) => {
	const { repoRoot } = gitRepo(t, { productionBranch: "main" });
	const settings = readBranchSettings(repoRoot, { name: "x", baseBranch: "development", productionBranch: "production", branchPrefix: "fix" });
	assert.deepEqual(settings, { baseBranch: "development", productionBranch: "main", branchPrefix: "fix" });
	assert.deepEqual(readBranchSettings(join(repoRoot, "missing"), null), DEFAULT_BRANCH_SETTINGS);
});

test("worktree 안에서도 원래 저장소 설정으로 브랜치 방식을 판정한다", (t) => {
	const { dir, repoRoot, git } = gitRepo(t, { baseBranch: "main", productionBranch: "main" });
	const worktreePath = join(dir, "wt-one");
	git("worktree", "add", "-b", "feature/one", worktreePath, "main");
	const context = resolveRepoBranchContext({ cwd: join(worktreePath) });
	assert.equal(context?.repoRoot, repoRoot);
	assert.equal(context?.model, "trunk");
	assert.equal(context?.baseBranch, "main");
	assert.equal(resolveRepoBranchContext({ cwd: join(dir, "not-a-repo") }), null);
});
