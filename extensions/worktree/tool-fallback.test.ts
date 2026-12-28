import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");

function between(start: string, end: string): string {
	const startIndex = source.indexOf(start);
	const endIndex = source.indexOf(end, startIndex + start.length);
	assert.ok(startIndex >= 0, `missing start marker: ${start}`);
	assert.ok(endIndex > startIndex, `missing end marker: ${end}`);
	return source.slice(startIndex, endIndex);
}

const commandNew = between("async function handleNew", "async function listOneRepo");
const commandFork = between("async function handleCommandFork", "async function handleWorkflowFork");
const workflowFork = between("async function handleWorkflowFork", "export async function runWorktreeForkFromCommandContext");
const createTool = between('name: "worktree_create"', 'name: "worktree_switch"');
const switchTool = between('name: "worktree_switch"', 'name: "worktree_fork"');
const forkTool = source.slice(source.indexOf('name: "worktree_fork"'));

test("worktree tools do not expose switch-command or absolute-path fallback", () => {
	assert.doesNotMatch(source, /대체 전환 명령/);
	assert.doesNotMatch(source, /에디터에 준비했습니다/);
	assert.doesNotMatch(source, /prefillSwitchCommand/);
	assert.doesNotMatch(source, /switchCommand/);
	assert.doesNotMatch(source, /setEditorText\([^)]*\/wt switch/);
});

test("slash /wt new stays direct while /wt fork branches activation only after creation", () => {
	assert.match(commandNew, /switchSessionToWorktree/);
	assert.doesNotMatch(commandNew, /chooseNewPanelPlacement|buildNewPanelActivationContract|activateWorkspaceInNewPanel/);
	assert.doesNotMatch(commandNew, /cleanupCreatedWorktree|fullContextFailure/);

	assert.match(commandFork, /chooseWorkspaceOpenTarget/);
	assert.match(commandFork, /activateCreatedWorktreeInCurrentPanel/);
	assert.match(commandFork, /activateWorkspaceInNewPanel/);
	assert.match(commandFork, /defaultCurrentPanelContinuation/);
	assert.match(commandFork, /fullContext: useFullContext/);
	assert.doesNotMatch(commandFork, /cleanupCreatedWorktree|fullContextFailure/);

	assert.match(workflowFork, /buildNewPanelActivationContract/);
	assert.match(workflowFork, /activateWorkspaceInNewPanel/);
	assert.match(workflowFork, /workspaceContinuationFromFollowUp/);
	assert.doesNotMatch(workflowFork, /switchSessionToWorktree/);
});

test("worktree_create and worktree_fork tools take openTarget without asking and switch the current panel only after the turn", () => {
	const resolver = between("async function resolveToolOpenTarget", "function currentPanelToolResult");
	assert.match(resolver, /input\.openTarget \?\? DEFAULT_AGENT_OPEN_TARGET/);
	assert.doesNotMatch(resolver, /chooseWorkspaceOpenTarget|open target not selected/);
	assert.match(resolver, /openTarget === "current" && !hasRequestedSessionSwitchApi\(ctx\)/);
	assert.match(resolver, /authorizationConsumerId: workspaceAuthorizationConsumerId\(input\.toolName, input\.toolCallId\)/);
	assert.match(resolver, /currentPanelActivationContract\(ctx, contractInput\)/);
	assert.match(resolver, /buildNewPanelActivationContract\(\{ \.\.\.contractInput, ctx, placement: openTarget \}\)/);
	const toolResult = between("function currentPanelToolResult", "function getProfiledWorktreeRepos");
	assert.match(toolResult, /새 panel로 대신 열지 않았습니다/);
	assert.match(toolResult, /이 응답이 끝나면 현재 패널을/);
	for (const block of [createTool, forkTool]) {
		assert.match(block, /resolveToolOpenTarget\(ctx, \{[\s\S]*?openTarget: params\.openTarget,/);
		assert.match(block, /openTarget: workspaceOpenTargetParameter/);
		assert.match(block, /activateCreatedWorktreeInCurrentPanel\(ctx, \{\s*timing: "after-turn"/);
		assert.match(block, /activateWorkspaceInNewPanel/);
		assert.match(block, /activationTarget: "new-panel"/);
		assert.match(block, /never asks where to open/);
		assert.doesNotMatch(block, /trySwitchSessionToWorktree|timing: "now"|must ask for a new panel placement/);
		assert.ok(block.indexOf('if (openTarget === "current")') < block.indexOf("activateWorkspaceInNewPanel("));
	}
	assert.match(switchTool, /currentPanelSwitchContract\(/);
	assert.match(switchTool, /workspaceAuthorizationConsumerId\("worktree_switch", toolCallId\)/);
	assert.match(switchTool, /planWorktreeActivation/);
	assert.match(switchTool, /trySwitchSessionToWorktree/);
	assert.match(switchTool, /activationTarget: "current-panel"/);
});

test("target READY gates create-specific bootstrap before workflow continuation", () => {
	assert.match(source, /registerWorkspacePanelActivationReceiver\(pi\)/);
	assert.match(source, /resolvePostCreateBootstrapRequest\(pi, ctx\)/);
	assert.match(source, /domains: postCreate\.domains, reason: "post-create-ready"/);
	assert.match(source, /markPostCreateBootstrapConsumed\(ctx, postCreate, result\.state\)/);
	assert.match(source, /새 panel.*READY\/continuation/);
	assert.match(source, /A branch-only or general implementation request is not worktree authorization/);
	assert.match(source, /A branch-only request is not authorization/);
});

test("read-only PR review workspaces skip automatic dependency bootstrap", () => {
	assert.match(source, /existsSync\(join\(repoRoot, "\.pi", "pr-review\.json"\)\)/);
	assert.match(source, /return \{ repoRoot, state: "not-implementation" \}/);
});

test("creation failure cleans only a confirmed-closed target and preserves child-owned artifacts", () => {
	assert.match(source, /function cleanupCreatedWorktree/);
	assert.match(source, /function cleanupCreatedSessionFile/);
	assert.match(source, /function preservedActivationTargetSummary/);
	assert.match(source, /\["worktree", "remove", "--force", worktreePath\]/);
	assert.match(source, /\["branch", "-D", branchName\]/);
	for (const block of [workflowFork, createTool, forkTool]) {
		assert.match(block, /activation\.status === "pending"/);
		assert.ok(block.indexOf('activation.status === "pending"') < block.indexOf("if (!activation.safeToDeleteTarget)"), "느린 기동은 정리보다 먼저 걸러야 한다");
		assert.match(block, /if \(!activation\.safeToDeleteTarget\)/);
		assert.match(block, /preservedActivationTargetSummary/);
		assert.match(block, /cleanupCreatedSessionFile/);
		assert.match(block, /cleanupCreatedWorktree/);
		assert.ok(block.indexOf("safeToDeleteTarget") < block.lastIndexOf("cleanupCreatedSessionFile"));
		assert.doesNotMatch(block, /switchSessionToWorktree/);
	}
	assert.match(commandNew, /switchSessionToWorktree/);
	assert.match(commandFork, /activateCreatedWorktreeInCurrentPanel/);
	for (const block of [commandNew, commandFork]) assert.doesNotMatch(block, /safeToDeleteTarget|cleanupCreatedWorktree/);
});

test("clean and full sessions preserve source lineage without mutating the source file", () => {
	assert.match(source, /createEmptySessionFile\(worktreePath, source\.file\)/);
	assert.match(source, /SessionManager\.forkFrom\(source\.file, worktreePath\)/);
	assert.match(source, /parentSession,/);
	assert.match(source, /function fullContextFailure/);
	for (const block of [workflowFork, forkTool]) {
		assert.match(block, /fullContextFailure/);
		assert.match(block, /cleanupCreatedSessionFile/);
		assert.match(block, /cleanupCreatedWorktree/);
	}
	for (const block of [commandNew, commandFork]) {
		assert.doesNotMatch(block, /fullContextFailure|cleanupCreatedSessionFile|cleanupCreatedWorktree/);
	}
});
