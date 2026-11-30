import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { realPathForCompare } from "./repo-registry.ts";

// /wt prune: 남는 것이 없는(커밋이 기준 브랜치에 들어갔고 미커밋 변경이 없는) worktree만 정리한다.
type PruneHost = Pick<ExtensionAPI, "exec">;

export interface PruneCandidate {
	name: string;
	path: string;
	registered: boolean;
	branch?: string;
	head?: string;
	locked: boolean;
	baseRefs: string[];
}

export interface PruneDecision {
	name: string;
	path: string;
	branch?: string;
	remove: boolean;
	reason: string;
}

export interface PruneRemoveResult {
	removed: PruneDecision[];
	failed: Array<{ decision: PruneDecision; error: string }>;
	branchWarnings: string[];
}

interface GitWorktreeEntry {
	branch?: string;
	head?: string;
	locked: boolean;
}

async function git(host: PruneHost, cwd: string, args: string[], timeout = 30_000) {
	return host.exec("git", args, { cwd, timeout });
}

function parseWorktreeList(stdout: string): Map<string, GitWorktreeEntry> {
	const entries = new Map<string, GitWorktreeEntry>();
	for (const block of stdout.split(/\n\s*\n/u)) {
		const lines = block.split("\n");
		const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim();
		if (!path) continue;
		const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length).trim();
		const branchRef = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).trim();
		entries.set(realPathForCompare(path), {
			head,
			branch: branchRef?.replace(/^refs\/heads\//u, ""),
			locked: lines.some((line) => line === "locked" || line.startsWith("locked ")),
		});
	}
	return entries;
}

export async function listPruneCandidates(host: PruneHost, repoRoot: string, rootDir: string, baseRefsFor: (name: string) => string[]): Promise<PruneCandidate[]> {
	if (!existsSync(rootDir)) return [];
	const list = await git(host, repoRoot, ["worktree", "list", "--porcelain"]);
	const entries = list.code === 0 ? parseWorktreeList(list.stdout ?? "") : new Map<string, GitWorktreeEntry>();
	const candidates: PruneCandidate[] = [];
	for (const name of readdirSync(rootDir).sort()) {
		if (name.startsWith(".")) continue;
		const path = join(rootDir, name);
		try { if (!statSync(path).isDirectory()) continue; } catch { continue; }
		const entry = entries.get(realPathForCompare(path));
		candidates.push({ name, path, registered: Boolean(entry), branch: entry?.branch, head: entry?.head, locked: entry?.locked ?? false, baseRefs: baseRefsFor(name) });
	}
	return candidates;
}

function isInside(child: string, parent: string): boolean {
	const c = realPathForCompare(child);
	const p = realPathForCompare(parent);
	return c === p || c.startsWith(p + sep);
}

async function existingRefs(host: PruneHost, repoRoot: string, refs: string[]): Promise<string[]> {
	const found: string[] = [];
	for (const ref of [...new Set(refs)]) {
		const r = await git(host, repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		if (r.code === 0) found.push(ref);
	}
	return found;
}

async function mergedPullRequestHasTip(host: PruneHost, repoRoot: string, branch: string, tip: string): Promise<boolean> {
	const r = await host.exec("gh", ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid", "--limit", "20"], { cwd: repoRoot, timeout: 20_000 });
	if (r.code !== 0) return false;
	try {
		return (JSON.parse(r.stdout ?? "[]") as Array<{ headRefOid?: string }>).some((pr) => pr.headRefOid === tip);
	} catch {
		return false;
	}
}

export async function decidePrune(
	host: PruneHost,
	repoRoot: string,
	candidate: PruneCandidate,
	options: { openPaths: string[]; checkMergedPullRequest?: boolean },
): Promise<PruneDecision> {
	const keep = (reason: string): PruneDecision => ({ name: candidate.name, path: candidate.path, branch: candidate.branch, remove: false, reason });
	const remove = (reason: string): PruneDecision => ({ name: candidate.name, path: candidate.path, branch: candidate.branch, remove: true, reason });

	if (options.openPaths.some((open) => isInside(open, candidate.path))) return keep("열린 패널이 이 작업 공간을 쓰고 있음");
	if (!candidate.registered) return keep("git worktree로 등록되지 않은 폴더");
	if (candidate.locked) return keep("잠긴 worktree");

	const status = await git(host, candidate.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
	if (status.code !== 0) return keep("git 상태를 읽지 못함");
	const changes = (status.stdout ?? "").split("\n").filter(Boolean).length;
	if (changes > 0) return keep(`미커밋 변경 ${changes}개`);

	const tip = candidate.head;
	if (!tip) return keep("HEAD를 읽지 못함");
	const refs = await existingRefs(host, repoRoot, candidate.baseRefs);
	if (refs.length === 0) return keep("비교할 기준 브랜치를 찾지 못함");

	for (const ref of refs) {
		const ancestor = await git(host, repoRoot, ["merge-base", "--is-ancestor", tip, ref]);
		if (ancestor.code === 0) return remove(`커밋이 모두 ${ref}에 들어감`);
	}

	if (candidate.branch && options.checkMergedPullRequest) {
		const track = await git(host, repoRoot, ["for-each-ref", "--format=%(upstream:track)", `refs/heads/${candidate.branch}`]);
		const upstreamGone = (track.stdout ?? "").includes("[gone]");
		if (upstreamGone && await mergedPullRequestHasTip(host, repoRoot, candidate.branch, tip)) return remove("마지막 커밋 그대로 PR이 머지됨");
	}

	const unique = await git(host, repoRoot, ["rev-list", "--count", `${refs[0]}..${tip}`]);
	const count = Number.parseInt((unique.stdout ?? "").trim(), 10);
	return keep(Number.isFinite(count) && count > 0 ? `${refs[0]}에 없는 커밋 ${count}개` : `${refs[0]}에 들어가지 않은 커밋 있음`);
}

function purgeInBackground(paths: string[]): void {
	if (paths.length === 0) return;
	spawn("rm", ["-rf", ...paths], { detached: true, stdio: "ignore" }).unref();
}

// 큰 폴더(node_modules 등) 삭제를 기다리지 않도록 먼저 옮긴 뒤 git 기록을 정리하고, 실제 삭제는 뒤에서 한다.
export async function removePrunedWorktrees(
	host: PruneHost,
	repoRoot: string,
	decisions: PruneDecision[],
	options: { trashDir: string; purge?: (paths: string[]) => void },
): Promise<PruneRemoveResult> {
	const result: PruneRemoveResult = { removed: [], failed: [], branchWarnings: [] };
	const moved: string[] = [];
	mkdirSync(options.trashDir, { recursive: true });
	for (const decision of decisions.filter((item) => item.remove)) {
		const trashPath = join(options.trashDir, `${basename(decision.path)}-${Date.now()}`);
		try {
			renameSync(decision.path, trashPath);
			moved.push(trashPath);
			result.removed.push(decision);
		} catch {
			const r = await git(host, repoRoot, ["worktree", "remove", "--force", decision.path], 300_000);
			if (r.code === 0) result.removed.push(decision);
			else result.failed.push({ decision, error: (r.stderr || r.stdout || "git worktree remove 실패").trim().slice(0, 200) });
		}
	}
	if (moved.length > 0) await git(host, repoRoot, ["worktree", "prune"]);
	for (const decision of result.removed) {
		if (!decision.branch) continue;
		const r = await git(host, repoRoot, ["branch", "-D", decision.branch]);
		if (r.code !== 0) result.branchWarnings.push(`${decision.branch}: ${(r.stderr || r.stdout).trim().slice(0, 160)}`);
	}
	(options.purge ?? purgeInBackground)(moved);
	return result;
}
