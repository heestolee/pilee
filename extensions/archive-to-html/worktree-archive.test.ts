import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// 보관 폴더 경로는 모듈을 불러올 때 HOME으로 정해지므로 먼저 격리한다.
const home = realpathSync(mkdtempSync(join(tmpdir(), "pilee-archive-roots-")));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
const { __archiveForTests } = await import("./index.ts");
after(() => rmSync(home, { recursive: true, force: true }));

test("/wt prune이 보관한 worktree 산출물도 작업 단위로 읽는다", () => {
	const archived = join(home, ".pi", "agent", "worktree-archive", "product", "old-falcon");
	mkdirSync(join(archived, ".context", "work", "old-falcon", "captures"), { recursive: true });
	writeFileSync(join(archived, ".context", "work", "old-falcon", "captures", "after.png"), "png");
	mkdirSync(join(home, ".pi", "agent", "worktree-archive", "product", "no-artifacts"), { recursive: true });

	const roots = __archiveForTests.collectWorktreeRoots();
	assert.deepEqual(roots.map((root) => [root.repo, root.workspace, root.workspacePath]), [["product", "old-falcon", archived]]);
});
