import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeRepoProfile } from "../utils/private-profiles.ts";
import { findRegisteredName, loadRegistry, matchRepoProfile, realPathForCompare } from "./repo-registry.ts";

// trunk: 기준 브랜치 하나에 머지하면 개발·운영에 배포된다. release: 운영용 production 브랜치를 따로 둔다.
export type BranchModel = "trunk" | "release";

export interface BranchSettings {
	baseBranch: string;
	productionBranch?: string;
	branchPrefix: string;
}

export interface RepoBranchContext extends BranchSettings {
	repoRoot: string;
	model: BranchModel;
	profileName?: string;
}

export interface WorktreeBranchRequest {
	hotfix?: boolean;
	hotfeature?: boolean;
	from?: string;
	branch?: string;
	note?: string;
}

export type WorktreeBranchPlan =
	| { ok: true; model: BranchModel; baseBranch: string; prefix: string; notice?: string }
	| { ok: false; model: BranchModel; reason: string };

// profile이 없는 저장소는 기존처럼 main + production 브랜치를 쓰는 release 방식으로 본다.
export const DEFAULT_BRANCH_SETTINGS: Required<BranchSettings> = { baseBranch: "main", productionBranch: "production", branchPrefix: "feature" };

export function branchModelOf(settings: Pick<BranchSettings, "baseBranch" | "productionBranch">): BranchModel {
	const production = settings.productionBranch?.trim();
	return !production || production === settings.baseBranch ? "trunk" : "release";
}

function hasProductionIntent(text?: string): boolean {
	return Boolean(text && /(핫픽스|\bhotfix\b|\bproduction\b|\bprod\b)/i.test(text));
}

export function planWorktreeBranch(settings: BranchSettings, request: WorktreeBranchRequest, actionLabel: string): WorktreeBranchPlan {
	const model = branchModelOf(settings);
	const productionRequested = Boolean(request.hotfix || request.hotfeature);
	if (model === "trunk") {
		const baseBranch = request.from ?? settings.baseBranch;
		const notice = productionRequested
			? `${actionLabel}: 이 저장소는 ${settings.baseBranch} 하나로 개발·운영에 배포하는 trunk 방식이라 hotfix 구분이 없습니다. ${baseBranch} 기준 ${settings.branchPrefix}/ 브랜치로 만듭니다.`
			: undefined;
		return { ok: true, model, baseBranch, prefix: settings.branchPrefix, notice };
	}
	if (!productionRequested && !request.from
		&& (hasProductionIntent(request.note) || hasProductionIntent(request.branch) || request.branch?.toLowerCase().startsWith("hotfix/"))) {
		return { ok: false, model, reason: `${actionLabel}: 핫픽스/production 의도가 보이지만 production base가 지정되지 않았습니다. --hotfix 또는 hotfix: true를 명시하세요.` };
	}
	const baseBranch = request.from ?? (productionRequested ? settings.productionBranch! : settings.baseBranch);
	const prefix = request.hotfix ? "hotfix" : request.hotfeature ? "hotfeature" : settings.branchPrefix;
	return { ok: true, model, baseBranch, prefix };
}

function readLocalBranchOverrides(repoRoot: string): Partial<BranchSettings> {
	try {
		const data = JSON.parse(readFileSync(join(repoRoot, ".pi", "worktree.json"), "utf8")) as Record<string, unknown>;
		const overrides: Partial<BranchSettings> = {};
		if (typeof data.baseBranch === "string") overrides.baseBranch = data.baseBranch;
		if (typeof data.productionBranch === "string") overrides.productionBranch = data.productionBranch;
		if (typeof data.branchPrefix === "string") overrides.branchPrefix = data.branchPrefix;
		return overrides;
	} catch {
		return {};
	}
}

// 우선순위: 저장소의 .pi/worktree.json → private profile → 기본값
export function readBranchSettings(repoRoot: string, profile: WorktreeRepoProfile | null): BranchSettings {
	const local = readLocalBranchOverrides(repoRoot);
	return {
		baseBranch: local.baseBranch ?? profile?.baseBranch ?? DEFAULT_BRANCH_SETTINGS.baseBranch,
		productionBranch: local.productionBranch ?? profile?.productionBranch ?? DEFAULT_BRANCH_SETTINGS.productionBranch,
		branchPrefix: local.branchPrefix ?? profile?.branchPrefix ?? DEFAULT_BRANCH_SETTINGS.branchPrefix,
	};
}

function gitOutput(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

function canonicalRepoRootSync(cwd: string): string | null {
	if (!existsSync(cwd)) return null;
	const main = gitOutput(cwd, ["worktree", "list", "--porcelain"])?.split("\n").find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim();
	if (main && existsSync(main)) return realPathForCompare(main);
	const top = gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
	return top ? realPathForCompare(top) : null;
}

// /wt 밖(diff, PR review, /to-production, workflow_guard)에서 저장소의 브랜치 방식을 알아낼 때 쓴다.
export function resolveRepoBranchContext(input: { cwd?: string; repoName?: string }): RepoBranchContext | null {
	const registry = loadRegistry();
	const registered = input.repoName ? registry[input.repoName] : undefined;
	const repoRoot = registered && existsSync(registered)
		? realPathForCompare(registered)
		: input.cwd ? canonicalRepoRootSync(input.cwd) : null;
	if (!repoRoot) return null;
	const profile = matchRepoProfile(repoRoot, {
		registeredName: findRegisteredName(registry, repoRoot),
		remoteUrl: gitOutput(repoRoot, ["remote", "get-url", "origin"]),
	});
	const settings = readBranchSettings(repoRoot, profile);
	return { ...settings, repoRoot, model: branchModelOf(settings), profileName: profile?.name };
}
