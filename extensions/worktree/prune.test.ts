import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { decidePrune, listPruneCandidates, removePrunedWorktrees, type PruneDecision } from "./prune.ts";

const execAsync = promisify(execFile);

function makeHost(ghMergedTips: Record<string, string> = {}) {
	return {
		async exec(command: string, args: string[], options: { cwd?: string } = {}) {
			if (command === "gh") {
				const branch = args[args.indexOf("--head") + 1];
				const tip = ghMergedTips[branch];
				return { stdout: JSON.stringify(tip ? [{ headRefOid: tip }] : []), stderr: "", code: 0, killed: false };
			}
			try { return { ...await execAsync(command, args, { cwd: options.cwd, encoding: "utf8" }), code: 0, killed: false }; }
			catch (error: any) { return { stdout: error.stdout ?? "", stderr: error.stderr ?? error.message, code: typeof error.code === "number" ? error.code : 1, killed: false }; }
		},
	};
}

function fixture(t: { after: (fn: () => void) => void }) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilee-prune-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repoRoot = join(dir, "repo");
	const rootDir = join(dir, "worktrees");
	mkdirSync(repoRoot); mkdirSync(rootDir);
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(repoRoot, "init", "-b", "main");
	git(repoRoot, "config", "user.email", "test@example.invalid"); git(repoRoot, "config", "user.name", "Test");
	writeFileSync(join(repoRoot, "file.txt"), "base\n");
	git(repoRoot, "add", "file.txt"); git(repoRoot, "commit", "-m", "base");
	git(dir, "clone", "--bare", repoRoot, join(dir, "remote.git"));
	git(repoRoot, "remote", "add", "origin", join(dir, "remote.git"));
	git(repoRoot, "fetch", "origin");
	const addWorktree = (name: string) => {
		const path = join(rootDir, name);
		git(repoRoot, "worktree", "add", "-b", `feature/${name}`, path, "origin/main");
		return path;
	};
	const commit = (cwd: string, file: string) => {
		writeFileSync(join(cwd, file), `${file}\n`);
		git(cwd, "add", file); git(cwd, "commit", "-m", file);
		return git(cwd, "rev-parse", "HEAD");
	};
	return { dir, repoRoot, rootDir, git, addWorktree, commit };
}

async function decideAll(host: ReturnType<typeof makeHost>, repoRoot: string, rootDir: string, openPaths: string[] = []) {
	const candidates = await listPruneCandidates(host, repoRoot, rootDir, () => ["origin/main", "origin/development"]);
	const decisions = new Map<string, PruneDecision>();
	for (const candidate of candidates) decisions.set(candidate.name, await decidePrune(host, repoRoot, candidate, { openPaths, checkMergedPullRequest: true }));
	return decisions;
}

test("머지된 worktree만 정리 대상이고, 남길 이유가 있으면 이유를 붙여 유지한다", async (t) => {
	const { repoRoot, rootDir, git, addWorktree, commit } = fixture(t);

	const merged = addWorktree("merged");
	commit(merged, "merged.txt");
	git(merged, "push", "origin", "HEAD:main");

	const dirty = addWorktree("dirty");
	writeFileSync(join(dirty, "scratch.txt"), "wip\n");

	const unmerged = addWorktree("unmerged");
	commit(unmerged, "unmerged.txt");

	const open = addWorktree("open");

	const squashed = addWorktree("squashed");
	const squashTip = commit(squashed, "squashed.txt");
	git(squashed, "push", "-u", "origin", "feature/squashed");
	git(repoRoot, "push", "origin", "--delete", "feature/squashed");

	mkdirSync(join(rootDir, "loose-folder"));
	git(repoRoot, "fetch", "--prune", "origin");

	const decisions = await decideAll(makeHost({ "feature/squashed": squashTip }), repoRoot, rootDir, [join(open, "src")]);
	assert.deepEqual(decisions.get("merged"), { name: "merged", path: merged, branch: "feature/merged", head: git(merged, "rev-parse", "HEAD"), remove: true, reason: "커밋이 모두 origin/main에 들어감" });
	assert.equal(decisions.get("squashed")?.remove, true);
	assert.equal(decisions.get("squashed")?.reason, "마지막 커밋 그대로 PR이 머지됨");
	assert.deepEqual([decisions.get("dirty")?.remove, decisions.get("dirty")?.reason], [false, "미커밋 변경 1개"]);
	assert.deepEqual([decisions.get("unmerged")?.remove, decisions.get("unmerged")?.reason], [false, "origin/main에 없는 커밋 1개"]);
	assert.deepEqual([decisions.get("open")?.remove, decisions.get("open")?.reason], [false, "열린 패널이 이 작업 공간을 쓰고 있음"]);
	assert.deepEqual([decisions.get("loose-folder")?.remove, decisions.get("loose-folder")?.reason], [false, "git worktree로 등록되지 않은 폴더"]);
});

test("PR이 머지됐어도 로컬에 그 뒤 커밋이 더 있으면 유지한다", async (t) => {
	const { repoRoot, rootDir, git, addWorktree, commit } = fixture(t);
	const path = addWorktree("later");
	const mergedTip = commit(path, "first.txt");
	git(path, "push", "-u", "origin", "feature/later");
	git(repoRoot, "push", "origin", "--delete", "feature/later");
	git(repoRoot, "fetch", "--prune", "origin");
	commit(path, "second.txt");

	const decisions = await decideAll(makeHost({ "feature/later": mergedTip }), repoRoot, rootDir);
	assert.deepEqual([decisions.get("later")?.remove, decisions.get("later")?.reason], [false, "origin/main에 없는 커밋 2개"]);
});

test("정리하면 폴더·git worktree 기록·로컬 브랜치가 사라지고 유지 대상은 남는다", async (t) => {
	const { dir, repoRoot, rootDir, git, addWorktree, commit } = fixture(t);
	const merged = addWorktree("merged");
	commit(merged, "merged.txt");
	git(merged, "push", "origin", "HEAD:main");
	const kept = addWorktree("kept");
	commit(kept, "kept.txt");
	git(repoRoot, "fetch", "origin");

	const host = makeHost();
	const decisions = [...(await decideAll(host, repoRoot, rootDir)).values()];
	const purged: string[] = [];
	const result = await removePrunedWorktrees(host, repoRoot, decisions, {
		trashDir: join(dir, "trash"),
		purge: (paths) => { purged.push(...paths); for (const path of paths) rmSync(path, { recursive: true, force: true }); },
	});

	assert.deepEqual(result.removed.map((item) => item.name), ["merged"]);
	assert.deepEqual(result.failed, []);
	assert.deepEqual(result.branchWarnings, []);
	assert.equal(existsSync(merged), false);
	assert.equal(existsSync(kept), true);
	assert.equal(purged.length, 1);
	assert.equal(git(repoRoot, "worktree", "list", "--porcelain").includes(merged), false);
	assert.equal(git(repoRoot, "branch", "--list", "feature/merged"), "");
	assert.equal(git(repoRoot, "branch", "--list", "feature/kept").includes("feature/kept"), true);
});

test("지우기 전에 작업 기록·캡처·profile 지정 경로만 보관하고 빌드 캐시·.env 백업은 버린다", async (t) => {
	const { dir, repoRoot, rootDir, git, addWorktree, commit } = fixture(t);
	const merged = addWorktree("merged");
	commit(merged, "merged.txt");
	git(merged, "push", "origin", "HEAD:main");
	git(repoRoot, "fetch", "origin");
	writeFileSync(join(repoRoot, ".git", "info", "exclude"), ".pi/\n.context/\ndocs/*.local.md\n");
	const write = (relativePath: string, content = "x") => {
		mkdirSync(join(merged, relativePath, ".."), { recursive: true });
		writeFileSync(join(merged, relativePath), content);
	};
	write(".pi/frame.json", "{}");
	write(".pi/worktree-meta.json", "{}");
	write(".pi/runtime/ios-derived-data/Build/big.o");
	write(".pi/deps-bootstrap/bootstrap.log");
	write(".pi/env-sync-backup/.env.local", "SECRET=1");
	write(".context/work/merged/captures/after.png");
	write(".context/work/merged/report.html");
	write(".context/work/merged/target/debug/libx.rlib");
	write(".context/ios-build/ModuleCache.noindex/a.pcm");
	write("docs/db-write-log.local.md", "# log");

	const host = makeHost();
	const decisions = [...(await decideAll(host, repoRoot, rootDir)).values()];
	const archiveRoot = join(dir, "archive", "repo");
	const result = await removePrunedWorktrees(host, repoRoot, decisions, {
		trashDir: join(dir, "trash"), archiveRoot, preservePaths: ["docs/db-write-log.local.md"],
		purge: (paths) => { for (const path of paths) rmSync(path, { recursive: true, force: true }); },
	});

	const archived = join(archiveRoot, "merged");
	assert.deepEqual(result.archived, [{ name: "merged", dir: archived, files: 5 }]);
	for (const kept of [".pi/frame.json", ".pi/worktree-meta.json", ".context/work/merged/captures/after.png", ".context/work/merged/report.html", "docs/db-write-log.local.md"]) {
		assert.equal(existsSync(join(archived, kept)), true, kept);
	}
	for (const dropped of [".pi/runtime", ".pi/deps-bootstrap", ".pi/env-sync-backup", ".context/work/merged/target", ".context/ios-build"]) {
		assert.equal(existsSync(join(archived, dropped)), false, dropped);
	}
	const manifest = JSON.parse(readFileSync(join(archived, "prune.json"), "utf8"));
	assert.equal(manifest.branch, "feature/merged");
	assert.equal(manifest.head, git(repoRoot, "rev-parse", "origin/main"));
	assert.equal(existsSync(merged), false);
});

test("같은 이름이 이미 보관돼 있으면 덮어쓰지 않고 새 폴더에 보관한다", async (t) => {
	const { dir, repoRoot, rootDir, git, addWorktree, commit } = fixture(t);
	const merged = addWorktree("merged");
	commit(merged, "merged.txt");
	git(merged, "push", "origin", "HEAD:main");
	git(repoRoot, "fetch", "origin");
	const archiveRoot = join(dir, "archive", "repo");
	mkdirSync(join(archiveRoot, "merged"), { recursive: true });
	writeFileSync(join(archiveRoot, "merged", "prune.json"), "old");

	const host = makeHost();
	const result = await removePrunedWorktrees(host, repoRoot, [...(await decideAll(host, repoRoot, rootDir)).values()], {
		trashDir: join(dir, "trash"), archiveRoot, purge: () => {},
	});
	assert.equal(readFileSync(join(archiveRoot, "merged", "prune.json"), "utf8"), "old");
	assert.match(result.archived[0]!.dir, /merged-\d{8}T\d{6}$/);
});
