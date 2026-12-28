import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync, rmSync, renameSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ThemeColor } from "@mariozechner/pi-coding-agent";
import { DynamicBorder, ExtensionRunner, getAgentDir, SessionManager } from "@mariozechner/pi-coding-agent";
import { readRegistrations } from "../workspace/registry.ts";
import { decidePrune, listPruneCandidates, removePrunedWorktrees, type PruneDecision } from "./prune.ts";
import { Key, matchesKey, truncateToWidth } from "@mariozechner/pi-tui";
import { Type } from "typebox";
import {
	expandProfileTemplate,
	loadConductorProfiles,
	loadWorktreeRepoProfiles,
	type WorktreeBootstrapDomainProfile,
	type WorktreeRepoProfile,
} from "../utils/private-profiles.ts";
import { discoverAgents } from "../subagent/agents.ts";
import { getFinalOutput, runSingleAgent } from "../subagent/runner.ts";
import { makeSubagentSessionFile } from "../subagent/session.ts";
import type { SingleResult, SubagentDetails } from "../subagent/types.ts";
import { resolveForkPanelIdentity } from "../utils/fork-panel-identity.ts";
import { parseGitStatusPorcelainV2 } from "../utils/git-utils.ts";
import { readCoordinatedRepoGitStatus } from "../utils/repo-status.ts";
import { registerWorktreeDashboardShortcut } from "./shortcut.ts";
import { createNamedWorktree, type CreatedWorktree } from "./create-worktree.ts";
import type { WorktreeNamingScheme } from "./names.ts";
import {
	bootstrapDomainProfiles,
	dependencyBootstrapPrompt,
	isImplementationStartPrompt,
	getBootstrapDomains,
	getPostCreateBootstrapRequest,
	pendingPostCreateActivationId,
	POST_CREATE_BOOTSTRAP_ENTRY_TYPE,
	type BootstrapSessionEntry,
	type PostCreateBootstrapRequest,
} from "./bootstrap-domains.ts";
import { buildCurrentPanelNewContinuation } from "./continuation.ts";
import { createDashboardStatusLoader } from "./dashboard-status-loader.ts";
import { chooseWorkspaceOpenTarget, DEFAULT_AGENT_OPEN_TARGET, workspaceOpenTargetParameter, type WorkspaceOpenTarget } from "./open-target.ts";
import { promotePlanningWorkArtifactsToWorktree, type WorkArtifactPromotionResult } from "./frame-artifacts.ts";
import {
	activateWorkspaceInNewPanel,
	buildNewPanelActivationContract,
	registerWorkspacePanelActivationReceiver,
	resolveWorkspaceActivationAuthorization,
	type WorkspacePanelActivationResult,
} from "./panel-activation.ts";
import {
	createWorkspaceActivationContract,
	workspaceAuthorizationConsumerId,
	type WorkspaceAction,
	type WorkspaceActivationContract,
	type WorkspaceAuthorizationSource,
	type WorkspaceContextMode,
	type WorkspaceContinuation,
} from "../utils/workspace-activation-contract.ts";
import { worktreeContinuationType } from "../utils/worktree-continuation.ts";
import { branchModelOf, DEFAULT_BRANCH_SETTINGS, planWorktreeBranch, type WorktreeBranchPlan } from "./branch-model.ts";
import {
	canonicalRepoRoot,
	findCanonicalRepoRoot,
	findRegisteredName,
	findRepoRoot,
	loadRegistry,
	matchRepoProfile,
	realPathForCompare,
	saveRegistry,
	sessionDirForWorktree,
	type WorktreeAfterSwitchFollowUp,
} from "./repo-registry.ts";
import { readWorktreeMeta, worktreeMetaPath as metaPath } from "../utils/worktree-meta.ts";

// ─── Repo registry ─────────────────────────────────────────────────────────

function autoRegister(repoRoot: string): { name: string; isNew: boolean } {
	const reg = loadRegistry();
	const existing = findRegisteredName(reg, repoRoot);
	if (existing) return { name: existing, isNew: false };

	let name = basename(repoRoot);
	// Avoid name collision
	let suffix = 1;
	while (reg[name]) {
		name = `${basename(repoRoot)}-${++suffix}`;
	}
	reg[name] = repoRoot;
	saveRegistry(reg);
	return { name, isNew: true };
}

// ─── Config ────────────────────────────────────────────────────────────────

interface WorktreeConfig {
	rootDir: string;
	baseBranch: string;
	productionBranch: string;
	branchPrefix: string;
	setupScript?: string;
	namingScheme: WorktreeNamingScheme;
}

const DEFAULT_CONFIG: WorktreeConfig = {
	rootDir: join(homedir(), ".pi", "worktrees"),
	...DEFAULT_BRANCH_SETTINGS,
	namingScheme: "words",
};

function expandHome(p: string): string {
	return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function getRepoName(repoRoot: string): string {
	return basename(repoRoot);
}

function configPath(repoRoot: string): string {
	return join(repoRoot, ".pi", "worktree.json");
}

function profileConfigDefaults(repoRoot: string): Partial<WorktreeConfig> {
	const profile = getProfiledRepoSync(repoRoot);
	if (!profile) return {};
	return {
		rootDir: profile.rootDir ? expandProfileTemplate(profile.rootDir, { repo: profile.name, repoRoot }) : undefined,
		baseBranch: profile.baseBranch,
		productionBranch: profile.productionBranch,
		branchPrefix: profile.branchPrefix,
		setupScript: profile.setupScript,
		namingScheme: profile.namingScheme,
	};
}

function compactWorktreeConfig(config: Partial<WorktreeConfig>): Partial<WorktreeConfig> {
	return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined)) as Partial<WorktreeConfig>;
}

function defaultConfigForRepo(repoRoot: string): WorktreeConfig {
	const profileDefaults = compactWorktreeConfig(profileConfigDefaults(repoRoot));
	const rootDir = profileDefaults.rootDir ?? join(DEFAULT_CONFIG.rootDir, getRepoName(repoRoot));
	return { ...DEFAULT_CONFIG, ...profileDefaults, rootDir };
}

function loadConfig(repoRoot: string): WorktreeConfig {
	const p = configPath(repoRoot);
	const defaults = defaultConfigForRepo(repoRoot);
	if (!existsSync(p)) return defaults;
	try {
		const data = JSON.parse(readFileSync(p, "utf8"));
		return { ...defaults, ...data, rootDir: expandHome(data.rootDir ?? defaults.rootDir) };
	} catch {
		return defaults;
	}
}

function saveConfig(repoRoot: string, config: WorktreeConfig) {
	const p = configPath(repoRoot);
	mkdirSync(dirname(p), { recursive: true });
	const out = { ...config };
	if (out.rootDir.startsWith(homedir())) out.rootDir = `~${out.rootDir.slice(homedir().length)}`;
	writeFileSync(p, JSON.stringify(out, null, 2));
}

// ─── Metadata ──────────────────────────────────────────────────────────────

type WorktreeStatus = "backlog" | "active" | "done" | "archived";
export type WorktreeContextMode =
	| "clean"
	| "full-transcript"
	| "full-transcript-plus-context"
	| "minimal-handoff"
	| "context-pack"
	| "fallback-context-pack"
	| "fallback-empty";

interface SwitchSessionToWorktreeOptions {
	afterSwitchFollowUp?: WorktreeAfterSwitchFollowUp;
	activationContract?: WorkspaceActivationContract;
}

export interface WorktreeForkCommandOptions {
	afterSwitchFollowUp?: WorktreeAfterSwitchFollowUp;
	authorizationConsumerId?: string;
	openTarget?: WorkspaceOpenTarget;
}

export type WorktreeForkCommandResult =
	| { status: "activated"; name: string; branch: string; path: string; sessionFile: string; contextMode: WorktreeContextMode; framePromotion: FramePromotionResult; activation: WorkspacePanelActivationResult }
	| { status: "pending"; reason: string; name: string; branch: string; path: string; sessionFile: string; contextMode: WorktreeContextMode; framePromotion: FramePromotionResult; activation: WorkspacePanelActivationResult }
	| { status: "switched"; name: string; branch: string; path: string; sessionFile: string; contextMode: WorktreeContextMode; framePromotion: FramePromotionResult }
	| { status: "blocked" | "failed"; reason: string; name?: string; branch?: string; path?: string; sessionFile?: string; contextMode?: WorktreeContextMode; framePromotion?: FramePromotionResult; activation?: WorkspacePanelActivationResult };

interface WorktreeMeta {
	name: string;
	branch: string;
	baseBranch: string;
	createdAt: number;
	ticket?: string;
	note?: string;
	status?: WorktreeStatus;
	tags?: string[];
	doneAt?: number;
	context?: {
		mode: WorktreeContextMode;
		sourceSessionFile?: string;
		sourceSessionName?: string;
		sourceCwd?: string;
		targetSessionFile?: string;
		fullTranscriptCopied?: boolean;
		attachedContextChars?: number;
		createdAt: number;
		forkError?: string;
	};
	frame?: {
		path: string;
		updatedAt: number;
		summary?: string;
		canonicalHash?: string;
		sourcePlanningFrame?: string;
	};
	activation?: {
		contract: WorkspaceActivationContract;
		status: "activated";
		sessionFile: string;
		panelLabel: string;
		forkId: string;
		readyAt: string;
	} | {
		contract: WorkspaceActivationContract;
		status: "switched" | "switch-requested";
		sessionFile: string;
		recordedAt: string;
	};
}

function readMeta(worktreePath: string): WorktreeMeta | null {
	return readWorktreeMeta<WorktreeMeta>(worktreePath);
}

function writeMeta(worktreePath: string, meta: WorktreeMeta) {
	const p = metaPath(worktreePath);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, JSON.stringify(meta, null, 2));
}

const FRAME_PLANNING_ROOT = join(homedir(), ".pi", "agent", "frame-planning");

type FrameDocLoose = Record<string, any>;

export type FramePromotionResult =
	| { status: "promoted"; framePath: string; frameMdPath: string; sourcePath: string; canonicalHash?: string; artifacts?: WorkArtifactPromotionResult }
	| { status: "exists"; framePath: string; artifacts?: WorkArtifactPromotionResult }
	| { status: "missing-source" }
	| { status: "error"; error: string; artifacts?: WorkArtifactPromotionResult };

function safeFrameSlug(text: string): string {
	return text
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80) || "untitled";
}

function planningFramePathForTicket(ticket: string | undefined): string | null {
	if (!ticket?.trim()) return null;
	return join(FRAME_PLANNING_ROOT, safeFrameSlug(`planning:ticket:${ticket.trim()}`), "frame.json");
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (value && typeof value === "object") {
		const object = value as Record<string, unknown>;
		return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function frameCanonicalHash(frame: FrameDocLoose): string {
	const copy = JSON.parse(JSON.stringify(frame));
	if (copy.provenance && typeof copy.provenance === "object") copy.provenance.canonicalHash = "";
	return createHash("sha256").update(stableStringify(copy)).digest("hex");
}

function worktreeFrameIdentityKey(worktreePath: string): string {
	return `worktree:${createHash("sha1").update(worktreePath).digest("hex").slice(0, 10)}`;
}

function renderFrameMirror(frame: FrameDocLoose): string {
	const list = (items: unknown[] | undefined) => (items?.length ? items.map((item) => `- ${String(item)}`).join("\n") : "- (none)");
	const successCriteria = Array.isArray(frame.success_criteria) ? frame.success_criteria : [];
	const risks = Array.isArray(frame.risk_register) ? frame.risk_register : [];
	const commands = Array.isArray(frame.verify_plan?.commands) ? frame.verify_plan.commands : [];
	const manualChecks = Array.isArray(frame.verify_plan?.manual_checks) ? frame.verify_plan.manual_checks : [];
	const plan = frame.implementation_plan;
	const planLines = plan && typeof plan === "object"
		? [
			"## Implementation plan synthesis",
			`- status: \`${plan.status ?? "draft"}\``,
			plan.firstSafeStep ? `- firstSafeStep: ${plan.firstSafeStep}` : undefined,
			Array.isArray(plan.gates) && plan.gates.length ? `- gates:\n${list(plan.gates)}` : undefined,
		].filter(Boolean).join("\n")
		: "";
	return [
		`# Frame — ${frame.ticket?.key ?? frame.identity?.displayTitle ?? frame.workspace ?? "worktree"}`,
		"",
		"> Generated from frame.json. Do not edit as source.",
		"",
		`- canonicalHash: \`${frame.provenance?.canonicalHash ?? ""}\``,
		`- updatedAt: \`${frame.updatedAt ?? ""}\``,
		frame.provenance?.transcriptPath ? `- transcriptPath: \`${frame.provenance.transcriptPath}\`` : undefined,
		frame.links?.jira ? `- Jira: ${frame.links.jira}` : undefined,
		"",
		"## Goal",
		frame.goal ?? "",
		"",
		"## Success criteria",
		...successCriteria.map((sc: any) => `- **${sc.id ?? "SC"}**: ${sc.statement ?? ""}${sc.evidence_locator ? `  \\\n  Evidence: \`${sc.evidence_locator}\`` : ""}${sc.verify_command ? `  \\\n  Verify: \`${sc.verify_command}\`` : ""}`),
		"",
		"## Out of scope",
		list(frame.out_of_scope),
		"",
		"## Risks",
		...(risks.length ? risks.map((risk: any) => `- **${risk.id ?? "RISK"}** (${risk.severity ?? "?"}): ${risk.risk ?? ""}  \\\n  Mitigation: ${risk.mitigation ?? ""}`) : ["- (none)"]),
		"",
		"## Verify plan",
		"### Commands",
		list(commands),
		"",
		"### Manual checks",
		list(manualChecks),
		"",
		planLines || undefined,
	].filter((line): line is string => line !== undefined).join("\n");
}

function promotePlanningFrameToWorktree(worktreePath: string, meta: WorktreeMeta): FramePromotionResult {
	const targetFramePath = join(worktreePath, ".pi", "frame.json");
	const targetMdPath = join(worktreePath, ".pi", "frame.md");
	const sourcePath = meta.frame?.sourcePlanningFrame ?? planningFramePathForTicket(meta.ticket);
	if (existsSync(targetFramePath)) {
		try {
			const existingFrame = JSON.parse(readFileSync(targetFramePath, "utf8")) as FrameDocLoose;
			const artifacts = promotePlanningWorkArtifactsToWorktree({
				frame: existingFrame,
				worktreePath,
				targetFramePath,
				sourceFramePath: sourcePath,
			});
			return { status: "exists", framePath: targetFramePath, artifacts };
		} catch {
			return { status: "exists", framePath: targetFramePath };
		}
	}

	if (!sourcePath || !existsSync(sourcePath)) return { status: "missing-source" };

	try {
		const frame = JSON.parse(readFileSync(sourcePath, "utf8")) as FrameDocLoose;
		const now = Date.now();
		const originalIdentity = frame.identity && typeof frame.identity === "object" ? { ...frame.identity } : undefined;
		frame.identity = {
			...(originalIdentity ?? {}),
			mode: "worktree",
			key: worktreeFrameIdentityKey(worktreePath),
			displayTitle: `Frame · ${meta.name}${meta.ticket ? ` · ${meta.ticket}` : ""}`,
			promotedToWorktree: worktreePath,
		};
		frame.workspace = meta.name;
		frame.worktree = worktreePath;
		frame.updatedAt = now;
		frame.provenance = {
			...(frame.provenance ?? {}),
			canonicalHash: "",
			generatedMirrors: {
				...(frame.provenance?.generatedMirrors ?? {}),
				frame_md: targetMdPath,
			},
			notes: [
				...((Array.isArray(frame.provenance?.notes) ? frame.provenance.notes : []) as string[]),
				`Promoted from planning frame ${sourcePath} to worktree ${worktreePath}.`,
				originalIdentity?.key ? `Original planning identity: ${originalIdentity.key}.` : undefined,
			].filter((note): note is string => Boolean(note)),
		};
		frame.provenance.canonicalHash = frameCanonicalHash(frame);

		mkdirSync(dirname(targetFramePath), { recursive: true });
		const tmp = `${targetFramePath}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(frame, null, 2)}\n`);
		renameSync(tmp, targetFramePath);
		writeFileSync(targetMdPath, renderFrameMirror(frame));

		const nextMeta = readMeta(worktreePath) ?? meta;
		writeMeta(worktreePath, {
			...nextMeta,
			frame: {
				path: targetFramePath,
				updatedAt: now,
				summary: typeof frame.goal === "string" ? frame.goal.slice(0, 160) : undefined,
				canonicalHash: frame.provenance.canonicalHash,
				sourcePlanningFrame: sourcePath,
			},
		});

		const artifacts = promotePlanningWorkArtifactsToWorktree({
			frame,
			worktreePath,
			targetFramePath,
			sourceFramePath: sourcePath,
			now,
		});

		return { status: "promoted", framePath: targetFramePath, frameMdPath: targetMdPath, sourcePath, canonicalHash: frame.provenance.canonicalHash, artifacts };
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error.message : String(error) };
	}
}

function framePromotionContextLabel(result: FramePromotionResult): string {
	const tasksCopied = result.status !== "missing-source" && result.artifacts?.tasks.status === "copied";
	if (result.status === "promoted" && tasksCopied) return " — frame/tasks promoted";
	if (result.status === "promoted") return " — frame promoted";
	if (tasksCopied) return " — tasks promoted";
	return "";
}

function framePromotionSummary(result: FramePromotionResult): string {
	const parts: string[] = [];
	if (result.status === "promoted") parts.push(`Planning frame promoted to ${result.framePath}`);
	if (result.status !== "missing-source" && result.artifacts?.tasks.status === "copied") {
		parts.push(`Planning task board promoted to ${result.artifacts.tasks.targetPath}`);
	}
	return parts.length ? ` ${parts.join(". ")}.` : "";
}

function notifyFramePromotion(ctx: ExtensionContext, name: string, result: FramePromotionResult): void {
	if (result.status === "promoted") ctx.ui.notify(`✓ planning frame promoted to ${name}/.pi/frame.json`, "info");
	else if (result.status === "error") ctx.ui.notify(`Frame promotion skipped: ${result.error}`, "warning");
	if (result.status !== "missing-source" && result.artifacts?.tasks.status === "copied") {
		ctx.ui.notify(`✓ planning task board promoted to ${name}/.pi/work-tasks.json`, "info");
	} else if (result.status !== "missing-source" && result.artifacts?.tasks.status === "error") {
		ctx.ui.notify(`Task board promotion skipped: ${result.artifacts.tasks.error}`, "warning");
	}
}

// ─── Worktree operations ───────────────────────────────────────────────────

interface ExistingWorktree {
	name: string;
	path: string;
	branch: string;
	meta: WorktreeMeta | null;
}

function listExistingWorktrees(rootDir: string): ExistingWorktree[] {
	if (!existsSync(rootDir)) return [];
	const result: ExistingWorktree[] = [];
	for (const entry of readdirSync(rootDir)) {
		const path = join(rootDir, entry);
		try {
			if (!statSync(path).isDirectory()) continue;
			const meta = readMeta(path);
			result.push({ name: entry, path, branch: meta?.branch ?? "?", meta });
		} catch {}
	}
	return result.sort((a, b) => (b.meta?.createdAt ?? 0) - (a.meta?.createdAt ?? 0));
}

interface WorktreeGitStatus {
	changes: number;
	ahead: number;
	behind: number;
}

async function getWorktreeStatus(pi: ExtensionAPI, path: string): Promise<WorktreeGitStatus | null> {
	const result = await readCoordinatedRepoGitStatus(pi, path);
	if (!result || result.code !== 0) return null;
	const summary = parseGitStatusPorcelainV2(result.stdout);
	const changes = result.stdout.split(/\r?\n/u).filter((line) => line && !line.startsWith("# ")).length;
	return { changes, ahead: summary.ahead, behind: summary.behind };
}

// ─── Argument parsing ──────────────────────────────────────────────────────

interface NewArgs {
	name?: string;
	hotfix: boolean;
	hotfeature: boolean;
	carryContext: boolean;
	fullContext: boolean;
	minimalContext: boolean;
	from?: string;
	ticket?: string;
	note?: string;
	branch?: string;
	repo?: string;
	contextFile?: string;
}

function tokenize(args: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let inQuote = false;
	for (const c of args) {
		if (c === '"') { inQuote = !inQuote; continue; }
		if (c === " " && !inQuote) {
			if (cur) tokens.push(cur);
			cur = "";
			continue;
		}
		cur += c;
	}
	if (cur) tokens.push(cur);
	return tokens;
}

function parseNewArgs(args: string): NewArgs {
	const tokens = tokenize(args);
	const result: NewArgs = { hotfix: false, hotfeature: false, carryContext: false, fullContext: false, minimalContext: false };
	const positional: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t === "--hotfix") result.hotfix = true;
		else if (t === "--hotfeature") result.hotfeature = true;
		else if (t === "--carry-context" || t === "--context" || t === "--fork-current") result.carryContext = true;
		else if (t === "--full-context" || t === "--full-transcript") { result.fullContext = true; result.carryContext = true; }
		else if (t === "--minimal-context" || t === "--minimal-handoff" || t === "--summary-only" || t === "--no-full-context") { result.minimalContext = true; result.carryContext = true; }
		else if (t === "--from" && i + 1 < tokens.length) result.from = tokens[++i];
		else if (t === "--ticket" && i + 1 < tokens.length) result.ticket = tokens[++i];
		else if (t === "--note" && i + 1 < tokens.length) result.note = tokens[++i];
		else if (t === "--branch" && i + 1 < tokens.length) result.branch = tokens[++i];
		else if (t === "--repo" && i + 1 < tokens.length) result.repo = tokens[++i];
		else if (t === "--context-file" && i + 1 < tokens.length) result.contextFile = tokens[++i];
		else positional.push(t);
	}
	if (positional.length > 0) result.name = positional[0];
	return result;
}

function createEmptySessionFile(worktreePath: string, parentSession?: string): string {
	const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const sessionDir = sessionDirForWorktree(worktreePath);
	mkdirSync(sessionDir, { recursive: true });
	const sessionFile = join(sessionDir, `${Date.now()}_${sessionId}.jsonl`);
	writeFileSync(sessionFile, JSON.stringify({
		type: "session", version: 3, id: sessionId,
		timestamp: new Date().toISOString(), cwd: worktreePath,
		parentSession,
	}) + "\n");
	return sessionFile;
}

interface SourceSessionInfo {
	file?: string;
	name?: string;
	cwd?: string;
}

interface WorktreeSessionResult {
	sessionFile: string;
	carriedContext: boolean;
	appendedContext: boolean;
	contextChars: number;
	source: SourceSessionInfo;
	forkError?: string;
}

function localSessionEntryId(prefix = "wt"): string {
	return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sourceSessionInfo(ctx: ExtensionContext): SourceSessionInfo {
	return {
		file: ctx.sessionManager.getSessionFile(),
		name: ctx.sessionManager.getSessionName(),
		cwd: ctx.sessionManager.getCwd(),
	};
}

function appendPersistedSessionEntry(session: SessionManager, entry: Record<string, unknown>): string {
	const sessionFile = session.getSessionFile();
	if (!sessionFile) throw new Error("Cannot append worktree context: target session file is missing.");
	appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
	return String(entry.id);
}

function appendPersistedSessionInfo(session: SessionManager, name: string, parentId: string | null): string {
	return appendPersistedSessionEntry(session, {
		type: "session_info",
		id: localSessionEntryId("session_info"),
		parentId,
		timestamp: new Date().toISOString(),
		name: name.trim(),
	});
}

function appendPersistedWorktreeContext(
	session: SessionManager,
	context: string,
	source: string,
	parentId: string | null,
	details: Record<string, unknown>,
): string {
	return appendPersistedSessionEntry(session, {
		type: "custom_message",
		customType: "worktree-context",
		content: `## 워크트리 인계 컨텍스트\n\n${context.trim()}`,
		display: true,
		details: { source, ...details },
		id: localSessionEntryId("worktree_context"),
		parentId,
		timestamp: new Date().toISOString(),
	});
}

function entryText(entry: any): string {
	const content = entry?.message?.content ?? entry?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => {
		if (!part || typeof part !== "object") return "";
		if (typeof part.text === "string") return part.text;
		if (typeof part.content === "string") return part.content;
		return "";
	}).filter(Boolean).join(" ");
}

function recentUserPrompts(sessionFile: string, limit = 8, maxChars = 1800): string[] {
	if (!existsSync(sessionFile)) return [];
	const prompts: string[] = [];
	for (const line of readFileSync(sessionFile, "utf8").split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line);
			const role = entry?.message?.role ?? entry?.role;
			if (role !== "user") continue;
			const text = entryText(entry).replace(/\s+/g, " ").trim();
			if (!text) continue;
			prompts.push(text.length > maxChars ? `${text.slice(0, maxChars)}…` : text);
		} catch {
			// Ignore malformed legacy lines; context pack is best-effort only.
		}
	}
	return prompts.slice(-limit);
}

function buildMinimalContextPack(ctx: ExtensionContext, reason = "worktree fork"): string | null {
	const source = sourceSessionInfo(ctx);
	if (!source.file || !existsSync(source.file)) return null;
	const prompts = recentUserPrompts(source.file);
	const lines = [
		"### Minimal handoff",
		`- Reason: ${reason}`,
		"- Full transcript was not copied. Reopen the source only if needed.",
		source.name ? `- Source title: ${source.name}` : undefined,
		source.cwd ? `- Source cwd: ${source.cwd}` : undefined,
		`- Source session: ${source.file}`,
		`- Reopen command: /archive ${source.file}`,
	].filter((line): line is string => Boolean(line));
	if (prompts.length > 0) {
		lines.push("", "### Recent user prompts");
		prompts.forEach((prompt, index) => lines.push(`${index + 1}. ${prompt}`));
	}
	return lines.join("\n");
}

function joinContextParts(...parts: Array<string | null | undefined>): string | null {
	const joined = parts.map((part) => part?.trim()).filter(Boolean).join("\n\n---\n\n");
	return joined || null;
}

function createWorktreeSession(ctx: ExtensionContext, worktreePath: string, options: {
	fullContext?: boolean;
	contextContent?: string | null;
	fallbackContextOnFullFailure?: string | null;
	sessionName?: string;
} = {}): WorktreeSessionResult {
	let session: SessionManager | null = null;
	let sessionFile: string | undefined;
	let carriedContext = false;
	let forkError: string | undefined;
	const source = sourceSessionInfo(ctx);

	if (options.fullContext) {
		if (source.file && existsSync(source.file)) {
			try {
				session = SessionManager.forkFrom(source.file, worktreePath);
				sessionFile = session.getSessionFile();
				carriedContext = true;
			} catch (error) {
				forkError = error instanceof Error ? error.message : String(error);
			}
		} else {
			forkError = "source session file is missing";
		}
	}

	if (!session || !sessionFile) {
		sessionFile = createEmptySessionFile(worktreePath, source.file);
		session = SessionManager.open(sessionFile);
	}

	let parentId = session.getLeafId();
	if (options.sessionName?.trim()) {
		parentId = appendPersistedSessionInfo(session, options.sessionName, parentId);
	}

	const context = joinContextParts(
		options.contextContent,
		options.fullContext && !carriedContext ? options.fallbackContextOnFullFailure : null,
	)?.trim() ?? "";
	if (context) {
		parentId = appendPersistedWorktreeContext(session, context, "worktree", parentId, {
			sourceSessionFile: source.file,
			sourceSessionName: source.name,
			sourceCwd: source.cwd,
			fullTranscriptCopied: carriedContext,
			forkError,
		});
	}

	return {
		sessionFile,
		carriedContext,
		appendedContext: Boolean(context),
		contextChars: context.length,
		source,
		forkError,
	};
}

function selectContextMode(
	session: WorktreeSessionResult,
	requestedFullContext: boolean,
	requestedMinimalContext: boolean,
): WorktreeContextMode {
	if (requestedFullContext && session.carriedContext) {
		return session.appendedContext ? "full-transcript-plus-context" : "full-transcript";
	}
	if (requestedFullContext && !session.carriedContext) {
		return session.appendedContext ? "fallback-context-pack" : "fallback-empty";
	}
	if (requestedMinimalContext) return session.appendedContext ? "minimal-handoff" : "fallback-empty";
	if (session.appendedContext) return "context-pack";
	return "clean";
}

function contextModeLabel(mode: WorktreeContextMode): string {
	switch (mode) {
		case "full-transcript": return " — 전문 계승";
		case "full-transcript-plus-context": return " — 전문 계승 + 추가 전달 메모";
		case "minimal-handoff": return " — 최소 전달 메모 저장";
		case "context-pack": return " — 전달 메모 저장";
		case "fallback-context-pack": return " — 대체 전달 메모 저장";
		case "fallback-empty": return " — 전달 정보 없음";
		case "clean": return "";
	}
}

function recordWorktreeContextMeta(worktreePath: string, mode: WorktreeContextMode, session: WorktreeSessionResult) {
	const meta = readMeta(worktreePath);
	if (!meta) return;
	writeMeta(worktreePath, {
		...meta,
		context: {
			mode,
			sourceSessionFile: session.source.file,
			sourceSessionName: session.source.name,
			sourceCwd: session.source.cwd,
			targetSessionFile: session.sessionFile,
			fullTranscriptCopied: session.carriedContext,
			attachedContextChars: session.contextChars || undefined,
			createdAt: Date.now(),
			forkError: session.forkError,
		},
	});
}

function warnIfFullContextFallback(ctx: ExtensionContext, requestedFullContext: boolean, session: WorktreeSessionResult) {
	if (!requestedFullContext || session.carriedContext || !session.forkError) return;
	ctx.ui.notify(`Full transcript copy failed: ${session.forkError.slice(0, 180)}`, "warning");
}

function fullContextFailure(requestedFullContext: boolean, session: WorktreeSessionResult): string | null {
	if (!requestedFullContext || session.carriedContext) return null;
	return `full transcript/session lineage를 만들지 못했습니다: ${session.forkError ?? "unknown fork error"}`;
}

function worktreeActivationId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function workspaceContinuationFromFollowUp(
	followUp: WorktreeAfterSwitchFollowUp | undefined,
	fallback: WorkspaceContinuation,
): WorkspaceContinuation {
	if (!followUp) return fallback;
	return {
		workflow: fallback.workflow,
		customType: followUp.customType,
		content: followUp.content,
		display: followUp.display,
		details: followUp.details,
	};
}

function defaultCurrentPanelContinuation(
	kind: "fork",
	input: { name?: string; branch?: string; ticket?: string; note?: string },
): WorktreeAfterSwitchFollowUp {
	return {
		customType: worktreeContinuationType(kind, true),
		display: false,
		content: [
			`# Worktree ${kind} continuation`,
			"",
			"현재 panel이 새 worktree의 exact session/cwd로 전환됐다.",
			"source conversation 전문과 parentSession lineage를 계승했으므로, 전환 자체를 설명하거나 추가 명령을 요구하지 말고 최신 non-status 사용자 의도를 바로 이어서 수행한다.",
			input.name ? `- worktree: ${input.name}` : undefined,
			input.branch ? `- branch: ${input.branch}` : undefined,
			input.ticket ? `- ticket: ${input.ticket}` : undefined,
			input.note ? `- note: ${input.note}` : undefined,
		].filter((line): line is string => Boolean(line)).join("\n"),
		details: { kind, activationTarget: "current-panel", ...input },
	};
}

function currentPanelNewContinuation(
	ctx: ExtensionContext,
	input: { name?: string; branch?: string; ticket?: string; note?: string },
): WorktreeAfterSwitchFollowUp | undefined {
	const source = sourceSessionInfo(ctx);
	const prompts = source.file && existsSync(source.file) ? recentUserPrompts(source.file, 3, 2_000) : [];
	return buildCurrentPanelNewContinuation(prompts, input);
}

function defaultWorktreeContinuation(
	kind: "new" | "fork" | "create-tool" | "fork-tool",
	input: { name?: string; branch?: string; ticket?: string; note?: string },
): WorkspaceContinuation {
	const fullContext = kind === "fork" || kind === "fork-tool";
	return {
		workflow: kind,
		customType: worktreeContinuationType(kind),
		display: false,
		content: [
			`# Worktree ${kind} continuation`,
			"",
			"새 작업 panel에서 exact worktree session READY가 확인됐다.",
			fullContext
				? "이 session은 source conversation 전문과 parentSession lineage를 계승했다. transition 명령 자체가 아니라 계승된 최신 non-status 사용자 의도를 이어서 수행한다."
				: "이 session은 clean context다. 아래 ticket/note로 명시된 목표만 시작하고, 목표가 없으면 작업을 추측하지 말고 READY 상태만 짧게 알린다.",
			input.name ? `- worktree: ${input.name}` : undefined,
			input.branch ? `- branch: ${input.branch}` : undefined,
			input.ticket ? `- ticket: ${input.ticket}` : undefined,
			input.note ? `- note: ${input.note}` : undefined,
			"- current panel로 전환하거나 /wt switch를 요구하지 않는다.",
		].filter((line): line is string => Boolean(line)).join("\n"),
		details: { kind, ...input },
	};
}

function recordActivatedWorktree(
	worktreePath: string,
	contract: WorkspaceActivationContract,
	sessionFile: string,
	activation: Extract<WorkspacePanelActivationResult, { status: "activated" }>,
): void {
	const meta = readMeta(worktreePath);
	if (!meta) return;
	writeMeta(worktreePath, {
		...meta,
		activation: {
			contract,
			status: "activated",
			sessionFile,
			panelLabel: activation.panelLabel,
			forkId: activation.forkId,
			readyAt: activation.readyAt,
		},
	});
}

function pendingActivationText(
	verb: "created" | "forked",
	target: { name: string; branchName: string; worktreePath: string },
	activation: Extract<WorkspacePanelActivationResult, { status: "pending" }>,
): string {
	return `⏳ Worktree "${target.name}" ${verb} (${target.branchName}) at ${target.worktreePath}. 새 panel ${activation.panelLabel} (${activation.placement})은 열려 있고 아직 불러오는 중입니다. 준비되면 그 panel이 스스로 작업을 시작하므로 다시 만들거나 닫지 마세요.${activation.anchorNote ? ` ${activation.anchorNote}` : ""}`;
}

function cleanupCreatedSessionFile(sessionFile: string | undefined): { removed: boolean; error?: string } {
	if (!sessionFile) return { removed: true };
	try {
		rmSync(sessionFile, { force: true });
		const dir = dirname(sessionFile);
		if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
		return { removed: true };
	} catch (error) {
		return { removed: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function preservedActivationTargetSummary(
	activation: Exclude<WorkspacePanelActivationResult, { status: "activated" }>,
	worktreePath: string,
	sessionFile: string,
): string {
	return [
		`worktree preserved: ${worktreePath}`,
		`session preserved: ${sessionFile}`,
		activation.descriptorPath ? `activation descriptor: ${activation.descriptorPath}` : null,
	].filter(Boolean).join(" · ");
}

function currentPanelActivationContract(
	ctx: ExtensionContext | ExtensionCommandContext,
	input: {
		id: string;
		workspaceAction: WorkspaceAction;
		contextMode: WorkspaceContextMode;
		authorizationSource: WorkspaceAuthorizationSource;
		authorizationSourceId: string;
		authorizationConsumerId?: string;
	},
): WorkspaceActivationContract {
	return createWorkspaceActivationContract({
		id: input.id,
		workspaceAction: input.workspaceAction,
		activationTarget: "current-panel",
		contextMode: input.contextMode,
		authorization: resolveWorkspaceActivationAuthorization({
			...input,
			ctx,
			activationTarget: "current-panel",
		}),
	});
}

function currentPanelSwitchContract(
	ctx: ExtensionContext | ExtensionCommandContext,
	source: "command" | "tool",
	sourceId: string,
	authorizationConsumerId?: string,
): WorkspaceActivationContract {
	return currentPanelActivationContract(ctx, {
		id: worktreeActivationId("switch"),
		workspaceAction: "use-existing-worktree",
		contextMode: "full",
		authorizationSource: source,
		authorizationSourceId: sourceId,
		authorizationConsumerId,
	});
}

function readContextFileOption(ctx: ExtensionContext, path?: string): string | null {
	if (!path) return null;
	const expanded = expandHome(path);
	if (!existsSync(expanded)) {
		ctx.ui.notify(`Context file not found: ${expanded}`, "error");
		return null;
	}
	return readFileSync(expanded, "utf8");
}

type WorktreeSessionSwitchOptions = {
	cwdOverride?: string;
	withSession?: (ctx: any) => Promise<void>;
};

type WorktreeSessionSwitchResult = { cancelled?: boolean };

type WorktreeSessionSwitchContext = ExtensionContext & {
	switchSession?: (sessionPath: string, options?: WorktreeSessionSwitchOptions) => Promise<WorktreeSessionSwitchResult>;
	requestSessionSwitch?: (sessionPath: string, options?: WorktreeSessionSwitchOptions) => Promise<WorktreeSessionSwitchResult>;
};

const REQUEST_SESSION_SWITCH_PATCH_KEY = Symbol.for("pilee.worktree.request-session-switch-patch");

type RequestSessionSwitchPatchState = {
	originalCreateContext?: (...args: unknown[]) => ExtensionContext;
	version?: number;
};

function installRequestSessionSwitchPatch(): void {
	const globalState = globalThis as typeof globalThis & { [REQUEST_SESSION_SWITCH_PATCH_KEY]?: RequestSessionSwitchPatchState };
	const state = globalState[REQUEST_SESSION_SWITCH_PATCH_KEY] ?? {};
	globalState[REQUEST_SESSION_SWITCH_PATCH_KEY] = state;

	const proto = ExtensionRunner.prototype as any;
	if (!state.originalCreateContext) {
		state.originalCreateContext = proto.createContext;
	} else {
		proto.createContext = state.originalCreateContext;
	}

	const originalCreateContext = state.originalCreateContext;
	proto.createContext = function createContextWithRequestSessionSwitch(this: any, ...args: unknown[]) {
		const context = originalCreateContext.apply(this, args) as WorktreeSessionSwitchContext;
		if (typeof context.requestSessionSwitch === "function") return context;

		Object.defineProperty(context, "requestSessionSwitch", {
			configurable: true,
			enumerable: false,
			value: async (sessionPath: string, options?: WorktreeSessionSwitchOptions): Promise<WorktreeSessionSwitchResult> => {
				setTimeout(() => {
					void (async () => {
						try {
							if (typeof this.waitForIdleFn === "function") await this.waitForIdleFn();
							if (typeof this.switchSessionHandler !== "function") throw new Error("switchSession handler is not available");
							const result = await this.switchSessionHandler(sessionPath, options);
							if (result?.cancelled) this.uiContext?.notify?.("Session switch request was cancelled", "warning");
						} catch (error) {
							this.emitError?.({
								extensionPath: "pilee/worktree",
								event: "request_session_switch",
								error: error instanceof Error ? error.message : String(error),
								stack: error instanceof Error ? error.stack : undefined,
							});
						}
					})();
				}, 0);
				return { cancelled: false };
			},
		});

		return context;
	};
	state.version = 1;
}

function hasSessionSwitchApi(ctx: ExtensionContext): boolean {
	return typeof (ctx as WorktreeSessionSwitchContext).switchSession === "function";
}

function hasRequestedSessionSwitchApi(ctx: ExtensionContext): boolean {
	return typeof (ctx as WorktreeSessionSwitchContext).requestSessionSwitch === "function";
}

type WorktreeActivationPlan =
	| { mode: "switch" }
	| { mode: "request-switch" }
	| { mode: "blocked"; reason: string };

async function planWorktreeActivation(_pi: ExtensionAPI, ctx: ExtensionContext): Promise<WorktreeActivationPlan> {
	if (hasSessionSwitchApi(ctx)) return { mode: "switch" };
	if (hasRequestedSessionSwitchApi(ctx)) return { mode: "request-switch" };
	return {
		mode: "blocked",
		reason: "현재 context에는 switchSession/requestSessionSwitch API가 없어 안전하게 worktree session으로 전환할 수 없습니다. Ghostty 키보드 주입 fallback은 다른 패널 오염 위험 때문에 사용하지 않습니다.",
	};
}

function noToolSwitchBlockedText(action: string, reason?: string, targetPath?: string): string {
	return [
		`BLOCKED: ${action}는 현재 패널을 worktree session으로 전환할 수 없습니다.`,
		reason ? `사유: ${reason}` : undefined,
		"worktree를 만들거나 전환하지 않았습니다.",
		"여기서 /wt 재입력 요구, /wt switch 요구, 절대경로/cd 작업 우회는 사용하지 않습니다.",
		targetPath ? `대상 worktree: ${targetPath}` : undefined,
	].filter(Boolean).join(" ");
}

function toolSwitchFailureText(action: string, reason?: string, targetPath?: string): string {
	return [
		`BLOCKED: ${action} 중 worktree session 전환이 실패했습니다.`,
		reason ? `사유: ${reason}` : undefined,
		"현재 세션에서 절대경로로 이어서 작업하지 않습니다.",
		targetPath ? `생성/대상 worktree: ${targetPath}` : undefined,
	].filter(Boolean).join(" ");
}

function notifySwitchFallback(ctx: ExtensionContext, reason: string | undefined, wtPath: string): boolean {
	ctx.ui.notify(toolSwitchFailureText("worktree 전환", reason, wtPath), "error");
	return false;
}

interface WorktreeCreationCleanupResult {
	worktreeRemoved: boolean;
	branchRemoved: boolean;
	errors: string[];
}

async function cleanupCreatedWorktree(pi: ExtensionAPI, repoRoot: string, worktreePath: string, branchName: string): Promise<WorktreeCreationCleanupResult> {
	const result: WorktreeCreationCleanupResult = { worktreeRemoved: false, branchRemoved: false, errors: [] };
	if (existsSync(worktreePath)) {
		const remove = await pi.exec("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoRoot });
		if (remove.code === 0) result.worktreeRemoved = true;
		else result.errors.push(`git worktree remove failed: ${remove.stderr?.trim().slice(0, 300) || remove.stdout?.trim().slice(0, 300) || "unknown"}`);
	} else {
		result.worktreeRemoved = true;
	}

	const branch = await pi.exec("git", ["branch", "--list", branchName], { cwd: repoRoot });
	if (branch.code === 0 && branch.stdout?.trim()) {
		const removeBranch = await pi.exec("git", ["branch", "-D", branchName], { cwd: repoRoot });
		if (removeBranch.code === 0) result.branchRemoved = true;
		else result.errors.push(`git branch -D failed: ${removeBranch.stderr?.trim().slice(0, 300) || removeBranch.stdout?.trim().slice(0, 300) || "unknown"}`);
	} else {
		result.branchRemoved = true;
	}
	return result;
}

function cleanupSummary(cleanup: WorktreeCreationCleanupResult): string {
	const status = cleanup.errors.length > 0 ? "정리 일부 실패" : "생성된 worktree/branch 정리 완료";
	return `${status} (worktree: ${cleanup.worktreeRemoved ? "removed" : "remaining"}, branch: ${cleanup.branchRemoved ? "removed" : "remaining"})${cleanup.errors.length > 0 ? ` — ${cleanup.errors.join("; ")}` : ""}`;
}

function markConductorContextLoaded(worktreePath: string): boolean {
	const contextFile = join(worktreePath, ".pi", "conductor-context.md");
	if (!existsSync(contextFile)) return false;
	const loadedFile = contextFile.replace(".md", ".loaded.md");
	try {
		rmSync(loadedFile, { force: true });
		renameSync(contextFile, loadedFile);
		return true;
	} catch {
		return false;
	}
}

function worktreeCwdBindingMessage(wtName: string, wtPath: string, branch: string, contextLabel = ""): string {
	return [
		"## Worktree cwd binding",
		"",
		`활성 worktree: ${wtName}`,
		`절대경로: ${wtPath}`,
		`브랜치: ${branch}`,
		contextLabel ? `컨텍스트: ${contextLabel.replace(/^\s+—\s+/, "")}` : undefined,
		"",
		"세션 전환 후 특정 tool runner가 이전 `pwd`를 계속 보고하더라도, 위 절대경로를 source of truth로 보고 read/edit/bash/frame/verify artifact는 해당 경로 아래에서 수행한다. 세션 전환 자체가 실패한 경우가 아니라면 사용자에게 전환 명령을 다시 요구하지 않는다.",
	].filter(Boolean).join("\n");
}

function buildWorktreeSessionSwitchOptions(
	wtName: string,
	wtPath: string,
	contextLabel = "",
	options: SwitchSessionToWorktreeOptions = {},
): WorktreeSessionSwitchOptions {
	const branch = readMeta(wtPath)?.branch ?? "unknown";
	return {
		cwdOverride: wtPath,
		withSession: async (newCtx: any) => {
			newCtx.ui.notify(`✓ ${wtName} (${branch})${contextLabel}`, "info");
			await newCtx.sendMessage?.(
				{
					customType: "worktree-cwd-binding",
					content: worktreeCwdBindingMessage(wtName, wtPath, branch, contextLabel),
					display: true,
					details: { name: wtName, path: wtPath, branch, contextLabel, activationContract: options.activationContract },
				},
				{ triggerTurn: false },
			);

			if (options.afterSwitchFollowUp) {
				if (typeof newCtx.sendMessage !== "function") {
					newCtx.ui.notify("Worktree session switched, but follow-up start prompt could not be delivered.", "warning");
					return;
				}
				await newCtx.sendMessage(
					{
						customType: options.afterSwitchFollowUp.customType,
						content: options.afterSwitchFollowUp.content,
						display: options.afterSwitchFollowUp.display ?? false,
						details: {
							...options.afterSwitchFollowUp.details,
							name: wtName,
							path: wtPath,
							branch,
						},
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			}
		},
	};
}

async function switchSessionToWorktree(ctx: ExtensionContext, sessionFile: string, wtName: string, wtPath: string, contextLabel = "", options: SwitchSessionToWorktreeOptions = {}) {
	const switchSession = (ctx as WorktreeSessionSwitchContext).switchSession;
	if (typeof switchSession !== "function") throw new Error("switchSession API가 없습니다");
	await switchSession.call(ctx, sessionFile, buildWorktreeSessionSwitchOptions(wtName, wtPath, contextLabel, options));
}

async function requestSessionSwitchToWorktree(ctx: ExtensionContext, sessionFile: string, wtName: string, wtPath: string, contextLabel = "", options: SwitchSessionToWorktreeOptions = {}) {
	const requestSessionSwitch = (ctx as WorktreeSessionSwitchContext).requestSessionSwitch;
	if (typeof requestSessionSwitch !== "function") throw new Error("requestSessionSwitch API가 없습니다");
	await requestSessionSwitch.call(ctx, sessionFile, buildWorktreeSessionSwitchOptions(wtName, wtPath, contextLabel, options));
}

async function trySwitchSessionToWorktree(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	sessionFile: string,
	wtName: string,
	wtPath: string,
	contextLabel = "",
	activationPlan?: WorktreeActivationPlan,
	activationContract?: WorkspaceActivationContract,
): Promise<{ switched: boolean; reason?: string; mode?: "switch" | "request-switch" }> {
	const plan = activationPlan ?? await planWorktreeActivation(pi, ctx);
	if (plan.mode === "blocked") return { switched: false, reason: plan.reason };

	try {
		if (plan.mode === "request-switch") {
			await requestSessionSwitchToWorktree(ctx, sessionFile, wtName, wtPath, contextLabel, { activationContract });
			return { switched: true, mode: "request-switch" };
		}

		await switchSessionToWorktree(ctx, sessionFile, wtName, wtPath, contextLabel, { activationContract });
		return { switched: true, mode: "switch" };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { switched: false, reason };
	}
}

function recordCurrentPanelActivation(
	worktreePath: string,
	contract: WorkspaceActivationContract,
	sessionFile: string,
	status: "switched" | "switch-requested",
): void {
	const meta = readMeta(worktreePath);
	if (!meta) return;
	writeMeta(worktreePath, { ...meta, activation: { contract, status, sessionFile, recordedAt: new Date().toISOString() } });
}

// slash 명령은 바로 전환하고, 에이전트 턴 안(tool·Frame/TFT fork)은 응답이 끝난 뒤 전환한다.
async function activateCreatedWorktreeInCurrentPanel(
	ctx: ExtensionContext,
	input: {
		timing: "now" | "after-turn";
		sessionFile: string;
		name: string;
		worktreePath: string;
		contextLabel: string;
		contract?: WorkspaceActivationContract;
		followUp?: WorktreeAfterSwitchFollowUp;
	},
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const options = { afterSwitchFollowUp: input.followUp, activationContract: input.contract };
	try {
		if (input.timing === "now") {
			await switchSessionToWorktree(ctx, input.sessionFile, input.name, input.worktreePath, input.contextLabel, options);
		} else {
			await requestSessionSwitchToWorktree(ctx, input.sessionFile, input.name, input.worktreePath, input.contextLabel, options);
		}
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	if (input.contract) {
		recordCurrentPanelActivation(input.worktreePath, input.contract, input.sessionFile, input.timing === "now" ? "switched" : "switch-requested");
	}
	return { ok: true };
}

// worktree_create·worktree_fork가 함께 쓰는 열기 위치 결정. 묻지 않고, 정하지 않았으면 오른쪽 패널이다.
// 현재 패널은 이 응답이 끝난 뒤 전환한다.
async function resolveToolOpenTarget(
	ctx: ExtensionContext,
	input: { toolName: "worktree_create" | "worktree_fork"; toolCallId: string; openTarget?: WorkspaceOpenTarget; contextMode: WorkspaceContextMode },
): Promise<{ openTarget: WorkspaceOpenTarget; contract: WorkspaceActivationContract } | { blockedText: string; reason: string }> {
	const openTarget = input.openTarget ?? DEFAULT_AGENT_OPEN_TARGET;
	if (openTarget === "current" && !hasRequestedSessionSwitchApi(ctx)) {
		return { blockedText: noToolSwitchBlockedText(input.toolName, "응답이 끝난 뒤 현재 패널을 전환할 API가 없습니다."), reason: "current-panel switch API missing" };
	}
	const contractInput = {
		id: worktreeActivationId(input.toolName === "worktree_create" ? "tool-create" : "tool-fork"),
		workspaceAction: "create-worktree" as const,
		contextMode: input.contextMode,
		authorizationSource: "tool" as const,
		authorizationSourceId: input.toolName,
		authorizationConsumerId: workspaceAuthorizationConsumerId(input.toolName, input.toolCallId),
	};
	const contract = openTarget === "current"
		? currentPanelActivationContract(ctx, contractInput)
		: await buildNewPanelActivationContract({ ...contractInput, ctx, placement: openTarget });
	return { openTarget, contract };
}

function currentPanelToolResult(
	toolName: "worktree_create" | "worktree_fork",
	switched: { ok: true } | { ok: false; reason: string },
	input: { summary: string; path: string; sessionFile: string; details: Record<string, unknown> },
) {
	if (!switched.ok) {
		return {
			content: [{ type: "text" as const, text: `BLOCKED: ${toolName} 현재 패널 전환 예약 실패 — ${switched.reason}. 새 panel로 대신 열지 않았습니다. worktree preserved: ${input.path} · session preserved: ${input.sessionFile}` }],
			details: { ...input.details, blocked: true, activationTarget: "current-panel", targetPreserved: true },
		};
	}
	return {
		content: [{ type: "text" as const, text: `${input.summary} 이 응답이 끝나면 현재 패널을 이 worktree session으로 전환하고, 전환된 세션이 작업을 이어갑니다. 이번 턴에서는 이 worktree 작업을 시작하지 말고 전환 예정만 짧게 알린 뒤 끝냅니다.` }],
		details: { ...input.details, activationTarget: "current-panel", activationMode: "request-switch", sessionFile: input.sessionFile },
	};
}

function getProfiledWorktreeRepos(cwd?: string): WorktreeRepoProfile[] {
	return loadWorktreeRepoProfiles(cwd);
}

function profiledRepoLabel(): string {
	const names = getProfiledWorktreeRepos().map((profile) => profile.displayName ?? profile.name);
	return names.length ? names.join("/") : "profiled repos";
}

function getProfiledRepoSync(repoRoot: string): WorktreeRepoProfile | null {
	return matchRepoProfile(repoRoot, { registeredName: getKnownRepoName(repoRoot) });
}

function getSessionFileFromContext(ctx?: unknown): string | null {
	const sessionManager = (ctx as { sessionManager?: { getSessionFile?: () => string | null } } | undefined)?.sessionManager;
	try { return sessionManager?.getSessionFile?.() ?? null; } catch { return null; }
}

function getCurrentPanelLabel(ctx?: unknown): string {
	return resolveForkPanelIdentity({ sessionFile: getSessionFileFromContext(ctx) }).panelLabel;
}

function isChildForkPanel(ctx?: unknown): boolean {
	const label = getCurrentPanelLabel(ctx);
	return /^P\d+$/i.test(label) && label.toUpperCase() !== "P0";
}

function getKnownRepoName(repoRoot: string): string {
	return findRegisteredName(loadRegistry(), repoRoot) ?? basename(repoRoot);
}

function getWorktreeCreationPanelNoticeMessage(repoRoot: string, ctx?: unknown): string | null {
	if (!isChildForkPanel(ctx)) return null;
	const profile = getProfiledRepoSync(repoRoot);
	if (!profile?.gate?.requireParentPanel) return null;
	const panelLabel = getCurrentPanelLabel(ctx);
	const repoName = profile.displayName ?? profile.name;
	return [
		`현재 패널은 ${panelLabel}입니다.`,
		`${repoName} worktree는 이 패널의 현재 대화를 source로 만들어 계속 진행합니다.`,
		"부모(P0) 대화를 기준으로 만들고 싶을 때만 부모 패널에서 다시 실행하세요.",
	].join(" ");
}

function notifyWorktreeCreationPanelNotice(repoRoot: string, ctx?: ExtensionContext): void {
	const notice = getWorktreeCreationPanelNoticeMessage(repoRoot, ctx);
	if (notice) ctx?.ui.notify(notice, "info");
}

function notifyBranchPlan(ctx: Pick<ExtensionContext, "ui"> | undefined, plan: WorktreeBranchPlan): void {
	if (plan.ok && plan.notice) ctx?.ui.notify(plan.notice, "info");
}

// ─── Dependency bootstrap worker ───────────────────────────────────────────

type ProfiledRepoName = string;
type BootstrapDomain = string;
type BootstrapStatus = "running" | "success" | "failed";

interface BootstrapJob {
	cwd: string;
	repoName: ProfiledRepoName;
	domains: BootstrapDomain[];
	startedAt: number;
	status: BootstrapStatus;
	logPath: string;
	promise: Promise<void>;
	kind: "executor" | "subagent-orchestrator";
	agentName?: string;
	reportPath?: string;
	executorScriptPath?: string;
	sessionFile?: string;
}

const dependencyBootstrapJobs = new Map<string, BootstrapJob>();
const dependencyBootstrapVisibleNotifications = new Map<string, number>();
const DEPENDENCY_BOOTSTRAP_VISIBLE_NOTIFICATION_TTL_MS = 5 * 60 * 1000;
const DEPENDENCY_BOOTSTRAP_STATUS_ID = "wt-deps";

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeRemoteUrl(url: string): string {
	return url.trim().replace(/\.git$/, "").toLowerCase();
}

async function detectProfiledRepo(pi: ExtensionAPI, repoRoot: string): Promise<WorktreeRepoProfile | null> {
	const registeredName = getKnownRepoName(repoRoot);
	let remoteUrl = "";
	const remote = await pi.exec("git", ["config", "--get", "remote.origin.url"], { cwd: repoRoot });
	if (remote.code === 0) remoteUrl = normalizeRemoteUrl(remote.stdout ?? "");
	return matchRepoProfile(repoRoot, { registeredName, remoteUrl });
}

function isBootstrapDiagnosticPrompt(prompt: string): boolean {
	const text = prompt.trim().toLowerCase();
	if (!text) return false;
	if (text.startsWith("[dependency-bootstrap]")) return true;
	const mentionsBootstrap = /dependency-bootstrap|worktree bootstrap|\/wt\s+bootstrap|부트스트랩/.test(text);
	if (!mentionsBootstrap) return false;
	return /(blocked|ready|status|준비 실패|준비 완료|상세 확인|왜|어떻게|무슨|뭐|설명|구조|되어|노이즈|스킵|관여|없는데|why|how|what|explain|noise|skip)/i.test(text);
}

function shouldSendDependencyBootstrapVisibleNotification(repoRoot: string, domains: string[], status: "ready" | "blocked"): boolean {
	const now = Date.now();
	for (const [key, timestamp] of dependencyBootstrapVisibleNotifications) {
		if (now - timestamp > DEPENDENCY_BOOTSTRAP_VISIBLE_NOTIFICATION_TTL_MS) dependencyBootstrapVisibleNotifications.delete(key);
	}
	const key = `${repoRoot}:${status}:${[...domains].sort().join(",")}`;
	const lastSentAt = dependencyBootstrapVisibleNotifications.get(key);
	if (lastSentAt && now - lastSentAt < DEPENDENCY_BOOTSTRAP_VISIBLE_NOTIFICATION_TTL_MS) return false;
	dependencyBootstrapVisibleNotifications.set(key, now);
	return true;
}

function formatDependencyBootstrapVisibleNotification(repoName: string, domains: string[], status: "ready" | "blocked"): string {
	const domainLabel = domains.join(", ");
	if (status === "ready") return `[dependency-bootstrap] READY — ${repoName}: ${domainLabel} 준비 완료`;
	return `[dependency-bootstrap] BLOCKED — ${repoName}: ${domainLabel} 준비 실패. /wt bootstrap status로 상세 확인`;
}

function bootstrapSessionEntries(ctx: ExtensionContext | ExtensionCommandContext): BootstrapSessionEntry[] {
	return ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
}

interface ResolvedPostCreateBootstrapRequest extends PostCreateBootstrapRequest {
	repoRoot: string;
}

async function resolvePostCreateBootstrapRequest(
	pi: ExtensionAPI,
	ctx: ExtensionContext | ExtensionCommandContext,
): Promise<ResolvedPostCreateBootstrapRequest | null> {
	const entries = bootstrapSessionEntries(ctx);
	if (!pendingPostCreateActivationId(entries)) return null;
	const repoRoot = await findRepoRoot(pi, ctx.cwd);
	if (!repoRoot || existsSync(join(repoRoot, ".pi", "pr-review.json"))) return null;
	const profile = await detectProfiledRepo(pi, repoRoot);
	if (!profile?.bootstrap?.enabled) return null;
	const request = getPostCreateBootstrapRequest(profile, entries);
	return request ? { ...request, repoRoot } : null;
}

function markPostCreateBootstrapConsumed(
	ctx: ExtensionContext | ExtensionCommandContext,
	request: ResolvedPostCreateBootstrapRequest,
	state: DependencyBootstrapResult["state"],
): void {
	ctx.sessionManager.appendCustomEntry?.(POST_CREATE_BOOTSTRAP_ENTRY_TYPE, {
		activationId: request.activationId,
		domains: request.domains,
		state,
		consumedAt: new Date().toISOString(),
	});
}

function parseGitPorcelainPath(line: string): string | null {
	const body = line.slice(3).trim();
	if (!body) return null;
	const arrow = body.lastIndexOf(" -> ");
	return arrow >= 0 ? body.slice(arrow + 4).trim() : body;
}

async function collectBootstrapChangedPaths(pi: ExtensionAPI, repoRoot: string, profile: WorktreeRepoProfile, meta: WorktreeMeta | null): Promise<string[]> {
	if (!profile.bootstrap?.changedPathRules?.length) return [];
	const changed = new Set<string>();
	const status = await pi.exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: repoRoot });
	if (status.code === 0) {
		for (const line of (status.stdout ?? "").split("\n")) {
			const path = parseGitPorcelainPath(line);
			if (path) changed.add(path);
		}
	}
	// 생성 당시 기준 브랜치가 원격에서 사라졌으면(예: trunk 전환으로 development 삭제) 저장소의 현재 기준으로 넘어간다.
	for (const baseBranch of [...new Set([meta?.baseBranch, profile.baseBranch].filter((value): value is string => Boolean(value)))]) {
		const baseRef = baseBranch.includes("/") ? baseBranch : `origin/${baseBranch}`;
		const mergeBase = await pi.exec("git", ["merge-base", "HEAD", baseRef], { cwd: repoRoot });
		const mergeBaseSha = (mergeBase.stdout ?? "").trim();
		if (mergeBase.code === 0 && mergeBaseSha) {
			const diff = await pi.exec("git", ["diff", "--name-only", `${mergeBaseSha}...HEAD`], { cwd: repoRoot });
			if (diff.code === 0) {
				for (const path of (diff.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean)) changed.add(path);
			}
			break;
		}
	}
	return [...changed];
}

function repoRelativePath(repoRoot: string, value: string | undefined): string {
	const expanded = expandProfileTemplate(value ?? ".", { repoRoot });
	return expanded.startsWith("/") ? expanded : join(repoRoot, expanded);
}

function bootstrapDomainMarkers(domain: WorktreeBootstrapDomainProfile): string[] {
	return [domain.marker, ...(domain.markers ?? [])].filter((marker, index, all) => marker && all.indexOf(marker) === index);
}

function bootstrapDomainReady(repoRoot: string, domain: WorktreeBootstrapDomainProfile): boolean {
	const markersReady = bootstrapDomainMarkers(domain).every((marker) => existsSync(repoRelativePath(repoRoot, marker)));
	if (!markersReady) return false;
	if (!domain.readyCommand) return true;
	try {
		execFileSync("bash", ["-lc", domain.readyCommand], {
			cwd: repoRelativePath(repoRoot, domain.readyCwd ?? domain.cwd ?? "."),
			stdio: "ignore",
			timeout: 15_000,
		});
		return true;
	} catch {
		return false;
	}
}

function missingBootstrapDomains(repoRoot: string, profile: WorktreeRepoProfile, domains: BootstrapDomain[]): BootstrapDomain[] {
	const byName = new Map(bootstrapDomainProfiles(profile).map((domain) => [domain.name, domain]));
	const missing: BootstrapDomain[] = [];
	for (const domainName of domains) {
		const domain = byName.get(domainName);
		if (!domain) continue;
		if (!bootstrapDomainReady(repoRoot, domain)) missing.push(domainName);
	}
	return missing;
}

function bootstrapStateDir(repoRoot: string): string {
	return join(repoRoot, ".pi", "deps-bootstrap");
}

function buildDependencyBootstrapScript(profile: WorktreeRepoProfile, domains: BootstrapDomain[], repoRoot: string, logPath: string, statusPath: string): string {
	const domainProfiles = bootstrapDomainProfiles(profile).filter((domain) => domains.includes(domain.name));
	const steps = domainProfiles.map((domain) => {
		const label = domain.label ?? `${domain.name} dependency install`;
		const markers = bootstrapDomainMarkers(domain).map((marker) => repoRelativePath(repoRoot, marker));
		const markerChecks = markers.map((marker) => `[ -e ${shellQuote(marker)} ]`).join(" && ") || "true";
		const stepCwd = repoRelativePath(repoRoot, domain.cwd ?? ".");
		const readyCwd = repoRelativePath(repoRoot, domain.readyCwd ?? domain.cwd ?? ".");
		const readyCheck = domain.readyCommand
			? `${markerChecks} && (cd ${shellQuote(readyCwd)} && bash -lc ${shellQuote(domain.readyCommand)})`
			: markerChecks;
		return `if ${readyCheck}; then
  echo "✓ ${label} ready"
else
  run_step ${shellQuote(label)} ${shellQuote(stepCwd)} ${shellQuote(domain.command)}
fi`;
	}).join("\n");
	const domainList = domains.join(",");
	return `set -u
mkdir -p ${shellQuote(dirname(logPath))}
printf '{"status":"running","repo":"%s","domains":"%s","startedAt":"%s"}\n' ${shellQuote(profile.name)} ${shellQuote(domainList)} "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > ${shellQuote(statusPath)}
run_step() {
  label="$1"
  step_cwd="$2"
  step_cmd="$3"
  echo "[deps-bootstrap] $label" >> ${shellQuote(logPath)}
  if (cd "$step_cwd" && bash -lc "$step_cmd") >> ${shellQuote(logPath)} 2>&1; then
    echo "✓ $label"
  else
    code=$?
    printf '{"status":"failed","repo":"%s","step":"%s","exitCode":%s,"finishedAt":"%s","log":"%s"}\n' ${shellQuote(profile.name)} "$label" "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ${shellQuote(logPath)} > ${shellQuote(statusPath)}
    echo "✗ $label failed; see ${logPath}"
    exit "$code"
  fi
}
${steps}
printf '{"status":"success","repo":"%s","domains":"%s","finishedAt":"%s","log":"%s"}\n' ${shellQuote(profile.name)} ${shellQuote(domainList)} "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ${shellQuote(logPath)} > ${shellQuote(statusPath)}
echo "${profile.name} bootstrap ready: ${domainList}"`;
}

function readBootstrapStatus(statusPath: string): Record<string, unknown> | null {
	if (!existsSync(statusPath)) return null;
	try {
		return JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function bootstrapSucceeded(statusPath: string): boolean {
	return readBootstrapStatus(statusPath)?.status === "success";
}

function bootstrapOrchestratorAgentName(profile: WorktreeRepoProfile): string {
	return profile.bootstrap?.orchestrator?.agent?.trim() || "bootstrapper";
}

function shouldUseBootstrapOrchestrator(profile: WorktreeRepoProfile, mode?: "auto" | "executor" | "orchestrator"): boolean {
	if (mode === "executor") return false;
	if (mode === "orchestrator") return true;
	return Boolean(profile.bootstrap?.orchestrator?.enabled);
}

function findBootstrapOrchestratorAgent(repoRoot: string, profile: WorktreeRepoProfile) {
	const discovery = discoverAgents(repoRoot);
	const agentName = bootstrapOrchestratorAgentName(profile);
	const allowProjectAgent = profile.bootstrap?.orchestrator?.allowProjectAgent === true;
	const agent = discovery.agents.find((candidate) => candidate.name === agentName && (allowProjectAgent || candidate.source === "user"));
	return { discovery, agent, agentName, allowProjectAgent };
}

function buildBootstrapOrchestratorTask(args: {
	repoRoot: string;
	repoName: string;
	domains: BootstrapDomain[];
	missing: BootstrapDomain[];
	executorScriptPath: string;
	logPath: string;
	statusPath: string;
	reportPath: string;
	prompt: string;
}): string {
	return [
		"You are a dependency readiness orchestrator subagent.",
		"Your job is to unblock the main agent by running the supplied deterministic executor, then diagnosing readiness.",
		"Do not edit source files. Do not run unrelated installs or validation commands beyond the executor contract.",
		"",
		`Repo root: ${args.repoRoot}`,
		`Repo/profile: ${args.repoName}`,
		`Requested domains: ${args.domains.join(", ")}`,
		`Missing domains before launch: ${args.missing.join(", ")}`,
		`Original user prompt: ${args.prompt || "(manual bootstrap)"}`,
		"",
		"Executor contract:",
		`1. Run exactly: bash ${shellQuote(args.executorScriptPath)}`,
		`2. Read status JSON: ${args.statusPath}`,
		`3. If the executor failed, inspect the relevant tail of: ${args.logPath}`,
		`4. Write a concise markdown readiness report to: ${args.reportPath}`,
		"",
		"Final response format:",
		"VERDICT: READY | BLOCKED",
		"DOMAINS: <domains checked>",
		"EXECUTOR_STATUS: <status json summary>",
		"EVIDENCE: <commands/files checked>",
		"NEXT: <what the main agent can safely do next>",
	].join("\n");
}

function isSubagentSessionContext(ctx: ExtensionContext | ExtensionCommandContext): boolean {
	try {
		const sessionFile = (ctx as any).sessionManager?.getSessionFile?.();
		return typeof sessionFile === "string" && sessionFile.includes("/sessions/subagents/");
	} catch {
		return false;
	}
}

function isBootstrapOrchestratorPrompt(prompt: string): boolean {
	return prompt.includes("You are a dependency readiness orchestrator subagent")
		&& prompt.includes("Executor contract:")
		&& prompt.includes("orchestrator-report.md");
}

function setDependencyBootstrapStatus(ctx: ExtensionContext | ExtensionCommandContext, status: BootstrapStatus | "ready", text: string) {
	try {
		if ((ctx as any).hasUI === false) return;
		const theme = ctx.ui.theme;
		const color = status === "failed" ? "error" : status === "running" ? "warning" : "success";
		const icon = status === "failed" ? "✗" : status === "running" ? "●" : "✓";
		ctx.ui.setStatus(DEPENDENCY_BOOTSTRAP_STATUS_ID, theme.fg(color, icon) + theme.fg("dim", ` deps ${text}`));
	} catch {
		// Background bootstrap can complete after a non-interactive/old ctx is gone.
	}
}

function notifyDependencyBootstrap(ctx: ExtensionContext | ExtensionCommandContext, message: string, level: "info" | "warning" | "error") {
	try {
		if ((ctx as any).hasUI !== false) ctx.ui.notify(message, level);
	} catch {
		// Ignore stale UI contexts in async completion callbacks.
	}
}

interface DependencyBootstrapResult {
	repoRoot?: string;
	repoName?: ProfiledRepoName;
	domains?: BootstrapDomain[];
	missing?: BootstrapDomain[];
	logPath?: string;
	statusPath?: string;
	reportPath?: string;
	executorScriptPath?: string;
	sessionFile?: string;
	kind?: "executor" | "subagent-orchestrator";
	agentName?: string;
	state: "not-company-repo" | "not-implementation" | "ready" | "running" | "started" | "failed-to-start";
	systemNote?: string;
}

async function ensureDependencyBootstrapWorker(
	pi: ExtensionAPI,
	ctx: ExtensionContext | ExtensionCommandContext,
	prompt: string,
	options: { force?: boolean; domains?: BootstrapDomain[]; reason?: string; mode?: "auto" | "executor" | "orchestrator"; repoRoot?: string } = {},
): Promise<DependencyBootstrapResult> {
	if (!options.force && (isSubagentSessionContext(ctx) || isBootstrapOrchestratorPrompt(prompt) || isBootstrapDiagnosticPrompt(prompt))) {
		return { state: "not-implementation" };
	}

	const repoRoot = options.repoRoot ?? await findRepoRoot(pi, ctx.cwd);
	if (!repoRoot) return { state: "not-company-repo" };
	if (!options.force && existsSync(join(repoRoot, ".pi", "pr-review.json"))) return { repoRoot, state: "not-implementation" };

	const repoProfile = await detectProfiledRepo(pi, repoRoot);
	if (!repoProfile?.bootstrap?.enabled) return { repoRoot, state: "not-company-repo" };
	const repoName = repoProfile.displayName ?? repoProfile.name;
	if (!options.force && !isImplementationStartPrompt(prompt, repoProfile)) return { repoRoot, repoName, state: "not-implementation" };

	const meta = readMeta(repoRoot);
	const changedPaths = options.domains ? [] : await collectBootstrapChangedPaths(pi, repoRoot, repoProfile, meta);
	const domains = [...new Set(options.domains ?? getBootstrapDomains(repoProfile, prompt, meta, changedPaths))];
	const missing = missingBootstrapDomains(repoRoot, repoProfile, domains);
	const stateDir = bootstrapStateDir(repoRoot);
	const logPath = join(stateDir, "bootstrap.log");
	const statusPath = join(stateDir, "status.json");

	if (missing.length === 0) {
		setDependencyBootstrapStatus(ctx, "ready", "ready");
		return { repoRoot, repoName, domains, missing, logPath, statusPath, state: "ready" };
	}

	const existing = dependencyBootstrapJobs.get(repoRoot);
	if (existing?.status === "running") {
		setDependencyBootstrapStatus(ctx, "running", `${existing.domains.join("+")}…`);
		return {
			repoRoot,
			repoName,
			domains: existing.domains,
			missing,
			logPath: existing.logPath,
			statusPath,
			state: "running",
			systemNote: `A worktree bootstrap worker is already running for ${repoName} (${existing.domains.join(", ")}). Do code reading/editing while it runs; before validation, check /wt bootstrap status or wait for readiness. Log: ${existing.logPath}`,
		};
	}

	mkdirSync(stateDir, { recursive: true });
	const runDomains = domains.filter((domain) => missing.includes(domain));
	const script = buildDependencyBootstrapScript(repoProfile, runDomains, repoRoot, logPath, statusPath);
	const executorScriptPath = join(stateDir, "executor.sh");
	const reportPath = join(stateDir, "orchestrator-report.md");
	writeFileSync(executorScriptPath, script, { mode: 0o700 });

	if (shouldUseBootstrapOrchestrator(repoProfile, options.mode)) {
		const { discovery, agent, agentName, allowProjectAgent } = findBootstrapOrchestratorAgent(repoRoot, repoProfile);
		if (agent) {
			setDependencyBootstrapStatus(ctx, "running", `ai:${runDomains.join("+")}…`);
			const task = buildBootstrapOrchestratorTask({
				repoRoot,
				repoName,
				domains: runDomains,
				missing,
				executorScriptPath,
				logPath,
				statusPath,
				reportPath,
				prompt,
			});
			const makeDetails = (results: SingleResult[]): SubagentDetails => ({
				mode: "single",
				inheritMainContext: false,
				projectAgentsDir: discovery.projectAgentsDir,
				results,
			});
			const sessionFile = makeSubagentSessionFile(Date.now() % 1_000_000_000);
			const promise = runSingleAgent(repoRoot, [agent], agent.name, task, undefined, undefined, undefined, makeDetails, { sessionFile }).then((result) => {
				const output = getFinalOutput(result.messages).trim();
				if (output) writeFileSync(reportPath, `${output}\n`);
				const ok = bootstrapSucceeded(statusPath);
				const job = dependencyBootstrapJobs.get(repoRoot);
				if (job) job.status = ok ? "success" : "failed";
				setDependencyBootstrapStatus(ctx, ok ? "success" : "failed", ok ? "ready" : "blocked");
				const summary = output || result.stderr.trim() || "(no subagent output)";
				const visibleStatus = ok ? "ready" : "blocked";
				if (shouldSendDependencyBootstrapVisibleNotification(repoRoot, runDomains, visibleStatus)) {
					pi.sendMessage(
						{
							customType: "worktree-dependency-bootstrap",
							content: formatDependencyBootstrapVisibleNotification(repoName, runDomains, visibleStatus),
							display: true,
							details: { repoRoot, repoName, domains: runDomains, status: ok ? "success" : "failed", logPath, reportPath, executorScriptPath, agentName: agent.name, sessionFile, exitCode: result.exitCode, summary: summary.slice(0, 4000) },
						},
						{ deliverAs: "followUp", triggerTurn: false },
					);
				}
				notifyDependencyBootstrap(ctx, `AI worktree bootstrap ${ok ? "complete" : "blocked"} (${repoName}: ${runDomains.join(", ")})`, ok ? "info" : "warning");
			}).catch((error) => {
				const job = dependencyBootstrapJobs.get(repoRoot);
				if (job) job.status = "failed";
				setDependencyBootstrapStatus(ctx, "failed", "failed");
				const message = error instanceof Error ? error.message : String(error);
				notifyDependencyBootstrap(ctx, `AI worktree bootstrap orchestrator failed: ${message}`, "warning");
			});

			dependencyBootstrapJobs.set(repoRoot, {
				cwd: repoRoot,
				repoName,
				domains: runDomains,
				startedAt: Date.now(),
				status: "running",
				logPath,
				promise,
				kind: "subagent-orchestrator",
				agentName: agent.name,
				reportPath,
				executorScriptPath,
				sessionFile,
			});

			return {
				repoRoot,
				repoName,
				domains: runDomains,
				missing,
				logPath,
				statusPath,
				reportPath,
				executorScriptPath,
				sessionFile,
				kind: "subagent-orchestrator",
				agentName: agent.name,
				state: "started",
				systemNote: `An AI worktree bootstrap orchestrator subagent (${agent.name}) started for ${repoName} (${runDomains.join(", ")}). It will run the deterministic executor, inspect logs/status, and report readiness. Continue implementation, but before lint/test/type-check/migration/local-dev, confirm it reported READY or run /wt bootstrap status. Log: ${logPath}. Report: ${reportPath}`,
			};
		}
		if (options.mode === "orchestrator") {
			return {
				repoRoot,
				repoName,
				domains: runDomains,
				missing,
				logPath,
				statusPath,
				reportPath,
				executorScriptPath,
				kind: "subagent-orchestrator",
				agentName,
				state: "failed-to-start",
				systemNote: `AI worktree bootstrap orchestrator was requested, but agent "${agentName}" was not found${allowProjectAgent ? "" : " in user agents"}. Run /subagents to inspect available agents or use /wt bootstrap --executor.`,
			};
		}
	}

	setDependencyBootstrapStatus(ctx, "running", `${runDomains.join("+")}…`);
	const promise = pi.exec("bash", ["-lc", script], { cwd: repoRoot }).then((result) => {
		const job = dependencyBootstrapJobs.get(repoRoot);
		if (job) job.status = result.code === 0 ? "success" : "failed";
		if (result.code === 0) {
			setDependencyBootstrapStatus(ctx, "success", "ready");
			notifyDependencyBootstrap(ctx, `✓ Worktree bootstrap complete (${repoName}: ${runDomains.join(", ")})`, "info");
		} else {
			setDependencyBootstrapStatus(ctx, "failed", "failed");
			notifyDependencyBootstrap(ctx, `Worktree bootstrap failed (code ${result.code}). Log: ${logPath}`, "warning");
		}
	}).catch((error) => {
		const job = dependencyBootstrapJobs.get(repoRoot);
		if (job) job.status = "failed";
		setDependencyBootstrapStatus(ctx, "failed", "failed");
		const message = error instanceof Error ? error.message : String(error);
		notifyDependencyBootstrap(ctx, `Worktree bootstrap failed to start: ${message}`, "warning");
	});

	dependencyBootstrapJobs.set(repoRoot, {
		cwd: repoRoot,
		repoName,
		domains: runDomains,
		startedAt: Date.now(),
		status: "running",
		logPath,
		promise,
		kind: "executor",
		executorScriptPath,
	});

	return {
		repoRoot,
		repoName,
		domains: runDomains,
		missing,
		logPath,
		statusPath,
		executorScriptPath,
		kind: "executor",
		state: "started",
		systemNote: `A background worktree bootstrap executor started for ${repoName} (${runDomains.join(", ")}). It only runs missing readiness domains. Continue implementation, but before lint/test/type-check/migration/local-dev, ensure it finished or run /wt bootstrap status. Log: ${logPath}`,
	};
}

async function formatBootstrapStatus(pi: ExtensionAPI, repoRoot: string): Promise<string> {
	const job = dependencyBootstrapJobs.get(repoRoot);
	const statusPath = join(bootstrapStateDir(repoRoot), "status.json");
	const repoProfile = await detectProfiledRepo(pi, repoRoot);
	const lines = ["Worktree bootstrap status:"];
	if (job) {
		const agentLabel = job.agentName ? ` via ${job.agentName}` : "";
		lines.push(`  memory: ${job.status} — ${job.kind}${agentLabel} — ${job.repoName} ${job.domains.join(", ")} (${Math.round((Date.now() - job.startedAt) / 1000)}s ago)`);
		lines.push(`  log: ${job.logPath}`);
		if (job.reportPath) lines.push(`  report: ${job.reportPath}`);
		if (job.executorScriptPath) lines.push(`  executor: ${job.executorScriptPath}`);
		if (job.sessionFile) lines.push(`  subagent session: ${job.sessionFile}`);
	}
	if (repoProfile?.bootstrap?.enabled) {
		lines.push(`  profile: ${repoProfile.displayName ?? repoProfile.name}`);
		for (const domain of bootstrapDomainProfiles(repoProfile)) {
			const markers = bootstrapDomainMarkers(domain);
			const missingMarkers = markers.filter((marker) => !existsSync(repoRelativePath(repoRoot, marker)));
			const ready = bootstrapDomainReady(repoRoot, domain);
			const label = domain.label ?? domain.name;
			const markerSummary = ready
				? markers.join(", ")
				: missingMarkers.length > 0
					? `missing: ${missingMarkers.join(", ")}`
					: "readyCommand failed";
			lines.push(`  ${ready ? "✓" : "✗"} ${domain.name} — ${label} — ${ready ? "ready" : "missing"} (${markerSummary})`);
		}
	}
	if (existsSync(statusPath)) {
		lines.push(`  status file: ${statusPath}`);
		try {
			lines.push(`  ${readFileSync(statusPath, "utf8").trim()}`);
		} catch {}
	} else if (!job) {
		lines.push("  no bootstrap job/status found for this worktree");
	}
	return lines.join("\n");
}

function parseRequestedBootstrapDomains(tokens: string[], profile: WorktreeRepoProfile | null): BootstrapDomain[] {
	const requested = new Set<BootstrapDomain>();
	const profileDomains = profile ? bootstrapDomainProfiles(profile).map((domain) => domain.name) : [];
	const knownDomains = profileDomains.length > 0 ? profileDomains : ["root", "backend", "frontend"];

	const addDomain = (value: string | undefined) => {
		for (const domain of (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)) requested.add(domain);
	};

	if (tokens.includes("--root")) requested.add("root");
	if (tokens.includes("--backend") || tokens.includes("--be")) requested.add("backend");
	if (tokens.includes("--frontend") || tokens.includes("--fe")) requested.add("frontend");
	for (const domain of knownDomains) {
		if (tokens.includes(`--${domain}`)) requested.add(domain);
	}
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--domain" || token === "-d") addDomain(tokens[i + 1]);
		else if (token.startsWith("--domain=")) addDomain(token.slice("--domain=".length));
	}
	if (tokens.includes("--env") || tokens.includes("--runtime-env")) {
		for (const domain of knownDomains.filter((name) => name.includes("env"))) requested.add(domain);
	}
	if (tokens.includes("--all")) return knownDomains;
	return [...requested];
}

async function handleBootstrap(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const tokens = tokenize(args);
	const sub = tokens.find((token) => !token.startsWith("--")) ?? "run";
	const repoRoot = await findRepoRoot(pi, ctx.cwd);
	if (!repoRoot) { ctx.ui.notify("Not a git repository", "error"); return; }
	const repoProfile = await detectProfiledRepo(pi, repoRoot);

	if (sub === "status") {
		ctx.ui.notify(await formatBootstrapStatus(pi, repoRoot), "info");
		return;
	}

	const requestedDomains = parseRequestedBootstrapDomains(tokens, repoProfile);

	const mode = tokens.includes("--executor")
		? "executor"
		: tokens.includes("--ai") || tokens.includes("--orchestrator")
			? "orchestrator"
			: "auto";
	const result = await ensureDependencyBootstrapWorker(pi, ctx, args, {
		force: true,
		domains: requestedDomains.length > 0 ? requestedDomains : undefined,
		reason: "manual",
		mode,
	});
	if (result.state === "not-company-repo") { ctx.ui.notify(`Worktree bootstrap is currently scoped to configured worktree profiles (${profiledRepoLabel()}).`, "info"); return; }
	if (result.state === "ready") { ctx.ui.notify(`Worktree readiness already ready (${result.repoName}: ${result.domains?.join(", ")}).`, "info"); return; }
	if (result.state === "running") { ctx.ui.notify(`Worktree bootstrap already running. Log: ${result.logPath}`, "info"); return; }
	if (result.state === "started") {
		const via = result.kind === "subagent-orchestrator" ? ` via ${result.agentName}` : "";
		ctx.ui.notify(`Worktree bootstrap started${via} (${result.repoName}: ${result.domains?.join(", ")}). Log: ${result.logPath}`, "info");
		return;
	}
	if (result.state === "failed-to-start" && result.systemNote) { ctx.ui.notify(result.systemNote, "warning"); return; }
	ctx.ui.notify("Worktree bootstrap was not started.", "warning");
}

// ─── Commands ──────────────────────────────────────────────────────────────

async function resolveRepoRoot(pi: ExtensionAPI, ctx: ExtensionCommandContext, repoFlag?: string): Promise<string | null> {
	if (repoFlag) {
		const reg = loadRegistry();
		const path = reg[repoFlag];
		if (!path) {
			ctx.ui.notify(`Repo "${repoFlag}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}. Use /wt repo add ${repoFlag} <path> first.`, "error");
			return null;
		}
		if (!existsSync(path)) {
			ctx.ui.notify(`Registered repo path missing: ${path}`, "error");
			return null;
		}
		return canonicalRepoRoot(pi, path);
	}
	const repoRoot = await findCanonicalRepoRoot(pi, ctx.cwd);
	if (repoRoot) return repoRoot;

	const reg = loadRegistry();
	const names = Object.keys(reg).filter(n => existsSync(reg[n]));
	if (names.length === 0) {
		ctx.ui.notify("Not a git repository and no repos registered. Use /wt repo add <name> <path>", "error");
		return null;
	}
	if (names.length === 1) return canonicalRepoRoot(pi, reg[names[0]]);
	const choice = await ctx.ui.select("어느 repo에 만들까요?", names);
	if (!choice) return null;
	return canonicalRepoRoot(pi, reg[choice]);
}

async function handleNew(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const parsed = parseNewArgs(args);
	const repoRoot = await resolveRepoRoot(pi, ctx, parsed.repo);
	if (!repoRoot) return;

	notifyWorktreeCreationPanelNotice(repoRoot, ctx);
	const config = loadConfig(repoRoot);
	const branchPlan = planWorktreeBranch(config, parsed, "/wt new");
	if (!branchPlan.ok) { ctx.ui.notify(branchPlan.reason, "error"); return; }
	notifyBranchPlan(ctx, branchPlan);
	const { baseBranch, prefix } = branchPlan;
	const contextContent = readContextFileOption(ctx, parsed.contextFile);
	if (parsed.contextFile && contextContent === null) return;
	const useFullContext = parsed.fullContext || (parsed.carryContext && !parsed.minimalContext);
	const useMinimalContext = parsed.minimalContext;

	const { name: registeredName, isNew: justRegistered } = autoRegister(repoRoot);
	if (justRegistered) ctx.ui.notify(`Registered repo "${registeredName}" → ${repoRoot}`, "info");
	let created: CreatedWorktree;
	try {
		created = await createNamedWorktree(pi, {
			repoRoot, rootDir: config.rootDir, baseBranch, prefix, ticket: parsed.ticket,
			name: parsed.name, branch: parsed.branch, namingScheme: config.namingScheme,
			onProgress: (message) => ctx.ui.notify(message, "info"),
		});
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		return;
	}
	const { name, worktreePath, branchName } = created;

	writeMeta(worktreePath, { name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note });
	const framePromotion = promotePlanningFrameToWorktree(worktreePath, readMeta(worktreePath) ?? {
		name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note,
	});
	notifyFramePromotion(ctx, name, framePromotion);
	if (config.setupScript) {
		ctx.ui.notify(`Running setup: ${config.setupScript}…`, "info");
		const setupR = await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath });
		if (setupR.code !== 0) ctx.ui.notify(`Setup script failed (code ${setupR.code}). setup을 보류하고 panel activation은 계속합니다.`, "warning");
	}

	const minimalContext = useMinimalContext ? buildMinimalContextPack(ctx, "/wt new --minimal-context") : null;
	const session = createWorktreeSession(ctx, worktreePath, {
		fullContext: useFullContext,
		contextContent: joinContextParts(contextContent, minimalContext),
		fallbackContextOnFullFailure: useFullContext ? buildMinimalContextPack(ctx, "/wt new --carry-context fallback") : null,
		sessionName: `${name} (${branchName})`,
	});
	const contextMode = selectContextMode(session, useFullContext, useMinimalContext);
	recordWorktreeContextMeta(worktreePath, contextMode, session);
	warnIfFullContextFallback(ctx, useFullContext, session);
	const contextLabel = `${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}`;
	const continuation = currentPanelNewContinuation(ctx, { name, branch: branchName, ticket: parsed.ticket, note: parsed.note });

	try {
		await switchSessionToWorktree(ctx, session.sessionFile, name, worktreePath, contextLabel, {
			afterSwitchFollowUp: continuation,
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		notifySwitchFallback(ctx, reason, worktreePath);
	}
}

async function listOneRepo(pi: ExtensionAPI, repoRoot: string, _ctx: ExtensionCommandContext): Promise<{ repo: string; lines: string[] }> {
	const config = loadConfig(repoRoot);
	const reg = loadRegistry();
	const repoName = findRegisteredName(reg, repoRoot) ?? basename(repoRoot);
	const worktrees = listExistingWorktrees(config.rootDir);

	const lines: string[] = [];
	if (worktrees.length === 0) {
		lines.push(`  (no worktrees in ${config.rootDir})`);
		return { repo: repoName, lines };
	}

	for (const w of worktrees) {
		const status = await getWorktreeStatus(pi, w.path);
		const statusStr = status === null ? "?" : status.changes > 0 ? `${status.changes} changes` : status.ahead > 0 ? `${status.ahead} ahead` : status.behind > 0 ? `${status.behind} behind` : "clean";
		const ticket = w.meta?.ticket ? ` [${w.meta.ticket}]` : "";
		const note = w.meta?.note ? ` — ${w.meta.note.slice(0, 40)}` : "";
		lines.push(`  ${w.name.padEnd(15)} ${w.branch.padEnd(35)} ${statusStr}${ticket}${note}`);
	}
	return { repo: repoName, lines };
}

async function handleList(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const all = args.includes("--all") || args.includes("-a");

	if (all) {
		const reg = loadRegistry();
		const names = Object.keys(reg);
		if (names.length === 0) {
			ctx.ui.notify("No repos registered. Use /wt new in a repo to auto-register, or /wt repo add <name> <path>.", "info");
			return;
		}
		const sections: string[] = [];
		let total = 0;
		for (const name of names) {
			const path = reg[name];
			if (!existsSync(path)) {
				sections.push(`[${name}] (path missing: ${path})`);
				continue;
			}
			const result = await listOneRepo(pi, path, ctx);
			sections.push(`[${result.repo}]`);
			sections.push(...result.lines);
			total += result.lines.length;
		}
		ctx.ui.notify([`All worktrees across ${names.length} repos:`, ...sections].join("\n"), "info");
		return;
	}

	const repoRoot = await findRepoRoot(pi, ctx.cwd);
	if (!repoRoot) { ctx.ui.notify("Not a git repository (use --all to see all registered repos)", "error"); return; }
	const result = await listOneRepo(pi, repoRoot, ctx);
	ctx.ui.notify([`Worktrees in ${result.repo}:`, ...result.lines].join("\n"), "info");
}

async function handleRemove(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const repoRoot = await findRepoRoot(pi, ctx.cwd);
	if (!repoRoot) { ctx.ui.notify("Not a git repository", "error"); return; }

	const config = loadConfig(repoRoot);
	const name = args.trim().split(/\s+/)[0];
	if (!name) { ctx.ui.notify("Usage: /wt rm <name> [--force]", "error"); return; }
	const force = args.includes("--force");

	const path = join(config.rootDir, name);
	if (!existsSync(path)) { ctx.ui.notify(`Worktree "${name}" not found`, "error"); return; }

	// Safety check: uncommitted changes
	if (!force) {
		const status = await getWorktreeStatus(pi, path);
		if (status && status.changes > 0) {
			const ok = await ctx.ui.confirm("Uncommitted changes", `${name} has ${status.changes} uncommitted changes. Remove anyway?`);
			if (!ok) { ctx.ui.notify("Cancelled.", "info"); return; }
		}
		if (status && status.ahead > 0) {
			const ok = await ctx.ui.confirm("Unpushed commits", `${name} has ${status.ahead} unpushed commits. Remove anyway?`);
			if (!ok) { ctx.ui.notify("Cancelled.", "info"); return; }
		}
	}

	const removeR = await pi.exec("git", ["worktree", "remove", "--force", path], { cwd: repoRoot });
	if (removeR.code !== 0) {
		ctx.ui.notify(`git worktree remove failed: ${removeR.stderr?.trim().slice(0, 200)}`, "warning");
		// Fallback: rm directory
		try { rmSync(path, { recursive: true, force: true }); } catch {}
	}

	ctx.ui.notify(`✓ ${name} removed`, "info");
}

function parsePruneArgs(args: string): { repo?: string; all: boolean; dryRun: boolean; yes: boolean } {
	const tokens = tokenize(args);
	const repoIndex = tokens.indexOf("--repo");
	return {
		repo: repoIndex >= 0 ? tokens[repoIndex + 1] : undefined,
		all: tokens.includes("--all") || tokens.includes("-a"),
		dryRun: tokens.includes("--dry-run"),
		yes: tokens.includes("--yes") || tokens.includes("-y"),
	};
}

async function handlePrune(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const parsed = parsePruneArgs(args);
	let repoRoots: string[];
	if (parsed.all) {
		const reg = loadRegistry();
		repoRoots = Object.values(reg).filter((path) => existsSync(path));
	} else {
		const repoRoot = await resolveRepoRoot(pi, ctx, parsed.repo);
		if (!repoRoot) return;
		repoRoots = [repoRoot];
	}

	const openPaths = [ctx.cwd, ...readRegistrations(join(getAgentDir(), "workspaces")).map((record) => record.cwd)];
	const plans: Array<{ repoRoot: string; repoName: string; decisions: PruneDecision[] }> = [];
	for (const repoRoot of repoRoots) {
		const config = loadConfig(repoRoot);
		const repoName = findRegisteredName(loadRegistry(), repoRoot) ?? basename(repoRoot);
		ctx.ui.notify(`[${repoName}] 원격 브랜치 정보를 갱신하고 worktree를 점검합니다…`, "info");
		const fetched = await pi.exec("git", ["fetch", "--prune", "origin"], { cwd: repoRoot, timeout: 120_000 });
		if (fetched.code !== 0) ctx.ui.notify(`[${repoName}] git fetch 실패 — 마지막으로 받은 원격 정보로 판단합니다.`, "warning");
		const repoBaseRefs = [`origin/${config.baseBranch}`];
		if (branchModelOf(config) === "release") repoBaseRefs.push(`origin/${config.productionBranch}`);
		const candidates = await listPruneCandidates(pi, repoRoot, config.rootDir, (name) => {
			const metaBase = readMeta(join(config.rootDir, name))?.baseBranch;
			return metaBase ? [...repoBaseRefs, metaBase.includes("/") ? metaBase : `origin/${metaBase}`] : repoBaseRefs;
		});
		const decisions: PruneDecision[] = [];
		for (const candidate of candidates) decisions.push(await decidePrune(pi, repoRoot, candidate, { openPaths, checkMergedPullRequest: true }));
		plans.push({ repoRoot, repoName, decisions });
	}

	const removable = plans.flatMap((plan) => plan.decisions.filter((decision) => decision.remove));
	const lines: string[] = [];
	for (const plan of plans) {
		if (plan.decisions.length === 0) continue;
		lines.push(`[${plan.repoName}]`);
		for (const decision of plan.decisions.filter((item) => item.remove)) lines.push(`  정리  ${decision.name.padEnd(22)} ${decision.reason}`);
		for (const decision of plan.decisions.filter((item) => !item.remove)) lines.push(`  유지  ${decision.name.padEnd(22)} ${decision.reason}`);
	}
	if (removable.length === 0) {
		ctx.ui.notify(["정리할 worktree가 없습니다.", ...lines].join("\n"), "info");
		return;
	}
	const keptCount = plans.reduce((count, plan) => count + plan.decisions.filter((decision) => !decision.remove).length, 0);
	const summary = `정리 대상 ${removable.length}개, 유지 ${keptCount}개. 커밋이 기준 브랜치에 있고 미커밋 변경이 없는 것만 지우며, 로컬 브랜치도 함께 지웁니다.`;
	// 목록이 길 수 있어 전체는 알림으로 보여 주고, 확인 창에는 개수만 넣는다.
	ctx.ui.notify([summary, ...lines].join("\n"), "info");
	if (parsed.dryRun) {
		ctx.ui.notify("--dry-run이라 지우지 않았습니다.", "info");
		return;
	}
	if (!parsed.yes) {
		if (!ctx.hasUI) { ctx.ui.notify("확인 창을 띄울 수 없어 지우지 않았습니다. --yes로 다시 실행하세요.", "warning"); return; }
		const ok = await ctx.ui.confirm("/wt prune", `${summary}\n\n정리할까요? (대상과 유지 이유는 위 알림에 있습니다)`);
		if (!ok) { ctx.ui.notify("취소했습니다.", "info"); return; }
	}

	const report: string[] = [];
	for (const plan of plans) {
		if (!plan.decisions.some((decision) => decision.remove)) continue;
		const archiveRoot = join(getAgentDir(), "worktree-archive", plan.repoName);
		const result = await removePrunedWorktrees(pi, plan.repoRoot, plan.decisions, {
			trashDir: join(tmpdir(), "pilee-wt-prune"),
			archiveRoot,
			preservePaths: getProfiledRepoSync(plan.repoRoot)?.prune?.preservePaths,
		});
		const preservedFiles = result.archived.reduce((count, item) => count + item.files, 0);
		report.push(`[${plan.repoName}] ${result.removed.length}개 정리${result.failed.length ? `, ${result.failed.length}개 실패` : ""} · 작업 기록·캡처 ${preservedFiles}개 파일을 ${archiveRoot.replace(homedir(), "~")}에 보관`);
		for (const failure of result.failed) report.push(`  실패 ${failure.decision.name}: ${failure.error}`);
		for (const warning of result.branchWarnings) report.push(`  브랜치 삭제 실패 ${warning}`);
	}
	ctx.ui.notify(["✓ /wt prune 완료 (폴더 삭제는 뒤에서 계속됩니다)", ...report].join("\n"), "info");
}

function normalizeSessionText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function extractTextFromMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const record = part as Record<string, unknown>;
			return typeof record.text === "string" ? record.text : "";
		})
		.filter(Boolean)
		.join(" ");
}

function cleanupSessionPromptText(text: string): string {
	let t = normalizeSessionText(text);
	if (/^\[(GENERAL INSTRUCTION|HISTORY)\b[^\]]*\]/i.test(t)) {
		const request = t.match(/\[REQUEST\b[^\]]*\]\s*([\s\S]*)/i)?.[1];
		return request ? normalizeSessionText(request) : "";
	}
	if (/^\[REQUEST\b[^\]]*\]/i.test(t)) {
		t = t.replace(/^\[REQUEST\b[^\]]*\]\s*/i, "");
	}
	if (/^read\s+\/tmp\//i.test(t)) {
		t = t.replace(/^read\s+\/tmp\/\S+\.?\s*/i, "");
	}
	return normalizeSessionText(t);
}

function isMeaninglessSessionPrompt(text: string): boolean {
	const t = text.trim();
	if (!t) return true;
	if (t.startsWith("<system") || t.startsWith("<!--")) return true;
	if (t.startsWith("<skill ") || t.startsWith("Base directory for this skill")) return true;
	if (t.startsWith("[subagent:") || t.startsWith("[fork-panel handoff:")) return true;
	if (t.startsWith("/var/folders/") || t.startsWith("/tmp/")) return true;
	return false;
}

function isGenericSessionPrompt(text: string): boolean {
	const t = text.trim().toLowerCase();
	return ["응", "ㅇㅇ", "넵", "네", "어", "어 해봐", "해줘", "좋아", "1", "2", "3"].includes(t)
		|| /^응\s/.test(t)
		|| /^넵\s/.test(t)
		|| /^ㅇㅇ\s/.test(t);
}

function shortenSessionPrompt(text: string, width = 58): string {
	let t = normalizeSessionText(text);
	const jira = t.match(/browse\/([A-Z][A-Z0-9]+-\d+)/i)?.[1];
	if (t.startsWith("/frame") && jira) return `/frame ${jira}`;
	if (t.startsWith("## Unresolved PR review comments")) return "PR 리뷰 코멘트 대응";
	if (t.includes("migrate: run")) return "마이그레이션 실행";
	if (t.includes("커밋") && t.includes("push")) return "커밋/푸시 정리";
	return truncateToWidth(t, width);
}

function shortenSessionName(text: string): string {
	return truncateToWidth(normalizeSessionText(text), 42);
}

function buildSessionChoiceLabel(opts: {
	filename: string;
	sessionIso?: string;
	sessionName?: string;
	summary: string;
	turns: number;
	shortId: string;
}): string {
	const timestamp = formatSessionTimestamp(opts.filename, opts.sessionIso);
	const title = opts.sessionName ? shortenSessionName(opts.sessionName) : opts.summary;
	const normalizedTitleSource = normalizeSessionText(opts.sessionName ?? title);
	const normalizedSummary = normalizeSessionText(opts.summary);
	const detail = opts.sessionName && normalizedSummary && normalizedSummary !== normalizedTitleSource
		? ` · ${shortenSessionPrompt(opts.summary, 42)}`
		: "";
	return `${timestamp} · ${title}${detail} · ${opts.turns}턴 · ${opts.shortId}`;
}

function formatSessionTimestamp(filename: string, fallbackIso?: string): string {
	const raw = filename.split("_")[0];
	const n = Number(raw);
	const d = Number.isFinite(n) ? new Date(n) : (fallbackIso ? new Date(fallbackIso) : null);
	if (!d || Number.isNaN(d.getTime())) return "날짜 없음";
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	const hh = String(d.getHours()).padStart(2, "0");
	const mi = String(d.getMinutes()).padStart(2, "0");
	return `${mm}-${dd} ${hh}:${mi}`;
}

interface SessionChoiceInfo {
	file: string;
	label: string;
	prompts: string[];
	transcriptKey?: string;
	transcriptMessageKeys: string[];
	sessionName?: string;
}

interface SessionChoiceOption {
	choice: SessionChoiceInfo;
	displayLabel: string;
}

function parseSessionChoiceInfo(sessionPath: string): SessionChoiceInfo {
	const filename = basename(sessionPath).replace(/\.jsonl$/, "");
	const shortId = filename.split("_").slice(1).join("_") || filename.slice(-8);
	let sessionIso: string | undefined;
	let sessionName: string | undefined;
	const prompts: string[] = [];
	const transcriptHash = createHash("sha1");
	const transcriptMessageKeys: string[] = [];

	try {
		const raw = readFileSync(sessionPath, "utf8");
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try { entry = JSON.parse(line); } catch { continue; }
			if (entry?.type === "session" && typeof entry.timestamp === "string") sessionIso = entry.timestamp;
			if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
				sessionName = normalizeSessionText(entry.name);
			}
			const message = entry?.message;
			if (!message || typeof message.role !== "string") continue;
			const messageKey = createHash("sha1")
				.update(JSON.stringify({ role: message.role, content: message.content ?? null }))
				.digest("hex");
			transcriptHash.update(messageKey).update("\n");
			transcriptMessageKeys.push(messageKey);
			if (message.role !== "user") continue;
			const text = cleanupSessionPromptText(extractTextFromMessageContent(message.content));
			if (isMeaninglessSessionPrompt(text)) continue;
			prompts.push(text);
		}
	} catch {
		// Fall back to filename-only label below.
	}

	const meaningful = [...prompts].reverse().find((p) => !isGenericSessionPrompt(p)) ?? prompts[prompts.length - 1];
	const summary = meaningful ? shortenSessionPrompt(meaningful) : filename;
	return {
		file: basename(sessionPath),
		label: buildSessionChoiceLabel({ filename, sessionIso, sessionName, summary, turns: prompts.length, shortId }),
		prompts,
		transcriptKey: transcriptMessageKeys.length > 0 ? transcriptHash.digest("hex") : undefined,
		transcriptMessageKeys,
		sessionName,
	};
}

function isArrayPrefix(shorter: string[], longer: string[]): boolean {
	if (shorter.length === 0 || shorter.length > longer.length) return false;
	for (let i = 0; i < shorter.length; i += 1) {
		if (shorter[i] !== longer[i]) return false;
	}
	return true;
}

function dedupeSessionChoices(choices: SessionChoiceInfo[]): SessionChoiceInfo[] {
	const firstIndexByExactTranscript = new Map<string, number>();
	choices.forEach((choice, index) => {
		if (!choice.transcriptKey) return;
		if (!firstIndexByExactTranscript.has(choice.transcriptKey)) firstIndexByExactTranscript.set(choice.transcriptKey, index);
	});

	return choices.filter((choice, index) => {
		if (choice.transcriptKey && firstIndexByExactTranscript.get(choice.transcriptKey) !== index) return false;
		if (choice.prompts.length === 0) return true;

		// Older checkpoint of a longer conversation: hide only when both prompts and transcript are prefixes.
		return !choices.some((other, otherIndex) => {
			if (index === otherIndex) return false;
			if (otherIndex > index) return false;
			if (other.prompts.length <= choice.prompts.length) return false;
			return isArrayPrefix(choice.prompts, other.prompts)
				&& isArrayPrefix(choice.transcriptMessageKeys, other.transcriptMessageKeys);
		});
	});
}

function buildUniqueSessionChoiceOptions(choices: SessionChoiceInfo[]): SessionChoiceOption[] {
	const usedLabels = new Set<string>();
	return choices.map((choice) => {
		let displayLabel = choice.label;
		let suffix = 2;
		while (usedLabels.has(displayLabel)) {
			displayLabel = `${choice.label} · #${suffix}`;
			suffix += 1;
		}
		usedLabels.add(displayLabel);
		return { choice, displayLabel };
	});
}

async function resolveSessionFileForWorktree(
	pi: ExtensionAPI,
	wtName: string,
	wtPath: string,
	ctx: ExtensionContext,
	options: { hydrateConductor?: boolean; notifyConductorHydration?: boolean } = {},
): Promise<{ sessionFile?: string; reason?: string; framePromotion: FramePromotionResult }> {
	const meta = readMeta(wtPath);
	const framePromotion = meta ? promotePlanningFrameToWorktree(wtPath, meta) : { status: "missing-source" as const };
	notifyFramePromotion(ctx, wtName, framePromotion);

	let conductorHydration: ConductorHydrationResult | null = null;
	if (options.hydrateConductor !== false) {
		conductorHydration = await hydrateConductorSessionsForWorktree(pi, ctx, wtName, wtPath, { notifyAlways: options.notifyConductorHydration });
		if (conductorHydration.created.length > 0 || conductorHydration.existing.length > 0) {
			markConductorContextLoaded(wtPath);
		}
	}

	const sessionDir = sessionDirForWorktree(wtPath);
	let sessionFile: string | null = null;

	if (existsSync(sessionDir)) {
		const files = readdirSync(sessionDir).filter(f => f.endsWith(".jsonl")).sort().reverse();
		if (files.length === 1) {
			sessionFile = join(sessionDir, files[0]);
		} else if (files.length > 1) {
			const choices = dedupeSessionChoices(
				files.map((file) => parseSessionChoiceInfo(join(sessionDir, file))),
			);
			const sessionOptions = buildUniqueSessionChoiceOptions(choices);
			const choice = await ctx.ui.select(`${wtName} 세션 선택:`, sessionOptions.map((option) => option.displayLabel));
			if (!choice) return { reason: "세션 선택이 취소되었습니다", framePromotion };
			const selected = sessionOptions.find((option) => option.displayLabel === choice)?.choice;
			if (!selected) return { reason: "선택한 세션을 찾을 수 없습니다", framePromotion };
			sessionFile = join(sessionDir, selected.file);
		}
	}

	if (!sessionFile) {
		const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		mkdirSync(sessionDir, { recursive: true });
		sessionFile = join(sessionDir, `${Date.now()}_${sessionId}.jsonl`);
		writeFileSync(sessionFile, JSON.stringify({
			type: "session", version: 3, id: sessionId,
			timestamp: new Date().toISOString(), cwd: wtPath,
		}) + "\n");
	}

	return { sessionFile, framePromotion };
}

async function switchToWorktree(pi: ExtensionAPI, wtName: string, wtPath: string, ctx: ExtensionCommandContext, options: { hydrateConductor?: boolean; notifyConductorHydration?: boolean; activationContract?: WorkspaceActivationContract } = {}): Promise<{ switched: boolean; sessionFile?: string; reason?: string; contract: WorkspaceActivationContract }> {
	const contract = options.activationContract ?? currentPanelSwitchContract(ctx, "command", "/wt switch");
	const resolved = await resolveSessionFileForWorktree(pi, wtName, wtPath, ctx, options);
	if (!resolved.sessionFile) return { switched: false, reason: resolved.reason, contract };

	try {
		await switchSessionToWorktree(ctx, resolved.sessionFile, wtName, wtPath, framePromotionContextLabel(resolved.framePromotion), { activationContract: contract });
		return { switched: true, sessionFile: resolved.sessionFile, contract };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		notifySwitchFallback(ctx, reason, wtPath);
		return { switched: false, sessionFile: resolved.sessionFile, reason, contract };
	}
}

interface DashboardWorktree {
	name: string;
	path: string;
	branch: string;
	repoName: string;
	status: WorktreeStatus;
	meta: WorktreeMeta | null;
	gitStatus?: WorktreeGitStatus | null;
}

const DASHBOARD_STATUS_CACHE_TTL_MS = 15_000;
const dashboardStatusCache = new Map<string, { value: WorktreeGitStatus | null; loadedAt: number }>();

function cachedDashboardStatus(path: string): WorktreeGitStatus | null | undefined {
	const cached = dashboardStatusCache.get(path);
	if (!cached) return undefined;
	if (Date.now() - cached.loadedAt > DASHBOARD_STATUS_CACHE_TTL_MS) {
		dashboardStatusCache.delete(path);
		return undefined;
	}
	return cached.value;
}

async function loadDashboardWorktrees(pi: ExtensionAPI): Promise<DashboardWorktree[]> {
	const reg = loadRegistry();
	const results: DashboardWorktree[] = [];
	const seenRootDirs = new Set<string>();
	const seenWorktreePaths = new Set<string>();
	for (const [repoName, repoPath] of Object.entries(reg)) {
		if (!existsSync(repoPath)) continue;
		const repoRoot = await canonicalRepoRoot(pi, repoPath);
		const config = loadConfig(repoRoot);
		const rootKey = realPathForCompare(config.rootDir);
		if (seenRootDirs.has(rootKey)) continue;
		seenRootDirs.add(rootKey);
		for (const w of listExistingWorktrees(config.rootDir)) {
			const pathKey = realPathForCompare(w.path);
			if (seenWorktreePaths.has(pathKey)) continue;
			seenWorktreePaths.add(pathKey);
			results.push({
				name: w.name, path: w.path, branch: w.branch, repoName,
				status: w.meta?.status ?? "active",
				meta: w.meta, gitStatus: cachedDashboardStatus(w.path),
			});
		}
	}
	return results;
}

function statusIcon(s: WorktreeStatus): string {
	switch (s) {
		case "backlog": return "○";
		case "active": return "●";
		case "done": return "✓";
		case "archived": return "○";
	}
}

function statusColor(s: WorktreeStatus): ThemeColor {
	switch (s) {
		case "backlog": return "warning";
		case "active": return "success";
		case "done": return "accent";
		case "archived": return "warning";
	}
}

const MAIN_STATUSES: WorktreeStatus[] = ["backlog", "active", "done"];
function cycleStatus(current: WorktreeStatus): WorktreeStatus {
	const idx = MAIN_STATUSES.indexOf(current);
	if (idx === -1) return "active";
	return MAIN_STATUSES[(idx + 1) % MAIN_STATUSES.length];
}

function gitStatusStr(gs: WorktreeGitStatus | null | undefined, theme: any): string {
	if (gs === undefined) return theme.fg("border", "…");
	if (gs === null) return "?";
	const parts: string[] = [];
	if (gs.changes > 0) parts.push(theme.fg("warning", `${gs.changes} changes`));
	if (gs.ahead > 0) parts.push(theme.fg("accent", `↑${gs.ahead}`));
	if (gs.behind > 0) parts.push(theme.fg("error", `↓${gs.behind}`));
	if (parts.length === 0) return theme.fg("success", "clean");
	return parts.join(" ");
}

type DashboardTab = "main" | "archive";

async function showDashboard(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<DashboardWorktree | null> {
	let worktrees = await loadDashboardWorktrees(pi);
	let selectedIdx = 0;
	let currentTab: DashboardTab = "main";
	let showHelp = false;
	let filterMode = false;
	let filterBuffer = "";
	let inputMode: null | "tag" | "note" = null;
	let inputBuffer = "";

	const getVisible = () => {
		let items = currentTab === "main"
			? worktrees.filter(w => w.status !== "archived")
			: worktrees.filter(w => w.status === "archived");
		if (filterBuffer) {
			const q = filterBuffer.toLowerCase();
			items = items.filter(w =>
				w.name.toLowerCase().includes(q) ||
				w.branch.toLowerCase().includes(q) ||
				(w.meta?.ticket ?? "").toLowerCase().includes(q) ||
				(w.meta?.tags ?? []).some(t => t.toLowerCase().includes(q))
			);
		}
		if (currentTab === "main") {
			const order: Record<WorktreeStatus, number> = { active: 0, backlog: 1, done: 2, archived: 3 };
			return [...items].sort((a, b) => order[a.status] - order[b.status] || (b.meta?.createdAt ?? 0) - (a.meta?.createdAt ?? 0));
		}
		return [...items].sort((a, b) => (b.meta?.doneAt ?? b.meta?.createdAt ?? 0) - (a.meta?.doneAt ?? a.meta?.createdAt ?? 0));
	};

	return ctx.ui.custom<DashboardWorktree | null>(
		(tui, theme, _kb, done) => {
			let closed = false;
			const statusLoader = createDashboardStatusLoader<WorktreeGitStatus | null>({
				concurrency: 4,
				onUpdate: () => { if (!closed) (tui as any).requestRender?.(); },
			});
			const finish = (value: DashboardWorktree | null) => {
				closed = true;
				statusLoader.close();
				done(value);
			};
			const scheduleStatuses = (items: DashboardWorktree[]) => {
				statusLoader.schedule(items
					.filter((item) => item.gitStatus === undefined)
					.map((item) => ({
						key: item.path,
						load: async () => {
							const cached = cachedDashboardStatus(item.path);
							if (cached !== undefined) return cached;
							let value: WorktreeGitStatus | null;
							try { value = await getWorktreeStatus(pi, item.path); } catch { value = null; }
							dashboardStatusCache.set(item.path, { value, loadedAt: Date.now() });
							return value;
						},
						apply: (value) => { item.gitStatus = value; },
					})));
			};
			const renderHelp = (w: number): string[] => {
				const lines: string[] = [];
				lines.push(...new DynamicBorder((s: string) => theme.fg("accent", s)).render(w));
				lines.push(`  ${theme.bold("KEYBINDINGS")}`);
				lines.push("");
				lines.push(`  ${theme.fg("warning", "↑/↓, k/j")}  ${theme.fg("border", "항목 이동")}`);
				lines.push(`  ${theme.fg("warning", "Enter")}     ${theme.fg("border", "워크트리 세션 선택/전환")}`);
				lines.push(`  ${theme.fg("warning", "Tab")}       ${theme.fg("border", "메인 ↔ 아카이브 탭 전환")}`);
				lines.push(`  ${theme.fg("warning", "Space")}     ${theme.fg("border", "상태 순환 (backlog → active → done)")}`);
				lines.push(`  ${theme.fg("warning", "a")}         ${theme.fg("border", "아카이브 ↔ 메인 이동")}`);
				lines.push(`  ${theme.fg("warning", "t")}         ${theme.fg("border", "태그 편집")}`);
				lines.push(`  ${theme.fg("warning", "e")}         ${theme.fg("border", "노트 편집")}`);
				lines.push(`  ${theme.fg("warning", "/")}         ${theme.fg("border", "필터 (이름/브랜치/태그)")}`);
				lines.push(`  ${theme.fg("warning", "n")}         ${theme.fg("border", "새 워크트리")}`);
				lines.push(`  ${theme.fg("warning", "d")}         ${theme.fg("border", "삭제")}`);
				lines.push(`  ${theme.fg("warning", ",")}         ${theme.fg("border", "이 도움말")}`);
				lines.push(`  ${theme.fg("warning", "q/Esc")}     ${theme.fg("border", "닫기")}`);
				lines.push("");
				lines.push(`  ${theme.fg("border", "아무 키나 누르면 닫힘")}`);
				lines.push(...new DynamicBorder((s: string) => theme.fg("accent", s)).render(w));
				return lines;
			};

			return {
				render: (w: number) => {
					if (showHelp) return renderHelp(w);
					const visible = getVisible();
					const backlogCount = worktrees.filter(wt => wt.status === "backlog").length;
					const activeCount = worktrees.filter(wt => wt.status === "active").length;
					const doneCount = worktrees.filter(wt => wt.status === "done").length;
					const archivedCount = worktrees.filter(wt => wt.status === "archived").length;
					const mainCount = backlogCount + activeCount + doneCount;

					const lines: string[] = [];
					lines.push(theme.fg("accent", "─".repeat(w)));

					// Tab bar
					const mainTab = currentTab === "main"
						? theme.fg("accent", theme.bold(`● Worktrees (${mainCount})`))
						: `  Worktrees (${mainCount})`;
					const archiveTab = currentTab === "archive"
						? theme.fg("accent", theme.bold(`● Archive (${archivedCount})`))
						: `  Archive (${archivedCount})`;
					lines.push(`  ${mainTab}    ${archiveTab}    ${theme.fg("accent", "Tab 전환")}`);
					lines.push(theme.fg("accent", "─".repeat(w)));

					// Stats for main tab
					if (currentTab === "main") {
						const stats: string[] = [];
						if (activeCount > 0) stats.push(theme.fg("success", `${activeCount} active`));
						if (backlogCount > 0) stats.push(theme.fg("warning", `${backlogCount} backlog`));
						if (doneCount > 0) stats.push(theme.fg("accent", `${doneCount} done`));
						if (stats.length > 0) lines.push(`  ${stats.join(" · ")}`);
					}
					lines.push(theme.fg("accent", "─".repeat(w)));

					if (filterMode || filterBuffer) {
						lines.push(`  ${theme.fg("warning", "[Filter]")} ${filterBuffer}${filterMode ? "│" : ""}`);
						if (filterMode) lines.push(theme.fg("border", "  Enter 확인 · Esc 취소"));
						lines.push(theme.fg("accent", "─".repeat(w)));
					}

					if (inputMode) {
						const labels: Record<string, string> = { tag: "태그 (콤마 구분)", note: "노트" };
						lines.push(`  ${theme.fg("warning", `[${labels[inputMode]}]`)} ${inputBuffer}│`);
						lines.push(theme.fg("border", "  Enter 확인 · Esc 취소"));
						lines.push(theme.fg("accent", "─".repeat(w)));
						return lines;
					}

					if (visible.length === 0) {
						lines.push(theme.fg("border", filterBuffer ? "  검색 결과 없음" : "  워크트리가 없습니다. n으로 추가하세요."));
					} else {
						const termRows = (tui as any).terminal?.rows ?? 24;
						const visibleHeight = Math.max(5, termRows - 10);
						let scrollOffset = 0;
						if (selectedIdx >= scrollOffset + visibleHeight) scrollOffset = selectedIdx - visibleHeight + 1;
						if (selectedIdx < scrollOffset) scrollOffset = selectedIdx;
						const renderedItems = visible.slice(scrollOffset, scrollOffset + visibleHeight);
						queueMicrotask(() => { if (!closed) scheduleStatuses(renderedItems); });

						let lastStatus: WorktreeStatus | null = null;
						for (let i = scrollOffset; i < Math.min(visible.length, scrollOffset + visibleHeight); i++) {
							const wt = visible[i];
							if (currentTab === "main" && wt.status !== lastStatus) {
								const label = wt.status === "active" ? "ACTIVE" : wt.status === "backlog" ? "BACKLOG" : wt.status === "done" ? "DONE" : "ARCHIVED";
								if (lastStatus !== null) lines.push("");
								lines.push(`  ${theme.fg(statusColor(wt.status), theme.bold(label))}`);
								lastStatus = wt.status;
							}

							const sel = i === selectedIdx;
							const cursor = sel ? theme.fg("accent", "▶") : " ";
							const icon = theme.fg(statusColor(wt.status), statusIcon(wt.status));
							const name = sel ? theme.fg("accent", theme.bold(wt.name)) : wt.name;
							const branchStr = theme.fg("borderAccent", wt.branch.length > 30 ? wt.branch.slice(0, 27) + "..." : wt.branch);
							const gs = gitStatusStr(wt.gitStatus, theme);
							const tags = (wt.meta?.tags ?? []).length > 0 ? " " + (wt.meta!.tags!).map(t => theme.fg("warning", `[${t}]`)).join(" ") : "";
							const ticket = wt.meta?.ticket ? theme.fg("accent", ` ${wt.meta.ticket}`) : "";
							const note = wt.meta?.note ? theme.fg("borderAccent", ` — ${wt.meta.note.slice(0, 25)}`) : "";

							lines.push(truncateToWidth(`${cursor} ${icon} ${name}  ${branchStr}  ${gs}${ticket}${tags}${note}`, w, ""));
						}
					}

					lines.push(theme.fg("accent", "─".repeat(w)));
					const hint = currentTab === "main"
						? "  ↑↓ 이동 · Enter 전환 · Tab 아카이브 · Space 상태순환 · a 아카이브로 · t 태그 · / 필터 · n 새로 · , help"
						: "  ↑↓ 이동 · Enter 전환 · Tab 메인 · a 메인으로 복관 · d 삭제 · / 필터 · , help";
					lines.push(theme.fg("border", hint));
					return lines;
				},

				handleInput: (data: string) => {
					if (showHelp) { showHelp = false; (tui as any).requestRender?.(); return; }

					const visible = getVisible();

					// Filter mode
					if (filterMode) {
						if (matchesKey(data, Key.escape)) { filterMode = false; filterBuffer = ""; selectedIdx = 0; }
						else if (matchesKey(data, Key.enter)) { filterMode = false; selectedIdx = 0; }
						else if (matchesKey(data, Key.backspace)) { filterBuffer = filterBuffer.slice(0, -1); selectedIdx = 0; }
						else if (data.length === 1 && data >= " ") { filterBuffer += data; selectedIdx = 0; }
						(tui as any).requestRender?.();
						return;
					}

					// Input mode (tag/note)
					if (inputMode) {
						if (matchesKey(data, Key.escape)) { inputMode = null; inputBuffer = ""; }
						else if (matchesKey(data, Key.enter)) {
							const wt = visible[selectedIdx];
							if (wt?.meta && inputBuffer.trim()) {
								if (inputMode === "tag") {
									wt.meta.tags = inputBuffer.split(",").map(t => t.trim()).filter(Boolean);
								} else if (inputMode === "note") {
									wt.meta.note = inputBuffer.trim();
								}
								writeMeta(wt.path, wt.meta);
							}
							inputMode = null; inputBuffer = "";
						}
						else if (matchesKey(data, Key.backspace)) { inputBuffer = inputBuffer.slice(0, -1); }
						else if (data.length === 1 && data >= " ") { inputBuffer += data; }
						(tui as any).requestRender?.();
						return;
					}

					// Navigation
					if (data === "q" || matchesKey(data, Key.escape)) { finish(null); return; }
					if (matchesKey(data, Key.up) || data === "k") { selectedIdx = Math.max(0, selectedIdx - 1); }
					else if (matchesKey(data, Key.down) || data === "j") { selectedIdx = Math.min(visible.length - 1, selectedIdx + 1); }

					// Enter: switch
					else if (matchesKey(data, Key.enter)) {
						const wt = visible[selectedIdx];
						if (wt) finish(wt);
						return;
					}

					// Tab: switch between main and archive
					else if (data === "\t" || matchesKey(data, Key.tab)) {
						currentTab = currentTab === "main" ? "archive" : "main";
						selectedIdx = 0;
						filterBuffer = "";
					}

					// Space: cycle status (backlog → active → done) — main tab only
					else if (data === " " && currentTab === "main") {
						const wt = visible[selectedIdx];
						if (wt?.meta) {
							wt.meta.status = cycleStatus(wt.status);
							wt.meta.doneAt = wt.meta.status === "done" ? Date.now() : undefined;
							wt.status = wt.meta.status;
							writeMeta(wt.path, wt.meta);
						}
					}

					// a: archive (main→archive) or restore (archive→main)
					else if (data === "a") {
						const wt = visible[selectedIdx];
						if (wt?.meta) {
							if (currentTab === "main") {
								wt.meta.status = "archived";
							} else {
								wt.meta.status = "active";
							}
							wt.status = wt.meta.status;
							writeMeta(wt.path, wt.meta);
							const newVisible = getVisible();
							if (selectedIdx >= newVisible.length) selectedIdx = Math.max(0, newVisible.length - 1);
						}
					}

					// t: tag edit
					else if (data === "t") {
						const wt = visible[selectedIdx];
						if (wt?.meta) { inputMode = "tag"; inputBuffer = (wt.meta.tags ?? []).join(", "); }
					}

					// e: note edit
					else if (data === "e") {
						const wt = visible[selectedIdx];
						if (wt?.meta) { inputMode = "note"; inputBuffer = wt.meta.note ?? ""; }
					}

					// /: filter
					else if (data === "/") { filterMode = true; filterBuffer = ""; }

					// ,: help
					else if (matchesKey(data, ",")) { showHelp = true; }

					// n: new worktree (exit overlay, pre-fill command)
					else if (data === "n") { finish(null); ctx.ui.setEditorText("/wt new"); return; }

					// d: delete (mark for removal on close)
					else if (data === "d") {
						const wt = visible[selectedIdx];
						if (wt) { finish(null); ctx.ui.setEditorText(`/wt rm ${wt.name}`); return; }
					}

					(tui as any).requestRender?.();
				},
				invalidate: () => {},
			};
		},
		{ overlay: true, overlayOptions: { width: "85%", maxHeight: "70%", anchor: "center" } },
	);
}

async function handleCommandFork(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<WorktreeForkCommandResult> {
	const parsed = parseNewArgs(args);
	const repoRoot = await resolveRepoRoot(pi, ctx, parsed.repo);
	if (!repoRoot) return { status: "blocked", reason: "repo root was not resolved" };

	notifyWorktreeCreationPanelNotice(repoRoot, ctx);
	const config = loadConfig(repoRoot);
	const branchPlan = planWorktreeBranch(config, parsed, "/wt fork");
	if (!branchPlan.ok) { ctx.ui.notify(branchPlan.reason, "error"); return { status: "blocked", reason: branchPlan.reason }; }

	const { isNew: justRegistered } = autoRegister(repoRoot);
	if (justRegistered) ctx.ui.notify(`Registered repo "${basename(repoRoot)}"`, "info");

	notifyBranchPlan(ctx, branchPlan);
	const { baseBranch, prefix } = branchPlan;

	const contextContent = readContextFileOption(ctx, parsed.contextFile);
	if (parsed.contextFile && contextContent === null) {
		return { status: "blocked", reason: `context file not found: ${parsed.contextFile}` };
	}
	const openTarget = await chooseWorkspaceOpenTarget(ctx, `${parsed.name ?? "새 워크트리"} fork를 어디에서 계속할까요?`, "current");
	if (!openTarget) {
		const reason = "fork를 계속할 위치를 선택하지 않았습니다.";
		ctx.ui.notify(reason, "info");
		return { status: "blocked", reason };
	}

	const useFullContext = parsed.fullContext || !parsed.minimalContext;
	const useMinimalContext = !useFullContext;
	let created: CreatedWorktree;
	try {
		created = await createNamedWorktree(pi, {
			repoRoot, rootDir: config.rootDir, baseBranch, prefix, ticket: parsed.ticket,
			name: parsed.name, branch: parsed.branch, namingScheme: config.namingScheme,
			onProgress: (message) => ctx.ui.notify(message, "info"),
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(reason, "error");
		return { status: "failed", reason };
	}
	const { name, worktreePath, branchName } = created;

	writeMeta(worktreePath, { name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note });
	const framePromotion = promotePlanningFrameToWorktree(worktreePath, readMeta(worktreePath) ?? {
		name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note,
	});
	notifyFramePromotion(ctx, name, framePromotion);
	ctx.ui.notify(`✓ ${name} forked (${branchName})`, "info");

	if (config.setupScript) {
		ctx.ui.notify(`Running setup: ${config.setupScript}…`, "info");
		const setupR = await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath });
		if (setupR.code !== 0) ctx.ui.notify(`Setup script failed (code ${setupR.code}). Worktree created but setup skipped.`, "warning");
		else ctx.ui.notify("✓ Setup complete", "info");
	}

	const session = createWorktreeSession(ctx, worktreePath, {
		fullContext: useFullContext,
		contextContent: joinContextParts(
			contextContent,
			useMinimalContext ? buildMinimalContextPack(ctx, "/wt fork --minimal-context") : null,
		),
		fallbackContextOnFullFailure: useFullContext ? buildMinimalContextPack(ctx, "/wt fork fallback") : null,
		sessionName: `${name} (${branchName})`,
	});
	const contextMode = selectContextMode(session, useFullContext, useMinimalContext);
	recordWorktreeContextMeta(worktreePath, contextMode, session);
	warnIfFullContextFallback(ctx, useFullContext, session);
	const contextLabel = `${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}`;
	if (openTarget === "current") {
		const switched = await activateCreatedWorktreeInCurrentPanel(ctx, {
			timing: "now",
			sessionFile: session.sessionFile,
			name,
			worktreePath,
			contextLabel,
			followUp: defaultCurrentPanelContinuation("fork", { name, branch: branchName, ticket: parsed.ticket, note: parsed.note }),
		});
		if (switched.ok) return { status: "switched", name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion };
		notifySwitchFallback(ctx, switched.reason, worktreePath);
		return { status: "failed", reason: switched.reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion };
	}

	let contract: WorkspaceActivationContract;
	try {
		contract = await buildNewPanelActivationContract({
			id: worktreeActivationId("wt-command-fork"),
			ctx,
			workspaceAction: "create-worktree",
			contextMode: useFullContext ? "full" : "clean",
			authorizationSource: "command",
			authorizationSourceId: "/wt fork",
			continuation: defaultWorktreeContinuation("fork", { name, branch: branchName, ticket: parsed.ticket, note: parsed.note }),
			placement: openTarget,
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`BLOCKED: /wt fork ${openTarget} activation 준비 실패 — ${reason}. worktree/session preserved: ${worktreePath}`, "error");
		return { status: "failed", reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion };
	}

	const activation = await activateWorkspaceInNewPanel(pi, ctx, {
		contract,
		cwd: worktreePath,
		sessionFile: session.sessionFile,
		sourceSessionFile: getSessionFileFromContext(ctx) ?? undefined,
		title: `${name} (${branchName})`,
	});
	if (activation.status === "pending") {
		const reason = `${activation.reason} · activation descriptor: ${activation.descriptorPath}`;
		ctx.ui.notify(`⏳ ${name} forked (${branchName}) → ${activation.panelLabel} ${contract.placement}; full session을 계속 불러오는 중이며 READY 뒤 작업을 자동 재개합니다.`, "info");
		return { status: "pending", reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
	}
	if (activation.status !== "activated") {
		const reason = `${activation.reason}. ${preservedActivationTargetSummary(activation, worktreePath, session.sessionFile)}`;
		ctx.ui.notify(`BLOCKED: /wt fork ${openTarget} activation 실패 — ${reason}`, "error");
		return { status: activation.status, reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
	}
	recordActivatedWorktree(worktreePath, contract, session.sessionFile, activation);
	ctx.ui.notify(`✓ ${name} forked (${branchName}) → ${activation.panelLabel} ${contract.placement}${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}${activation.anchorNote ? `\n${activation.anchorNote}` : ""}`, activation.anchorNote ? "warning" : "info");
	return { status: "activated", name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
}

async function handleWorkflowFork(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext, options: WorktreeForkCommandOptions = {}): Promise<WorktreeForkCommandResult> {
	const parsed = parseNewArgs(args);
	const repoRoot = await resolveRepoRoot(pi, ctx, parsed.repo);
	if (!repoRoot) return { status: "blocked", reason: "repo root was not resolved" };

	notifyWorktreeCreationPanelNotice(repoRoot, ctx);
	const config = loadConfig(repoRoot);
	const branchPlan = planWorktreeBranch(config, parsed, "/wt fork");
	if (!branchPlan.ok) { ctx.ui.notify(branchPlan.reason, "error"); return { status: "blocked", reason: branchPlan.reason }; }
	const sourceSessionFile = getSessionFileFromContext(ctx);
	if (!sourceSessionFile || !existsSync(sourceSessionFile)) {
		const reason = "source Pi session provenance가 없어 /wt fork를 시작하지 않습니다.";
		ctx.ui.notify(`BLOCKED: ${reason}`, "error");
		return { status: "blocked", reason };
	}

	notifyBranchPlan(ctx, branchPlan);
	const { baseBranch, prefix } = branchPlan;
	const contextContent = readContextFileOption(ctx, parsed.contextFile);
	if (parsed.contextFile && contextContent === null) return { status: "blocked", reason: `context file not found: ${parsed.contextFile}` };
	const useFullContext = parsed.fullContext || !parsed.minimalContext;
	const useMinimalContext = !useFullContext;
	const openTarget = options.openTarget ?? DEFAULT_AGENT_OPEN_TARGET;
	if (openTarget === "current" && !hasRequestedSessionSwitchApi(ctx)) {
		const reason = "응답이 끝난 뒤 현재 패널을 전환할 API가 없어 worktree를 만들지 않았습니다.";
		ctx.ui.notify(`BLOCKED: ${reason}`, "error");
		return { status: "blocked", reason };
	}
	const contractInput = {
		id: worktreeActivationId("wt-fork"),
		workspaceAction: "create-worktree" as const,
		contextMode: useFullContext ? "full" as const : "clean" as const,
		authorizationSource: options.afterSwitchFollowUp ? "tui" as const : "command" as const,
		authorizationSourceId: options.afterSwitchFollowUp?.customType ?? "/wt fork",
		authorizationConsumerId: options.authorizationConsumerId,
	};
	const contract = openTarget === "current"
		? currentPanelActivationContract(ctx, contractInput)
		: await buildNewPanelActivationContract({ ...contractInput, ctx, placement: openTarget });

	const { isNew: justRegistered } = autoRegister(repoRoot);
	if (justRegistered) ctx.ui.notify(`Registered repo "${basename(repoRoot)}"`, "info");
	let created: CreatedWorktree;
	try {
		created = await createNamedWorktree(pi, {
			repoRoot, rootDir: config.rootDir, baseBranch, prefix, ticket: parsed.ticket,
			name: parsed.name, branch: parsed.branch, namingScheme: config.namingScheme,
			onProgress: (message) => ctx.ui.notify(message, "info"),
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(reason, "error");
		return { status: "failed", reason };
	}
	const { name, worktreePath, branchName } = created;
	contract.continuation = workspaceContinuationFromFollowUp(
		options.afterSwitchFollowUp,
		defaultWorktreeContinuation("fork", { name, branch: branchName, ticket: parsed.ticket, note: parsed.note }),
	);
	contract.continuation.details = { ...contract.continuation.details, name, branch: branchName, path: worktreePath };

	writeMeta(worktreePath, { name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note });
	const framePromotion = promotePlanningFrameToWorktree(worktreePath, readMeta(worktreePath) ?? {
		name, branch: branchName, baseBranch, createdAt: Date.now(), ticket: parsed.ticket, note: parsed.note,
	});
	notifyFramePromotion(ctx, name, framePromotion);
	if (config.setupScript) {
		ctx.ui.notify(`Running setup: ${config.setupScript}…`, "info");
		const setupR = await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath });
		if (setupR.code !== 0) ctx.ui.notify(`Setup script failed (code ${setupR.code}). setup을 보류하고 panel activation은 계속합니다.`, "warning");
	}

	const session = createWorktreeSession(ctx, worktreePath, {
		fullContext: useFullContext,
		contextContent: joinContextParts(contextContent, useMinimalContext ? buildMinimalContextPack(ctx, "/wt fork --minimal-context") : null),
		fallbackContextOnFullFailure: useFullContext ? buildMinimalContextPack(ctx, "/wt fork fallback") : null,
		sessionName: `${name} (${branchName})`,
	});
	const contextFailure = fullContextFailure(useFullContext, session);
	if (contextFailure) {
		const sessionCleanup = cleanupCreatedSessionFile(session.sessionFile);
		const cleanup = await cleanupCreatedWorktree(pi, repoRoot, worktreePath, branchName);
		const reason = `${contextFailure}. ${cleanupSummary(cleanup)}. session: ${sessionCleanup.removed ? "removed" : sessionCleanup.error}`;
		ctx.ui.notify(`BLOCKED: /wt fork ${reason}`, "error");
		return { status: "failed", reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, framePromotion };
	}
	const contextMode = selectContextMode(session, useFullContext, useMinimalContext);
	recordWorktreeContextMeta(worktreePath, contextMode, session);
	warnIfFullContextFallback(ctx, useFullContext, session);
	if (openTarget === "current") {
		const followUp = options.afterSwitchFollowUp ?? defaultCurrentPanelContinuation("fork", { name, branch: branchName, ticket: parsed.ticket, note: parsed.note });
		const switched = await activateCreatedWorktreeInCurrentPanel(ctx, {
			timing: "after-turn",
			sessionFile: session.sessionFile,
			name,
			worktreePath,
			contextLabel: `${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}`,
			contract,
			followUp: { ...followUp, details: { ...followUp.details, name, branch: branchName, path: worktreePath } },
		});
		if (!switched.ok) {
			const reason = `${switched.reason}. worktree preserved: ${worktreePath} · session preserved: ${session.sessionFile}`;
			ctx.ui.notify(`BLOCKED: /wt fork 현재 패널 전환 예약 실패 — ${reason}`, "error");
			return { status: "failed", reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion };
		}
		ctx.ui.notify(`✓ ${name} forked (${branchName}) → 응답이 끝나면 현재 패널에서 계속합니다${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}`, "info");
		return { status: "switched", name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion };
	}
	const activation = await activateWorkspaceInNewPanel(pi, ctx, {
		contract,
		cwd: worktreePath,
		sessionFile: session.sessionFile,
		sourceSessionFile,
		title: `${name} (${branchName})`,
	});
	if (activation.status === "pending") {
		const reason = `${activation.reason} · activation descriptor: ${activation.descriptorPath}`;
		ctx.ui.notify(`⏳ ${name} forked (${branchName}) → ${activation.panelLabel} ${contract.placement}; session을 계속 불러오는 중이며 READY 뒤 작업을 자동 재개합니다.`, "info");
		return { status: "pending", reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
	}
	if (activation.status !== "activated") {
		if (!activation.safeToDeleteTarget) {
			const reason = `${activation.reason}. ${preservedActivationTargetSummary(activation, worktreePath, session.sessionFile)}`;
			ctx.ui.notify(`BLOCKED: /wt fork panel activation 실패 — ${reason}`, "error");
			return { status: activation.status, reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
		}
		const sessionCleanup = cleanupCreatedSessionFile(session.sessionFile);
		const cleanup = await cleanupCreatedWorktree(pi, repoRoot, worktreePath, branchName);
		const reason = `${activation.reason}. ${cleanupSummary(cleanup)}. session: ${sessionCleanup.removed ? "removed" : sessionCleanup.error}`;
		ctx.ui.notify(`BLOCKED: /wt fork panel activation 실패 — ${reason}`, "error");
		return { status: activation.status, reason, name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
	}
	recordActivatedWorktree(worktreePath, contract, session.sessionFile, activation);
	ctx.ui.notify(`✓ ${name} forked (${branchName}) → ${activation.panelLabel} ${contract.placement}${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}${activation.anchorNote ? `\n${activation.anchorNote}` : ""}`, activation.anchorNote ? "warning" : "info");
	return { status: "activated", name, branch: branchName, path: worktreePath, sessionFile: session.sessionFile, contextMode, framePromotion, activation };
}

export async function runWorktreeForkFromCommandContext(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext, options: WorktreeForkCommandOptions = {}): Promise<WorktreeForkCommandResult> {
	return handleWorkflowFork(pi, args, ctx, options);
}

async function handleSwitch(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const target = args.trim();

	// No argument: show dashboard overlay
	if (!target) {
		const selected = await showDashboard(pi, ctx);
		if (selected) return switchToWorktree(pi, selected.name, selected.path, ctx);
		return;
	}

	let repoRoot: string;
	let wtName: string;

	if (target.includes("/")) {
		const slashIdx = target.indexOf("/");
		const repoName = target.slice(0, slashIdx);
		wtName = target.slice(slashIdx + 1);
		const reg = loadRegistry();
		if (!reg[repoName]) {
			ctx.ui.notify(`Repo "${repoName}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}`, "error");
			return;
		}
		repoRoot = reg[repoName];
	} else {
		const resolved = await resolveRepoRoot(pi, ctx);
		if (!resolved) return;
		repoRoot = resolved;
		wtName = target;
	}

	const config = loadConfig(repoRoot);
	const path = join(config.rootDir, wtName);
	if (!existsSync(path)) { ctx.ui.notify(`Worktree "${wtName}" not found at ${path}`, "error"); return; }

	return switchToWorktree(pi, wtName, path, ctx);
}

async function handleRepo(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const tokens = tokenize(args);
	const sub = tokens[0] ?? "list";
	const reg = loadRegistry();

	if (sub === "list" || sub === "ls") {
		const names = Object.keys(reg).sort();
		if (names.length === 0) {
			ctx.ui.notify("No repos registered.", "info");
			return;
		}
		const lines = ["Registered repos:"];
		for (const name of names) {
			const exists = existsSync(reg[name]);
			lines.push(`  ${name.padEnd(15)} ${reg[name]}${exists ? "" : " (path missing)"}`);
		}
		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}

	if (sub === "add") {
		const name = tokens[1];
		const path = tokens[2];
		if (!name || !path) { ctx.ui.notify("Usage: /wt repo add <name> <path>", "error"); return; }
		const expanded = expandHome(path);
		const root = await findRepoRoot(pi, expanded);
		if (!root) { ctx.ui.notify(`${expanded} is not a git repository`, "error"); return; }
		const canonicalRoot = await canonicalRepoRoot(pi, root);
		const existingName = findRegisteredName(reg, canonicalRoot);
		if (existingName && existingName !== name) {
			ctx.ui.notify(`Repo already registered as "${existingName}" → ${reg[existingName]}. Not adding duplicate alias "${name}".`, "info");
			return;
		}
		reg[name] = canonicalRoot;
		saveRegistry(reg);
		ctx.ui.notify(`Registered "${name}" → ${canonicalRoot}`, "info");
		return;
	}

	if (sub === "rm" || sub === "remove") {
		const name = tokens[1];
		if (!name) { ctx.ui.notify("Usage: /wt repo rm <name>", "error"); return; }
		if (!reg[name]) { ctx.ui.notify(`Repo "${name}" not registered`, "error"); return; }
		delete reg[name];
		saveRegistry(reg);
		ctx.ui.notify(`Unregistered "${name}"`, "info");
		return;
	}

	if (sub === "rename") {
		const oldName = tokens[1];
		const newName = tokens[2];
		if (!oldName || !newName) { ctx.ui.notify("Usage: /wt repo rename <old> <new>", "error"); return; }
		if (!reg[oldName]) { ctx.ui.notify(`Repo "${oldName}" not registered`, "error"); return; }
		if (reg[newName]) { ctx.ui.notify(`Name "${newName}" already taken`, "error"); return; }
		reg[newName] = reg[oldName];
		delete reg[oldName];
		saveRegistry(reg);
		ctx.ui.notify(`Renamed "${oldName}" → "${newName}"`, "info");
		return;
	}

	ctx.ui.notify("Usage: /wt repo [list|add|rm|rename]", "info");
}

async function handleConfig(_pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const repoRoot = await findRepoRoot(_pi, ctx.cwd);
	if (!repoRoot) { ctx.ui.notify("Not a git repository", "error"); return; }

	const sub = args.trim();
	if (sub === "init") {
		const cfg = loadConfig(repoRoot);
		saveConfig(repoRoot, cfg);
		ctx.ui.notify(`Config written to ${configPath(repoRoot)}`, "info");
		return;
	}
	if (sub === "show" || sub === "") {
		const cfg = loadConfig(repoRoot);
		const exists = existsSync(configPath(repoRoot));
		const lines = [
			`Config (${exists ? configPath(repoRoot) : "default — not saved"}):`,
			JSON.stringify(cfg, null, 2),
			branchModelOf(cfg) === "trunk"
				? `브랜치 방식: trunk — ${cfg.baseBranch} 하나로 배포하며 --hotfix/--hotfeature는 무시됩니다.`
				: `브랜치 방식: release — 일반 작업은 ${cfg.baseBranch}, --hotfix/--hotfeature는 ${cfg.productionBranch} 기준입니다.`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}
	ctx.ui.notify("Usage: /wt config [show|init]", "info");
}

// ─── Conductor Bridge ───────────────────────────────────────────────────────

function conductorDbPath(): string {
	for (const profile of loadConductorProfiles()) {
		if (profile.dbPath) return expandProfileTemplate(profile.dbPath);
	}
	return "";
}

function conductorProjectRoots(): string[] {
	const roots = new Set<string>();
	for (const profile of loadConductorProfiles()) {
		if (profile.projectRoot) roots.add(expandProfileTemplate(profile.projectRoot));
		for (const template of profile.projectDirTemplates ?? []) roots.add(dirname(expandProfileTemplate(template, { repo: "", workspace: "" })));
	}
	return [...roots];
}

function conductorWorkspaceDirIncludes(): string[] {
	return [...new Set(loadConductorProfiles().flatMap((profile) => profile.workspaceDirIncludes ?? []))];
}

interface ConductorWorkspace {
	directoryName: string;
	branch: string;
	state: string;
	prTitle: string | null;
	repoName: string;
	activeSessionId: string | null;
	createdAt: string;
}

function sanitizeSql(s: string): string {
	return s.replace(/'/g, "''");
}

async function queryConductor(pi: ExtensionAPI, sql: string): Promise<string> {
	const dbPath = conductorDbPath();
	if (!dbPath || !existsSync(dbPath)) return "";
	const r = await pi.exec("sqlite3", ["-separator", "§", dbPath, sql]);
	return r.code === 0 ? (r.stdout?.trim() ?? "") : "";
}

async function listConductorWorkspaces(pi: ExtensionAPI, repoFilter?: string): Promise<ConductorWorkspace[]> {
	const where = repoFilter ? ` WHERE r.name='${sanitizeSql(repoFilter)}'` : "";
	const result = await queryConductor(pi,
		`SELECT w.directory_name, w.branch, w.state, COALESCE(w.pr_title,''), COALESCE(r.name,''), COALESCE(w.active_session_id,''), w.created_at FROM workspaces w LEFT JOIN repos r ON w.repository_id = r.id${where} ORDER BY w.created_at DESC`
	);
	if (!result) return [];
	return result.split("\n").map(line => {
		const p = line.split("§");
		return { directoryName: p[0], branch: p[1], state: p[2], prTitle: p[3] || null, repoName: p[4], activeSessionId: p[5] || null, createdAt: p[6] };
	});
}

async function buildResumeContext(pi: ExtensionAPI, ws: ConductorWorkspace, sessionId: string, repoPath: string): Promise<string> {
	const lines: string[] = [];
	lines.push(`# Conductor 워크스페이스: ${ws.directoryName}`, "");
	lines.push("| 항목 | 값 |", "|------|-----|");
	lines.push(`| Branch | \`${ws.branch}\` |`);
	lines.push(`| PR | ${ws.prTitle ?? "(없음)"} |`);
	lines.push(`| 상태 | ${ws.state} |`);
	lines.push(`| 생성일 | ${ws.createdAt} |`);
	lines.push(`| Session | \`${sessionId}\` |`, "");

	const rawUsers = await queryConductor(pi,
		`SELECT content FROM session_messages WHERE session_id='${sanitizeSql(sessionId)}' AND role='user' AND content IS NOT NULL ORDER BY created_at`
	);
	if (rawUsers) {
		const msgs = rawUsers.split("\n").filter(m =>
			m.length > 15 && !m.startsWith("<system") && !m.startsWith("<local-command")
			&& !m.startsWith("<command-name>") && !m.startsWith("Base directory for this skill")
			&& !m.startsWith("Continue from where") && !m.startsWith("[Request interrupted")
		);
		if (msgs.length > 0) {
			lines.push("## 이전 대화 (사용자 요청)", "");
			for (const m of msgs) lines.push(`- ${m.slice(0, 300).replace(/\n/g, " ")}`);
			lines.push("");
		}
	}

	const baseBranch = loadConfig(repoPath).baseBranch;
	const log = await pi.exec("git", ["log", "--oneline", "-15", `origin/${baseBranch}..${ws.branch}`], { cwd: repoPath });
	if (log.code === 0 && log.stdout?.trim()) {
		lines.push("## 브랜치 커밋", "", "```", log.stdout.trim(), "```", "");
	}

	const diff = await pi.exec("git", ["diff", "--name-only", `origin/${baseBranch}...${ws.branch}`], { cwd: repoPath });
	if (diff.code === 0 && diff.stdout?.trim()) {
		lines.push("## 변경된 파일", "");
		for (const f of diff.stdout.trim().split("\n")) lines.push(`- ${f}`);
		lines.push("");
	}

	lines.push("## 전체 대화 기록", "");
	lines.push(`JSONL: configured Conductor project roots에서 \`${ws.directoryName}/${sessionId}.jsonl\` 탐색`);
	return lines.join("\n");
}

function findConductorJsonl(wsName: string, sessionId: string): string | null {
	const roots = conductorProjectRoots();
	const dirIncludes = conductorWorkspaceDirIncludes();
	for (const base of roots) {
		if (!existsSync(base)) continue;
		for (const dir of readdirSync(base)) {
			const matchesKind = dirIncludes.length === 0 || dirIncludes.some((part) => dir.includes(part));
			if (matchesKind && dir.endsWith(wsName)) {
				const jsonl = join(base, dir, `${sessionId}.jsonl`);
				if (existsSync(jsonl)) return jsonl;
			}
		}
	}
	return null;
}

interface ConductorSessionSource {
	workspaceName: string;
	sessionId: string;
	jsonlPath?: string;
	title?: string;
	createdAt?: string;
	model?: string;
}

function parseOptionalDate(value?: string): Date | null {
	if (!value) return null;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function convertConductorToPiSession(jsonlPath: string, worktreePath: string, title?: string, source?: ConductorSessionSource): string | null {
	const raw = readFileSync(jsonlPath, "utf8");
	const lines = raw.split("\n").filter(Boolean);

	const sourceCreatedAt = parseOptionalDate(source?.createdAt);
	const sessionTimestampMs = sourceCreatedAt?.getTime() ?? Date.now();
	const sessionId = `${sessionTimestampMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const entries: string[] = [];
	const nowIso = new Date().toISOString();
	const sessionIso = sourceCreatedAt?.toISOString() ?? nowIso;
	const titleText = normalizeSessionText(title ?? "");
	const normalizedTitle = titleText && !["untitled", "(untitled)"].includes(titleText.toLowerCase()) ? titleText : "";

	entries.push(JSON.stringify({
		type: "session", version: 3, id: sessionId,
		timestamp: sessionIso, cwd: worktreePath,
		source: source ? {
			type: "conductor",
			workspaceName: source.workspaceName,
			sessionId: source.sessionId,
			jsonlPath: source.jsonlPath,
			title: source.title,
			createdAt: source.createdAt,
			model: source.model,
		} : undefined,
	}));
	if (normalizedTitle) {
		entries.push(JSON.stringify({
			type: "session_info", id: "00000000", parentId: null,
			timestamp: sessionIso, name: normalizedTitle,
		}));
	}

	let prevId: string | null = normalizedTitle ? "00000000" : null;
	let counter = 0;

	for (const line of lines) {
		let obj: any;
		try { obj = JSON.parse(line); } catch { continue; }

		if (obj.type === "user") {
			let text = "";
			const c = obj.message?.content;
			if (typeof c === "string") text = c;
			else if (Array.isArray(c)) text = c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
			if (!text || text.length < 5 || text.startsWith("<system") || text.startsWith("<local-command")) continue;

			const id = (++counter).toString(16).padStart(8, "0");
			entries.push(JSON.stringify({
				type: "message", id, parentId: prevId, timestamp: obj.timestamp ?? new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
			}));
			prevId = id;
		} else if (obj.type === "assistant" && obj.message?.content) {
			const content = obj.message.content;
			if (!Array.isArray(content)) continue;
			const textBlocks = content.filter((b: any) => b.type === "text" && b.text).map((b: any) => ({ type: "text", text: b.text }));
			if (textBlocks.length === 0) continue;

			const id = (++counter).toString(16).padStart(8, "0");
			entries.push(JSON.stringify({
				type: "message", id, parentId: prevId, timestamp: obj.timestamp ?? new Date().toISOString(),
				message: {
					role: "assistant", content: textBlocks,
					api: "messages", provider: "anthropic",
					model: obj.message.model ?? "unknown",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop", timestamp: Date.now(),
				},
			}));
			prevId = id;
		}
	}

	if (counter === 0) return null;

	const sessionDir = sessionDirForWorktree(worktreePath);
	mkdirSync(sessionDir, { recursive: true });
	const sessionFile = join(sessionDir, `${sessionTimestampMs}_${sessionId}.jsonl`);
	writeFileSync(sessionFile, entries.join("\n") + "\n");
	return sessionFile;
}

interface ConductorSession {
	id: string;
	title: string;
	createdAt: string;
	model: string;
}

async function listConductorSessions(pi: ExtensionAPI, wsName: string): Promise<ConductorSession[]> {
	const result = await queryConductor(pi,
		`SELECT s.id, COALESCE(s.title,'(untitled)'), COALESCE(s.created_at,''), COALESCE(s.model,'') FROM sessions s JOIN workspaces w ON s.workspace_id = w.id WHERE w.directory_name='${sanitizeSql(wsName)}' ORDER BY s.created_at DESC`
	);
	if (!result) return [];
	return result.split("\n").map(line => {
		const p = line.split("§");
		return { id: p[0], title: p[1], createdAt: p[2], model: p[3] };
	});
}

function sessionHasConductorSource(sessionPath: string, workspaceName: string, sessionId: string): boolean {
	try {
		const raw = readFileSync(sessionPath, "utf8");
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try { entry = JSON.parse(line); } catch { continue; }
			const source = entry?.source;
			if (source?.type === "conductor" && source.workspaceName === workspaceName && source.sessionId === sessionId) return true;
		}
	} catch {
		// Missing/corrupt sessions are ignored by the hydrate idempotency check.
	}
	return false;
}

function sortedWorktreeSessionFiles(worktreePath: string): string[] {
	const sessionDir = sessionDirForWorktree(worktreePath);
	if (!existsSync(sessionDir)) return [];
	return readdirSync(sessionDir)
		.filter((file) => file.endsWith(".jsonl"))
		.map((file) => join(sessionDir, file))
		.sort((a, b) => {
			try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return basename(b).localeCompare(basename(a)); }
		});
}

function findExistingConductorPiSession(worktreePath: string, workspaceName: string, sessionId: string, transcriptKey?: string): string | null {
	const files = sortedWorktreeSessionFiles(worktreePath);
	const sourceMatch = files.find((file) => sessionHasConductorSource(file, workspaceName, sessionId));
	if (sourceMatch) return sourceMatch;
	if (!transcriptKey) return null;
	return files.find((file) => parseSessionChoiceInfo(file).transcriptKey === transcriptKey) ?? null;
}

function conductorTranscriptKey(jsonlPath: string): string | undefined {
	const transcriptHash = createHash("sha1");
	let count = 0;
	try {
		const raw = readFileSync(jsonlPath, "utf8");
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let obj: any;
			try { obj = JSON.parse(line); } catch { continue; }

			if (obj.type === "user") {
				let text = "";
				const c = obj.message?.content;
				if (typeof c === "string") text = c;
				else if (Array.isArray(c)) text = c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
				if (!text || text.length < 5 || text.startsWith("<system") || text.startsWith("<local-command")) continue;
				const messageKey = createHash("sha1")
					.update(JSON.stringify({ role: "user", content: [{ type: "text", text }] }))
					.digest("hex");
				transcriptHash.update(messageKey).update("\n");
				count += 1;
			} else if (obj.type === "assistant" && obj.message?.content) {
				const content = obj.message.content;
				if (!Array.isArray(content)) continue;
				const textBlocks = content.filter((b: any) => b.type === "text" && b.text).map((b: any) => ({ type: "text", text: b.text }));
				if (textBlocks.length === 0) continue;
				const messageKey = createHash("sha1")
					.update(JSON.stringify({ role: "assistant", content: textBlocks }))
					.digest("hex");
				transcriptHash.update(messageKey).update("\n");
				count += 1;
			}
		}
	} catch {
		return undefined;
	}
	return count > 0 ? transcriptHash.digest("hex") : undefined;
}

interface ConductorHydrationResult {
	total: number;
	created: string[];
	existing: string[];
	missingJsonl: ConductorSession[];
	empty: ConductorSession[];
}

function conductorHydrationSummary(wsName: string, result: ConductorHydrationResult): string {
	const parts = [`전체 ${result.total}`];
	if (result.created.length > 0) parts.push(`새로 복구 ${result.created.length}`);
	if (result.existing.length > 0) parts.push(`기존 ${result.existing.length}`);
	if (result.missingJsonl.length > 0) parts.push(`JSONL 없음 ${result.missingJsonl.length}`);
	if (result.empty.length > 0) parts.push(`빈 세션 ${result.empty.length}`);
	return `Conductor 세션 동기화 — ${wsName}: ${parts.join(" · ")}`;
}

async function hydrateConductorSessionsForWorktree(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	wsName: string,
	worktreePath: string,
	options: { notifyAlways?: boolean } = {},
): Promise<ConductorHydrationResult> {
	const sessions = await listConductorSessions(pi, wsName);
	const result: ConductorHydrationResult = { total: sessions.length, created: [], existing: [], missingJsonl: [], empty: [] };
	if (sessions.length === 0) return result;

	for (const session of sessions) {
		const sourceExisting = findExistingConductorPiSession(worktreePath, wsName, session.id);
		if (sourceExisting) {
			result.existing.push(sourceExisting);
			continue;
		}

		const jsonlPath = findConductorJsonl(wsName, session.id);
		if (!jsonlPath) {
			result.missingJsonl.push(session);
			continue;
		}

		const transcriptExisting = findExistingConductorPiSession(worktreePath, wsName, session.id, conductorTranscriptKey(jsonlPath));
		if (transcriptExisting) {
			result.existing.push(transcriptExisting);
			continue;
		}

		const sessionFile = convertConductorToPiSession(jsonlPath, worktreePath, session.title, {
			workspaceName: wsName,
			sessionId: session.id,
			jsonlPath,
			title: session.title,
			createdAt: session.createdAt,
			model: session.model,
		});
		if (sessionFile) result.created.push(sessionFile);
		else result.empty.push(session);
	}

	const hasChangeOrGap = result.created.length > 0 || result.missingJsonl.length > 0 || result.empty.length > 0;
	if (options.notifyAlways || hasChangeOrGap) {
		ctx.ui.notify(
			conductorHydrationSummary(wsName, result),
			result.missingJsonl.length > 0 || result.empty.length > 0 ? "warning" : "info",
		);
	}
	return result;
}

async function handleResume(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const tokens = tokenize(args);

	if (!tokens[0] || tokens[0] === "--list" || tokens[0] === "list") {
		const repoFilter = (tokens[0] === "--list" || tokens[0] === "list") ? tokens[1] : undefined;
		const workspaces = await listConductorWorkspaces(pi, repoFilter);
		if (workspaces.length === 0) {
			ctx.ui.notify("No Conductor workspaces found. Is Conductor installed?", "info");
			return;
		}
		const lines = workspaces.slice(0, 40).map(w =>
			`  ${w.directoryName.padEnd(22)} ${(w.repoName ?? "").padEnd(10)} ${w.state.padEnd(10)} ${w.prTitle?.slice(0, 50) ?? w.branch}`
		);
		ctx.ui.notify(["Conductor workspaces:", ...lines].join("\n"), "info");
		return;
	}

	const name = tokens[0];
	let repoFlag: string | undefined;
	for (let i = 1; i < tokens.length; i++) {
		if (tokens[i] === "--repo" && i + 1 < tokens.length) repoFlag = tokens[++i];
	}

	const workspaces = await listConductorWorkspaces(pi);
	const ws = workspaces.find(w => w.directoryName === name);
	if (!ws) {
		ctx.ui.notify(`Conductor workspace "${name}" not found.`, "error");
		return;
	}

	const sessionId = ws.activeSessionId ?? undefined;

	const reg = loadRegistry();
	const repoName = repoFlag ?? ws.repoName;
	const repoPath = reg[repoName];
	if (!repoPath) {
		ctx.ui.notify(`Repo "${repoName}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}.\nUse: /wt repo add ${repoName} <path>`, "error");
		return;
	}

	const config = loadConfig(repoPath);
	const worktreePath = join(config.rootDir, name);

	if (existsSync(worktreePath)) {
		ctx.ui.notify(`✓ "${name}" already exists (${ws.branch})`, "info");
		return switchToWorktree(pi, name, worktreePath, ctx, { notifyConductorHydration: true });
	}

	ctx.ui.notify(`Fetching branch ${ws.branch}…`, "info");
	await pi.exec("git", ["fetch", "origin", ws.branch], { cwd: repoPath });

	// Check if branch is used by another worktree (e.g. old Conductor worktree)
	const wtList = await pi.exec("git", ["worktree", "list", "--porcelain"], { cwd: repoPath });
	if (wtList.code === 0 && wtList.stdout) {
		let conflictPath: string | null = null;
		let currentWtPath = "";
		for (const line of wtList.stdout.split("\n")) {
			if (line.startsWith("worktree ")) currentWtPath = line.slice(9);
			if (line.startsWith("branch ") && line.slice(7) === `refs/heads/${ws.branch}`) {
				if (currentWtPath !== repoPath) conflictPath = currentWtPath;
			}
		}
		if (conflictPath) {
			const ok = await ctx.ui.confirm("Branch conflict",
				`"${ws.branch}" is checked out at:\n${conflictPath}\n\nRemove old worktree and continue?`);
			if (!ok) { ctx.ui.notify("Cancelled.", "info"); return; }
			await pi.exec("git", ["worktree", "remove", "--force", conflictPath], { cwd: repoPath });
			ctx.ui.notify(`Removed old worktree: ${conflictPath}`, "info");
		}
	}

	mkdirSync(config.rootDir, { recursive: true });
	const localCheck = await pi.exec("git", ["rev-parse", "--verify", ws.branch], { cwd: repoPath });
	const addArgs = localCheck.code === 0
		? ["worktree", "add", worktreePath, ws.branch]
		: ["worktree", "add", "-b", ws.branch, worktreePath, `origin/${ws.branch}`];

	const addR = await pi.exec("git", addArgs, { cwd: repoPath });
	if (addR.code !== 0) {
		ctx.ui.notify(`git worktree add failed: ${addR.stderr?.trim().slice(0, 300)}`, "error");
		return;
	}

	writeMeta(worktreePath, {
		name, branch: ws.branch, baseBranch: config.baseBranch,
		createdAt: Date.now(), note: ws.prTitle ?? "Resumed from Conductor",
	});

	if (sessionId) {
		ctx.ui.notify("Extracting session context…", "info");
		const context = await buildResumeContext(pi, ws, sessionId, repoPath);
		const contextDir = join(worktreePath, ".pi");
		mkdirSync(contextDir, { recursive: true });
		writeFileSync(join(contextDir, "conductor-context.md"), context);
	}

	ctx.ui.notify(`✓ ${name} resumed (${ws.branch})${ws.prTitle ? ` — ${ws.prTitle}` : ""}`, "info");

	if (config.setupScript) {
		ctx.ui.notify("Running setup…", "info");
		const setupR = await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath });
		if (setupR.code !== 0) ctx.ui.notify(`Setup failed (code ${setupR.code}).`, "warning");
	}

	return switchToWorktree(pi, name, worktreePath, ctx, { notifyConductorHydration: true });
}

async function resolveSessionsWorktree(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext, overrideCwd?: string): Promise<{ wtName: string; wtPath: string } | null> {
	const tokens = tokenize(args);
	const target = tokens[0];

	if (overrideCwd) {
		const meta = readMeta(overrideCwd);
		return { wtName: target || meta?.name || basename(overrideCwd), wtPath: overrideCwd };
	}

	if (!target) {
		const currentRoot = await findRepoRoot(pi, ctx.cwd) ?? ctx.cwd;
		const meta = readMeta(currentRoot);
		return { wtName: meta?.name ?? basename(currentRoot), wtPath: currentRoot };
	}

	let repoRoot: string;
	let wtName: string;
	if (target.includes("/")) {
		const slashIdx = target.indexOf("/");
		const repoName = target.slice(0, slashIdx);
		wtName = target.slice(slashIdx + 1);
		const reg = loadRegistry();
		if (!reg[repoName]) {
			ctx.ui.notify(`Repo "${repoName}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}`, "error");
			return null;
		}
		repoRoot = reg[repoName];
	} else {
		const resolved = await resolveRepoRoot(pi, ctx);
		if (!resolved) return null;
		repoRoot = resolved;
		wtName = target;
	}

	const config = loadConfig(repoRoot);
	const wtPath = join(config.rootDir, wtName);
	if (!existsSync(wtPath)) {
		ctx.ui.notify(`Worktree "${wtName}" not found at ${wtPath}`, "error");
		return null;
	}
	return { wtName, wtPath };
}

async function handleSessions(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext, overrideCwd?: string) {
	const resolved = await resolveSessionsWorktree(pi, args, ctx, overrideCwd);
	if (!resolved) return;
	ctx.ui.notify("/wt sessions는 /wt switch의 세션 선택 흐름으로 통합되었습니다.", "info");
	return switchToWorktree(pi, resolved.wtName, resolved.wtPath, ctx, { notifyConductorHydration: true });
}

// ─── Subcommand dispatch ───────────────────────────────────────────────────

async function handleWt(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	const trimmed = args.trim();
	if (!trimmed) {
		const t = ctx.ui.theme;
		ctx.ui.notify([
			t.fg("accent", "Usage:"),
			`  ${t.fg("warning", "/wt new")} ${t.fg("borderAccent", "[name] [--repo <name>] [--hotfix|--hotfeature|--from <branch>] [--ticket PROJ-123] [--carry-context|--minimal-context] — 생성 후 현재 panel에서 계속")}`,
			`  ${t.fg("warning", "/wt fork")} ${t.fg("borderAccent", "[name] [--context-file <path>] [--repo <name>] [--hotfix|--from <branch>] [--minimal-context] — full transcript + 현재 panel/새 탭/오른쪽 panel 선택")}`,
			`  ${t.fg("warning", "/wt switch")} ${t.fg("borderAccent", "<name> | <repo>/<name>  — 워크트리 선택 후 세션 선택")}`,
			`  ${t.fg("warning", "/wt resume")} ${t.fg("borderAccent", "<conductor-workspace>  — Conductor 워크스페이스 전체 세션 복원")}`,
			`  ${t.fg("warning", "/wt bootstrap")} ${t.fg("borderAccent", "[status|--backend|--frontend|--all|--executor]  — profile 기반 의존성 AI orchestrator/worker 준비")}`,
			`  ${t.fg("warning", "/wt list")} ${t.fg("borderAccent", "[--all]  \u2014 \uc6cc\ud06c\ud2b8\ub9ac \ubaa9\ub85d")}`,
			`  ${t.fg("warning", "/wt rm")} ${t.fg("borderAccent", "<name> [--force]  \u2014 \uc6cc\ud06c\ud2b8\ub9ac \uc0ad\uc81c")}`,
			`  ${t.fg("warning", "/wt prune")} ${t.fg("borderAccent", "[--repo <name>|--all] [--dry-run] [--yes]  — 머지가 끝난 worktree와 로컬 브랜치 정리")}`,
			`  ${t.fg("warning", "/wt repo")} ${t.fg("borderAccent", "[list|add|rm|rename]  \u2014 \ub808\ud3ec \ub4f1\ub85d \uad00\ub9ac")}`,
			`  ${t.fg("warning", "/wt config")} ${t.fg("borderAccent", "[show|init]  \u2014 \uc124\uc815 \ud655\uc778/\ucd08\uae30\ud654")}`,
			`  ${t.fg("border", "Ctrl+W — 워크트리 대시보드 단축키")}`,
		].join("\n"), "info");
		return;
	}

	const spaceIdx = trimmed.indexOf(" ");
	const sub = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
	const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);

	switch (sub) {
		case "new": return handleNew(pi, rest, ctx);
		case "fork": return handleCommandFork(pi, rest, ctx);
		case "list": case "ls": return handleList(pi, rest, ctx);
		case "rm": case "remove": return handleRemove(pi, rest, ctx);
		case "prune": return handlePrune(pi, rest, ctx);
		case "switch": case "sw": return handleSwitch(pi, rest, ctx);
		case "repo": return handleRepo(pi, rest, ctx);
		case "config": return handleConfig(pi, rest, ctx);
		case "resume": return handleResume(pi, rest, ctx);
		case "bootstrap": case "deps": return handleBootstrap(pi, rest, ctx);
		case "sessions": case "ss": return handleSessions(pi, rest, ctx);
		default:
			ctx.ui.notify(`Unknown subcommand: ${sub}. Try /wt for help.`, "error");
	}
}

// ─── Extension entry ───────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	installRequestSessionSwitchPatch();
	registerWorkspacePanelActivationReceiver(pi);
	const configuredRepoLabel = profiledRepoLabel();
	pi.registerCommand("wt", {
		description: "Git worktree management — create/list/switch/remove parallel workspaces",
		handler: (args, ctx) => handleWt(pi, args, ctx),
	});

	registerWorktreeDashboardShortcut(pi, async (ctx) => {
		await handleWt(pi, "switch", ctx);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const prompt = dependencyBootstrapPrompt(event, bootstrapSessionEntries(ctx));
		if (prompt === undefined) return undefined;
		const postCreate = await resolvePostCreateBootstrapRequest(pi, ctx);
		const result = await ensureDependencyBootstrapWorker(pi, ctx, prompt, postCreate
			? { domains: postCreate.domains, reason: "post-create-ready", repoRoot: postCreate.repoRoot }
			: {});
		if (postCreate && result.state !== "not-company-repo" && result.state !== "not-implementation") {
			markPostCreateBootstrapConsumed(ctx, postCreate, result.state);
		}
		if (!result.systemNote) return undefined;
		// 진행 중일 때만 있는 안내라 시스템 프롬프트에 넣으면 나타날 때와 사라질 때 모두 provider 캐시가 깨진다.
		return {
			message: {
				customType: "worktree-dependency-bootstrap",
				content: `WORKTREE DEPENDENCY BOOTSTRAP:\n${result.systemNote}\nDo not rerun installs manually unless the bootstrap executor/subagent failed or validation still cannot find required tools.`,
				display: result.state === "failed-to-start",
			},
		};
	});

	pi.registerTool({
		name: "worktree_create",
		label: "Create Worktree",
		description: `Create a fresh git worktree for code changes. Use only when no investigation/planning context needs to be carried into configured protected repos (${configuredRepoLabel}).`,
		promptSnippet: `Create a fresh git worktree for code changes in configured protected repos (${configuredRepoLabel}). Required before editing files there only when context carry is not needed.`,
		promptGuidelines: [
			"Before any worktree creation, classify: investigation vs implementation, context-carry needed vs fresh, and (only in repos with a separate production branch) development vs production/hotfix base.",
			"Use worktree_create only when the user explicitly authorized a new worktree and wants a fresh implementation session with no valuable investigation/planning context. A branch-only or general implementation request is not worktree authorization. If context exists, use worktree_fork instead.",
			`worktree_create may run from P0/P1/P2; treat the current panel conversation as the source unless the user explicitly asks to use the parent panel.`,
			"Pass hotfix: true only for hotfix/production work in a repo that keeps a separate production branch (/wt config show reports the branch model); do not create a development-based hotfix branch there. Trunk repos deploy from one base branch, so hotfix is ignored and the worktree is created from that base.",
			`Use worktree_create before editing files in configured protected repos (${configuredRepoLabel}) when a new worktree is actually needed. Do not manually run git worktree add.`,
			"worktree_create never asks where to open. Set openTarget from the user's meaning, or omit it to open the right panel. 새 탭·오른쪽 패널 preserve the current panel, open the exact target session/cwd, and wait for READY before continuation. 현재 패널 switches this panel to the target session only after the current response ends; when the result says so, briefly tell the user and end the turn without starting the worktree work here. An activation failure is BLOCKED and never silently substitutes another target.",
		],
		parameters: Type.Object({
			repo: Type.Optional(Type.String({ description: `Registered repo name (configured examples: ${configuredRepoLabel}). Auto-detected if omitted.` })),
			name: Type.Optional(Type.String({ description: "Worktree name. Auto-generated if omitted." })),
			ticket: Type.Optional(Type.String({ description: "Issue/ticket key (e.g. 'PROJ-123')" })),
			note: Type.Optional(Type.String({ description: "Short description of the work" })),
			hotfix: Type.Optional(Type.Boolean({ description: "Branch from the production branch in repos that keep one. Ignored in trunk repos, which always branch from the base branch." })),
			openTarget: workspaceOpenTargetParameter,
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const repoName = params.repo;
			const reg = loadRegistry();

			let repoRoot: string | null = null;
			if (repoName) {
				repoRoot = reg[repoName] ?? null;
				if (!repoRoot) {
					throw new Error(`Repo "${repoName}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}. Use /wt repo add ${repoName} <path> first.`);
				}
			} else {
				const names = Object.keys(reg).filter(n => existsSync(reg[n]));
				if (names.length === 0) throw new Error("No repos registered. Use /wt repo add <name> <path> first.");
				if (names.length === 1) repoRoot = reg[names[0]];
				else throw new Error(`Multiple repos registered: ${names.join(", ")}. Pass repo parameter explicitly.`);
			}

			if (!existsSync(repoRoot)) throw new Error(`Repo path missing: ${repoRoot}`);

			notifyWorktreeCreationPanelNotice(repoRoot, ctx);
			const config = loadConfig(repoRoot);
			const branchPlan = planWorktreeBranch(config, { hotfix: Boolean(params.hotfix), note: params.note }, "worktree_create");
			if (!branchPlan.ok) throw new Error(branchPlan.reason);
			const sourceSessionFile = getSessionFileFromContext(ctx);
			if (!sourceSessionFile || !existsSync(sourceSessionFile)) {
				return {
					content: [{ type: "text", text: "BLOCKED: source Pi session provenance가 없어 worktree_create를 시작하지 않습니다." }],
					details: { blocked: true, action: "worktree_create", reason: "missing source session provenance", noWorktreeCreated: true },
				};
			}

			notifyBranchPlan(ctx, branchPlan);
			const { baseBranch, prefix } = branchPlan;
			const target = await resolveToolOpenTarget(ctx, {
				toolName: "worktree_create",
				toolCallId,
				openTarget: params.openTarget,
				contextMode: "clean",
			});
			if ("blockedText" in target) {
				return {
					content: [{ type: "text", text: target.blockedText }],
					details: { blocked: true, action: "worktree_create", reason: target.reason, noWorktreeCreated: true },
				};
			}
			const { openTarget, contract } = target;
			autoRegister(repoRoot);
			const { name, worktreePath, branchName } = await createNamedWorktree(pi, {
				repoRoot, rootDir: config.rootDir, baseBranch, prefix, ticket: params.ticket,
				name: params.name, namingScheme: config.namingScheme, signal,
				onProgress: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
			});
			contract.continuation = defaultWorktreeContinuation("create-tool", { name, branch: branchName, ticket: params.ticket, note: params.note });

			writeMeta(worktreePath, {
				name,
				branch: branchName,
				baseBranch,
				createdAt: Date.now(),
				ticket: params.ticket,
				note: params.note,
			});
			const framePromotion = promotePlanningFrameToWorktree(worktreePath, readMeta(worktreePath) ?? {
				name,
				branch: branchName,
				baseBranch,
				createdAt: Date.now(),
				ticket: params.ticket,
				note: params.note,
			});

			if (config.setupScript) {
				onUpdate?.({
					content: [{ type: "text", text: `Running setup: ${config.setupScript}…` }],
					details: {},
				});
				await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath, signal });
			}

			const session = createWorktreeSession(ctx, worktreePath, { sessionName: `${name} (${branchName})` });
			recordWorktreeContextMeta(worktreePath, "clean", session);
			const frameText = framePromotionSummary(framePromotion);
			if (openTarget === "current") {
				const followUp = currentPanelNewContinuation(ctx, { name, branch: branchName, ticket: params.ticket, note: params.note });
				contract.continuation = workspaceContinuationFromFollowUp(followUp, contract.continuation!);
				const switched = await activateCreatedWorktreeInCurrentPanel(ctx, {
					timing: "after-turn",
					sessionFile: session.sessionFile,
					name,
					worktreePath,
					contextLabel: framePromotionContextLabel(framePromotion),
					contract,
					followUp,
				});
				return currentPanelToolResult("worktree_create", switched, {
					summary: `✓ Worktree "${name}" created (${branchName}) at ${worktreePath}.${frameText}`,
					path: worktreePath,
					sessionFile: session.sessionFile,
					details: { name, branch: branchName, path: worktreePath, contract, framePromotion },
				});
			}
			const activation = await activateWorkspaceInNewPanel(pi, ctx, {
				contract,
				cwd: worktreePath,
				sessionFile: session.sessionFile,
				sourceSessionFile,
				title: `${name} (${branchName})`,
			});
			if (activation.status === "activated") {
				recordActivatedWorktree(worktreePath, contract, session.sessionFile, activation);
				return {
					content: [{ type: "text", text: `✓ Worktree "${name}" created (${branchName}) at ${worktreePath}.${frameText} 새 panel ${activation.panelLabel} (${contract.placement})에서 READY/continuation을 확인했습니다.${activation.anchorNote ? ` ${activation.anchorNote}` : ""}` }],
					details: { name, branch: branchName, path: worktreePath, activatedInNewPanel: true, activationTarget: "new-panel", contract, activation, framePromotion },
				};
			}

			if (activation.status === "pending") {
				return {
					content: [{ type: "text", text: pendingActivationText("created", { name, branchName, worktreePath }, activation) }],
					details: { name, branch: branchName, path: worktreePath, activatedInNewPanel: true, activationPending: true, activationTarget: "new-panel", contract, activation, framePromotion },
				};
			}

			if (!activation.safeToDeleteTarget) {
				return {
					content: [{ type: "text", text: `BLOCKED: worktree_create panel activation 실패 — ${activation.reason}. ${preservedActivationTargetSummary(activation, worktreePath, session.sessionFile)}` }],
					details: { name, branch: branchName, path: worktreePath, blocked: true, activatedInNewPanel: false, activationTarget: "new-panel", contract, activation, targetPreserved: true, framePromotion },
				};
			}
			const sessionCleanup = cleanupCreatedSessionFile(session.sessionFile);
			const cleanup = await cleanupCreatedWorktree(pi, repoRoot, worktreePath, branchName);
			return {
				content: [{ type: "text", text: `BLOCKED: worktree_create panel activation 실패 — ${activation.reason}. ${cleanupSummary(cleanup)}. session: ${sessionCleanup.removed ? "removed" : sessionCleanup.error}` }],
				details: { name, branch: branchName, path: worktreePath, blocked: true, activatedInNewPanel: false, activationTarget: "new-panel", contract, activation, cleanup, sessionCleanup, framePromotion },
			};
		},
	});

	pi.registerTool({
		name: "worktree_switch",
		label: "Switch Worktree",
		description: "Switch the current panel to an existing git worktree session. Lists available worktrees if name is omitted.",
		promptSnippet: "Explicitly switch the current panel to an existing worktree session, or list available worktrees.",
		promptGuidelines: ["worktree_switch is the explicit current-panel activation path. It never creates a worktree or opens a sibling panel."],
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Worktree name to switch to. Omit to list available worktrees." })),
			repo: Type.Optional(Type.String({ description: `Registered repo name (configured examples: ${configuredRepoLabel}). Auto-detected if only one repo registered.` })),
		}),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const reg = loadRegistry();

			let repoRoot: string | null = null;
			if (params.repo) {
				repoRoot = reg[params.repo] ?? null;
				if (!repoRoot) throw new Error(`Repo "${params.repo}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}`);
			} else {
				const names = Object.keys(reg).filter(n => existsSync(reg[n]));
				if (names.length === 0) throw new Error("No repos registered.");
				if (names.length === 1) repoRoot = reg[names[0]];
				else throw new Error(`Multiple repos registered: ${names.join(", ")}. Pass repo parameter.`);
			}

			const config = loadConfig(repoRoot);
			const worktrees = listExistingWorktrees(config.rootDir);

			if (!params.name) {
				if (worktrees.length === 0) {
					return { content: [{ type: "text", text: "No worktrees found. Use worktree_create to make one." }], details: {} };
				}
				const lines = worktrees.map(w => {
					const status = w.meta?.status ?? "active";
					const ticket = w.meta?.ticket ? ` [${w.meta.ticket}]` : "";
					const note = w.meta?.note ? ` — ${w.meta.note.slice(0, 50)}` : "";
					return `- ${w.name} (${status}) ${w.branch}${ticket}${note}`;
				});
				return { content: [{ type: "text", text: `Available worktrees:\n${lines.join("\n")}` }], details: { worktrees: worktrees.map(w => w.name) } };
			}

			const target = worktrees.find(w => w.name === params.name);
			if (!target) throw new Error(`Worktree "${params.name}" not found. Available: ${worktrees.map(w => w.name).join(", ") || "(none)"}`);

			const contract = currentPanelSwitchContract(
				ctx,
				"tool",
				"worktree_switch",
				workspaceAuthorizationConsumerId("worktree_switch", toolCallId),
			);
			const activationPlan = await planWorktreeActivation(pi, ctx);
			if (activationPlan.mode === "blocked") {
				return {
					content: [{ type: "text", text: noToolSwitchBlockedText("worktree_switch", activationPlan.reason, target.path) }],
					details: { name: target.name, branch: target.branch, path: target.path, blocked: true, action: "worktree_switch", reason: activationPlan.reason, noSessionSwitched: true, activationTarget: "current-panel", contract },
				};
			}

			const resolved = await resolveSessionFileForWorktree(pi, target.name, target.path, ctx);
			if (!resolved.sessionFile) {
				return {
					content: [{ type: "text", text: `✓ Worktree "${params.name}" (${target.branch})를 찾았습니다. ${toolSwitchFailureText("worktree_switch", resolved.reason, target.path)}` }],
					details: { name: target.name, branch: target.branch, path: target.path, blocked: true, autoSwitched: false, switchReason: resolved.reason, framePromotion: resolved.framePromotion, activationTarget: "current-panel", contract },
				};
			}

			const switchResult = await trySwitchSessionToWorktree(pi, ctx, resolved.sessionFile, target.name, target.path, framePromotionContextLabel(resolved.framePromotion), activationPlan, contract);
			if (switchResult.switched) {
				const activationText = switchResult.mode === "request-switch" ? "현재 패널 전환을 안전 지점에 요청했습니다." : "현재 패널을 전환했습니다.";
				return {
					content: [{ type: "text", text: `✓ Worktree "${params.name}" (${target.branch})로 ${activationText}` }],
					details: { name: target.name, branch: target.branch, path: target.path, autoSwitched: true, activationMode: switchResult.mode, activationTarget: "current-panel", contract, sessionFile: resolved.sessionFile, framePromotion: resolved.framePromotion },
				};
			}

			return {
				content: [{ type: "text", text: `✓ Worktree "${params.name}" (${target.branch})를 찾았습니다. ${toolSwitchFailureText("worktree_switch", switchResult.reason, target.path)}` }],
				details: { name: target.name, branch: target.branch, path: target.path, blocked: true, autoSwitched: false, switchReason: switchResult.reason, activationTarget: "current-panel", contract, sessionFile: resolved.sessionFile, framePromotion: resolved.framePromotion },
			};
		},
	});

	pi.registerTool({
		name: "worktree_fork",
		label: "Fork Worktree",
		description: "Create a new worktree carrying the current session transcript by default. Use minimalContext only for summary-only handoff.",
		promptSnippet: "Create a worktree by forking the current session transcript. Use minimalContext only when the user explicitly wants a lightweight handoff.",
		promptGuidelines: [
			"Before any worktree creation, classify: investigation vs implementation, context-carry needed vs fresh, and (only in repos with a separate production branch) development vs production/hotfix base.",
			"Use worktree_fork only when the user explicitly authorized worktree/fork topology and valuable context exists; the default is full transcript continuity so the new worktree can continue the actual investigation thread. A branch-only request is not authorization.",
			"Use minimalContext: true only when the user explicitly asks for a lightweight/summary-only handoff or when copying the transcript would be clearly harmful.",
			`worktree_fork may run from P0/P1/P2; treat the current panel conversation as the source unless the user explicitly asks to use the parent panel.`,
			"Pass hotfix: true only for hotfix/production work in a repo that keeps a separate production branch (/wt config show reports the branch model); do not create a development-based hotfix branch there. Trunk repos deploy from one base branch, so hotfix is ignored and the worktree is created from that base.",
			"The optional context parameter is an additional transfer note, not a replacement for the full transcript unless minimalContext is true.",
			"worktree_fork never asks where to open. Set openTarget from the user's meaning, or omit it to open the right panel. 새 탭·오른쪽 패널 preserve the current panel, open the exact full-lineage target session/cwd, and wait for READY before continuation. 현재 패널 switches this panel to the full-lineage target session only after the current response ends; when the result says so, briefly tell the user and end the turn without starting the worktree work here. An activation failure is BLOCKED and never silently substitutes another target.",
		],
		parameters: Type.Object({
			context: Type.Optional(Type.String({ description: "Optional compact markdown note to attach in addition to the transcript, or the summary handoff when minimalContext is true." })),
			repo: Type.Optional(Type.String({ description: `Registered repo name (configured examples: ${configuredRepoLabel}). Auto-detected if omitted.` })),
			name: Type.Optional(Type.String({ description: "Worktree name. Auto-generated if omitted." })),
			ticket: Type.Optional(Type.String({ description: "Issue/ticket key (e.g. 'PROJ-123')" })),
			note: Type.Optional(Type.String({ description: "Short description of the work" })),
			hotfix: Type.Optional(Type.Boolean({ description: "Branch from the production branch in repos that keep one. Ignored in trunk repos, which always branch from the base branch." })),
			openTarget: workspaceOpenTargetParameter,
			fullContext: Type.Optional(Type.Boolean({ description: "Compatibility flag. Default true; set false only with minimalContext-style summary handoff." })),
			minimalContext: Type.Optional(Type.Boolean({ description: "Use summary/source-reference handoff instead of copying the full transcript. Default false." })),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const repoName = params.repo;
			const reg = loadRegistry();

			let repoRoot: string | null = null;
			if (repoName) {
				repoRoot = reg[repoName] ?? null;
				if (!repoRoot) throw new Error(`Repo "${repoName}" not registered. Available: ${Object.keys(reg).join(", ") || "(none)"}`);
			} else {
				const names = Object.keys(reg).filter(n => existsSync(reg[n]));
				if (names.length === 0) throw new Error("No repos registered.");
				if (names.length === 1) repoRoot = reg[names[0]];
				else throw new Error(`Multiple repos registered: ${names.join(", ")}. Pass repo parameter explicitly.`);
			}

			if (!existsSync(repoRoot)) throw new Error(`Repo path missing: ${repoRoot}`);

			notifyWorktreeCreationPanelNotice(repoRoot, ctx);
			const config = loadConfig(repoRoot);
			const branchPlan = planWorktreeBranch(config, { hotfix: Boolean(params.hotfix), note: params.note }, "worktree_fork");
			if (!branchPlan.ok) throw new Error(branchPlan.reason);
			const sourceSessionFile = getSessionFileFromContext(ctx);
			if (!sourceSessionFile || !existsSync(sourceSessionFile)) {
				return {
					content: [{ type: "text", text: "BLOCKED: source Pi session provenance가 없어 worktree_fork를 시작하지 않습니다." }],
					details: { blocked: true, action: "worktree_fork", reason: "missing source session provenance", noWorktreeCreated: true },
				};
			}

			notifyBranchPlan(ctx, branchPlan);
			const { baseBranch, prefix } = branchPlan;
			const useFullContext = params.minimalContext ? false : params.fullContext === false ? false : true;
			const useMinimalContext = !useFullContext;
			const target = await resolveToolOpenTarget(ctx, {
				toolName: "worktree_fork",
				toolCallId,
				openTarget: params.openTarget,
				contextMode: useFullContext ? "full" : "clean",
			});
			if ("blockedText" in target) {
				return {
					content: [{ type: "text", text: target.blockedText }],
					details: { blocked: true, action: "worktree_fork", reason: target.reason, noWorktreeCreated: true },
				};
			}
			const { openTarget, contract } = target;
			autoRegister(repoRoot);
			const { name, worktreePath, branchName } = await createNamedWorktree(pi, {
				repoRoot, rootDir: config.rootDir, baseBranch, prefix, ticket: params.ticket,
				name: params.name, namingScheme: config.namingScheme, signal,
				onProgress: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
			});
			contract.continuation = defaultWorktreeContinuation("fork-tool", { name, branch: branchName, ticket: params.ticket, note: params.note });

			writeMeta(worktreePath, {
				name,
				branch: branchName,
				baseBranch,
				createdAt: Date.now(),
				ticket: params.ticket,
				note: params.note,
			});
			const framePromotion = promotePlanningFrameToWorktree(worktreePath, readMeta(worktreePath) ?? {
				name,
				branch: branchName,
				baseBranch,
				createdAt: Date.now(),
				ticket: params.ticket,
				note: params.note,
			});

			const contextNote = params.context?.trim() || null;
			const session = createWorktreeSession(ctx, worktreePath, {
				fullContext: useFullContext,
				contextContent: joinContextParts(
					contextNote,
					useMinimalContext ? buildMinimalContextPack(ctx, "worktree_fork minimalContext") : null,
				),
				fallbackContextOnFullFailure: useFullContext ? buildMinimalContextPack(ctx, "worktree_fork fallback") : null,
				sessionName: `${name} (${branchName})`,
			});
			const contextFailure = fullContextFailure(useFullContext, session);
			if (contextFailure) {
				const sessionCleanup = cleanupCreatedSessionFile(session.sessionFile);
				const cleanup = await cleanupCreatedWorktree(pi, repoRoot, worktreePath, branchName);
				return {
					content: [{ type: "text", text: `BLOCKED: worktree_fork ${contextFailure}. ${cleanupSummary(cleanup)}. session: ${sessionCleanup.removed ? "removed" : sessionCleanup.error}` }],
					details: { name, branch: branchName, path: worktreePath, blocked: true, noWorktreeCreated: cleanup.worktreeRemoved, contract, cleanup, sessionCleanup, framePromotion },
				};
			}
			const contextMode = selectContextMode(session, useFullContext, useMinimalContext);
			recordWorktreeContextMeta(worktreePath, contextMode, session);
			warnIfFullContextFallback(ctx, useFullContext, session);

			if (config.setupScript) {
				onUpdate?.({
					content: [{ type: "text", text: `Running setup: ${config.setupScript}…` }],
					details: {},
				});
				await pi.exec("bash", ["-lc", config.setupScript], { cwd: worktreePath, signal });
			}

			const frameText = framePromotionSummary(framePromotion);
			const contextLength = params.context?.length ?? 0;
			if (openTarget === "current") {
				const followUp = defaultCurrentPanelContinuation("fork", { name, branch: branchName, ticket: params.ticket, note: params.note });
				contract.continuation = workspaceContinuationFromFollowUp(followUp, contract.continuation!);
				const switched = await activateCreatedWorktreeInCurrentPanel(ctx, {
					timing: "after-turn",
					sessionFile: session.sessionFile,
					name,
					worktreePath,
					contextLabel: `${contextModeLabel(contextMode)}${framePromotionContextLabel(framePromotion)}`,
					contract,
					followUp,
				});
				return currentPanelToolResult("worktree_fork", switched, {
					summary: `✓ Worktree "${name}" forked (${branchName}) at ${worktreePath}. Context: ${contextMode}${contextLength ? `, note ${contextLength} chars` : ""}.${frameText}`,
					path: worktreePath,
					sessionFile: session.sessionFile,
					details: { name, branch: branchName, path: worktreePath, contextLength, contextMode, contract, framePromotion },
				});
			}
			const activation = await activateWorkspaceInNewPanel(pi, ctx, {
				contract,
				cwd: worktreePath,
				sessionFile: session.sessionFile,
				sourceSessionFile,
				title: `${name} (${branchName})`,
			});
			if (activation.status === "activated") {
				recordActivatedWorktree(worktreePath, contract, session.sessionFile, activation);
				return {
					content: [{ type: "text", text: `✓ Worktree "${name}" forked (${branchName}) at ${worktreePath}. Context: ${contextMode}${contextLength ? `, note ${contextLength} chars` : ""}.${frameText} 새 panel ${activation.panelLabel} (${contract.placement})에서 READY/continuation을 확인했습니다.${activation.anchorNote ? ` ${activation.anchorNote}` : ""}` }],
					details: { name, branch: branchName, path: worktreePath, contextLength, contextMode, activatedInNewPanel: true, activationTarget: "new-panel", contract, activation, framePromotion },
				};
			}

			if (activation.status === "pending") {
				return {
					content: [{ type: "text", text: pendingActivationText("forked", { name, branchName, worktreePath }, activation) }],
					details: { name, branch: branchName, path: worktreePath, contextLength, contextMode, activatedInNewPanel: true, activationPending: true, activationTarget: "new-panel", contract, activation, framePromotion },
				};
			}

			if (!activation.safeToDeleteTarget) {
				return {
					content: [{ type: "text", text: `BLOCKED: worktree_fork panel activation 실패 — ${activation.reason}. ${preservedActivationTargetSummary(activation, worktreePath, session.sessionFile)}` }],
					details: { name, branch: branchName, path: worktreePath, contextLength, contextMode, blocked: true, activatedInNewPanel: false, activationTarget: "new-panel", contract, activation, targetPreserved: true, framePromotion },
				};
			}
			const sessionCleanup = cleanupCreatedSessionFile(session.sessionFile);
			const cleanup = await cleanupCreatedWorktree(pi, repoRoot, worktreePath, branchName);
			return {
				content: [{ type: "text", text: `BLOCKED: worktree_fork panel activation 실패 — ${activation.reason}. ${cleanupSummary(cleanup)}. session: ${sessionCleanup.removed ? "removed" : sessionCleanup.error}` }],
				details: { name, branch: branchName, path: worktreePath, contextLength, contextMode, blocked: true, activatedInNewPanel: false, activationTarget: "new-panel", contract, activation, cleanup, sessionCleanup, framePromotion },
			};
		},
	});

	pi.on("before_agent_start", async (event: any) => {
		const cwd: string = event.systemPromptOptions?.cwd ?? process.cwd();
		const contextFile = join(cwd, ".pi", "conductor-context.md");
		if (!existsSync(contextFile)) return {};
		try {
			const content = readFileSync(contextFile, "utf8");
			renameSync(contextFile, contextFile.replace(".md", ".loaded.md"));
			return {
				message: { customType: "conductor-resume", content: `## 이전 Conductor 세션 컨텍스트\n\n${content}`, display: true },
			};
		} catch { return {}; }
	});
}

export const __worktreeForTests = { collectBootstrapChangedPaths };
