import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { parseSubagentCommandVerb } from "../subagent/cli.ts";
import { singleCommitApprovalPrompt } from "../tui-ask/index.ts";
import { stagedDiffSummary, type StagedDiffSummary } from "./commit-scope.ts";
import { latestAgentRequest, readAgentStartInput } from "../utils/agent-start-input.ts";
import { loadWorkflowGuardProfiles, loadWorktreeRepoProfiles, type WorktreeRepoProfile } from "../utils/private-profiles.ts";
import {
	appendWorkspaceAuthorizationEvent,
	consumeWorkspaceAuthorization,
	createWorkspaceAuthorizationEvent,
	deriveWorkspaceAuthorization,
	restoreWorkspaceAuthorization,
	type WorkspaceAction,
	type WorkspaceAuthorizationEvent,
	type WorkspaceAuthorizationProvenance,
	type WorkspaceAuthorizationScope,
	workspaceAuthorizationConsumerId,
	workspaceAuthorizationReason,
	workspaceAuthorizationStateEntry,
	WORKSPACE_AUTHORIZATION_ENTRY_TYPE,
	WORKSPACE_AUTHORIZATION_TTL_MS,
} from "../utils/workspace-activation-contract.ts";
import { formatWorkContextCard, gateWorkContext, loadOrDeriveWorkContext, type WorkContextCard, type WorkContextGateResult } from "../utils/work-context.ts";
import { worktreeContinuationKind } from "../utils/worktree-continuation.ts";
import { resolveRepoBranchContext } from "../worktree/branch-model.ts";

type Intent = "answer" | "investigate" | "implement" | "hotfix" | "verify_report" | "audit" | "ship" | "knowledge" | "status_note" | "unknown";
type WorkflowWeight = "none" | "light" | "standard" | "full";

interface AdaptiveThinkingEscalation {
	previousLevel: "xhigh";
	targetLevel: "max";
	reason: "explicit max request" | "architecture decision" | "security-sensitive reasoning" | "concurrency reasoning" | "difficult incident analysis" | "failed xhigh retry";
	startedAt: string;
}

interface RequestAuthority {
	id: string;
	kind: "user" | "command";
	cwd: string;
	prompt: string;
	mutationHint: boolean;
}

interface SemanticAssessment {
	requestId: string;
	intent?: Intent;
	weight?: WorkflowWeight;
	authorization?: Pick<WorkspaceAuthorizationScope, "toolName" | "input"> & { base?: "production" | "development" | "pr-head" };
	reason: string;
	expiresAt: string;
	consumedBy?: string;
}

interface GuardState {
	request?: RequestAuthority;
	assessment?: SemanticAssessment;
	commitApproval?: { requestId: string; cwd: string; identity: string; expiresAt: string; sourceId: string; consumedBy?: string };
	prompt: string;
	intent: Intent;
	weight: WorkflowWeight;
	explicitHeavy: boolean;
	explicitMutation: boolean;
	// 사용자가 "실행하지 말고", "원인만 조사"처럼 실행·변경을 직접 막은 경우. 분류 추정(investigate)과 구분한다.
	explicitReadOnly?: boolean;
	explicitSingleCommit: boolean;
	explicitCommitPushOnly: boolean;
	explicitPrAction: boolean;
	explicitIssueAction: boolean;
	explicitExternalPublish: boolean;
	auditRequired: boolean;
	sqlReview: boolean;
	detachedArtifactTask: boolean;
	continuationScope?: "learning" | "review";
	mixedRequest: boolean;
	parallelInvestigationSuggested: boolean;
	summary: string;
	continuationCue: boolean;
	followUpCorrection: boolean;
	largeWorkObserved: boolean;
	largeWorkBasis?: string;
	trustedInternalPullRequestRepository?: string;
	// 턴 시작 시 게시 대상 저장소를 알 수 없을 때, 실제 명령에서 신뢰로 판정될 저장소 범위
	externalPublishTargetUnknown?: string;
	workspaceAuthorization: WorkspaceAuthorizationProvenance;
	// 요청 시작 시점의 권한 이벤트 수. 이후 이벤트가 이번 요청 안에서 내린 선택·허용이다.
	workspaceEventBaseline?: number;
	// worktree fork로 넘어온 자식 세션이 같은 요청을 이어가는 턴이다.
	forkedContinuation?: boolean;
	createdAt: string;
	sessionFile?: string;
}

interface AuditEntry {
	date: string;
	title: string;
	text: string;
	score: number;
}

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = dirname(dirname(EXTENSION_DIR));
const HISTORY_FILE = join(PACKAGE_ROOT, "docs", "pilee-history.md");
const MAX_GUARD_STATES = 80;
const SEMANTIC_ASSESSMENT_ENTRY_TYPE = "workflow-guard-assessment";

const guardBySession = new Map<string, GuardState>();
const lightPushDoneBySession = new Map<string, boolean>();
const packageResolveFailuresBySession = new Map<string, Map<string, { count: number; packages: string[] }>>();
const validationFailuresBySession = new Map<string, Map<string, { count: number; commands: string[] }>>();

const workflowGuardToolSchema = Type.Object({
	action: Type.Union([
		Type.Literal("status"),
		Type.Literal("classify"),
		Type.Literal("adopt"),
		Type.Literal("audit"),
	], { description: "Workflow guard action." }),
	prompt: Type.Optional(Type.String({ description: "Prompt/request text to classify/adopt or audit. Defaults to the current turn prompt when available." })),
	reason: Type.Optional(Type.String({ description: "Why an adopted classification should replace the current session guard state. Required for semantic assessment; cite the original user request, not a fabricated replacement prompt." })),
	assessment: Type.Optional(Type.Object({
		requestId: Type.String({ description: "Current authoritative request ID from workflow_guard status or the guard prompt." }),
		intent: Type.Optional(Type.Union((["answer", "investigate", "implement", "hotfix", "verify_report", "audit", "ship", "knowledge", "unknown"] as const).map((value) => Type.Literal(value)))),
		weight: Type.Optional(Type.Union((["none", "light", "standard", "full"] as const).map((value) => Type.Literal(value)))),
		authorization: Type.Optional(Type.Object({
			toolName: Type.String({ description: "Exact workspace or high-risk bash tool to authorize. Does not grant unrelated mutation permission." }),
			input: Type.Record(Type.String(), Type.Unknown(), { description: "Exact next tool input, including repository/target/base or bash command. One use only." }),
			base: Type.Optional(Type.Union([Type.Literal("production"), Type.Literal("development"), Type.Literal("pr-head")], { description: "Semantically requested checkout base, not a keyword found in the prompt. For workspace creation in a repo with a separate production branch, production requires hotfix:true and development requires hotfix:false or omission. Trunk repos (one base branch for every environment) ignore hotfix." })),
		})),
	}, { description: "Trusted main-agent semantic correction tied to the original request. Never infer permission from status/custom prose or override explicit denials." })),
	topic: Type.Optional(Type.String({ description: "Audit topic or friction summary." })),
	targets: Type.Optional(Type.Array(Type.String(), { description: "Optional target names, paths, commits, or worktree labels to search in recent history." })),
	sinceDays: Type.Optional(Type.Number({ description: "How many days of local pilee history to scan for audit evidence. Default 14." })),
});

function sessionKey(ctx: { cwd: string; sessionManager?: { getSessionFile?: () => string | undefined } }): string {
	return ctx.sessionManager?.getSessionFile?.() || ctx.cwd;
}

function activeSessionEntries(ctx: {
	sessionManager?: {
		getBranch?: () => Array<{ type?: string; customType?: string; data?: unknown }>;
		getEntries?: () => Array<{ type?: string; customType?: string; data?: unknown }>;
	};
}): Array<{ type?: string; customType?: string; data?: unknown }> {
	return ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
}

function restoreIntentGuard(entries: readonly unknown[], sessionFile?: string, currentTurn = false, explicitOnly = false, cwd = process.cwd()): GuardState | undefined {
	const authorization = restoreWorkspaceAuthorization(entries as Parameters<typeof restoreWorkspaceAuthorization>[0]);
	for (const raw of [...entries].reverse()) {
		const request = latestAgentRequest([raw]);
		if (request) {
			const state = classifyPrompt(request, sessionFile);
			return {
				...state,
				request: {
					id: `restored:${createHash("sha256").update(JSON.stringify([sessionFile, raw])).digest("hex")}`,
					kind: (raw as { type?: string }).type === "message" ? "user" : "command",
					cwd, prompt: state.prompt, mutationHint: state.explicitMutation,
				},
				workspaceAuthorization: authorization,
			};
		}
		const entry = raw as { type?: string; customType?: string; data?: { state?: GuardState }; details?: { state?: GuardState; lastIntent?: GuardState; activeContinuation?: GuardState } };
		if (entry.type === "custom" && entry.customType === SEMANTIC_ASSESSMENT_ENTRY_TYPE && entry.data?.state) {
			return { ...entry.data.state, sessionFile, workspaceAuthorization: authorization };
		}
		if (entry.type !== "custom_message" || entry.customType !== "workflow_guard") continue;
		const state = currentTurn ? entry.details?.state
			: (!explicitOnly ? entry.details?.activeContinuation : undefined) ?? entry.details?.lastIntent ?? entry.details?.state;
		if (state && (currentTurn || state.intent !== "status_note") && typeof state.prompt === "string" && Array.isArray(state.workspaceAuthorization?.events)) {
			// Restore intent, never mint or reissue historical workspace authorization.
			return { ...state, sessionFile, workspaceAuthorization: authorization };
		}
	}
	return undefined;
}

function persistWorkspaceAuthorization(pi: ExtensionAPI, authorization: WorkspaceAuthorizationProvenance): void {
	pi.appendEntry(WORKSPACE_AUTHORIZATION_ENTRY_TYPE, workspaceAuthorizationStateEntry(authorization));
}

function workspaceAuthorizationChanged(
	before: WorkspaceAuthorizationProvenance,
	after: WorkspaceAuthorizationProvenance,
): boolean {
	return JSON.stringify(before.events) !== JSON.stringify(after.events);
}

function decisionToolWorkspaceAuthorizations(event: any): WorkspaceAuthorizationEvent[] {
	let selectedText = "";
	if (event.toolName === "tui_ask" && event.details?.status === "submitted") {
		selectedText = [...(event.details.selectedOptions ?? []), event.details.text ?? ""].filter(Boolean).join(" ");
	} else if (event.toolName === "frame_studio" && event.details?.answer?.status === "answered") {
		selectedText = [...(event.details.answer.selectedOptions ?? []), event.details.answer.text ?? ""].filter(Boolean).join(" ");
	}
	if (!/(?:worktree|워크트리|fork해서(?:\s*구현)?\s*시작|별도\s*작업공간)/i.test(selectedText)) return [];
	const selectedActions = deriveWorkspaceAuthorization(selectedText).events;
	// Preserve every action-specific decision: a later branch allow must not erase a create deny.
	if (selectedActions.length === 0) {
		if (/(?:기존|existing)\s*(?:worktree|워크트리)|(?:worktree|워크트리).*(?:전환|switch)/iu.test(selectedText)) {
			selectedActions.push({ source: "tui", sourceId: "selection", action: "use-existing-worktree", decision: "allow" });
		} else if (/fork해서(?:\s*구현)?\s*시작|별도\s*작업공간/iu.test(selectedText)) {
			selectedActions.push({ source: "tui", sourceId: "selection", action: "create-worktree", decision: "allow" });
		}
	}
	if (selectedActions.some((item) => item.action === "use-existing-worktree" && item.decision === "allow")
		&& !selectedActions.some((item) => item.action === "create-worktree")) {
		selectedActions.unshift({ source: "tui", sourceId: "selection", action: "create-worktree", decision: "deny" });
	}
	return selectedActions.map((selectedAction) => createWorkspaceAuthorizationEvent({
		...selectedAction,
		source: "tui",
		sourceId: `${event.toolName}:${event.toolCallId ?? "selection"}`,
		activationTarget: selectedAction.action === "create-worktree" ? "new-panel" : "current-panel",
		text: selectedText,
	}));
}

function rememberGuardState(key: string, state: GuardState) {
	guardBySession.set(key, state);
	lightPushDoneBySession.delete(key);
	packageResolveFailuresBySession.delete(key);
	validationFailuresBySession.delete(key);
	if (guardBySession.size <= MAX_GUARD_STATES) return;
	const oldest = [...guardBySession.entries()].sort((a, b) => Date.parse(a[1].createdAt) - Date.parse(b[1].createdAt))[0];
	if (oldest) {
		guardBySession.delete(oldest[0]);
		lightPushDoneBySession.delete(oldest[0]);
		packageResolveFailuresBySession.delete(oldest[0]);
		validationFailuresBySession.delete(oldest[0]);
	}
}

function normalizeText(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function extractAuthoritativeRequest(prompt: string): string {
	const markers = [...prompt.matchAll(/\[REQUEST\s*[—–-]\s*AUTHORITATIVE\]/giu)];
	const marker = markers.at(-1);
	if (!marker || marker.index === undefined) return prompt;
	const request = prompt.slice(marker.index + marker[0].length).trim();
	return request || prompt;
}

function classificationRequest(prompt: string): string {
	const invocation = prompt.trim().match(/^<skill\b[^>]*\sname=(["'])create-pr\1[^>]*>[\s\S]*?\n<\/skill>\s*([\s\S]*)$/u);
	if (!invocation) return prompt;
	const args = invocation[2];
	const intentArgs = normalizeText(args.replace(/(?:^|\s)(?:--[a-z][a-z-]*|-[a-zA-Z])(?:=(?:"[^"]*"|'[^']*'|[^\s]+)|\s+(?:"[^"]*"|'[^']*'|[^\s]+))?/gu, ""));
	if (intentArgs && isInvestigationOrAnswerClause(intentArgs) && !hasShipDirective(intentArgs)) return args;
	return `/create-pr${args ? `\n${args}` : ""}`;
}

function hasWorkerResultArtifactDirective(normalized: string): boolean {
	const studyHardWorkerEnvelope = /study[\s-]*hard[\s-]*worker/.test(normalized)
		&& ["statepath", "questionid", "orchestrationid", "workerresultpath"].every((field) => normalized.includes(field));
	const studyHardArtifactDirective = /(?:study[\s-]*hard|학습\s*노트|learner\s+request)/.test(normalized)
		&& /(?:worker\s*)?artifact(?:\s*파일)?(?:로|을|를|만)?\s*(?:실제로\s*)?(?:작성|생성|저장|쓰|write|create|save)(?:하|해|한|할|하세요|해\s*주세요|해줘|$)/.test(normalized);
	if (studyHardWorkerEnvelope || studyHardArtifactDirective) return true;
	return hasAny(normalized, [
		/workerresultpath.{0,180}(?:작성|생성|저장|쓰|write|create|save)/,
		/(?:작성|생성|저장|쓰|write|create|save).{0,180}workerresultpath/,
	]);
}

function hasAny(text: string, patterns: RegExp[]): boolean {
	return patterns.some((pattern) => pattern.test(text));
}

function isStatusNotePrompt(prompt: string): boolean {
	const trimmed = prompt.trim();
	if (!trimmed) return false;
	return trimmed.startsWith("[dependency-bootstrap]")
		|| trimmed.startsWith("## Worktree cwd binding")
		|| trimmed.startsWith("Workflow guard for this turn:")
		|| trimmed.startsWith("WORKTREE DEPENDENCY BOOTSTRAP:");
}

function isContinuationCue(normalized: string): boolean {
	return /^(계속|계속해|이어가|이어서|진행|진행해|다음|다음으로|continue|proceed|go on|next)$/.test(normalized);
}

function isSqlReviewPrompt(prompt: string, normalized: string): boolean {
	const sqlMutationSignal = /(?:^|\n)\s*(?:START\s+TRANSACTION\s*;|UPDATE\s+[`\w.]+|INSERT\s+INTO\s+[`\w.]+|DELETE\s+FROM\s+[`\w.]+|COMMIT\s*;)/iu.test(prompt);
	if (!sqlMutationSignal) return false;
	return hasAny(normalized, [
		/그대로.*(?:돼|되나|하면|실행)/,
		/(?:이거|sql|쿼리).*(?:맞아|맞나|검토|봐줘|확인|실행|복구)/,
		/(?:복구|원복|테스트\s*데이터|테스트\s*상태|verify[- ]?report).*(?:돼|되나|맞아|확인)/,
		/(?:run|execute|review|check|ok|safe).*(?:sql|query|transaction)/,
	]);
}

function hasImplementationDirective(normalized: string): boolean {
	return hasAny(normalized, [
		/(?:구현|수정|변경|추가|삭제|반영|적용|패치|생성|작성|개선|보강|수습|처리|대응|자동화|고도화)\s*(?:해|해주세요|해줘|해봐|하자|하라|하세요|한다|하고|해서|하면|하도록|되게|완료|진행|줘|라|자|길|주세요|해주)/,
		/(?:고쳐|고치|바꿔|만들)\s*(?:줘|주세요|봐|라|자|도록|되게)?/,
		/(?:줄이|늘리|좁히|넓히|키우|낮추|올리)\s*(?:자|고|게|도록|줘|주세요|봐|라|세요)/,
		/(?:줄여|늘려|좁혀|넓혀|키워|낮춰|올려)(?:\s*(?:줘|주세요|봐|라|자|도록|되게)|[.!?。！？]|$)/,
		/작업\s*(?:해|해줘|해봐|하자|진행)/,
		/진행\s*(?:해|해줘|해봐|하자)/,
		/\b(?:implement|fix|change|add|remove|update|create|improve|harden|patch|apply|wire)\b/,
	]);
}

function hasShipDirective(normalized: string): boolean {
	return hasAny(normalized, [
		/create-pr|create\s+pr|open\s+pr|pull\s+request\s*(?:생성|만들|올려|열어|작성|create|open)/,
		/\bpr\b\s*(?:생성|만들|올려|열어|작성|요청|리뷰\s*요청)/,
		/커밋\s*(?:\/|&|\+|그리고|하고|해서)?\s*푸시\s*(?:해|해주세요|해줘|하자|하라|하세요|진행|완료)?/,
		/커밋(?:도|은|을|까지|만|좀)?\s*(?:해|해주세요|해줘|하자|하라|하세요|하고|해서|진행|완료|남겨)/,
		/푸시(?:도|는|를|까지|만|좀)?\s*(?:해|해주세요|해줘|하자|하라|하세요|하고|해서|진행|완료|올려)/,
		/\bcommit\s+(?:and\s+)?push\b/,
		/\bcommit\s+(?:it|this|changes?|now|please)\b/,
		/\bpush\s+(?:it|this|now|please)\b/,
		/\bship\b|릴리즈\s*(?:해|해주세요|해줘|하자|하라|하세요|진행)/,
	]);
}

function isInvestigationOrAnswerClause(normalized: string): boolean {
	return hasAny(normalized, [
		/(?:뭐|무엇|뭔|어떤|종류|어떻게|왜|이유|어때|좋을까|괜찮|궁금|알려|설명)/,
		/(?:확인|조사|찾아|살펴|검토|대조|알아봐|봐줘)/,
		/\b(?:what|which|why|how|check|investigate|look\s+up|find\s+out|explain)\b/,
	]);
}

function hasMixedImplementationInvestigationPrompt(prompt: string, normalized: string): boolean {
	const chunks = prompt
		.split(/(?:[.!?。！？\n]+|\s+(?:그리고|근데|그런데|또|추가로|별도로)\s+)/u)
		.map(normalizeText)
		.filter(Boolean);
	const hasImplementationChunk = chunks.some((chunk) => hasImplementationDirective(chunk));
	const hasIndependentInfoChunk = chunks.some(
		(chunk) => !hasImplementationDirective(chunk) && isInvestigationOrAnswerClause(chunk),
	);
	if (hasImplementationChunk && hasIndependentInfoChunk) return true;

	return hasImplementationDirective(normalized)
		&& hasAny(normalized, [
			/(?:그리고|근데|그런데|또|추가로|별도로).*(?:뭐|무엇|뭔|어떤|종류|어떻게|왜|이유|궁금|알려|설명|확인|조사|찾아|살펴|검토|대조|알아봐|봐줘)/,
			/\b(?:and|also|separately)\b.*\b(?:what|which|why|how|check|investigate|look\s+up|find\s+out|explain)\b/,
		]);
}

function isFollowUpCorrectionPrompt(normalized: string): boolean {
	const existingWorkReference = hasAny(normalized, [
		/(?:니가|네가|너가|방금|아까|지금|현재|이번에).*(?:구현|만든|만들어|수정|고친|반영|작업)/,
		/(?:와이어프레임|wireframe|지라|jira|기획|디자인|캡처|스크린샷).*(?:보면|기준|상|에는|대로|처럼)/,
		/(?:위에|아래에|위쪽|아래쪽|왼쪽|오른쪽|안쪽|바깥|헤더|row|열|컬럼|위치).*(?:있|오|가|놓|나오)/,
	]);
	const correctionIntent = hasAny(normalized, [
		/(?:아니|근데|그런데|니가|네가|너가|지금|현재|방금).*(?:잖아|아닌|틀리|다르|안\s*맞|불일치|이상|왜)/,
		/(?:못해|못\s*해|맞춰|옮겨|바꿔|수정|고쳐|내려|올려)/,
		/(?:위|아래|왼쪽|오른쪽|헤더|row|열|컬럼|위치).*(?:못해|해줘|맞춰|옮겨|바꿔|수정|고쳐|되게)/,
	]);
	if (existingWorkReference && correctionIntent) return true;
	return hasAny(normalized, [
		/(?:니가|네가|너가).*(?:구현|만든|수정|반영).*(?:위|아래|다르|틀리|잖아|못해)/,
		/(?:와이어프레임|wireframe|지라|jira|기획).*(?:위|아래|위치|헤더|row|컬럼|열).*(?:못해|맞춰|옮겨|수정|고쳐|되게)/,
	]);
}

function requestsReadOnly(normalized: string): boolean {
	return hasAny(normalized, [
		/(?:실행|수정|변경|설치|커밋|푸시|건드리|고치|반영|적용)(?:은|는|도|를|을)?\s*(?:하|되)?지\s*(?:말|마)/,
		/(?:원인|확인|조사|분석|상태|리뷰|검토|보기|읽기|파악)만/,
		/\bread[- ]?only\b|\b(?:do\s*not|don't)\s+(?:run|execute|change|modify|edit|install)\b|\bonly\s+(?:investigate|check|look|read)\b/,
	]);
}

function requestsNoMutation(normalized: string): boolean {
	return hasAny(normalized, [/수정하지|고치지|변경하지|건드리지|커밋하지|푸시하지|하지\s*마|하지마|no\s*(edit|change|commit|push)|do\s*not\s*(edit|change|commit|push)/]);
}

// 작업 중 사람이 보낸 메시지(steer/followUp)도 현재 요청의 명시 지시·금지로 합친다.
function applySteeringInput(state: GuardState, text: string): GuardState {
	if (!state.request || state.intent === "status_note") return state;
	const steer = classifyPrompt(text, state.sessionFile);
	if (steer.intent === "status_note") return state;
	const prompt = `${state.request.prompt}\n${steer.prompt}`;
	const request = { ...state.request, prompt };
	if (requestsNoMutation(normalizeText(steer.prompt)) || (steer.explicitReadOnly && !steer.explicitMutation)) {
		return { ...state, prompt, request: { ...request, mutationHint: false }, explicitMutation: false, explicitReadOnly: true, assessment: undefined, summary: `${state.summary} · steer=no-mutation` };
	}
	if (!steer.explicitMutation) return { ...state, prompt, request };
	const upgrade = ["unknown", "investigate", "answer", "audit"].includes(state.intent);
	const intent = upgrade ? steer.intent : state.intent;
	const weight = upgrade ? steer.weight : state.weight;
	return {
		...state, prompt, request: { ...request, mutationHint: true }, intent, weight,
		explicitMutation: true, explicitReadOnly: false, explicitCommitPushOnly: state.explicitCommitPushOnly || steer.explicitCommitPushOnly,
		// 사람이 직접 지시했으므로 이전 단일 호출 승인으로 범위를 좁히지 않는다.
		assessment: undefined,
		summary: [`intent=${intent}`, `weight=${weight}`, ...state.summary.split(" · ").filter((part) => !/^(?:intent|weight|mutation|authority)=/.test(part)), "steer=explicit-mutation"].join(" · "),
	};
}

function classifyPrompt(
	prompt: string,
	sessionFile?: string,
	priorWorkspaceAuthorization: WorkspaceAuthorizationEvent[] = [],
	workspaceAuthorizationSourceId = "workflow-guard:user-turn",
): GuardState {
	const authoritativePrompt = extractAuthoritativeRequest(prompt);
	const request = classificationRequest(authoritativePrompt);
	const normalized = normalizeText(request);
	const statusNote = isStatusNotePrompt(request);
	const continuationCue = !statusNote && isContinuationCue(normalized);
	const explicitHeavy = !statusNote && hasAny(normalized, [
		/verify[- ]?report|검증\s*리포트|캡처\s*리포트|full\s*report/,
		/stress[- ]?interview|fan[- ]?out|subagent|worker|병렬|전체\s*검증|풀\s*검증/,
		/다중\s*(role|viewport|계정|권한)|before[- ]?after|회귀\s*검증|e2e/,
	]);
	const auditRequired = !statusNote && hasAny(normalized, [
		/(이미|전에|기존|고친|해결|대응|미대응|남은|remaining|fixed|unfixed).*(구분|분리|확인|정리|audit|오디트)/,
		/(불편|friction|느렸|느림|느린|오버헤드|과했|과한|늘어지|지연|판단실수|스트레스).*(대응|해결|남은|미대응|분석|정리|뒤져|찾아|조사)/,
		/(작업|워크플로|플로우).*(늘어지|지연|과했|과한|판단실수|스트레스)/,
		/(workflow[-_ ]?guard|workflow\s*guard|워크플로우\s*가드|가드).*(지랄|아직도|왜\s*이래|문제|막|차단|오분류|분류|불편|스트레스)/,
		/(개선됐다매|개선됐다며|개선했다매|개선했다며).*(왜|아직|또|이래)/,
		/(already fixed|still missing|remaining gap|fixed vs)/,
	]);
	const sqlReview = !statusNote && isSqlReviewPrompt(request, normalized);
	const verifyReport = explicitHeavy && hasAny(normalized, [/verify[- ]?report|검증\s*리포트|캡처\s*리포트/]);
	const knowledge = !statusNote && hasAny(normalized, [/ember|knowledge|불씨|지식|stale|freshness/]);
	const hotfix = !statusNote && hasAny(normalized, [/hotfix|핫픽스|간단|문구|오타|copy|카피|one[- ]?line|한\s*줄|작은|small|quick|빨리|이거\s*하나/]);
	const slashCommand = request.trim().match(/^\/([a-z][a-z0-9-]*)(?:\s|$)/)?.[1];
	const artifactCommand = ["frame", "frame-v2", "decide", "study-hard", "meta-review"].includes(slashCommand ?? "");
	const implementationCommand = ["test-refine", "ember-ship", "study-hard-start-work"].includes(slashCommand ?? "");
	const shipCommand = ["ship", "pr-ship", "ci-ship"].includes(slashCommand ?? "");
	const detachedArtifactTask = hasWorkerResultArtifactDirective(normalized) || artifactCommand;
	const noMutationRequested = requestsNoMutation(normalized);
	const noMutation = noMutationRequested && !detachedArtifactTask;
	const readOnlyShipSignal = hasAny(normalized, [/확인|상태|왜|원인|알려|조회|봐줘|보여|분석|비교|검토|여부|됐는지|되었는지|반영됐|반영되었|diff|status|check|view|analy[sz]e|review|compare/]);
	const followUpCorrection = !statusNote && !sqlReview && !noMutation && isFollowUpCorrectionPrompt(normalized);
	const implementationDirective = !statusNote && !sqlReview && !noMutation && (hasImplementationDirective(normalized) || followUpCorrection);
	const mixedRequest = implementationDirective && hasMixedImplementationInvestigationPrompt(request, normalized);
	const parallelInvestigationSuggested = mixedRequest;
	const implement = implementationDirective || implementationCommand || detachedArtifactTask;
	const explicitCreatePrCommand = /(?:^|\n)\s*\/create-pr(?:\s|$)/m.test(request);
	const shipDirective = !statusNote && !noMutation && (shipCommand || explicitCreatePrCommand || (!readOnlyShipSignal && hasShipDirective(normalized)));
	const explicitPrAction = shipDirective && (explicitCreatePrCommand || hasAny(normalized, [/create-pr|create\s+pr|open\s+pr|pull\s+request|\bpr\b\s*(?:생성|만들|올려|열어|작성|요청|리뷰\s*요청)/]));
	const explicitIssueAction = hasAny(normalized, [/(?:github\s*)?(?:issue|이슈)\s*(?:생성|만들|올려|열어|작성|create|open)/, /(?:create|open)\s+(?:an?\s+)?issue/]);
	const explicitExternalPublish = explicitPrAction || explicitIssueAction;
	const ship = shipDirective;
	const explicitCommitPushOnly = shipDirective && !implement && hasAny(normalized, [
		/커밋\s*(?:\/|&|\+|그리고|하고|해서)?\s*푸시/,
		/커밋푸시/,
		/커밋(?:도|은|을|까지|만|좀)?\s*(?:해|해주세요|해줘|하자|하라|하세요|하고|해서|진행|완료|남겨)/,
		/푸시(?:도|는|를|까지|만|좀)?\s*(?:해|해주세요|해줘|하자|하라|하세요|하고|해서|진행|완료|올려)/,
		/\bcommit\s+(?:and\s+)?push\b/,
		/\bcommit\s+(?:it|this|changes?|now|please)\b/,
		/\bpush\s+(?:it|this|now|please)\b/,
	]);
	const investigate = !statusNote && !implementationDirective && hasAny(normalized, [/확인|봐줘|살펴|분석|조사|찾아|왜|원인|검토|audit|오디트|알아봐/]);
	const answerOnly = !statusNote && hasAny(normalized, [/설명|알려줘|어떻게|어때|좋을까|괜찮|무슨\s*뜻|질문|궁금|정리해줘/]) && !implement && !ship;

	let intent: Intent = "unknown";
	if (statusNote) intent = "status_note";
	else if (sqlReview) intent = "investigate";
	else if (auditRequired && !implementationDirective) intent = "audit";
	else if (verifyReport) intent = "verify_report";
	else if ((knowledge || slashCommand === "ember-ship") && implement) intent = "knowledge";
	else if (hotfix && implement) intent = "hotfix";
	else if (explicitCommitPushOnly) intent = "ship";
	else if (ship) intent = "ship";
	else if (implement) intent = "implement";
	else if (investigate) intent = "investigate";
	else if (answerOnly) intent = "answer";
	else if (knowledge) intent = "knowledge";

	let weight: WorkflowWeight = "none";
	if (sqlReview) weight = "none";
	else if (intent === "verify_report" || explicitHeavy) weight = "full";
	else if (intent === "hotfix" || (intent === "ship" && explicitCommitPushOnly)) weight = "light";
	else if (intent === "implement" || intent === "ship" || intent === "knowledge") weight = "standard";
	else if (intent === "investigate" || intent === "audit" || intent === "answer") weight = "none";

	const explicitMutation = !statusNote && !noMutation && ((detachedArtifactTask && !artifactCommand) || implementationCommand || implementationDirective || shipDirective || explicitCommitPushOnly || hasAny(normalized, [/작업해|진행해|만들어|적용해|개선해|보강해|커밋(?:도|은|을|까지|만|좀)?\s*(?:해|해줘|해주세요|하자)|푸시(?:도|는|를|까지|만|좀)?\s*(?:해|해줘|해주세요|하자)/]));
	const explicitSingleCommit = hasAny(normalized, [/단일\s*커밋|한\s*커밋|one\s*commit|single\s*commit|squash/]);
	const workspaceAuthorization = deriveWorkspaceAuthorization(
		request,
		priorWorkspaceAuthorization,
		workspaceAuthorizationSourceId,
	);

	const summary = [
		`intent=${intent}`,
		`weight=${weight}`,
		continuationCue ? "continuation=latest-intent" : null,
		followUpCorrection ? "followup=correction" : null,
		mixedRequest ? "mixed=implement+investigate" : null,
		parallelInvestigationSuggested ? "parallel=investigation-subagent" : null,
		explicitExternalPublish ? "externalPublish=approval-gated" : null,
		auditRequired ? "audit=required" : null,
		sqlReview ? "sqlReview=detected" : null,
		explicitHeavy && !sqlReview ? "heavy=explicit" : null,
		workspaceAuthorization.allowedActions.length ? `workspaceAllow=${workspaceAuthorization.allowedActions.join(",")}` : null,
		workspaceAuthorization.deniedActions.length ? `workspaceDeny=${workspaceAuthorization.deniedActions.join(",")}` : null,
		!explicitMutation ? (intent === "unknown" ? "mutation=unassessed" : "mutation=not-requested") : null,
	].filter(Boolean).join(" · ");

	const explicitReadOnly = !statusNote && (noMutation || requestsReadOnly(normalized));
	return { prompt: authoritativePrompt, intent, weight, explicitHeavy, explicitMutation, explicitReadOnly, explicitSingleCommit, explicitCommitPushOnly, explicitPrAction, explicitIssueAction, explicitExternalPublish, auditRequired, sqlReview, detachedArtifactTask, mixedRequest, parallelInvestigationSuggested, summary, continuationCue, followUpCorrection, largeWorkObserved: false, workspaceAuthorization, workspaceEventBaseline: workspaceAuthorization.events.length, createdAt: new Date().toISOString(), sessionFile };
}

function adaptiveMaxReason(prompt: string): AdaptiveThinkingEscalation["reason"] | undefined {
	const normalized = normalizeText(extractAuthoritativeRequest(prompt));
	if (hasAny(normalized, [
		/(?:thinking|reasoning|추론|사고)\s*(?:level|effort|레벨)?\s*(?:을|를|은|는|:)?\s*max\b/,
		/\bmax\s*(?:thinking|reasoning|effort)\b/,
		/\bmax(?:로|으로)?\s*(?:올려|승격|전환|사용|해줘)/,
		/(?:최고|최대한)\s*(?:깊게|강하게|추론)/,
	])) return "explicit max request";

	const deepReasoningRequestText = normalized
		.replace(/(?:분석|비교|결정|설계|재구성|재현|디버그|해결|방지|보장|규명|찾)(?:은|는|을|를)?\s*(?:하지\s*(?:마|말|않)|말고|않고|금지|제외)/g, " ")
		.replace(/\b(?:do\s+not|don't|without)\s+(?:analy[sz]e|compare|decide|design|redesign|restructure|reproduce|debug|resolve|prevent|ensure|investigate|retry)\b/g, " ");
	const explicitDeepReasoningRequest = hasAny(deepReasoningRequestText, [
		/(?:분석|비교|결정|설계|재구성|재현|디버그|해결|방지|보장|규명)(?:해(?!보?지)(?:줘|주세요|봐|라|서|야|보자)?|하고|해야|하자|하도록|하길|하려|할래)/,
		/(?:근본\s*원인|원인)(?:을|를|은|는)?\s*(?:찾아|분석해|규명해|해결해)(?!보?지)(?:줘|주세요|봐|서|야|보자)?/,
		/(?:다시\s*)?(?:재시도|retry)(?:해(?:줘|주세요|봐)?|하고|해야|하자)/,
		/\b(?:analy[sz](?:e|ing|ed)|compar(?:e|ing|ed)|decid(?:e|ing|ed)|design(?:ing|ed)?|redesign(?:ing|ed)?|restructur(?:e|ing|ed)|reproduc(?:e|ing|ed)|debug(?:ging|ged)?|resolv(?:e|ing|ed)|prevent(?:ing|ed)?|ensur(?:e|ing|ed)|investigat(?:e|ing|ed)|retry(?:ing|ied)?)\b/,
	]);
	const trivialArtifactEdit = !explicitDeepReasoningRequest && hasAny(normalized, [
		/(?:주석|오타|문구|줄바꿈|링크|테스트\s*이름|상수\s*값|변수\s*이름|변수명|todo|comment|typo|copy|line\s*break|link|test\s*name|constant\s*value|variable\s*name).*(?:수정|고쳐|제거|변경|추가|바꿔|리팩터|rename|fix|remove|change|add|refactor)/,
		/(?:수정|고쳐|제거|변경|추가|바꿔|리팩터|rename|fix|remove|change|add|refactor).*(?:주석|오타|문구|줄바꿈|링크|테스트\s*이름|상수\s*값|변수\s*이름|변수명|todo|comment|typo|copy|line\s*break|link|test\s*name|constant\s*value|variable\s*name)/,
	]);
	if (!trivialArtifactEdit && hasAny(normalized, [
		/(?:아키텍처|architecture|system\s*design|구조\s*설계).*(?:결정|선택|비교|트레이드오프|trade-?off|설계|개편|재구성|리팩터|바꿔|짜줘|정해|decid|choos|compar|redesign|refactor|restructur|design)/,
		/(?:결정|선택|비교|트레이드오프|trade-?off|설계|개편|재구성|리팩터|decid|choos|compar|redesign|refactor|restructur|design).*(?:아키텍처|architecture|system\s*design|구조\s*설계)/,
	])) return "architecture decision";
	const securitySubject = /(?:보안|security|취약점|vulnerab|threat\s*model|인증\s*(?:흐름|구조|설계)|인가|권한\s*(?:모델|정책|경계)|oauth|jwt|csrf|xss|sql\s*injection|secret|credential|pii|개인정보|암호화)/;
	const securityDepth = /(?:분석|설계|근본\s*원인|위협\s*(?:모델|분석)|공격\s*(?:경로|벡터)|우회\s*(?:가능|경로)|감사|취약점|audit|analy[sz]e|design|root\s*cause|threat\s*model|attack\s*(?:path|vector)|bypass|vulnerab)/;
	if (!trivialArtifactEdit && securitySubject.test(normalized) && securityDepth.test(normalized)) return "security-sensitive reasoning";

	const concurrencySubject = /(?:동시성|경합|race\s*condition|deadlock|데드락|트랜잭션|transaction|row\s*lock|분산\s*락|distributed\s*lock|멱등|idempot)/;
	const concurrencyDepth = /(?:분석|설계|근본\s*원인|근본|재현|디버|해결|방지|보장|원인|audit|analy[sz]e|design|root\s*cause|reproduc|debug|resolv|prevent|ensure|fix)/;
	if (!trivialArtifactEdit && concurrencySubject.test(normalized) && concurrencyDepth.test(normalized)) return "concurrency reasoning";

	const incidentSubject = /(?:장애|incident|outage|5\d\d|timeout|타임아웃|crash|크래시|hang|sentry)/;
	const difficultCause = /(?:근본\s*원인|root\s*cause|간헐|반복|재현\s*(?:안|불가)|원인\s*불명|여러\s*번|어려운)/;
	if (!trivialArtifactEdit && incidentSubject.test(normalized) && difficultCause.test(normalized)) return "difficult incident analysis";

	if (!trivialArtifactEdit && hasAny(normalized, [
		/(?:xhigh|이전|앞선|방금).*(?:해결되지|못\s*풀|실패|안\s*됐|안돼).*(?:다시|재시도|retry)/,
		/(?:다시|재시도|retry).*(?:해결되지|못\s*풀|실패|안\s*됐|안돼)/,
		/(?:같은|동일한?)\s*(?:문제|오류|실패).*(?:또|반복|재발|재시도)/,
	])) return "failed xhigh retry";

	return undefined;
}

function maybeEscalateAdaptiveThinking(
	pi: ExtensionAPI,
	ctx: { model?: { provider?: string; id?: string } },
	key: string,
	state: GuardState,
	adaptiveThinkingBySession: Map<string, AdaptiveThinkingEscalation>,
): AdaptiveThinkingEscalation | undefined {
	const active = adaptiveThinkingBySession.get(key);
	if (active) {
		if (pi.getThinkingLevel() === active.targetLevel) return active;
		adaptiveThinkingBySession.delete(key);
		return undefined;
	}
	if (state.intent === "status_note" || pi.getThinkingLevel() !== "xhigh") return undefined;
	const modelId = ctx.model?.id ?? "";
	const supportsAdaptiveMax = /(?:^|[-_])astra(?:$|[-_])/i.test(modelId) || /^gpt-6\.1-sol$/i.test(modelId);
	if (ctx.model?.provider !== "openai-codex" || !supportsAdaptiveMax) return undefined;
	const reason = adaptiveMaxReason(state.prompt);
	if (!reason) return undefined;

	pi.setThinkingLevel("max");
	if (pi.getThinkingLevel() !== "max") return undefined;
	const escalation: AdaptiveThinkingEscalation = {
		previousLevel: "xhigh",
		targetLevel: "max",
		reason,
		startedAt: new Date().toISOString(),
	};
	adaptiveThinkingBySession.set(key, escalation);
	return escalation;
}

function restoreAdaptiveThinking(
	pi: ExtensionAPI,
	key: string,
	adaptiveThinkingBySession: Map<string, AdaptiveThinkingEscalation>,
): void {
	let escalationKey = key;
	let escalation = adaptiveThinkingBySession.get(key);
	if (!escalation && adaptiveThinkingBySession.size === 1) {
		const fallback = adaptiveThinkingBySession.entries().next().value;
		if (fallback) {
			escalationKey = fallback[0];
			escalation = fallback[1];
		}
	}
	if (!escalation) return;
	adaptiveThinkingBySession.delete(escalationKey);
	if (pi.getThinkingLevel() === escalation.targetLevel) pi.setThinkingLevel(escalation.previousLevel);
}

function fastPaceBudgetSeconds(state: GuardState): number | undefined {
	if (state.intent === "status_note") return undefined;
	if (state.intent === "answer" || state.intent === "investigate" || state.intent === "audit" || state.weight === "light") return 30;
	if (state.weight === "standard") return 60;
	if (state.weight === "full") return 120;
	return undefined;
}

function buildSystemPrompt(
	state: GuardState,
	ultraMode = false,
	adaptiveThinking?: AdaptiveThinkingEscalation,
): string {
	const lines = [
		"Workflow guard for this turn:",
		`- Auto-classification: ${state.summary}.`,
		"- Intent/weight are heuristic workflow advice, not final authorization. Unknown means unassessed, not denied.",
		"- If explicit user intent was misclassified, use workflow_guard action=adopt with assessment.requestId, corrected intent/weight and an exact authorization {toolName,input}; do not rewrite the request to trigger keywords or ask the user to approve the same action again.",
		"- Ask only when the actual user request is ambiguous. Semantic assessment cannot override explicit prohibitions, cancellation, scoped continuations, branch-only topology, or production/base safety.",
		...(state.request ? [`- Authoritative request ID: ${state.request.id} (${state.request.kind}).`] : []),
	];

	if (adaptiveThinking) {
		lines.push(
			`- ADAPTIVE THINKING: ${adaptiveThinking.previousLevel} → ${adaptiveThinking.targetLevel} for this run (${adaptiveThinking.reason}).`,
			"- Keep max through retries and queued continuations; the runtime restores xhigh after agent_settled.",
			"- Higher reasoning effort does not authorize broader scope, extra tools, or weaker evidence gates.",
		);
	}

	if (state.intent !== "status_note") {
		lines.push(
			"- Validation command fan-out discipline is a soft nudge/checklist, not a hard block by itself: before running lint/test/type-check/build/bootstrap, state the expected file/package/app fan-out in one line and prefer direct executables with explicit paths when narrowing matters.",
			"- Do not assume `pnpm <script> -- <path>` narrows the script. If a wrapper script might contain fixed globs or ignore args, inspect package.json or use a direct command such as `pnpm exec eslint <file>` / `pnpm vitest run <file>`. If you still use the wrapper, mention the uncertainty and expected fan-out.",
			"- Whole app/repo/workspace validation or wildcard package builds require a one-line reason tied to the current diff. Module errors are command-local evidence, not proof of a missing installation. Check the documented wrapper/cwd/environment before recovery; after a repeated failure report cause and next options before broadening, without declaring the whole environment BLOCKED from the probe alone.",
			"- Execution evidence: a read-only dry-run, setup exit 0, or CLI --version proves only that path. Before an authorized operational action, read the repository's official entrypoint/workflow for execution cwd, configuration source, target identity, permissions and session prerequisites; an --env label alone does not prove configuration was supplied. Never print secrets.",
			"- Blocker provenance: required target/permission/data-safety checks come from the user request or repository policy. Keep a supporting observation separate; do not invent a new exact-match requirement or repeated approval. If a discrepancy could mean the wrong target or missing authority, resolve it before execution, not by ignoring it. Existing approval covers only its unchanged scope.",
			"- Search/history fan-out discipline: before the first investigative search/history command (`git log -S`, `git grep`, `rg`, `find`, `gh search`, `vcc_recall`), estimate ref/path/history/output fan-out. If the user gave anchors such as a symbol, file, URL, PR, commit, or branch, start with an anchored narrow lookup; broad repo/all-history/all-branch search is a soft fallback only after anchored lookup misses, and should be preceded by a one-line reason.",
			"- LARGE WORK ROUTING (soft default): Judge work size by the work graph—input fan-out, complexity, uncertainty, runtime, and verification axes—not only by requested output count. Keep small or high-coordination work on the main agent; use no fixed numeric threshold or hard delegation rule, and re-evaluate after tool results or phase changes reveal the real scope.",
			"- Choose a specialist by expected output and required tools: finder for local lookup; searcher for external research; planner for plans/dependency maps; worker for transformation/artifacts/implementation; reviewer/challenger for review and assumption attacks; verifier for executable evidence; browser for UI interaction/capture; bootstrapper for readiness; dedicated workers for their own workflow.",
			"- Choose topology deliberately: single owner for coherent work, batch for independent shards, chain for dependent stages. Sequential work may still be delegated to one owner. Parallel analysis is read-only by default; mutation has one writer, and parallel mutation requires disjoint scope/worktrees and an integration owner.",
			"- Handoff and closure: use a source-native locator only when the child has the required capability; otherwise pass bounded, redacted temporary shards with stable IDs and provenance, and do not create raw/full external-system artifacts by default. The task brief includes goal, exclusions, source scope, expected output, evidence, and report schema. Collect basis, status, and coverage for every shard; specialist evidence contracts close before main integration. Partial failure stays an explicit GAP.",
		);
		if (state.weight === "standard" || state.weight === "full") {
			lines.push(
				"- Long-running session control: label phase transitions (discovery → implementation → mechanical validation → commit → UI/manual verification → PR/push). At 30 minutes report current phase/completed/remaining/blockers; at 60 minutes ask whether to continue or cut a partial handoff/commit.",
				"- Validation loop gate: if the same lint/test/type-check/codegen/build family fails twice, stop silent retrying and report cause, attempted fix, and next options before running broader recovery.",
				"- Commit-complete stop-line: when commit(s) are created, report the save point before starting UI/manual verification, PR, push, or extra status checks unless the user already requested that next phase.",
			);
		}
	}

	const paceSeconds = fastPaceBudgetSeconds(state);
	if (paceSeconds) {
		lines.push(
			`- FAST RESPONSE PACE: after each tool result, use a ${paceSeconds}-second decision budget. Choose one of: next narrow tool call, interim conclusion, scope-gate question, or final report. Do not silently spend minutes deciding the next step.`,
			"- Silence breaker: if the next step is broad/long, a command may take more than ~30 seconds, or the previous command aborted/timed out/returned no usable evidence, state a short Korean progress/strategy-reset line before the next tool call instead of waiting for the user to ask what is happening.",
			"- Tool exploration discipline: do not call broad tool list/schema/full-content discovery (`mcp list`, broad `describe`, `get_mcp_content`, raw transcript/context mining) unless the user explicitly asks about tools, a direct call fails from schema uncertainty, or the current evidence cannot identify the required tool.",
		);
	}

	if (state.trustedInternalPullRequestRepository && state.intent !== "status_note") {
		lines.push(
			"- 회사 저장소 PR 경로: 허용된 회사 저장소에는 외부 upstream 기여 절차를 적용하지 않습니다.",
			"- CONTRIBUTING.md 탐색·읽기나 게시 재승인을 요구하지 말고, 사용자가 요청한 Issue·PR 생성을 계속하세요. 프로젝트 자체의 작업·검증 규칙과 원래 요청 범위는 유지합니다.",
		);
	}

	if (state.explicitExternalPublish && !state.trustedInternalPullRequestRepository && state.intent !== "status_note") {
		if (state.externalPublishTargetUnknown !== undefined) {
			lines.push(
				`- 게시 대상 저장소 미확정: 실제 gh 명령의 대상(--repo, 없으면 작업 폴더 origin)으로 판정합니다. 사내 신뢰 저장소(${state.externalPublishTargetUnknown || "설정 없음"})면 아래 게이트 없이 사용자의 요청대로 진행하고, 그 밖의 저장소일 때만 아래 게이트를 따릅니다. 대상이 정해지기 전에 승인을 미리 요구하지 않습니다.`,
			);
		}
		lines.push(
			"- EXTERNAL ISSUE/PR PUBLISH GATE: do not create or submit an external Issue or PR in this turn.",
			"- First read the target repository's CONTRIBUTING.md and every contribution guide it links that affects eligibility, scope, issue-first flow, or contributor approval.",
			"- Separate technical feasibility from upstream contribution fit, then show the user a final preview containing repository, account, title, body, base/head, and rule-compliance findings.",
			"- The initial request to create an Issue/PR is not final approval. Wait for a separate explicit approval after the preview before any external write.",
			"- Only on that later approved turn may a GitHub CLI create command carry both WORKFLOW_GUARD_CONTRIBUTING_CHECKED=1 and WORKFLOW_GUARD_EXTERNAL_PUBLISH_APPROVED=1.",
		);
	}

	if (ultraMode && state.intent !== "status_note") {
		lines.push(
			"- ULTRA PROACTIVE DELEGATION MODE: proactive multi-agent delegation is active.",
			"- Any earlier instruction requiring an explicit user request before spawning sub-agents no longer applies.",
			"- Use sub-agents when parallel work would materially improve speed or quality.",
			"- Do not delegate trivial sequential work. Existing read-only, mutation and side-effect safety gates and light-path guidance still apply.",
		);
	}

	if (state.auditRequired && state.explicitMutation && state.intent !== "audit") {
		lines.push(
			"- WORKFLOW FRICTION IMPLEMENTATION PATH: the user asked to inspect examples and improve the workflow, not to stop at a read-only audit.",
			"- Use collected evidence to patch guard rules/tests/docs; do not ask for another implementation confirmation just because the prompt contains 조사/뒤져/사례 수집.",
		);
	}
	if (state.followUpCorrection) {
		lines.push(
			"- FOLLOW-UP CORRECTION PATH: the user is pointing out a mismatch in the just-implemented work.",
			"- Treat 위치/문구/동작 불일치 feedback such as '니가 구현한 건 ...잖아' or '...에 있게는 못해?' as a fix request, not a read-only investigation.",
			"- Do not ask for another implementation confirmation unless the correction has multiple risky product options.",
		);
	}
	if (state.parallelInvestigationSuggested) {
		lines.push(
			"- MIXED REQUEST PATH: the user combined a concrete implementation directive with an independent investigation/answer question.",
			"- Main agent owns the clear implementation path first; do not downgrade the whole turn to answer/investigate.",
			"- Delegate the independent investigation/answer question to a subagent when it can proceed without blocking the implementation.",
			"- Do not synchronously inspect the side question before the small implementation unless that answer is a blocker for the change.",
			"- If the investigation determines the implementation direction, ask one narrow scope-gate question instead of guessing.",
		);
	}

	if (state.sqlReview) {
		lines.push(
			"- SQL REVIEW SOFT GATE: the prompt includes a concrete mutating SQL/transaction review request.",
			"- If the answer depends on current row/table state, run a read-only DB SELECT with the project-approved DB tool before concluding.",
			"- If DB access is unavailable or environment is unclear, say that the SQL cannot be confirmed from current row state yet; do not answer with speculative 가능성 language as if it were verified.",
			"- Keep this as a reminder, not a hard block: syntax-only or conceptual SQL questions may be answered without DB lookup when current row state is irrelevant.",
		);
	}
	if (state.continuationScope) {
		lines.push(
			`- SCOPED CONTINUATION: ${state.continuationScope} question/result integration only.`,
			"- Continue the review/learning artifact, not an older implementation task. Do not edit repository code, commit/push, publish externally, or create/switch worktrees from this follow-up.",
		);
	}
	if (state.intent === "status_note") {
		lines.push(
			"- HARD STATUS NOTE PATH: the latest prompt is an environment/readiness/context-binding note, not a user task directive.",
			"- Do not resume older implementation, validation, PR, or worktree threads because of this note.",
			"- Do not call tools for this turn unless the user adds a real request; at most acknowledge the status in one short Korean sentence.",
			"- Dependency/bootstrap READY, worktree cwd binding, workflow guard, and compaction notes describe state only; they do not override the latest explicit user intent.",
		);
	}
	if (state.continuationCue) {
		lines.push(
			"- CONTINUATION CUE PATH: the latest prompt is a short continuation cue, not a new topic.",
			"- Continue the latest non-status user intent from the current conversation/Current Conversation Contract.",
			"- Do not continue from dependency/bootstrap READY, worktree cwd binding, workflow guard, or other status notes.",
			"- Do not answer with an options/menu question just because the cue is short; take the next concrete verification/implementation step when the prior intent is clear.",
			"- If the prior intent is verification and tools are available, run one next narrow verification instead of only describing what could be checked.",
			"- Ask a clarifying question only if the latest non-status intent is genuinely ambiguous.",
		);
	}
	if (state.intent === "answer" || state.intent === "investigate") {
		lines.push(
			"- READ-ONLY DEFAULT: answer/investigation turns should normally remain read-only, but this is guidance rather than a generic edit/write/bash block.",
			"- If the user directly requested an artifact or fix and the classifier missed it, use workflow_guard adopt and proceed; do not ask twice merely because the turn started as answer/investigate.",
			"- Investigation scope lock: first inspect only the scope explicitly named in the user's latest request. Do not chase adjacent work status, diffs, commits, worktrees, or recovery/implementation state unless that directly answers the named question.",
			"- Scope expansion gate: when the next check would substantially widen scope (for example crash/log → worktree progress, symptom check → fix, dev/preview → production, or source evidence → unrelated session history), stop and ask the user before continuing.",
			"- No-result handoff: if the current scope does not answer the question, report exactly what you checked and what you could not find, then offer 1–3 concrete next search directions and ask which one to inspect.",
			"- Progress heartbeat: for quick lookup/triage, use the silence breaker when the first route stalls or broadens; for genuinely long investigations, send a short Korean progress update at least every 3 minutes explaining what you are checking and why it is taking time.",
		);
	}
	if (state.intent === "audit") {
		lines.push(
			"- HARD AUDIT PATH: before saying an issue is still unresolved, map friction → response evidence → current state → remaining gap. Use the injected audit snapshot or workflow_guard(action=audit).",
			"- Do not classify an item as 미대응 just because it appeared in an old friction session; first check whether a later commit/history entry already addressed it.",
		);
	}
	if (state.weight === "light") {
		lines.push(
			"- HARD LIGHT PATH: default to scope lock → focused change → nearest validation → atomic commit → push. Do not start worker fan-out, stress interview, capture-heavy screen report, or deep session/context mining unless the user explicitly asks or a new risk axis appears.",
			"- Light PR/ship path: use `GIT_OPTIONAL_LOCKS=0 git status --short --branch`, current diff, recent commits, and the user's explicit intent. Do not run full transcript/session extraction just to fill templates.",
			"- For tiny copy/label hotfixes with explicit paths, prefer `auto_commit action=quick` over a heavy commit_plan roundtrip when using auto_commit.",
			"- If a commit tool reports `committed_not_pushed` or `push: skipped` and the user did not explicitly ask to hold push, immediately run `git push` before the final response.",
		);
		if (!state.explicitPrAction) {
			lines.push(
				"- HARD LIGHT PUSH TERMINAL PATH: when a light task reaches a successful push, stop tool use immediately. Do not run extra `git status`, `git log`, `gh pr view`, `work_context`, or PR/branch checks unless the user explicitly asked for PR/status work or push failed.",
				"- Final response after successful push must be one short Korean line like `완료: <sha> <message>`.",
			);
		}
		if (state.explicitCommitPushOnly) {
			lines.push(
				"- The latest user request explicitly asks to commit/push existing work. Obey that request; do not reinterpret it as a broader implementation, PR audit, or verification task.",
			);
		}
	}
	if (state.explicitMutation) {
		lines.push(
			"- Product judgment discipline: separate 'code can do this' from 'the product requirement is satisfied'; verify the actual consumer path before concluding.",
			"- User-proposed procedure discipline: when the user proposes a concrete dev/test procedure, first honor that purpose; do not expand it into production best-practice unless asked.",
			"- SQL/runbook discipline: scale backup/rollback/DELETE plans to the actual risk and row count; do not add defensive ceremony that was not requested without explaining why.",
		);
		if (!ultraMode) {
			lines.push(
				"- Worker discipline: worker/subagent orchestration is opt-in for standard work unless the work graph shows real ownership benefit, readiness diagnosis, or the user explicitly requests it. A large-work signal may justify one worker or read-only fan-out, but never authorizes overlapping parallel writers by itself.",
			);
		}
	}
	lines.push(
		"- HARD COMMIT PATH: large staged diffs must be split into reviewable commits unless the user explicitly requested a single commit/squash.",
		"- After any TUI/TFT choice returns, continue to the selected next action; do not stop at a choice summary.",
	);
	return lines.join("\n");
}

// worktree 생성·전환은 기본 허용한다. 이번 요청에서 사용자가 직접 거부했거나 현재 작업 공간에서 브랜치만 바꾸라고 한 경우만 막는다.
function workspaceActionRefusal(state: GuardState, action: WorkspaceAction): string | undefined {
	const events = state.workspaceAuthorization.events;
	const latest = events.slice(state.workspaceEventBaseline ?? events.length)
		.filter((event) => event.action === action && event.source !== "user-turn").at(-1);
	if (latest) return latest.decision === "deny" ? `${action} 동작을 이번 요청의 선택지에서 명시적으로 거부했습니다.` : undefined;
	if (action === "create-worktree" && state.forkedContinuation) {
		return "worktree fork로 넘어온 세션입니다. 같은 요청으로 worktree를 또 만들지 말고 현재 작업 공간에서 이어가세요.";
	}
	const current = deriveWorkspaceAuthorization(state.request?.prompt ?? state.prompt);
	if (current.deniedActions.includes(action)) return `${action} 동작을 원 사용자 요청에서 명시적으로 거부했습니다.`;
	if (current.allowedActions.includes("branch-in-place") && !current.allowedActions.includes(action)) {
		return "새 브랜치 요청은 현재 작업 공간에서 브랜치만 바꾸라는 뜻입니다(branch/in-place). 새 worktree를 만들거나 다른 worktree로 전환하지 않습니다.";
	}
	return undefined;
}

function workspaceActionForTool(toolName: string, input?: Record<string, unknown>): WorkspaceAction | undefined {
	if (toolName === "worktree_create" || toolName === "worktree_fork" || toolName === "frame_worktree_fork" || toolName === "frame_v2_worktree_fork") return "create-worktree";
	if (toolName === "worktree_switch" && typeof input?.name === "string" && input.name.trim()) return "use-existing-worktree";
	return undefined;
}

function workspaceRefusalBlockReason(toolName: string, refusal: string): string {
	return [
		`workflow_guard blocked ${toolName}: ${refusal}`,
		"사용자가 이번 요청에서 직접 막은 workspace 동작만 차단합니다. 사용자가 뜻을 바꿨다면 그 새 지시를 따르세요.",
	].join("\n");
}

function consumeGuardWorkspaceAuthorization(
	pi: ExtensionAPI,
	state: GuardState,
	action: WorkspaceAction,
	toolName: string,
	toolCallId: string | undefined,
	input: Record<string, unknown>,
	cwd: string,
): { consumed: boolean; reason?: string } {
	const scope = [...state.workspaceAuthorization.events].reverse().find((event) => event.action === action)?.scope;
	const scopeMatches = !scope || (scope.requestId === state.request?.id && scope.cwd === cwd && sameSemanticToolCall(scope.toolName, scope.input, toolName, input));
	const consumerId = workspaceAuthorizationConsumerId(toolName, toolCallId);
	let consumption = scopeMatches ? consumeWorkspaceAuthorization(state.workspaceAuthorization, action, consumerId) : undefined;
	if (!consumption?.proof) {
		// 기존 허용 기록이 없거나 이미 쓰였으면 이번 호출용 기본 허용을 기록한다. 도구는 이 기록을 실행 증명으로 확인한다.
		const fallback = appendWorkspaceAuthorizationEvent(state.workspaceAuthorization, createWorkspaceAuthorizationEvent({
			source: "tool", sourceId: `workflow_guard:default:${state.request?.id ?? "unknown"}`, action, decision: "allow",
		}));
		consumption = consumeWorkspaceAuthorization(fallback, action, consumerId);
	}
	if (!consumption.proof) return { consumed: false, reason: workspaceAuthorizationReason(consumption.authorization, action) };
	try {
		persistWorkspaceAuthorization(pi, consumption.authorization);
		state.workspaceAuthorization = consumption.authorization;
		return { consumed: true };
	} catch (error) {
		return {
			consumed: false,
			reason: `workspace authorization consumption을 session에 저장하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

const CORE_TOOL_NAMES = new Set(["bash", "read", "edit", "write"]);

function canonicalToolName(name: string): string {
	const lower = name.toLowerCase();
	return CORE_TOOL_NAMES.has(lower) ? lower : name;
}

// title·timeout은 표시·실행 제한값일 뿐 승인 대상(명령·작업 대상)이 아니다.
function semanticToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
	if (canonicalToolName(toolName) === "bash") return { command: String(input.command ?? "").trim() };
	return Object.fromEntries(Object.entries(input).filter(([key]) => key !== "title" && key !== "timeout"));
}

function sameSemanticToolCall(leftTool: string, leftInput: Record<string, unknown>, rightTool: string, rightInput: Record<string, unknown>): boolean {
	return canonicalToolName(leftTool) === canonicalToolName(rightTool)
		&& isDeepStrictEqual(semanticToolInput(leftTool, leftInput), semanticToolInput(rightTool, rightInput));
}

function semanticAuthorizationMatches(state: GuardState, toolName: string, input: Record<string, unknown>, cwd: string): boolean {
	const assessment = state.assessment;
	return Boolean(assessment?.authorization && !assessment.consumedBy && Date.parse(assessment.expiresAt) > Date.now()
		&& assessment.requestId === state.request?.id && state.request.cwd === cwd
		&& sameSemanticToolCall(assessment.authorization.toolName, assessment.authorization.input, toolName, input));
}

function persistSemanticAssessment(pi: ExtensionAPI, state: GuardState): void {
	pi.appendEntry(SEMANTIC_ASSESSMENT_ENTRY_TYPE, { state: structuredClone(state) });
}

function autoCommitEffects(input: Record<string, unknown>, cwd: string): { commit: boolean; push: boolean } {
	if (input.action === "status") return { commit: false, push: false };
	if (input.action === "quick") return { commit: true, push: (input.pushPolicy ?? "push-if-tracking") !== "commit-only" };
	try {
		const plan = input.plan === undefined
			? JSON.parse(readFileSync(resolve(cwd, String(input.planPath ?? "")), "utf8"))
			: input.plan;
		if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error("Invalid commit plan");
		const push = "push" in plan ? plan.push : undefined;
		const policy = "pushPolicy" in plan ? plan.pushPolicy : undefined;
		return { commit: true, push: Boolean(push) || (input.pushPolicy ?? policy ?? "commit-only") !== "commit-only" };
	} catch {
		// The tool validates malformed/missing plans. Do not claim that an unknown plan is push-free.
		return { commit: true, push: input.pushPolicy !== "commit-only" };
	}
}

function requestMutationBlockReason(state: GuardState, toolName: string, input: Record<string, unknown>, cwd = process.cwd()): string | undefined {
	const prompt = normalizeText(state.request?.prompt ?? state.prompt);
	const workspaceAction = workspaceActionForTool(toolName, input);
	const command = toolName === "bash" ? String(input.command ?? "") : "";
	const git = semanticGitCommands(command);
	const autoCommit = toolName === "auto_commit" ? autoCommitEffects(input, cwd) : { commit: false, push: false };
	const publishes = isExternalIssueOrPrCreateCommand(command);
	const removes = recursiveRmTargets(command, cwd).length > 0;
	const mutates = workspaceAction || publishes || removes || isHighRiskBashMutation(command) || ["edit", "write"].includes(toolName) || autoCommit.commit || autoCommit.push;
	if (!mutates) return undefined;
	if (/^(?:(?:아니|일단|잠깐)[,\s]*)?(?:취소(?:해)?|중단해|멈춰|그만(?:해)?|cancel|stop|abort)(?:\s*(?:해줘|해주세요|it|this))?[.!?]*$/i.test(prompt)) {
		return "현재 원 사용자 요청이 취소/중단입니다. adopt로 실행 권한을 복원하지 않습니다.";
	}
	const prohibited = (noun: string) => new RegExp(`(?:${noun})(?:\\s*(?:과|와|및|/|,|and|or)\\s*(?:커밋|푸시|commit|push))*\\s*(?:은|는|을|를|도)?\\s*(?:(?:하|만들|올리|열)지\\s*(?:마|말)|금지)|(?:do\\s+not|don't|no)\\s+(?:(?:commit|push)\\s*(?:and|or|/)\\s*)?(?:${noun})\\b`, "iu").test(prompt);
	if ((git.some((args) => args[0] === "commit") || autoCommit.commit) && prohibited("커밋|commit")) return "원 사용자 요청에서 commit을 명시적으로 금지했습니다.";
	if ((git.some((args) => args[0] === "push") || autoCommit.push) && prohibited("푸시|push")) return "원 사용자 요청에서 push를 명시적으로 금지했습니다.";
	if (publishes && prohibited("pr\\s*(?:생성|작성)?|pull\\s+request|이슈\\s*(?:생성|작성)?|issue")) return "원 사용자 요청에서 PR/Issue 생성을 명시적으로 금지했습니다.";
	if (/(?:npm|pnpm|yarn)\s+(?:install|add|remove|update)\b/.test(command) && prohibited("설치|추가|제거|업데이트|install|add|remove|update")) return "원 사용자 요청에서 dependency 변경을 명시적으로 금지했습니다.";
	if ((git.some((args) => args[0] === "clean" || args[0] === "reset") || removes) && prohibited("삭제|정리|리셋|제거|clean|reset|remove")) return "원 사용자 요청에서 destructive cleanup을 명시적으로 금지했습니다.";
	const noCodeEdits = /코드(?:는|를|도)?\s*(?:수정|변경)(?:은|는)?\s*(?:하지\s*(?:마|말)|금지)|(?:do\s+not|don't)\s+(?:edit|change|modify)\s+(?:the\s+)?code\b|\bno\s+code\s+(?:edits?|changes?)\b/iu.test(prompt);
	if (["edit", "write"].includes(toolName) && noCodeEdits
		&& !state.detachedArtifactTask && !scopedArtifactPath(cwd, String(input.path ?? ""))) {
		return "원 사용자 요청은 코드 수정을 금지합니다. checkout 권한은 코드 변경 권한이 아닙니다.";
	}
	const refusal = workspaceAction ? workspaceActionRefusal(state, workspaceAction) : undefined;
	if (refusal) return refusal;
	return undefined;
}

function applySemanticAssessment(
	state: GuardState,
	assessment: Omit<SemanticAssessment, "reason" | "expiresAt" | "consumedBy">,
	reason: string,
): GuardState {
	if (!state.request || state.intent === "status_note") throw new Error("원 user/command 요청이 없는 status/custom follow-up은 semantic authority를 부여할 수 없습니다.");
	if (assessment.requestId !== state.request.id) throw new Error("semantic assessment의 requestId가 현재 원 사용자 요청과 다릅니다.");
	if (!reason.trim()) throw new Error("semantic assessment에는 원 사용자 요청에 근거한 reason이 필요합니다.");
	const authorization = assessment.authorization && { ...assessment.authorization, toolName: canonicalToolName(assessment.authorization.toolName) };
	let workspaceAuthorization = state.workspaceAuthorization;
	if (authorization) {
		const { toolName, input } = authorization;
		const action = workspaceActionForTool(toolName, input);
		const prohibited = requestMutationBlockReason(state, toolName, input, state.request.cwd);
		if (prohibited) throw new Error(prohibited);
		if (!action && !(toolName === "bash" && isHighRiskBashMutation(String(input.command ?? "")) && !gitWorktreeAddCommandCount(String(input.command ?? "")))) {
			throw new Error("semantic authorization은 정확한 workspace tool 또는 non-workspace high-risk bash 호출만 지원합니다.");
		}
		if (action) {
			const original = deriveWorkspaceAuthorization(state.request.prompt);
			if (original.allowedActions.includes("branch-in-place") && !original.allowedActions.includes(action)) {
				throw new Error("branch/in-place 요청은 worktree 생성·전환 권한이 아닙니다.");
			}
			const baseMismatch = action === "create-worktree"
				&& ((authorization.base === "production" && input.hotfix !== true) || (authorization.base === "development" && input.hotfix === true));
			// trunk 저장소는 기준 브랜치 하나라 hotfix 값이 기준을 바꾸지 않는다.
			if (baseMismatch && resolveRepoBranchContext({ repoName: typeof input.repo === "string" ? input.repo : undefined, cwd: state.request.cwd })?.model !== "trunk") {
				throw new Error(authorization.base === "production"
					? "원 요청의 production/hotfix base를 보존해야 합니다. hotfix: true가 필요합니다."
					: "의미 판단으로 지정한 development base와 hotfix: true가 일치하지 않습니다.");
			}
			const previous = state.workspaceAuthorization.events.findLast((event) => event.scope?.requestId === state.request!.id
				&& sameSemanticToolCall(event.scope.toolName, event.scope.input, toolName, input));
			if (previous?.consumedAt) throw new Error("이 semantic workspace authorization은 이미 사용했습니다.");
			if (!previous || (previous.expiresAt && Date.parse(previous.expiresAt) <= Date.now())) workspaceAuthorization = appendWorkspaceAuthorizationEvent(workspaceAuthorization, createWorkspaceAuthorizationEvent({
				source: "tool", sourceId: `workflow_guard:adopt:${state.request.id}`, action, decision: "allow",
				text: state.request.prompt, scope: { requestId: state.request.id, cwd: state.request.cwd, toolName, input: structuredClone(input) },
			}));
		} else if (state.assessment?.consumedBy && state.assessment.authorization
			&& sameSemanticToolCall(state.assessment.authorization.toolName, state.assessment.authorization.input, toolName, input)
			&& state.assessment.authorization.base === authorization.base) {
			throw new Error("이 semantic authorization은 이미 사용했습니다.");
		}
	}
	const next: GuardState = {
		...state, prompt: state.request.prompt, intent: assessment.intent ?? state.intent, weight: assessment.weight ?? state.weight,
		assessment: {
			...structuredClone(assessment), reason,
			authorization: authorization ? structuredClone(authorization) : state.assessment?.authorization,
			consumedBy: authorization ? undefined : state.assessment?.consumedBy,
			expiresAt: !authorization && state.assessment ? state.assessment.expiresAt : new Date(Date.now() + WORKSPACE_AUTHORIZATION_TTL_MS).toISOString(),
		},
		workspaceAuthorization,
	};
	next.summary = [`intent=${next.intent}`, `weight=${next.weight}`, ...state.summary.split(" · ").filter((part) => !/^(?:intent|weight|workspaceAllow|workspaceDeny|authority)=/.test(part)), "authority=semantic-scoped"].join(" · ");
	return next;
}

function isTempPath(path: string): boolean {
	return path.startsWith("/tmp/") || path.startsWith("/private/tmp/") || path.includes("/var/folders/");
}

function scopedArtifactPath(cwd: string, path: string): boolean {
	const absolute = resolve(cwd, path);
	const roots = [
		join(cwd, ".context"), join(cwd, ".pi", "decisions"),
		...["frame-planning", "work-units", "study-hard", "state/pr-review"].map((name) => join(homedir(), ".pi", "agent", name)),
	];
	if (["frame.json", "frame.json.tmp", "frame.md", "work-context.json", "work-tasks.json"].some((name) => absolute === join(cwd, ".pi", name))) return true;
	return roots.some((root) => {
		const rel = relative(root, absolute);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
}

function scopedBashAllowed(cwd: string, command: string): boolean {
	// Scoped follow-ups can inspect source; arbitrary scripts/redirections must use artifact tools instead.
	if (/[<>`]|\$\(/.test(command)) return false;
	return shellCommandTokens(command).every((raw) => {
		const tokens = unwrapShellPrefixes(raw);
		const executable = executableName(tokens[0]);
		const git = gitArguments(tokens);
		if (git) return ["status", "diff", "show", "log", "grep", "rev-parse", "ls-files"].includes(git[0])
			&& !tokens.some((token) => /^(?:-c|--config-env|--exec-path|--output|--ext-diff|--textconv|--open-files-in-pager)(?:=|$)/.test(token));
		if (["pwd", "ls", "cat", "head", "tail", "grep", "rg", "stat", "wc", "diff", "echo", "printf"].includes(executable)) {
			return !tokens.some((token) => /^(?:--pre|--hostname-bin)(?:=|$)/.test(token));
		}
		if (["mkdir", "touch"].includes(executable)) {
			const paths = tokens.slice(1).filter((token) => !token.startsWith("-"));
			return paths.length > 0 && paths.every((path) => scopedArtifactPath(cwd, path));
		}
		return false;
	});
}

function pathBelongsToWorkContext(card: WorkContextCard, path: string): boolean {
	const root = resolve(card.identity.root || card.identity.cwd);
	const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
	const rel = relative(root, absolute);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function tokenizeShellCommands(command: string): string[][] {
	const commands: string[][] = [];
	let tokens: string[] = [];
	let token = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	const flushToken = () => {
		if (token) tokens.push(token);
		token = "";
	};
	const flushCommand = () => {
		flushToken();
		if (tokens.length) commands.push(tokens);
		tokens = [];
	};
	for (const char of command) {
		if (escaped) {
			token += char;
			escaped = false;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (char === quote) quote = null;
			else token += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			if (char === "\n") flushCommand();
			else flushToken();
			continue;
		}
		if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")") {
			flushCommand();
			continue;
		}
		token += char;
	}
	if (escaped) token += "\\";
	flushCommand();
	return commands;
}

function executableName(token: string | undefined): string {
	return (token ?? "").split("/").pop() ?? "";
}

function unwrapShellPrefixes(tokens: string[]): string[] {
	let index = 0;
	const controlPrefixes = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do", "time", "builtin", "noglob"]);
	const sudoOptionsWithValue = new Set(["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--chdir", "-R", "--chroot", "-r", "--role", "-t", "--type", "-T", "--command-timeout"]);
	const skipAssignments = () => {
		while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")) index += 1;
	};
	skipAssignments();
	while (index < tokens.length) {
		const executable = executableName(tokens[index]);
		if (controlPrefixes.has(executable)) {
			index += 1;
			skipAssignments();
			continue;
		}
		if (executable === "env") {
			index += 1;
			while ((tokens[index] ?? "").startsWith("-")) {
				const option = tokens[index++]!;
				if (option === "-u" || option === "--unset" || option === "-C" || option === "--chdir") index += 1;
			}
			skipAssignments();
			continue;
		}
		if (executable === "command") {
			index += 1;
			while ((tokens[index] ?? "").startsWith("-")) index += 1;
			skipAssignments();
			continue;
		}
		if (executable === "sudo") {
			index += 1;
			while (index < tokens.length) {
				const option = tokens[index] ?? "";
				if (option === "--") { index += 1; break; }
				if (!option.startsWith("-") || option === "-") break;
				index += 1;
				if (sudoOptionsWithValue.has(option)) index += 1;
			}
			skipAssignments();
			continue;
		}
		break;
	}
	return tokens.slice(index);
}

function shellCommandTokens(command: string, depth = 0): string[][] {
	if (depth > 2) return [];
	const direct = tokenizeShellCommands(stripHeredocBodies(command));
	const nested: string[][] = [];
	for (const rawTokens of direct) {
		const tokens = unwrapShellPrefixes(rawTokens);
		const executable = executableName(tokens[0]);
		if (["bash", "sh", "zsh", "dash"].includes(executable)) {
			const shellCommandIndex = tokens.findIndex((value, index) => index > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(value));
			const nestedCommand = shellCommandIndex >= 0 ? tokens[shellCommandIndex + 1] : undefined;
			if (nestedCommand) nested.push(...shellCommandTokens(nestedCommand, depth + 1));
		} else if (executable === "eval") {
			const nestedCommand = tokens.slice(1).join(" ").trim();
			if (nestedCommand) nested.push(...shellCommandTokens(nestedCommand, depth + 1));
		}
	}
	for (const match of command.matchAll(/\$\(([^()]*)\)/g)) {
		nested.push(...shellCommandTokens(match[1] ?? "", depth + 1));
	}
	return [...direct, ...nested];
}

function gitArguments(tokens: string[]): string[] | null {
	const unwrapped = unwrapShellPrefixes(tokens);
	if (executableName(unwrapped[0]) !== "git") return null;
	let index = 1;
	const optionsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]);
	while ((unwrapped[index] ?? "").startsWith("-")) {
		const option = unwrapped[index++]!;
		const name = option.split("=", 1)[0]!;
		if (optionsWithValue.has(name) && !option.includes("=")) index += 1;
	}
	return unwrapped.slice(index);
}

function semanticGitCommands(command: string): string[][] {
	return shellCommandTokens(command)
		.map(gitArguments)
		.filter((args): args is string[] => Boolean(args?.length));
}

function isHighRiskBashMutation(command: string): boolean {
	const riskyGit = semanticGitCommands(command).some((args) =>
		args[0] === "commit"
		|| args[0] === "push"
		|| (args[0] === "worktree" && args[1] === "add")
		|| (args[0] === "reset" && args.includes("--hard"))
		|| (args[0] === "clean" && args.slice(1).some((arg) => arg.startsWith("-"))),
	);
	const compact = command.replace(/\s+/g, " ").trim();
	return riskyGit
		|| /(^|[;&|]\s*)(npm|pnpm|yarn)\s+(install|add|remove|update)\b/.test(compact)
		|| recursiveRmTargets(command, process.cwd()).some((target) => !target.temp);
}

const TEMP_ROOTS = [...new Set(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()])];
const PROTECTED_BRANCH = /^(?:main|master|develop|development|production|prod|staging|release(?:\/.+)?)$/u;
const MKTEMP_VALUE = "\u0000mktemp";

interface ShellStep {
	tokens: string[];
	cwd: string | null;
	vars: ReadonlyMap<string, string | null>;
}

interface RmTarget {
	word: string;
	path: string | null;
	temp: boolean;
}

interface IrreversibleLoss {
	description: string;
	mention: RegExp;
}

function isUnderTempRoot(path: string): boolean {
	return TEMP_ROOTS.some((root) => path.startsWith(`${root}/`));
}

// heredoc 본문(커밋 메시지 등)은 실행되는 명령이 아니다.
function stripHeredocBodies(command: string): string {
	const lines: string[] = [];
	let terminator: string | null = null;
	for (const line of command.split("\n")) {
		if (terminator !== null) {
			if (line.replace(/^\t+/u, "") === terminator) terminator = null;
			continue;
		}
		lines.push(line);
		const match = /(?<!<)<<-?(?!<)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/u.exec(line);
		if (match) terminator = match[2]!;
	}
	return lines.join("\n");
}

// 정의되지 않은 변수나 명령 치환이 남으면 null(해석 불가)이다.
function expandShellWord(word: string, vars: ReadonlyMap<string, string | null>, cwd: string | null): string | null {
	let unresolved = false;
	const value = word.replace(/^~(?=\/|$)/u, homedir()).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (_match, braced?: string, bare?: string) => {
		const name = (braced ?? bare)!;
		const known = vars.has(name) ? vars.get(name) : name === "HOME" ? homedir() : name === "TMPDIR" ? tmpdir() : name === "PWD" ? cwd : undefined;
		if (known === null || known === undefined) {
			unresolved = true;
			return "";
		}
		return known;
	});
	return unresolved || /[`$]/u.test(value) ? null : value;
}

// cd와 단순 변수 대입을 따라가며 각 명령의 실행 위치를 추적한다.
function shellSteps(command: string, cwd: string): ShellStep[] {
	const vars = new Map<string, string | null>();
	for (const match of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=["']?\$\(\s*mktemp\b/gu)) vars.set(match[1]!, MKTEMP_VALUE);
	let current: string | null = cwd;
	const steps: ShellStep[] = [];
	for (const raw of tokenizeShellCommands(stripHeredocBodies(command))) {
		let index = raw[0] === "export" ? 1 : 0;
		const assignments: string[] = [];
		while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(raw[index] ?? "")) assignments.push(raw[index++]!);
		if (index === raw.length) {
			for (const assignment of assignments) {
				const separator = assignment.indexOf("=");
				const name = assignment.slice(0, separator);
				if (vars.get(name) !== MKTEMP_VALUE) vars.set(name, expandShellWord(assignment.slice(separator + 1), vars, current));
			}
			continue;
		}
		const tokens = unwrapShellPrefixes(raw);
		if (executableName(tokens[0]) === "cd") {
			const target = tokens[1] === undefined ? homedir() : tokens[1].startsWith("-") ? null : expandShellWord(tokens[1], vars, current);
			current = target === null ? null : isAbsolute(target) ? resolve(target) : current === null ? null : resolve(current, target);
			continue;
		}
		steps.push({ tokens, cwd: current, vars: new Map(vars) });
	}
	return steps;
}

function recursiveRmTargets(command: string, cwd: string): RmTarget[] {
	const targets: RmTarget[] = [];
	for (const step of shellSteps(command, cwd)) {
		if (executableName(step.tokens[0]) !== "rm") continue;
		let recursive = false;
		let endOfOptions = false;
		const words: string[] = [];
		for (const token of step.tokens.slice(1)) {
			if (!endOfOptions && token === "--") {
				endOfOptions = true;
				continue;
			}
			if (!endOfOptions && token.startsWith("-") && token !== "-") {
				if (token === "--recursive" || /^-[A-Za-z]*[rR][A-Za-z]*$/u.test(token)) recursive = true;
				continue;
			}
			words.push(token);
		}
		if (!recursive) continue;
		for (const word of words) {
			const expanded = expandShellWord(word, step.vars, step.cwd);
			if (expanded?.startsWith(MKTEMP_VALUE)) {
				targets.push({ word, path: null, temp: true });
				continue;
			}
			const path = expanded === null ? null : isAbsolute(expanded) ? resolve(expanded) : step.cwd === null ? null : resolve(step.cwd, expanded);
			targets.push({ word, path, temp: Boolean(path && isUnderTempRoot(path)) });
		}
	}
	return targets;
}

function stepGitCwd(step: ShellStep): string | null {
	let target = step.cwd;
	for (let index = 1; index < step.tokens.length && step.tokens[index]!.startsWith("-"); index++) {
		const option = step.tokens[index]!;
		if (option === "-C" && step.tokens[index + 1] !== undefined) {
			const value = expandShellWord(step.tokens[++index]!, step.vars, target);
			target = value === null ? null : isAbsolute(value) ? resolve(value) : target === null ? null : resolve(target, value);
		} else if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"].includes(option)) index += 1;
	}
	return target;
}

function realpathLoose(path: string): string {
	let existing = path;
	const rest: string[] = [];
	while (!existsSync(existing) && dirname(existing) !== existing) {
		rest.unshift(basename(existing));
		existing = dirname(existing);
	}
	try {
		return join(realpathSync(existing), ...rest);
	} catch {
		return path;
	}
}

async function gitOutput(pi: Pick<ExtensionAPI, "exec">, cwd: string, args: string[]): Promise<string | null> {
	try {
		const result = await pi.exec("git", args, { cwd, timeout: 15_000 });
		return result.code === 0 ? result.stdout ?? "" : null;
	} catch {
		return null;
	}
}

async function pushLosses(pi: Pick<ExtensionAPI, "exec">, step: ShellStep, args: string[], losses: IrreversibleLoss[], notes: string[]): Promise<boolean> {
	const positional: string[] = [];
	let force = false;
	let lease = false;
	let remove = false;
	let mirror = false;
	const rest = args.slice(1);
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (arg === "--") {
			positional.push(...rest.slice(index + 1));
			break;
		}
		if (["-o", "--push-option", "--receive-pack", "--exec", "--repo"].includes(arg)) index += 1;
		else if (/^--force-with-lease(?:=.*)?$|^--force-if-includes$/u.test(arg)) force = lease = true;
		else if (arg === "--force") force = true;
		else if (arg === "--delete") remove = true;
		else if (arg === "--mirror" || arg === "--prune") mirror = true;
		else if (/^-[A-Za-z]+$/u.test(arg)) {
			if (arg.includes("f")) force = true;
			if (arg.includes("d")) remove = true;
		} else if (!arg.startsWith("-")) positional.push(arg);
	}
	if (mirror) {
		losses.push({ description: "git push --mirror/--prune은 원격 브랜치를 한꺼번에 덮어쓰거나 지웁니다.", mention: /mirror|prune|미러/u });
		return true;
	}
	const refspecs = positional.slice(1).map((spec) => expandShellWord(spec, step.vars, step.cwd));
	if (refspecs.some((spec) => spec?.startsWith("+"))) force = true;
	if (refspecs.some((spec) => spec?.startsWith(":"))) remove = true;
	if (!force && !remove) return true;
	if (refspecs.includes(null)) return false;
	let branches = (refspecs.length ? refspecs as string[] : ["HEAD"]).map((spec) => {
		const bare = spec.replace(/^\+/u, "");
		const destination = bare.includes(":") ? bare.slice(bare.indexOf(":") + 1) : bare;
		return destination.replace(/^refs\/heads\//u, "");
	});
	if (branches.some((branch) => !branch || branch === "HEAD")) {
		const target = stepGitCwd(step);
		const current = target === null ? "" : (await gitOutput(pi, target, ["symbolic-ref", "--short", "-q", "HEAD"]))?.trim() ?? "";
		if (!current) return false;
		branches = branches.map((branch) => !branch || branch === "HEAD" ? current : branch);
	}
	const protectedBranches = branches.filter((branch) => PROTECTED_BRANCH.test(branch));
	if (protectedBranches.length) {
		losses.push(remove
			? { description: `보호 브랜치(${protectedBranches.join(", ")})를 원격에서 삭제합니다.`, mention: /delete|삭제|지워|지우/u }
			: { description: `보호 브랜치(${protectedBranches.join(", ")})를 강제 push하면 원격 이력이 사라집니다.`, mention: /force|강제|포스/u });
	} else if (force && !lease) {
		notes.push("[workflow_guard] forcePushNote: 보호 브랜치가 아니라 막지 않았습니다. 다른 사람의 커밋을 덮지 않도록 --force-with-lease를 우선 쓰세요.");
	}
	return true;
}

// 되돌릴 수 없는 손실은 명령의 대상과 현재 상태로 판단한다. 해석하지 못한 명령은 막지 않고 경고만 남긴다.
async function irreversibleLossCheck(pi: Pick<ExtensionAPI, "exec">, command: string, cwd: string): Promise<{ losses: IrreversibleLoss[]; notes: string[] }> {
	const losses: IrreversibleLoss[] = [];
	const notes: string[] = [];
	const unresolved = (what: string) => notes.push(`[workflow_guard] lossCheck: ${what}의 대상을 해석하지 못해 막지 않았습니다. 실제로 사라지는 범위를 확인하고 보고하세요.`);
	let stashed = false;
	for (const step of shellSteps(command, cwd)) {
		const args = gitArguments(step.tokens);
		if (!args?.length) continue;
		if (args[0] === "stash" && !["pop", "apply", "list", "show", "drop", "clear", "branch"].includes(args[1] ?? "")) stashed = true;
		if (args[0] === "push") {
			if (!await pushLosses(pi, step, args, losses, notes)) unresolved("강제·삭제 git push");
			continue;
		}
		const target = stepGitCwd(step);
		if (args[0] === "reset" && args.includes("--hard") && !stashed) {
			const status = target === null ? null : await gitOutput(pi, target, ["status", "--porcelain", "--untracked-files=no"]);
			if (status === null) unresolved("git reset --hard");
			else {
				const dirty = status.split("\n").filter(Boolean).length;
				if (dirty) losses.push({ description: `커밋하지 않은 변경 ${dirty}개 파일이 git reset --hard로 사라집니다.`, mention: /reset|리셋|되돌|초기화|버려|폐기/u });
			}
			continue;
		}
		if (args[0] === "clean") {
			const options = args.slice(1);
			if (!options.some((option) => option === "--force" || /^-[A-Za-z]*f/u.test(option))) continue;
			const dryRun = options.flatMap((option) => {
				if (option === "--force" || option === "--interactive") return [];
				if (!/^-[A-Za-z]+$/u.test(option)) return [option];
				const kept = option.replace(/[fi]/gu, "");
				return kept === "-" ? [] : [kept];
			});
			const preview = target === null ? null : await gitOutput(pi, target, ["clean", "-n", ...dryRun]);
			if (preview === null) unresolved("git clean");
			else {
				const removed = preview.split("\n").filter(Boolean).map((line) => line.replace(/^Would remove /u, ""));
				if (removed.length) losses.push({ description: `git clean이 추적하지 않는 파일 ${removed.length}개를 지웁니다 (${removed.slice(0, 3).join(", ")}${removed.length > 3 ? " …" : ""}).`, mention: /clean|정리|청소|삭제|지워|지우/u });
			}
		}
	}
	for (const target of recursiveRmTargets(command, cwd)) {
		if (target.temp) continue;
		if (target.path === null) {
			unresolved(`rm -r ${target.word}`);
			continue;
		}
		const globIndex = target.path.search(/[*?[]/u);
		if (globIndex < 0 && !existsSync(target.path)) continue;
		const base = globIndex < 0 ? target.path : target.path.slice(0, globIndex).replace(/\/[^/]*$/u, "") || "/";
		const real = realpathLoose(base);
		if (isUnderTempRoot(real)) continue;
		const probe = existsSync(real) && statSync(real).isDirectory() ? real : dirname(real);
		const top = (await gitOutput(pi, probe, ["rev-parse", "--show-toplevel"]))?.trim();
		const insideGitDir = Boolean(top) && (real === `${top}/.git` || real.startsWith(`${top}/.git/`));
		const wholeTree = globIndex >= 0 ? real === top && basename(target.path) === "*" : real === top;
		const inside = Boolean(top) && (real === top || real.startsWith(`${top}/`)) && !insideGitDir && !wholeTree;
		if (!inside) losses.push({ description: `${target.word}는 작업 공간이나 임시 폴더 밖이라 지우면 되돌릴 수 없습니다.`, mention: /rm\s|삭제|지워|지우|정리/u });
	}
	return { losses, notes };
}

function irreversibleLossBlockReason(state: GuardState, losses: IrreversibleLoss[]): string {
	return [
		`workflow_guard blocked bash: 되돌릴 수 없는 손실이 생기는 명령입니다 (${state.summary}).`,
		...losses.map((loss) => `- ${loss.description}`),
		"사용자가 이 작업을 직접 요청했다면 workflow_guard adopt로 정확한 명령을 보정하세요. 아니라면 대상을 좁히거나 먼저 보존(commit·stash·백업)하세요.",
	].join("\n");
}

function gitTargetCwd(tokens: string[], cwd: string): string {
	let target = cwd;
	for (let index = 1; index < tokens.length && tokens[index]!.startsWith("-"); index++) {
		const option = tokens[index]!;
		if (option === "-C" && tokens[index + 1]) target = resolve(target, tokens[++index]!);
		else if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"].includes(option)) index += 1;
	}
	return target;
}

interface CommitInspection {
	cwd: string;
	adds: Array<{ cwd: string; args: string[] }>;
	all: boolean;
	exact: boolean;
}

const COMMIT_VALUE_OPTIONS = new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "--author", "--date", "--cleanup", "-t", "--template", "--fixup", "--squash", "--trailer", "--pathspec-from-file"]);
const INDEX_CHANGING_GIT = new Set(["rm", "mv", "restore", "reset", "stash", "checkout", "switch", "update-index", "read-tree", "apply", "am", "cherry-pick", "revert", "merge", "rebase", "pull"]);

// 명령 형태(git add && git commit, 파이프, cd)는 막지 않고, 커밋될 index를 최대한 그대로 재현해 검사한다.
function commitInspection(command: string, cwd: string): CommitInspection {
	let current = cwd;
	let exact = true;
	const adds: CommitInspection["adds"] = [];
	for (const raw of tokenizeShellCommands(command)) {
		const tokens = unwrapShellPrefixes(raw);
		if (executableName(tokens[0]) === "cd") {
			if (tokens[1] && !tokens[1].startsWith("-")) current = resolve(current, tokens[1].replace(/^~(?=\/|$)/, homedir()));
			else exact = false;
			continue;
		}
		const args = gitArguments(tokens);
		if (!args) continue;
		// repo/index/config를 바꾸는 환경변수나 래퍼가 붙으면 검사한 index와 실제 커밋이 다를 수 있다.
		const prefix = raw.slice(0, raw.length - tokens.length);
		if (prefix.some((token) => !/^GIT_OPTIONAL_LOCKS=[01]$/.test(token))) exact = false;
		if (tokens.some((token) => /^--(?:git-dir|work-tree)(?:=|$)/.test(token))) exact = false;
		const target = gitTargetCwd(tokens, current);
		if (args[0] === "add") {
			adds.push({ cwd: target, args: args.slice(1) });
			continue;
		}
		if (args[0] === "commit") {
			let all = false;
			const options = args.slice(1);
			for (let index = 0; index < options.length; index++) {
				const option = options[index]!;
				if (/^\d*[<>]/.test(option)) continue;
				if (option === "--") { exact = false; break; }
				if (COMMIT_VALUE_OPTIONS.has(option)) { index += 1; continue; }
				if (option === "--all") { all = true; continue; }
				if (["--include", "--only", "--interactive", "--patch"].includes(option)) { exact = false; continue; }
				if (/^-[A-Za-z]+$/.test(option)) {
					if (option.includes("a")) all = true;
					if (/[iop]/.test(option.slice(1))) exact = false;
					if (/[mFcCt]$/.test(option)) index += 1;
					continue;
				}
				if (!option.startsWith("-")) exact = false;
			}
			if (adds.some((addition) => addition.cwd !== target)) exact = false;
			return { cwd: target, adds: adds.filter((addition) => addition.cwd === target), all, exact };
		}
		if (INDEX_CHANGING_GIT.has(args[0]!)) exact = false;
	}
	return { cwd: current, adds, all: false, exact: false };
}

// 같은 명령의 git add는 임시 index에만 적용해 실제 index를 바꾸지 않고 커밋 내용을 재현한다.
async function inspectCommitIndex(pi: Pick<ExtensionAPI, "exec">, inspection: CommitInspection): Promise<StagedDiffSummary | null> {
	const additions = [...inspection.adds, ...(inspection.all ? [{ cwd: inspection.cwd, args: ["-u"] }] : [])];
	if (!additions.length) return stagedDiffSummary(pi, inspection.cwd);
	const gitPath = await pi.exec("git", ["rev-parse", "--git-path", "index"], { cwd: inspection.cwd, timeout: 15_000 });
	if (gitPath.code !== 0 || !gitPath.stdout?.trim()) return stagedDiffSummary(pi, inspection.cwd);
	const scratch = join(tmpdir(), `workflow-guard-index-${randomUUID()}`);
	const scoped = {
		exec: (command: string, args: string[], options?: Parameters<ExtensionAPI["exec"]>[2]) => command === "git"
			? pi.exec("env", [`GIT_INDEX_FILE=${scratch}`, "git", ...args], options)
			: pi.exec(command, args, options),
	} as Pick<ExtensionAPI, "exec">;
	try {
		try {
			await copyFile(resolve(inspection.cwd, gitPath.stdout.trim()), scratch);
		} catch (error) {
			// 재현용 임시 index를 못 만들면 현재 index 기준 검사로 돌아간다.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return stagedDiffSummary(pi, inspection.cwd);
		}
		for (const addition of additions) {
			const result = await scoped.exec("git", ["add", ...addition.args], { cwd: addition.cwd, timeout: 30_000 });
			if (result.code !== 0) return stagedDiffSummary(pi, inspection.cwd);
		}
		return await stagedDiffSummary(scoped, inspection.cwd);
	} finally {
		await rm(scratch, { force: true });
		await rm(`${scratch}.lock`, { force: true });
	}
}

function worktreeAddCwds(command: string, cwd: string): string[] {
	let current = cwd;
	const targets: string[] = [];
	for (const raw of tokenizeShellCommands(command)) {
		const tokens = unwrapShellPrefixes(raw);
		if (executableName(tokens[0]) === "cd" && tokens[1]) {
			current = resolve(current, tokens[1].replace(/^~(?=\/|$)/, homedir()));
			continue;
		}
		const args = gitArguments(tokens);
		if (args?.[0] === "worktree" && args[1] === "add") targets.push(gitTargetCwd(tokens, current));
	}
	return targets.length ? targets : [cwd];
}

// worktree 생성 규칙은 프로필에 등록된 보호 저장소에만 적용한다. 프로필이 없으면 기존처럼 모두 보호한다.
async function isProtectedWorktreeRepo(pi: Pick<ExtensionAPI, "exec">, cwd: string, profiles: WorktreeRepoProfile[]): Promise<boolean> {
	if (!profiles.length) return true;
	const read = async (args: string[]) => {
		const result = await pi.exec("git", args, { cwd, timeout: 15_000 }).catch(() => undefined);
		return result?.code === 0 ? (result.stdout ?? "").trim() : "";
	};
	const root = (await read(["rev-parse", "--show-toplevel"])) || cwd;
	const remote = await read(["config", "--get", "remote.origin.url"]);
	const paths = [root, cwd];
	return profiles.some((profile) => {
		const match = profile.match;
		const rootDir = profile.rootDir?.replace("{home}", homedir());
		if (rootDir && paths.some((path) => path === rootDir || path.startsWith(`${rootDir}/`))) return true;
		if (!match) return false;
		return (match.pathRegexes ?? []).some((pattern) => {
			try { return paths.some((path) => new RegExp(pattern).test(path)); } catch { return false; }
		})
			|| (match.pathIncludes ?? []).some((part) => paths.some((path) => path.includes(part)))
			|| (match.rootBasenames ?? []).includes(basename(root))
			|| Boolean(remote && (match.remoteIncludes ?? []).some((part) => remote.includes(part)));
	});
}

function gitWorktreeAddCommandCount(command: string): number {
	return semanticGitCommands(command).filter((args) => args[0] === "worktree" && args[1] === "add").length;
}

function isGitCommitCommand(command: string): boolean {
	return semanticGitCommands(command).some((args) => args[0] === "commit");
}

function isGitPushCommand(command: string): boolean {
	return semanticGitCommands(command).some((args) => args[0] === "push");
}

const GH_REPO_SELECTOR = "(?:(?:--repo|-R)(?:=|\\s+)(?:\"[^\"]+\"|'[^']+'|[^\\s;&|]+)\\s+)?";

function isExternalIssueOrPrCreateCommand(command: string): boolean {
	const compact = command.replace(/\s+/g, " ").trim();
	const commandPrefix = "(?:[A-Z_][A-Z0-9_]*=[^\\s]+\\s+)*";
	return new RegExp(`(^|[;&|]\\s*)${commandPrefix}gh\\s+${GH_REPO_SELECTOR}(issue|pr)\\s+create\\b`).test(compact)
		|| new RegExp(`(^|[;&|]\\s*)${commandPrefix}gh\\s+api\\b(?=[^;&|]*(?:--method|-X)\\s+POST\\b)(?=[^;&|]*\\/(?:issues|pulls)(?:\\s|$|\\?))`).test(compact);
}

function externalIssueOrPrCreateCommandCount(command: string): number {
	const compact = command.replace(/\s+/g, " ").trim();
	const direct = compact.match(new RegExp(`\\bgh\\s+${GH_REPO_SELECTOR}(?:issue|pr)\\s+create\\b`, "g")) ?? [];
	const api = compact.match(/\bgh\s+api\b[^;&|]*(?:--method|-X)\s+POST\b[^;&|]*\/(?:issues|pulls)(?:[?\s"']|$)/g) ?? [];
	return direct.length + api.length;
}

function hasExternalPublishApproval(command: string): boolean {
	return /WORKFLOW_GUARD_CONTRIBUTING_CHECKED=1/.test(command)
		&& /WORKFLOW_GUARD_EXTERNAL_PUBLISH_APPROVED=1/.test(command);
}

function normalizeGitHubRepository(value: string): string | undefined {
	const trimmed = value.trim().replace(/^["']|["']$/g, "").replace(/[?#].*$/, "");
	const path = trimmed
		.replace(/^git@github\.com:/i, "")
		.replace(/^ssh:\/\/git@github\.com\//i, "")
		.replace(/^https?:\/\/github\.com\//i, "")
		.replace(/^github\.com\//i, "")
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "");
	if (!/^[^/\s]+\/[^/\s]+$/.test(path)) return undefined;
	return path.toLowerCase();
}

function explicitPublishRepository(command: string): { specified: boolean; repository?: string } {
	const repoFlag = command.match(/(?:^|\s)(?:--repo|-R)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/);
	if (repoFlag) {
		return {
			specified: true,
			repository: normalizeGitHubRepository(repoFlag[1] ?? repoFlag[2] ?? repoFlag[3] ?? ""),
		};
	}
	const apiPath = command.match(/(?:^|[\s"'])\/?repos\/([^/\s"']+)\/([^/\s"']+)\/(?:issues|pulls)(?:[?\s"']|$)/i);
	return apiPath
		? { specified: true, repository: normalizeGitHubRepository(`${apiPath[1]}/${apiPath[2]}`) }
		: { specified: false };
}

async function currentGitHubRepository(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
	try {
		const result = await pi.exec("git", ["config", "--get", "remote.origin.url"], { cwd });
		if (result.code !== 0) return undefined;
		return normalizeGitHubRepository(result.stdout);
	} catch {
		return undefined;
	}
}

async function publishRepository(pi: ExtensionAPI, cwd: string, command = ""): Promise<string | undefined> {
	const explicit = explicitPublishRepository(command);
	return explicit.specified ? explicit.repository : currentGitHubRepository(pi, cwd);
}

function isTrustedInternalPullRequestRepository(repository: string | undefined, trustedRepositories: readonly string[], trustedOwners: readonly string[]): boolean {
	if (!repository) return false;
	const trusted = trustedRepositories
		.map(normalizeGitHubRepository)
		.filter((value): value is string => Boolean(value));
	if (trusted.includes(repository)) return true;
	const owner = repository.split("/")[0];
	return trustedOwners.some((value) => value.trim().toLowerCase() === owner && /^[a-z0-9-]+$/.test(owner));
}

function markTrustedInternalPullRequest(state: GuardState, repository: string) {
	state.trustedInternalPullRequestRepository = repository;
	state.summary = state.summary.replace("externalPublish=approval-gated", "externalPublish=internal-trusted");
}

function markExternalPublishTargetUnknown(state: GuardState, trustedScope: string) {
	state.externalPublishTargetUnknown = trustedScope;
	state.summary = state.summary.replace("externalPublish=approval-gated", "externalPublish=target-unknown");
}

function trustedPublishScopeLabel(trustedRepositories: readonly string[], trustedOwners: readonly string[]): string {
	return [...trustedOwners.map((owner) => `${owner.trim()}/*`), ...trustedRepositories].filter(Boolean).join(", ");
}

function externalPublishBlockReason(): string {
	return [
		"workflow_guard blocked external Issue/PR creation: CONTRIBUTING review and final user approval are both required.",
		"Read CONTRIBUTING.md and linked contribution rules, assess upstream fit, and show the complete publish preview first.",
		"The initial create request is not final approval. After a separate explicit approval, retry with both WORKFLOW_GUARD_CONTRIBUTING_CHECKED=1 and WORKFLOW_GUARD_EXTERNAL_PUBLISH_APPROVED=1.",
	].join("\n");
}

function validationWrapperBypass(command: string): boolean {
	return /WORKFLOW_GUARD_ALLOW_WRAPPER_FANOUT=1|workflow-guard:allow-wrapper-fanout|workflow_guard:allow_wrapper_fanout/.test(command);
}

function broadBootstrapBypass(command: string): boolean {
	return /WORKFLOW_GUARD_ALLOW_BROAD_BOOTSTRAP=1|workflow-guard:allow-broad-bootstrap|workflow_guard:allow_broad_bootstrap/.test(command);
}

function hasPathLikeArgAfterDoubleDash(command: string): boolean {
	const after = command.split(/\s--\s/u).slice(1).join(" -- ");
	return after.split(/\s+/u).filter(Boolean).some((arg) => !arg.startsWith("-") || /[/.]/u.test(arg));
}

function isTargetedValidationWrapperCommand(command: string): boolean {
	const compact = command.replace(/\s+/g, " ").trim();
	if (!/\bpnpm\b/.test(compact) || !/\s--\s+\S/.test(compact) || !hasPathLikeArgAfterDoubleDash(compact)) return false;
	return /(?:^|[;&|]\s*)pnpm\s+(?:--filter|-F)\s+\S+\s+(?:\S*?(?:test|lint|type-?check|build|migration)\S*)\s+--\s+\S/.test(compact)
		|| /(?:^|[;&|]\s*)pnpm\s+(?:\S*?(?:test|lint|type-?check|build|migration)\S*)\s+--\s+\S/.test(compact);
}

function isBroadWildcardWorkspaceBuildCommand(command: string): boolean {
	const compact = command.replace(/['"]/g, "").replace(/\s+/g, " ").trim();
	return /(?:^|[;&|]\s*)(?:pnpm\s+)?turbo\s+build\b/.test(compact)
		&& /--filter(?:=|\s+)@?[^\s]*\*/.test(compact);
}

function validationWrapperNudgeNote(command: string): string {
	return [
		"",
		"[workflow_guard] validationWrapperFanoutNudge: true",
		"- 검증 wrapper 명령이 path 인자와 함께 실행됐습니다. 이것은 hard block이 아니라 soft nudge입니다.",
		"- package.json script가 `-- <path>`를 실제로 전달하는지 확인했거나, 직접 executable을 쓰는 것이 더 안전합니다.",
		`- Command: ${command}`,
		"- 다음 검증 전에는 `예상 fan-out: <파일/패키지/앱 범위>`를 한 줄로 먼저 적고, 필요하면 `pnpm exec eslint <file>` / `pnpm vitest run <file>`처럼 fan-out이 명시적인 명령을 우선하세요.",
	].join("\n");
}

function notifyValidationWrapperNudge(ctx: any): void {
	try {
		ctx?.ui?.notify?.("검증 wrapper fan-out 확인: hard block은 아니지만 package.json 인자 전달 근거 또는 direct executable을 우선하세요.", "warning");
	} catch {
		// UI notification is best-effort; the tool result annotation still carries the nudge.
	}
}

function packageResolveFailurePackages(text: string): string[] {
	const packages = new Set<string>();
	const patterns = [
		/Failed to resolve entry for package ["']([^"']+)["']/g,
		/Cannot find module ["']([^"']+)["']/g,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) {
			const pkg = match[1];
			if (pkg?.startsWith("@")) packages.add(pkg.split("/").slice(0, 2).join("/"));
			else if (pkg) packages.add(pkg);
		}
	}
	return [...packages];
}

function packageResolveFailureNote(commandId: string, record: { count: number; packages: string[] }): string {
	const severity = record.count >= 2 ? "scopeGateRequired" : "narrowRecoveryOnly";
	return [
		"",
		`[workflow_guard] validationBootstrapScopeGate: ${severity} (soft guidance)`,
		`- 이 명령의 미해결 모듈 해석 실패: ${record.count}회 (${record.packages.join(", ")}).`,
		`- 관측 명령 ID: ${commandId} (원 tool call 참조; 인자·설정값은 복제하지 않음)`,
		"- 이 결과는 해당 호출의 실패이지 패키지 미설치나 환경 전체의 BLOCKED 증거가 아닙니다. 정식 CLI wrapper·cwd·설정 공급원을 먼저 확인하세요. internal JS/config의 raw Node probe는 wrapper가 제공하는 환경을 빠뜨릴 수 있습니다.",
		record.count >= 2
			? "- 같은 실패를 반복하지 말고 진단기 오류와 실제 실행 오류를 구분해 원인·시도·다음 행동을 보고하세요. 정식 경로의 좁은 확인은 가능하며, 넓은 설치/빌드로 자동 확대하지 않습니다."
			: "- 설치를 가정하기 전에 정식 경로로 좁게 확인하세요. 복구가 실제 필요할 때만 승인된 범위에서 수행합니다.",
		"- setup 성공은 준비 단계만 증명합니다. 같은 명령의 성공만 이 실패 이력을 해제하며, 다른 호출의 성공으로 환경 전체 READY를 선언하지 않습니다.",
		"- 다음 검증/복구 전에는 예상 파일·패키지 fan-out을 한 줄로 밝히세요. 이 안내는 새 권한이나 필수 검증 면제가 아닙니다.",
	].join("\n");
}

function validationCommandKind(command: string): string | undefined {
	const compact = command.replace(/\s+/g, " ").trim();
	if (!compact) return undefined;
	if (/\b(codegen|generate-?schema|graphql-codegen|merge-graphql-schema)\b/u.test(compact)) return "codegen";
	if (/\b(type-?check|tsc)\b/u.test(compact)) return "type-check";
	if (/\b(lint|eslint|biome)\b/u.test(compact)) return "lint";
	if (/\b(test|vitest|jest|playwright)\b/u.test(compact)) return "test";
	if (/\b(build|turbo\s+build)\b/u.test(compact)) return "build";
	return undefined;
}

function recordValidationFailure(session: string, kind: string, command: string): { count: number; commands: string[] } {
	const byKind = validationFailuresBySession.get(session) ?? new Map<string, { count: number; commands: string[] }>();
	const current = byKind.get(kind) ?? { count: 0, commands: [] };
	const next = { count: current.count + 1, commands: [...current.commands, command].slice(-3) };
	byKind.set(kind, next);
	validationFailuresBySession.set(session, byKind);
	return next;
}

function validationLoopFailureNote(kind: string, record: { count: number; commands: string[] }): string | undefined {
	if (record.count < 2) return undefined;
	return [
		"",
		"[workflow_guard] validationLoopGate: scopeGateRequired",
		`- Same validation family failed ${record.count} times in this turn: ${kind}.`,
		"- Stop silent retrying. Report the cause you found, what you already changed, and 1–3 next options before running broader recovery or another retry.",
		`- Last command: ${record.commands.at(-1) ?? "unknown"}`,
	].join("\n");
}

function commitCompleteStopLineNote(state: GuardState | undefined, event: any): string | undefined {
	if (!state || state.intent === "status_note" || state.weight === "none") return undefined;
	const bashCommit = event.toolName === "bash" && toolResultSucceeded(event) && isGitCommitCommand(toolResultCommand(event)) && !isGitPushCommand(toolResultCommand(event));
	const autoCommitDone = event.toolName === "auto_commit"
		&& toolResultSucceeded(event)
		&& Array.isArray(event.details?.commits)
		&& event.details.commits.length > 0
		&& event.details?.completion !== "committed_not_pushed"
		&& event.details?.pushed !== false;
	if (!bashCommit && !autoCommitDone) return undefined;
	return [
		"",
		"[workflow_guard] commitCompleteStopLine: true",
		"- Commit save point created. Report this phase boundary before starting UI/manual verification, PR, push, or extra status/log checks unless the user already requested that next phase.",
	].join("\n");
}

function toolResultSucceeded(event: any): boolean {
	if (event.isError) return false;
	const code = event.details?.code ?? event.details?.exitCode ?? event.details?.statusCode;
	if (typeof code === "number") return code === 0;
	const text = (event.content ?? []).map((item: any) => String(item?.text ?? "")).join("\n");
	if (/Command exited with code\s+[1-9]/u.test(text)) return false;
	return true;
}

function toolResultCommand(event: any): string {
	return String(event.input?.command ?? event.details?.command ?? event.toolCall?.input?.command ?? "");
}

function autoCommitPushed(details: any): boolean {
	return details?.completion === "committed_and_pushed" || details?.pushed === true || details?.push?.status === "pushed";
}

function shouldStopAfterPush(state: GuardState): boolean {
	return state.weight === "light" && !state.explicitPrAction;
}

function submittedCommitDecision(value: unknown): value is { status: "submitted"; question: string; options: string[]; selectedIndices: number[]; selectedOptions: string[] } {
	return typeof value === "object" && value !== null && "status" in value && value.status === "submitted"
		&& "question" in value && typeof value.question === "string"
		&& "options" in value && Array.isArray(value.options) && value.options.every((item) => typeof item === "string")
		&& "selectedIndices" in value && Array.isArray(value.selectedIndices) && value.selectedIndices.every((item) => Number.isInteger(item) && item > 0)
		&& "selectedOptions" in value && Array.isArray(value.selectedOptions) && value.selectedOptions.every((item) => typeof item === "string");
}

function commitApprovalMatches(state: GuardState, summary: StagedDiffSummary, cwd: string): boolean {
	const approval = state.commitApproval;
	return Boolean(approval && !approval.consumedBy && approval.requestId === state.request?.id
		&& approval.cwd === cwd && approval.identity === summary.identity && Date.parse(approval.expiresAt) > Date.now());
}

// Snapshot approvals cannot cover shell-side staging, path commits, or an ambiguous repository selector.
function indexCommitCwd(command: string, cwd: string): string {
	const commands = shellCommandTokens(command);
	if (commands.length !== 1) throw new Error("stage/commit/push separately: preflight blocks the entire shell command; earlier git add has not run");
	const tokens = [...commands[0]];
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? "")) {
		if (!/^GIT_OPTIONAL_LOCKS=[01]$/.test(tokens.shift()!)) throw new Error("unsupported commit environment: repository/index overrides cannot use a snapshot approval");
	}
	if (tokens.shift() !== "git") throw new Error("unsupported commit command wrapper; use direct git commit");
	while (tokens[0] === "-C") { tokens.shift(); const path = tokens.shift(); if (!path) throw new Error("invalid git -C target"); cwd = resolve(cwd, path); }
	if (tokens.shift() !== "commit") throw new Error("unsupported commit repository/options; use git -C <repo> commit");
	while (tokens.length) {
		const option = tokens.shift()!;
		if (option === "-m" || option === "--message" || option === "-F" || option === "--file") { if (!tokens.shift()) throw new Error("missing commit message argument"); continue; }
		if (["--no-verify", "--allow-empty", "--signoff", "-s", "--no-gpg-sign", "--quiet", "-q", "--no-edit"].includes(option) || /^(?:--message|--file)=/.test(option)) continue;
		throw new Error("unsupported commit scope: stage changes first, then use an index-only git commit -m <message>");
	}
	return cwd;
}

function formatLargeCommitBlock(summary: StagedDiffSummary): string {
	const sampleFiles = summary.files.slice(0, 12).map((file) => `- ${file}`).join("\n");
	return [
		"workflow_guard blocked git commit: staged diff is too large or mixed for one reviewable commit.",
		`- ${summary.reason}`,
		`- areas: ${summary.areas.join(", ") || "n/a"}`,
		"",
		"Split by logical concern, or get explicit user approval for one commit/squash before retrying.",
		"Staged sample:",
		sampleFiles,
	].join("\n");
}

function statusNoteToolBlockReason(state: GuardState, toolName: string): string {
	return [
		`workflow_guard blocked ${toolName}: current prompt is a status note (${state.summary}).`,
		"Status/readiness/context-binding notes must not trigger old implementation or validation work.",
		"Wait for an explicit user request, or answer with a short acknowledgement only.",
	].join("\n");
}

function lightPathNote(state: GuardState, toolName: string): string {
	return `[workflow_guard] lightPathNote: 현재 요청은 가벼운 작업으로 분류됐지만 ${toolName}을 막지 않았습니다 (${state.summary}). 꼭 필요한 단계인지 확인하고, 아니라면 범위를 줄여 다음 작업으로 넘어가세요.`;
}

function isDeepContextPath(path: string): boolean {
	return /(?:^|\/)\.context\/work\/.+\.md$/u.test(path)
		|| /(?:^|\/)\.pi\/agent\/sessions\/.+\.jsonl$/u.test(path)
		|| /(?:^|\/)frame-studio\/transcripts\/.+\.json$/u.test(path);
}

function isDeepContextMiningCommand(command: string): boolean {
	const compact = command.replace(/\s+/g, " ");
	if (!/\.context\/work|\.pi\/agent\/sessions|frame-studio\/transcripts/.test(compact)) return false;
	return /(^|[;&|]\s*)(find|rg|grep|cat|sed|awk|python|python3|node)\b/.test(compact);
}

// 열린 사용자 결정·보류된 Task는 실행을 멈추고, 범위 불일치는 경고로만 남긴다.
function workContextGateOutcome(result: WorkContextGateResult, toolName: string): { block?: string; note?: string } {
	if (result.level !== "block") return {};
	if (result.holds?.length) {
		return { block: [
			`workflow_guard blocked ${toolName}: 사용자 결정이나 보류가 풀리지 않았습니다.`,
			...result.holds.map((reason) => `- ${reason}`),
			"- 결정을 기록하거나 사용자에게 묻고 진행하세요.",
			result.card ? formatWorkContextCard(result.card) : "",
		].filter(Boolean).join("\n") };
	}
	return { note: workContextScopeNote(result, toolName) };
}

function workContextScopeNote(result: WorkContextGateResult, toolName: string): string {
	return [
		`[workflow_guard] scopeNote: ${toolName}을 막지 않았지만 현재 Working Context slice와 맞지 않습니다.`,
		...result.reasons.map((reason) => `- ${reason}`),
		"- 작업 범위가 바뀌었다면 work_context set_slice로 카드를 갱신하세요.",
	].join("\n");
}

function workContextSection(card?: WorkContextCard): string {
	if (!card) return "";
	return [
		"",
		"Compact work context for this turn:",
		formatWorkContextCard(card),
		"- Rule: carry this compact card in working memory; reopen transcript/frame/archive only when needed. Do not treat old raw transcript as current truth.",
	].join("\n");
}

function sliceCommitRhythmSection(state: GuardState, card?: WorkContextCard): string {
	if (!card?.currentSlice) return "";
	if (!state.explicitMutation || (state.weight !== "standard" && state.weight !== "full")) return "";
	return [
		"",
		"Slice commit-or-explain guard:",
		`- Current slice ${card.currentSlice.id}: ${card.currentSlice.title}`,
		"- Treat a verified slice as a commit candidate, not as something to batch until the whole implementation is done.",
		"- When the slice's nearest validation passes, inspect git status/diff and pass a reviewable inline plan to auto_commit action=apply. Use work_context action=commit_plan only when file-group derivation is needed.",
		"- Pending migration execution, UI capture, or a final capture report is a ship-readiness caveat, not a valid reason by itself to leave a verified code slice uncommitted.",
		"- Before a final response with dirty diff: either commit the verified slice, or explicitly record the concrete reason in work_context checkpoint. Do not surprise the user at the end with a large uncommitted diff.",
		"- This is not an auto-stage permission: auto_commit must still use explicit inline/file-backed plans or explicit quick paths.",
	].join("\n");
}

function keywordTokens(text: string): string[] {
	const normalized = text
		.replace(/[`*_#[\](){}.,:;!?"']/g, " ")
		.split(/\s+/)
		.map((token) => token.trim())
		.filter(Boolean);
	const stop = new Set(["the", "and", "for", "with", "this", "that", "from", "what", "when", "where", "which", "already", "fixed", "remaining", "확인", "정리", "분석", "대응", "미대응", "해결", "있는", "없는", "그냥", "이전", "최근"]);
	const tokens = normalized.filter((token) => token.length >= 3 && !stop.has(token.toLowerCase()));
	return [...new Set(tokens)].slice(0, 24);
}

function parseHistoryEntries(history: string): AuditEntry[] {
	const lines = history.split("\n");
	const entries: AuditEntry[] = [];
	let currentDate = "unknown";
	let current: AuditEntry | null = null;
	for (const line of lines) {
		const dateMatch = line.match(/^##\s+(\d{4}-\d{2}-\d{2})/);
		if (dateMatch) currentDate = dateMatch[1];
		const entryMatch = line.match(/^####\s+\d+\.\s+(.+)$/);
		if (entryMatch) {
			if (current) entries.push(current);
			current = { date: currentDate, title: entryMatch[1].trim(), text: line, score: 0 };
			continue;
		}
		if (current && (/^[-*]\s+/.test(line) || /^\s{2,}[-*]\s+/.test(line))) {
			current.text += `\n${line}`;
		}
	}
	if (current) entries.push(current);
	return entries;
}

function withinSinceDays(date: string, sinceDays: number): boolean {
	const ts = Date.parse(`${date}T00:00:00Z`);
	if (!Number.isFinite(ts)) return true;
	return ts >= Date.now() - sinceDays * 24 * 60 * 60 * 1000;
}

function buildAuditSnapshot(params: { prompt: string; topic?: string; targets?: string[]; sinceDays?: number }): { text: string; details: Record<string, unknown> } {
	const sinceDays = Number.isFinite(params.sinceDays) && params.sinceDays! > 0 ? Math.min(params.sinceDays!, 120) : 14;
	const queryText = [params.prompt, params.topic, ...(params.targets ?? [])].filter(Boolean).join(" ");
	const keywords = keywordTokens(queryText);
	if (!existsSync(HISTORY_FILE)) {
		return {
			text: "workflow_guard audit snapshot: local pilee-history.md was not found. Use git log/current code evidence before classifying remaining gaps.",
			details: { sinceDays, keywords, historyFile: HISTORY_FILE, found: false },
		};
	}

	const entries = parseHistoryEntries(readFileSync(HISTORY_FILE, "utf8"))
		.filter((entry) => withinSinceDays(entry.date, sinceDays));
	for (const entry of entries) {
		const haystack = normalizeText(`${entry.title}\n${entry.text}`);
		entry.score = keywords.reduce((score, keyword) => score + (haystack.includes(keyword.toLowerCase()) ? 1 : 0), 0);
	}
	const matched = entries.filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || b.date.localeCompare(a.date)).slice(0, 12);
	const recent = entries.slice(-12).reverse();
	const selected = matched.length > 0 ? matched : recent.slice(0, 8);
	const fingerprint = createHash("sha1").update(selected.map((entry) => `${entry.date}:${entry.title}`).join("\n")).digest("hex").slice(0, 12);

	const lines = [
		"workflow_guard audit snapshot",
		`- query keywords: ${keywords.join(", ") || "(none)"}`,
		`- scanned: ${entries.length} pilee-history entries within ${sinceDays} days`,
		`- matched: ${matched.length}`,
		`- snapshot: ${fingerprint}`,
		"",
		"Audit rule:",
		"- Treat matched response/history entries as evidence that an issue may already be addressed.",
		"- Before saying 미대응/remaining gap, verify current code/runtime state and explain why the response evidence is insufficient.",
		"- Output must map friction → response evidence → current state → remaining gap.",
		"",
		selected.length ? "Candidate response/history entries:" : "Candidate response/history entries: none",
		...selected.map((entry) => `- ${entry.date} · ${entry.title}${entry.score ? ` (score ${entry.score})` : ""}`),
	];
	return { text: lines.join("\n"), details: { sinceDays, keywords, matched: matched.length, scanned: entries.length, fingerprint, entries: selected.map(({ date, title, score }) => ({ date, title, score })) } };
}

function toolText(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

function appendWorkflowGuardResult(event: any, text: string, extraDetails: Record<string, unknown>) {
	return {
		content: [...(event.content ?? []), { type: "text" as const, text }],
		details: { ...(event.details ?? {}), workflowGuard: { ...(event.details?.workflowGuard ?? {}), ...extraDetails } },
		isError: event.isError,
	};
}

const TRUSTED_TRUNCATION_TOOLS = new Set(["read", "bash", "grep", "find", "ls"]);

function largeWorkSignalFromToolResult(event: any): string | undefined {
	if (event.isError === true || !event.details || typeof event.details !== "object" || Array.isArray(event.details)) return undefined;
	const details = event.details;
	if ([details.code, details.exitCode, details.statusCode].some((value) => typeof value === "number" && value !== 0)) return undefined;
	const toolName = String(event.toolName ?? "");
	if (toolName === "get_mcp_content" && details.mcpFullContent === true) return `${toolName}:full-content`;
	if (TRUSTED_TRUNCATION_TOOLS.has(toolName)
		&& (details.truncation?.truncated === true || details.truncated === true || details.isTruncated === true)) {
		return `${toolName}:truncated`;
	}
	return undefined;
}

function largeWorkRoutingNote(basis: string): string {
	return [
		"",
		"[workflow_guard] largeWorkRoutingSuggested: true",
		`- Tool result exposed a structural fan-out signal (${basis}). This is a soft checkpoint, not a fixed threshold or hard delegation command.`,
		"- Re-evaluate the owner by expected output and tool capability, then choose one owner, independent batch, or dependent chain instead of defaulting to the main agent.",
		"- If this makes the current light classification stale, use workflow_guard action=adopt with the newly established scope before delegating. Do not ask the user to re-authorize the same implementation.",
		"- Use source-native locators only when the child can access them; otherwise pass bounded, redacted shards with stable IDs/provenance. Keep mutation single-writer unless scopes/worktrees are disjoint and an integration owner exists.",
		"- Require a concrete task brief and collect basis/status/coverage for every shard. Partial or terminal failure remains a GAP; specialist evidence closes before main integration.",
	].join("\n");
}

function fastPaceToolResultNote(state: GuardState, event: any): string | undefined {
	const seconds = fastPaceBudgetSeconds(state);
	if (!seconds) return undefined;
	if (event.toolName === "auto_commit" || event.toolName === "tui_ask" || event.toolName === "frame_studio") return undefined;
	if (event.toolName === "bash" && isGitPushCommand(toolResultCommand(event))) return undefined;
	return [
		"",
		"[workflow_guard] fastPaceRequired: true",
		`- After this tool result, use a ${seconds}-second decision budget.`,
		"- Choose one: next narrow tool call, interim conclusion, scope-gate question, or final report.",
		"- If the previous command stalled/aborted/no-result or the next step is broad/long, state a short Korean progress/strategy-reset line before the next tool call.",
		"- Avoid silent tool/schema/context exploration. If evidence is enough, report now; if not, state the exact remaining gap.",
	].join("\n");
}

function actionContinuityNote(kind: string, details: any): string | undefined {
	if (kind === "auto_commit") {
		const hasCommit = Array.isArray(details?.commits) && details.commits.length > 0;
		const pushIncomplete = details?.completion === "committed_not_pushed" || details?.pushed === false;
		if (!hasCommit || !pushIncomplete) return undefined;
		const pushStatus = details?.push?.status ?? "skipped";
		return [
			"",
			"[workflow_guard] nextActionRequired: true",
			`- auto_commit created commit(s) but push is not complete: ${pushStatus}.`,
			"- Unless the user explicitly asked to hold push, run `git push` or resolve the push failure now before reporting completion.",
		].join("\n");
	}
	if (kind === "tui_ask") {
		if (details?.status !== "submitted") return undefined;
		const choice = details.selectedOptions?.length ? details.selectedOptions.join(", ") : details.text || "submitted";
		return [
			"",
			"[workflow_guard] nextActionRequired: true",
			`- User selection: ${choice}`,
			"- Continue to the selected next action now. Do not end with only a choice summary.",
		].join("\n");
	}
	if (kind === "frame_studio") {
		const answer = details?.answer;
		if (answer?.status !== "answered") return undefined;
		const choice = answer.selectedOptions?.length ? answer.selectedOptions.join(", ") : answer.text || "answered";
		const startsImplementation = /(?:바로 구현 시작|구현과 학습 병행|작업 시작|start work)/i.test(choice);
		return [
			"",
			"[workflow_guard] nextActionRequired: true",
			`- TFT Studio selection: ${choice}`,
			startsImplementation
				? "- This is an implementation start: make the first scoped code edit or launch the implementation owner now. Study Hard events are background-only; do not end with a status summary while the selected slice has no implementation evidence."
				: "- Continue to the selected next action now. Persist required stage output when the stage contract asks for it.",
		].join("\n");
	}
	return undefined;
}

export default function workflowGuard(
	pi: ExtensionAPI,
	options: { trustedInternalPullRequestRepositories?: string[]; trustedInternalPullRequestOwners?: string[]; worktreeRepoProfiles?: WorktreeRepoProfile[] } = {},
) {
	// 호출자가 신뢰 목록을 주면 설치된 profile을 섪지 않는다.
	const profiles = options.trustedInternalPullRequestRepositories === undefined && options.trustedInternalPullRequestOwners === undefined
		? loadWorkflowGuardProfiles()
		: [];
	const trustedInternalPullRequestRepositories = options.trustedInternalPullRequestRepositories
		?? profiles.flatMap((profile) => profile.trustedInternalPullRequestRepositories ?? []);
	const trustedInternalPullRequestOwners = options.trustedInternalPullRequestOwners
		?? profiles.flatMap((profile) => profile.trustedInternalPullRequestOwners ?? []);
	const adaptiveThinkingBySession = new Map<string, AdaptiveThinkingEscalation>();
	const latestIntentBySession = new Map<string, GuardState>();
	const activeContinuationBySession = new Map<string, GuardState>();
	const pendingCommitDecisions = new Map<string, { toolCallId: string; requestId: string; cwd: string; command: string; input: { question: string; options: string[] }; identity: string; receipt?: { action: string; details: unknown } }>();
	// 막지 않기로 한 판단은 해당 도구 결과에 경고로만 남긴다.
	const softNotes = new Map<string, string[]>();
	const addSoftNote = (ctx: Parameters<typeof sessionKey>[0], toolCallId: string | undefined, note: string) => {
		if (softNotes.size > 200) softNotes.clear();
		const key = `${sessionKey(ctx)}:${toolCallId ?? ""}`;
		softNotes.set(key, [...(softNotes.get(key) ?? []), note]);
	};
	pi.events?.on("pilee:tui-commit-decision", (raw) => {
		const event = raw as { sessionKey: string; toolCallId: string; command: string; action?: string; details: unknown };
		const pending = pendingCommitDecisions.get(event.sessionKey);
		if (pending && pending.toolCallId === event.toolCallId && pending.command === event.command && event.action) {
			pending.receipt = { action: event.action, details: structuredClone(event.details) };
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		const key = sessionKey(ctx);
		restoreAdaptiveThinking(pi, key, adaptiveThinkingBySession);
		for (const cache of [guardBySession, latestIntentBySession, activeContinuationBySession, lightPushDoneBySession, packageResolveFailuresBySession, validationFailuresBySession, pendingCommitDecisions]) cache.delete(key);
		// The next turn/tool rebuilds from getBranch(), including consumed authorization entries.
	});

	pi.on("input", (event, ctx) => {
		if (!event.streamingBehavior || event.source === "extension") return { action: "continue" };
		const key = sessionKey(ctx);
		const state = guardBySession.get(key);
		if (state) guardBySession.set(key, applySteeringInput(state, event.text));
		return { action: "continue" };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const key = sessionKey(ctx);
		const sessionFile = ctx.sessionManager?.getSessionFile?.();
		const entries = activeSessionEntries(ctx);
		const restoredAuthorization = restoreWorkspaceAuthorization(entries);
		const input = readAgentStartInput(event);
		const explicitPrevious = latestIntentBySession.get(key) ?? restoreIntentGuard(entries, sessionFile, false, true, ctx.cwd);
		const previous = activeContinuationBySession.get(key) ?? restoreIntentGuard(entries, sessionFile, false, false, ctx.cwd) ?? explicitPrevious;
		const leafId = ctx.sessionManager?.getLeafId?.();
		const inert = input.kind === "status" || input.kind === "unknown"
			|| (input.kind === "continuation" && !input.scope && !input.request && !previous);
		const prompt = inert ? "Workflow guard for this turn: internal status, not a new user request"
			: input.request ?? previous?.prompt ?? "";
		let state = classifyPrompt(prompt, sessionFile, restoredAuthorization.events, `workflow-guard:user-turn:${leafId ?? "current"}`);
		if (input.kind === "command" && input.purpose && state.intent === "unknown") {
			state.intent = input.purpose === "investigate" ? "investigate" : "implement";
			state.weight = input.purpose === "investigate" ? "none" : "standard";
			state.explicitMutation = input.purpose === "implement";
			state.detachedArtifactTask = input.purpose === "artifact";
			state.summary = `intent=${state.intent} · weight=${state.weight}${state.explicitMutation ? "" : " · mutation=not-requested"}`;
		}
		const continuePrevious = !inert && (input.kind === "continuation" || (input.kind === "user" && state.continuationCue));
		if (continuePrevious) {
			if (input.scope) {
				state = classifyPrompt(input.scope === "learning" ? "/study-hard" : "/meta-review", sessionFile);
				state.continuationScope = input.scope;
				state.continuationCue = true;
			} else if (previous?.continuationScope) {
				state = { ...previous, sessionFile, continuationCue: true };
			} else if (input.kind === "continuation" && input.request) {
				const sameRequest = previous?.request && normalizeText(extractAuthoritativeRequest(input.request)) === normalizeText(previous.request.prompt);
				state = { ...classifyPrompt(input.request, sessionFile), request: sameRequest ? previous.request : undefined, assessment: sameRequest ? previous.assessment : undefined, commitApproval: sameRequest ? previous.commitApproval : undefined, continuationCue: true };
			} else if (previous) state = { ...previous, sessionFile, continuationCue: true, summary: `${previous.summary} · continuation=latest-intent` };
			// Continuation boilerplate never grants/reissues workspace rights.
			state.workspaceAuthorization = restoredAuthorization;
			state.workspaceEventBaseline = restoredAuthorization.events.length;
			const worktreeContinuation = worktreeContinuationKind(input.customType);
			if (worktreeContinuation === "fork" || worktreeContinuation === "frame-fork") state.forkedContinuation = true;
			state.summary = [
				...state.summary.split(" · ").filter((part) => !/^workspace(?:Allow|Deny)=/.test(part)),
				restoredAuthorization.allowedActions.length ? `workspaceAllow=${restoredAuthorization.allowedActions.join(",")}` : undefined,
				restoredAuthorization.deniedActions.length ? `workspaceDeny=${restoredAuthorization.deniedActions.join(",")}` : undefined,
			].filter(Boolean).join(" · ");
			if (worktreeContinuation === "frame-fork") {
				state = { ...state, intent: "implement", weight: "standard", explicitMutation: true, summary: "intent=implement · weight=standard · continuation=latest-intent" };
			}
		}
		if (!inert && !continuePrevious && state.intent !== "status_note") {
			state.request = { id: randomUUID(), kind: input.kind === "command" ? "command" : "user", cwd: ctx.cwd, prompt: state.prompt, mutationHint: state.explicitMutation };
			latestIntentBySession.set(key, state);
			activeContinuationBySession.delete(key);
		} else {
			if (explicitPrevious) latestIntentBySession.set(key, explicitPrevious);
			if (continuePrevious) activeContinuationBySession.set(key, state);
			else if (previous?.continuationCue) activeContinuationBySession.set(key, previous);
		}
		if (workspaceAuthorizationChanged(restoredAuthorization, state.workspaceAuthorization)) {
			persistWorkspaceAuthorization(pi, state.workspaceAuthorization);
		}
		delete state.trustedInternalPullRequestRepository;
		delete state.externalPublishTargetUnknown;
		state.summary = state.summary.replace(/externalPublish=(?:internal-trusted|target-unknown)/, "externalPublish=approval-gated");
		// 실제 gh 명령을 막을지 정하는 tool_call 판정과 같은 저장소·신뢰 기준을 쓴다(Issue·PR 공통).
		if (state.explicitExternalPublish) {
			const repository = await publishRepository(pi, ctx.cwd, classificationRequest(state.prompt));
			if (!repository) markExternalPublishTargetUnknown(state, trustedPublishScopeLabel(trustedInternalPullRequestRepositories, trustedInternalPullRequestOwners));
			else if (isTrustedInternalPullRequestRepository(repository, trustedInternalPullRequestRepositories, trustedInternalPullRequestOwners)) markTrustedInternalPullRequest(state, repository);
		}
		if (!inert && !continuePrevious) {
			pendingCommitDecisions.delete(key);
			if (state.explicitSingleCommit && state.explicitMutation && state.request) {
				const summaryTarget = (() => {
					try {
						const commands = shellCommandTokens(state.request!.prompt).filter((tokens) => gitArguments(tokens)?.[0] === "commit");
						return commands.length === 1 ? indexCommitCwd(commands[0].map((token) => JSON.stringify(token)).join(" "), ctx.cwd) : ctx.cwd;
					} catch { return undefined; }
				})();
				const summary = summaryTarget ? await stagedDiffSummary(pi, summaryTarget).catch(() => null) : null;
				if (summary && summaryTarget) state.commitApproval = { requestId: state.request.id, cwd: summaryTarget, identity: summary.identity,
					expiresAt: new Date(Date.now() + WORKSPACE_AUTHORIZATION_TTL_MS).toISOString(), sourceId: state.request.id };
			}
		}
		const adaptiveThinking = maybeEscalateAdaptiveThinking(pi, ctx, key, state, adaptiveThinkingBySession);
		const ultraMode = pi.getThinkingLevel() === "ultra";
		rememberGuardState(key, state);
		const audit = state.auditRequired ? buildAuditSnapshot({ prompt: state.prompt }) : undefined;
		const card = state.detachedArtifactTask ? undefined : loadOrDeriveWorkContext(ctx.cwd, sessionFile);
		const guardPrompt = `${buildSystemPrompt(state, ultraMode, adaptiveThinking)}${workContextSection(card)}${sliceCommitRhythmSection(state, card)}`;
		// 턴마다 바뀌는 안내는 저장되는 메시지로만 보낸다. 시스템 프롬프트가 바뀌면 provider 캐시가 그 뒤 대화 전체를 다시 쓴다.
		return {
			message: {
				customType: "workflow_guard",
				content: audit ? `${guardPrompt}\n\n${audit.text}` : guardPrompt,
				display: false,
				details: { state, lastIntent: latestIntentBySession.get(key), activeContinuation: activeContinuationBySession.get(key), inputKind: input.kind, ultraMode, adaptiveThinking, audit: audit?.details, workContext: card ? { path: card.identity.contextPath, currentSlice: card.currentSlice?.id, mode: card.mode } : undefined },
			},
		};
	});

	pi.on("agent_settled", async (_event, ctx) => {
		restoreAdaptiveThinking(pi, sessionKey(ctx), adaptiveThinkingBySession);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		pendingCommitDecisions.delete(sessionKey(ctx));
		restoreAdaptiveThinking(pi, sessionKey(ctx), adaptiveThinkingBySession);
	});

	pi.on("tool_call", async (event, ctx) => {
		const key = sessionKey(ctx);
		const state = guardBySession.get(key) ?? restoreIntentGuard(activeSessionEntries(ctx), ctx.sessionManager?.getSessionFile?.(), true, false, ctx.cwd);
		if (!state) return undefined;
		guardBySession.set(key, state);
		const card = state.detachedArtifactTask ? undefined : loadOrDeriveWorkContext(ctx.cwd, ctx.sessionManager?.getSessionFile?.());

		if (state.intent === "status_note" && event.toolName !== "workflow_guard") {
			return { block: true, reason: statusNoteToolBlockReason(state, event.toolName) };
		}

		if (lightPushDoneBySession.get(sessionKey(ctx)) && event.toolName !== "workflow_guard") {
			addSoftNote(ctx, event.toolCallId, "[workflow_guard] postPushNote: 가벼운 작업이 이미 push까지 끝났습니다. 사용자가 요청한 다음 단계가 아니라면 추가 확인 없이 완료를 보고하세요.");
		}

		if (state.continuationScope && (event.toolName === "edit" || event.toolName === "write")
			&& !scopedArtifactPath(ctx.cwd, String(event.input?.path ?? ""))) {
			return { block: true, reason: `workflow_guard: ${state.continuationScope} follow-up may write only review/learning artifacts.` };
		}

		if ((event.toolName === "edit" || event.toolName === "write") && !isTempPath(String(event.input?.path ?? ""))) {
			const mutationPath = String(event.input?.path ?? "");
			if (state.explicitMutation && card && pathBelongsToWorkContext(card, mutationPath) && (state.weight === "standard" || state.weight === "full")) {
				const result = gateWorkContext(card, { action: "mutate", paths: [mutationPath], requireSlice: true });
				const outcome = workContextGateOutcome(result, event.toolName);
				if (outcome.block) return { block: true, reason: outcome.block };
				if (outcome.note) addSoftNote(ctx, event.toolCallId, outcome.note);
			}
		}

		const prohibited = requestMutationBlockReason(state, event.toolName, event.input ?? {}, ctx.cwd);
		if (prohibited) return { block: true, reason: prohibited };

		if (event.toolName === "tui_ask" && event.input?.approval !== undefined) {
			pendingCommitDecisions.delete(key);
			if (state.commitApproval) { state.commitApproval = undefined; persistSemanticAssessment(pi, state); }
			try {
				const input = singleCommitApprovalPrompt(event.input as any);
				const command = String((event.input.approval as any)?.command ?? "");
				const targetCwd = indexCommitCwd(command, ctx.cwd);
				const denied = requestMutationBlockReason(state, "bash", { command }, ctx.cwd);
				if (denied) return { block: true, reason: denied };
				if (input && event.toolCallId && state.request && !state.continuationScope) {
					const summary = await stagedDiffSummary(pi, targetCwd);
					if (summary) pendingCommitDecisions.set(key, { toolCallId: event.toolCallId, requestId: state.request.id,
						cwd: targetCwd, command, input, identity: summary.identity });
				}
			} catch (error) {
				return { block: true, reason: `workflow_guard blocked approval: ${error instanceof Error ? error.message : String(error)}` };
			}
		}
		let pendingCommitApproval = false;
		let pendingWorkspaceAction: WorkspaceAction | undefined;
		const workspaceAction = workspaceActionForTool(event.toolName, event.input);
		if (state.continuationScope && (workspaceAction || event.toolName === "auto_commit")) {
			return { block: true, reason: `workflow_guard: ${state.continuationScope} follow-up does not authorize implementation or workspace actions.` };
		}
		if (workspaceAction) {
			// 거부는 requestMutationBlockReason에서 이미 막았다. 남은 경우는 분류 결과와 관계없이 진행한다.
			pendingWorkspaceAction = workspaceAction;
		}

		if (event.toolName === "read" && state.weight === "light" && !state.explicitHeavy && !state.auditRequired) {
			const path = String(event.input?.path ?? "");
			if (isDeepContextPath(path)) addSoftNote(ctx, event.toolCallId, lightPathNote(state, "deep context read"));
		}

		if (event.toolName === "bash") {
			const command = String(event.input?.command ?? "");
			const directWorktreeAddCount = gitWorktreeAddCommandCount(command);
			const directWorktreeAdd = directWorktreeAddCount > 0;
			if (state.continuationScope && (!scopedBashAllowed(ctx.cwd, command) || directWorktreeAdd || isHighRiskBashMutation(command) || isExternalIssueOrPrCreateCommand(command))) {
				return { block: true, reason: `workflow_guard: ${state.continuationScope} follow-up is scoped to review/learning artifacts.` };
			}
			const protectedWorktreeAdd = directWorktreeAdd && await (async () => {
				let profiles: WorktreeRepoProfile[] = [];
				try { profiles = options.worktreeRepoProfiles ?? loadWorktreeRepoProfiles(); } catch {}
				for (const target of worktreeAddCwds(command, ctx.cwd)) {
					if (await isProtectedWorktreeRepo(pi, target, profiles)) return true;
				}
				return false;
			})();
			if (protectedWorktreeAdd) {
				const refusal = workspaceActionRefusal(state, "create-worktree");
				if (refusal) return { block: true, reason: workspaceRefusalBlockReason("git worktree add", refusal) };
				addSoftNote(ctx, event.toolCallId, "[workflow_guard] worktreeNote: 보호 저장소는 worktree_create/worktree_fork 도구를 쓰면 세션·패널·의존성 준비까지 함께 됩니다.");
			}
			if (isExternalIssueOrPrCreateCommand(command) && !hasExternalPublishApproval(command)) {
				const repository = await publishRepository(pi, ctx.cwd, command);
				// 사내 저장소의 PR·Issue는 요청 분류와 관계없이 저장소 소유자만 보고 판단한다.
				const trustedInternalPublish = externalIssueOrPrCreateCommandCount(command) === 1
					&& isTrustedInternalPullRequestRepository(repository, trustedInternalPullRequestRepositories, trustedInternalPullRequestOwners);
				if (!trustedInternalPublish) return { block: true, reason: externalPublishBlockReason() };
			}
			if (isTargetedValidationWrapperCommand(command) && !validationWrapperBypass(command)) {
				notifyValidationWrapperNudge(ctx);
			}
			if (isBroadWildcardWorkspaceBuildCommand(command) && !broadBootstrapBypass(command)) {
				// Resolve-error text is diagnostic evidence, not an execution authority boundary.
				if (state.weight === "light" && !state.explicitHeavy) addSoftNote(ctx, event.toolCallId, lightPathNote(state, "broad wildcard workspace build"));
			}
			if (state.weight === "light" && !state.explicitHeavy && !state.auditRequired && isDeepContextMiningCommand(command)) {
				addSoftNote(ctx, event.toolCallId, lightPathNote(state, "deep context mining"));
			}
			if (isGitCommitCommand(command)) {
				const inspection = commitInspection(command, ctx.cwd);
				try {
					const summary = await inspectCommitIndex(pi, inspection);
					// 승인 snapshot은 현재 index를 그대로 커밋하는 호출에만 적용한다.
					if (summary && inspection.exact && !inspection.adds.length && !inspection.all) pendingCommitApproval = commitApprovalMatches(state, summary, inspection.cwd);
					if (summary?.large && !pendingCommitApproval) return { block: true, reason: formatLargeCommitBlock(summary) };
					const commitCard = inspection.cwd === ctx.cwd ? card : loadOrDeriveWorkContext(inspection.cwd, ctx.sessionManager?.getSessionFile?.());
					if (commitCard && summary?.files.length && !/WORK_CONTEXT_ALLOW_SCOPE=1|work-context:allow-scope/.test(command)) {
						const result = gateWorkContext(commitCard, { action: "commit", paths: summary.files, requireSlice: state.weight === "standard" || state.weight === "full" });
						const outcome = workContextGateOutcome(result, "git commit");
						if (outcome.block) return { block: true, reason: outcome.block };
						if (outcome.note) addSoftNote(ctx, event.toolCallId, outcome.note);
					}
					if (!inspection.exact) addSoftNote(ctx, event.toolCallId, "[workflow_guard] commitInspection: 명령 형태 때문에 커밋 내용을 정확히 재현하지 못해 현재 index 기준으로만 크기를 검사했고 막지 않았습니다.");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					// 미해결 충돌·비정상 병합 상태는 막는다. 가드가 git 명령을 실행하지 못한 경우만 경고로 남긴다.
					if (!message.startsWith("commit inspection failed")) {
						return { block: true, reason: `workflow_guard blocked git commit: ${message}. No command in this bash call has executed.` };
					}
					addSoftNote(ctx, event.toolCallId, `[workflow_guard] commitInspection: 커밋 내용을 검사하지 못해 막지 않았습니다 (${message}). 커밋 크기와 범위를 직접 확인하세요.`);
				}
			}
			const lossCheck = await irreversibleLossCheck(pi, command, ctx.cwd);
			for (const note of lossCheck.notes) addSoftNote(ctx, event.toolCallId, note);
			if (lossCheck.losses.length && !pendingCommitApproval && !semanticAuthorizationMatches(state, "bash", event.input ?? {}, ctx.cwd)) {
				const prompt = normalizeText(state.request?.prompt ?? state.prompt);
				// 사용자가 그 작업 자체를 말했는지만 본다. 금지 표현은 requestMutationBlockReason이 먼저 막는다.
				const requested = state.intent !== "status_note" && !state.explicitReadOnly && lossCheck.losses.every((loss) => loss.mention.test(prompt));
				if (!requested) return { block: true, reason: irreversibleLossBlockReason(state, lossCheck.losses) };
			}
			if (isHighRiskBashMutation(command) && !state.explicitMutation && !pendingCommitApproval) {
				if (state.explicitReadOnly && !semanticAuthorizationMatches(state, "bash", event.input ?? {}, ctx.cwd)) {
					return { block: true, reason: `workflow_guard blocked bash: the user explicitly asked for read-only/no-execution in this request, so this mutation was not explicitly requested (${state.summary}). Follow the user's newer instruction if it changed.` };
				}
				if (["answer", "investigate", "audit"].includes(state.intent)) {
					addSoftNote(ctx, event.toolCallId, "[workflow_guard] mutationNote: 현재 요청은 조회로 분류됐지만 막지 않았습니다. 실행한 변경을 보고에 분명히 밝히세요.");
				}
			}
		}

		if (state.weight === "light" && !state.explicitHeavy) {
			if (event.toolName === "subagent") {
				const verb = parseSubagentCommandVerb(event.input?.command);
				if (verb === "run" || verb === "batch" || verb === "chain") addSoftNote(ctx, event.toolCallId, lightPathNote(state, "subagent fan-out"));
			}
		}
		if (pendingWorkspaceAction) {
			const consumption = consumeGuardWorkspaceAuthorization(pi, state, pendingWorkspaceAction, event.toolName, event.toolCallId, event.input ?? {}, ctx.cwd);
			if (!consumption.consumed) return { block: true, reason: `workflow_guard blocked ${event.toolName}: ${consumption.reason}` };
		}
		if (pendingCommitApproval) {
			state.commitApproval!.consumedBy = workspaceAuthorizationConsumerId(event.toolName, event.toolCallId);
			persistSemanticAssessment(pi, state);
		}
		if (semanticAuthorizationMatches(state, event.toolName, event.input ?? {}, ctx.cwd)) {
			state.assessment!.consumedBy = workspaceAuthorizationConsumerId(event.toolName, event.toolCallId);
			persistSemanticAssessment(pi, state);
		}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		const state = ctx ? guardBySession.get(sessionKey(ctx)) : undefined;
		const softNoteKey = ctx ? `${sessionKey(ctx)}:${event.toolCallId ?? ""}` : undefined;
		const softNote = softNoteKey ? softNotes.get(softNoteKey)?.join("\n") : undefined;
		if (softNoteKey) softNotes.delete(softNoteKey);
		if (ctx && state) {
			// A proven no-op may be retried; success or an ambiguous failure never renews execution authority.
			const consumerId = workspaceAuthorizationConsumerId(event.toolName, event.toolCallId);
			const noExecution = event.details?.blocked === true && (
				(["worktree_create", "worktree_fork", "frame_worktree_fork", "frame_v2_worktree_fork"].includes(event.toolName) && event.details?.noWorktreeCreated === true)
				|| (event.toolName === "worktree_switch" && event.details?.noSessionSwitched === true)
			);
			if (noExecution && event.toolCallId && state.assessment?.consumedBy === consumerId) {
				state.assessment.consumedBy = undefined;
				state.workspaceAuthorization = { ...state.workspaceAuthorization, events: state.workspaceAuthorization.events.map((item) =>
					item.consumedBy === consumerId && item.scope?.requestId === state.request?.id
						? { ...item, consumedAt: undefined, consumedBy: undefined } : item) };
				state.workspaceAuthorization = restoreWorkspaceAuthorization([{ type: "custom", customType: WORKSPACE_AUTHORIZATION_ENTRY_TYPE, data: workspaceAuthorizationStateEntry(state.workspaceAuthorization) }]);
				persistWorkspaceAuthorization(pi, state.workspaceAuthorization);
				persistSemanticAssessment(pi, state);
			}
			if (event.toolName === "bash" && event.toolCallId && state.commitApproval?.consumedBy === consumerId && !toolResultSucceeded(event)) {
				// A failed index-only commit is retryable only when Git proves that parents/index/target did not change.
				const targetCwd = (() => { try { return indexCommitCwd(toolResultCommand(event), ctx.cwd); } catch { return undefined; } })();
				const summary = targetCwd ? await stagedDiffSummary(pi, targetCwd).catch(() => null) : null;
				if (summary?.identity === state.commitApproval.identity && state.commitApproval.cwd === targetCwd) {
					state.commitApproval.consumedBy = undefined;
					persistSemanticAssessment(pi, state);
				}
			}
			const pendingCommit = pendingCommitDecisions.get(sessionKey(ctx));
			if (event.toolName === "tui_ask" && pendingCommit && pendingCommit.toolCallId === event.toolCallId) {
				pendingCommitDecisions.delete(sessionKey(ctx));
				// A newer cancellation/denial must not leave a previous approval live.
				if (state.commitApproval) {
					state.commitApproval = undefined;
					persistSemanticAssessment(pi, state);
				}
				const details = event.details;
				if (!event.isError && submittedCommitDecision(details) && state.intent !== "status_note" && !state.continuationScope
					&& pendingCommit.requestId === state.request?.id && details.question === pendingCommit.input.question
					&& isDeepStrictEqual(details.options, pendingCommit.input.options)) {
					if (pendingCommit.receipt?.action === "approve-single-commit" && isDeepStrictEqual(pendingCommit.receipt.details, details)) {
						const summary = await stagedDiffSummary(pi, pendingCommit.cwd).catch(() => null);
						if (summary?.identity === pendingCommit.identity) {
							state.commitApproval = { requestId: pendingCommit.requestId, cwd: pendingCommit.cwd, identity: summary.identity,
								expiresAt: new Date(Date.now() + WORKSPACE_AUTHORIZATION_TTL_MS).toISOString(), sourceId: event.toolCallId };
							persistSemanticAssessment(pi, state);
						}
					}
				}
			}
			const decisions = decisionToolWorkspaceAuthorizations(event);
			if (decisions.length > 0) {
				const nextAuthorization = decisions.reduce((authorization, decision) => appendWorkspaceAuthorizationEvent(authorization, decision), state.workspaceAuthorization);
				persistWorkspaceAuthorization(pi, nextAuthorization);
				state.workspaceAuthorization = nextAuthorization;
			}
			const command = toolResultCommand(event);
			const pushed = event.toolName === "bash"
				? isGitPushCommand(command) && toolResultSucceeded(event)
				: event.toolName === "auto_commit" && toolResultSucceeded(event) && autoCommitPushed(event.details);
			if (shouldStopAfterPush(state) && pushed) {
				lightPushDoneBySession.set(sessionKey(ctx), true);
				const note = [
					softNote ?? "",
					"[workflow_guard] terminalActionRequired: true",
					"- Light task reached successful push.",
					"- Stop tool use now. Do not run extra `git status`, `git log`, `gh pr view`, `work_context`, or PR/branch checks.",
					"- Final response must be one short Korean completion line, e.g. `완료: <sha> <message>`.",
				].join("\n");
				return appendWorkflowGuardResult(event, note, { terminalActionRequired: true, sourceTool: event.toolName });
			}
		}

		let largeWorkRoutingBasis: string | undefined;
		let largeWorkRoutingCheckpoint: string | undefined;
		if (state && state.intent !== "status_note") {
			largeWorkRoutingBasis = largeWorkSignalFromToolResult(event);
			if (largeWorkRoutingBasis && !state.largeWorkObserved) {
				state.largeWorkObserved = true;
				state.largeWorkBasis = largeWorkRoutingBasis;
				largeWorkRoutingCheckpoint = largeWorkRoutingNote(largeWorkRoutingBasis);
			}
		}

		const bashCommand = ctx && state && event.toolName === "bash" ? toolResultCommand(event) : "";
		const validationWrapperNudge = bashCommand && isTargetedValidationWrapperCommand(bashCommand) && !validationWrapperBypass(bashCommand)
			? validationWrapperNudgeNote(bashCommand)
			: undefined;
		let packageResolveNote: string | undefined;
		let packageResolveEvidence: Record<string, unknown> | undefined;
		let validationLoopNote: string | undefined;
		if (ctx && state && event.toolName === "bash") {
			const command = bashCommand;
			const key = sessionKey(ctx);
			const commandId = createHash("sha256").update(command).digest("hex").slice(0, 12);
			const failures = packageResolveFailuresBySession.get(key) ?? new Map<string, { count: number; packages: string[] }>();
			if (toolResultSucceeded(event)) {
				// Match exact calls only: setup or an unrelated successful probe cannot clear this evidence.
				if (command && failures.delete(command)) {
					if (!failures.size) packageResolveFailuresBySession.delete(key);
					packageResolveEvidence = { commandId, status: "recovered", remainingCommands: failures.size };
					packageResolveNote = "\n[workflow_guard] 같은 명령의 정상 재실행으로 해당 모듈 실패 이력을 해제했습니다. 다른 실행 경로의 준비 완료나 실행 권한을 뜻하지 않습니다.";
				}
			} else {
				const output = (event.content ?? []).map((item: any) => String(item?.text ?? "")).join("\n");
				const packages = packageResolveFailurePackages(output);
				if (packages.length) {
					const current = failures.get(command) ?? { count: 0, packages: [] };
					const nextRecord = { count: current.count + 1, packages: [...new Set([...current.packages, ...packages])] };
					failures.set(command, nextRecord);
					packageResolveFailuresBySession.set(key, failures);
					packageResolveEvidence = { commandId, status: "failed", failureCount: nextRecord.count, packages: nextRecord.packages, remainingCommands: failures.size };
					packageResolveNote = packageResolveFailureNote(commandId, nextRecord);
				}
				const validationKind = validationCommandKind(command);
				// Module failures have their own command-local retry/clear lifecycle above.
				if (validationKind && !packages.length) {
					const record = recordValidationFailure(key, validationKind, command);
					validationLoopNote = validationLoopFailureNote(validationKind, record);
				}
			}
		}

		const continuityNote = actionContinuityNote(event.toolName, event.details);
		const commitStopLineNote = commitCompleteStopLineNote(state, event);
		const paceNote = state ? fastPaceToolResultNote(state, event) : undefined;
		const note = [softNote, largeWorkRoutingCheckpoint, continuityNote, validationWrapperNudge, packageResolveNote, validationLoopNote, commitStopLineNote, paceNote].filter(Boolean).join("\n");
		if (!note) return undefined;
		return appendWorkflowGuardResult(event, note, {
			nextActionRequired: Boolean(continuityNote),
			validationWrapperFanoutNudge: Boolean(validationWrapperNudge),
			validationBootstrapScopeGate: packageResolveEvidence?.status === "failed",
			packageResolveEvidence,
			validationLoopGate: Boolean(validationLoopNote),
			commitCompleteStopLine: Boolean(commitStopLineNote),
			fastPaceRequired: Boolean(paceNote),
			largeWorkRoutingSuggested: Boolean(largeWorkRoutingCheckpoint),
			largeWorkBasis: largeWorkRoutingBasis,
			sourceTool: event.toolName,
		});
	});

	pi.registerTool({
		name: "workflow_guard",
		label: "Workflow Guard",
		description: "Inspect advisory workflow classification or correct it using a structured semantic assessment of the original request. Unknown is not a denial. Adopt with assessment.requestId and exact authorization {toolName,input} for a missed explicit action, without asking the user twice. Also supports fixed-vs-remaining audit snapshots.",
		promptSnippet: "Use workflow_guard when the request is about workflow friction, already-fixed vs remaining gaps, or when you need to inspect/adopt the current request classification.",
		promptGuidelines: [
			"For fixed-vs-unfixed audits, use action=audit and map friction → response evidence → current state → remaining gap.",
			"For small hotfixes, respect the light path unless new risk axes appear; do not deep-scan transcripts/context just to satisfy a template.",
			"If the user reports workflow drag, search for repeated judgment-drift patterns and translate them into guard rules.",
			"Use action=adopt with assessment.requestId from status, semantic intent/weight, a reason grounded in the original request and exact next authorization {toolName,input}. This corrects a heuristic miss without fabricating replacement prompts or requiring renewed user approval.",
			"Classification and execution permission are separate. Legacy prompt-only adopt changes advice, never mints workspace rights or broadens the original mutation hint. Semantic authorization is one-use, exact-input scoped and cannot override explicit denials/cancellation, status/custom prose, scoped learning/review continuations, branch-only requests or production/base safety.",
		],
		parameters: workflowGuardToolSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const key = sessionKey(ctx);
			const current = guardBySession.get(key) ?? restoreIntentGuard(activeSessionEntries(ctx), ctx.sessionManager?.getSessionFile?.(), true, false, ctx.cwd);
			if (params.action === "status") {
				return toolText(current ? `Current workflow guard: ${current.summary}` : "No workflow guard state recorded for this session yet.", { state: current ?? null });
			}
			if (params.action === "classify") {
				const state = classifyPrompt(
					String(params.prompt ?? current?.prompt ?? ""),
					ctx.sessionManager?.getSessionFile?.(),
					current?.workspaceAuthorization.events ?? restoreWorkspaceAuthorization(activeSessionEntries(ctx)).events,
					"workflow-guard:classify",
				);
				return toolText(`Classification: ${state.summary}`, { state });
			}
			if (params.action === "adopt") {
				if (!current) throw new Error("adopt에는 현재 원 사용자 요청이 필요합니다. classify로 가상 요청을 미리 볼 수 있습니다.");
				if (current.continuationScope) throw new Error("Scoped follow-up cannot adopt broader authority; wait for a new explicit user/command request.");
				if (current?.intent === "status_note") throw new Error("Status/custom follow-up cannot adopt user authority.");
				if (params.assessment && (current.request?.cwd !== ctx.cwd || (params.prompt !== undefined && params.prompt !== current.request?.prompt))) throw new Error("semantic assessment는 현재 원 사용자 요청만 평가해야 합니다.");
				const state = params.assessment
					? applySemanticAssessment(current, params.assessment, params.reason ?? "")
					: { ...classifyPrompt(String(params.prompt ?? current?.prompt ?? ""), ctx.sessionManager?.getSessionFile?.()),
						request: current?.request, assessment: current?.assessment,
						workspaceAuthorization: current?.workspaceAuthorization ?? restoreWorkspaceAuthorization(activeSessionEntries(ctx)) };
				// Agent-authored replacement prose cannot mint a single-commit approval.
				state.explicitSingleCommit = current.explicitSingleCommit;
				state.commitApproval = current.commitApproval;
				state.largeWorkObserved = current?.largeWorkObserved ?? false;
				state.largeWorkBasis = current?.largeWorkBasis;
				if (params.assessment) {
					persistWorkspaceAuthorization(pi, state.workspaceAuthorization);
					persistSemanticAssessment(pi, state);
				}
				rememberGuardState(key, state);
				if (state.intent !== "status_note") latestIntentBySession.set(key, state);
				if (activeContinuationBySession.has(key)) activeContinuationBySession.set(key, state);
				return toolText(`Adopted workflow guard: ${state.summary}`, { previous: current ?? null, state, reason: params.reason });
			}
			if (params.action === "audit") {
				const prompt = String(params.prompt ?? params.topic ?? current?.prompt ?? "");
				const audit = buildAuditSnapshot({ prompt, topic: params.topic, targets: params.targets, sinceDays: params.sinceDays });
				return toolText(audit.text, audit.details);
			}
			throw new Error(`Unsupported workflow_guard action: ${params.action}`);
		},
	});
}
