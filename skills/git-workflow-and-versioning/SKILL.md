---
name: git-workflow-and-versioning
description: Structure disciplined git practices for commits, branches, and history. Use when making any code change — committing, branching, resolving conflicts, or organizing work across parallel streams.
---

# Git Workflow and Versioning

## Overview

Git is your safety net and your documentation. Treat commits as save points, branches as isolated sandboxes, and history as a narrative that future readers will depend on. With agents generating code at high velocity, disciplined version control is what keeps changes manageable, reviewable, and reversible.

## When to Use

Always. Every code change flows through git.

## Branching Model

### Trunk-Based Development

Keep the default branch always deployable. Work in short-lived feature branches that merge back within one to three days.

```
main ──●──●──●──●──●──●──●──  (always deployable)
        ╲      ╱  ╲    ╱
         ●──●─╱    ●──╱       (short-lived branches, 1-3 days)
```

Long-lived branches diverge, create merge conflicts, and delay integration. Prefer feature flags over long branches for incomplete features.

### Branch Naming

```
feature/[short-description]   → feature/task-sharing
fix/[short-description]       → fix/duplicate-creation
chore/[short-description]     → chore/upgrade-deps
refactor/[short-description]  → refactor/auth-module
```

## Commit Discipline

### Atomic Commits

Each commit does one logical thing. Do not mix concerns.

```
Good:
  a1b2c3d feat: add task creation endpoint with validation
  d4e5f6g feat: add task creation form component
  h7i8j9k feat: connect form to API with loading state

Bad:
  x1y2z3a add task feature, fix sidebar, update deps
```

다국어 기능에서 i18n generator가 만든 locale snapshot, generated key/type, 관련 테스트, 그리고 번역 키를 소비하는 코드는 하나의 사용자 기능을 완성하는 companion set이다. 언어권별로 쪼개거나 생성물과 적용 코드를 분리하지 않는다. 서로 독립적으로 배포해야 하는 번역 작업이라는 명시적 근거가 있을 때만 나눈다.

### Commit Messages

첫 줄은 결과 중심의 짧은 문장으로 의도를 설명합니다. 비자명한 변경의 본문은 diff에서 사라지는 인과관계와 판단을 보존하는 작은 engineering decision log입니다. 고정 양식을 채우지 말고 다음 렌즈 중 해당 commit을 이해하는 데 필요한 것만 고릅니다.

- **상황과 영향** — 무엇이 잘못됐고 사용자·운영·구조에 어떤 문제가 생겼는가
- **발생 원인** — 기존 코드나 구조가 왜 그 문제를 만들었는가
- **선택한 해결과 이유** — 무엇을 바꿨고 왜 다른 방법이 아니라 이 방법인가
- **트레이드오프와 불변조건** — 무엇을 얻고 어떤 비용을 감수했으며, 무엇은 달라지면 안 되는가
- **변경 계기와 provenance** — 관련 issue·PR·review·challenger와 stable permalink
- **비자명한 근거** — 수정 전 실패→수정 후 통과, schema 무변경, 선택을 뒷받침하는 수치처럼 판단 이해에 필요한 경우만

```text
fix: payple webhook snapshot mismatch 재시도 차단

문제
snapshot mismatch는 이미 수동 대응 알림을 보냈지만 500 응답 때문에 같은 webhook과 Slack 알림이 반복됐다.

원인
처리 완료된 mismatch도 다른 webhook 오류와 같은 실패 응답 경로를 사용했다.

선택
- 해당 오류만 200으로 종료해 PG 재전송을 막는다.
- Sentry 기록은 유지해 운영 관찰 가능성을 보존한다.

보존한 경계
- 다른 webhook 오류의 재시도 계약은 바꾸지 않는다.

Refs: https://github.com/example/repo/issues/123
```

- test/lint/typecheck/build 통과, 테스트 개수, 브라우저 치수, 캡처 확인처럼 CI·PR test plan·verify report에서 다시 확인할 수 있는 루틴 결과는 본문에 나열하지 않습니다.
- raw agent reasoning, 실행 과정 전체, 검증하지 않은 주장, diff에서 그대로 읽히는 파일 목록은 본문에 복사하지 않습니다.
- 관련 링크가 없으면 만들지 말고 생략합니다. 숫자나 이동 가능한 line reference보다 stable permalink를 우선합니다.
- 단일 copy·generated sync·명백한 mechanical 변경은 제목-only여도 됩니다. `auto_commit apply/split-head` plan에서는 `recordOmissionReason`으로 이유를 남기고, tiny hotfix는 `action=quick`을 사용합니다.
- `auto_commit`의 비자명한 plan entry는 `situationImpact`, `cause`, `solution`, `rationale`, `tradeoffs`, `invariants`, `changeTrigger`, `evidence`, `references` 중 필요한 complete-sentence field만 사용합니다. 모든 field를 채우지 않으며, `solution`·`evidence`·`references`만으로는 durable record가 되지 않습니다.
- renderer는 존재하는 field에만 선택형 section을 붙입니다. 인과관계(`문제`, `원인`, `변경 계기`)는 짧은 문단으로, 병렬 판단·트레이드오프·불변조건·비자명한 근거는 bullet로 표시합니다. section이 있다는 이유로 내용을 만들거나 irrelevant field를 채우지 않습니다.

### Type Prefixes

- `feat` — new feature
- `fix` — bug fix
- `refactor` — restructuring without behavior change
- `test` — adding or updating tests
- `docs` — documentation only
- `chore` — tooling, dependencies, config

### Separate Concerns

Do not combine formatting with behavior. Do not combine refactors with features. Each type of change is a separate commit — ideally a separate PR.

### Size Targets

```
~100 lines → easy to review, easy to revert
~300 lines → acceptable for one logical change
~500+ lines → split before submitting
```

## The Save Point Pattern

```
Agent makes a change
  test passes? → commit → continue to next change
  test fails?  → revert to last commit → investigate

Repeat until feature complete.
```

You never lose more than one increment of work. If something goes wrong, `git reset --hard HEAD` returns to the last verified state.

### Rollback intent and proportional verification

rollback 요청을 실행하기 전에 작업 모드를 구분한다.

- **전체 리버트** — 대상 commit의 전체 patch를 역적용한다. 눈에 보이는 일부 파일이나 UI만 수동으로 되돌리지 않는다.
- **선택적 롤백** — 제거할 변경과 보존할 변경을 명시하고, 전체 리버트인 것처럼 기록하지 않는다.
- **커밋 역사 삭제** — 사용자가 commit 삭제나 history rewrite를 명시한 경우에만 drop/reset/cherry-pick과 `--force-with-lease`를 사용한다.

사용자 표현이 명확하면 같은 선택을 다시 묻지 않는다. 전체 리버트 뒤에는 대상 patch의 모든 관련 경로가 의도대로 역적용됐는지 확인한다. 같은 경로에서 CI가 실패하면 새 fix를 덧대기 전에 불완전한 역적용부터 의심한다.

검증은 상황에 비례한다. 대상 commit 직후를 바로 되돌리는 단순 리버트라면 부모 tree와 관련 경로가 같은지 확인할 수 있지만, 후속 정상 변경이 섞인 리버트에는 이 동일성 검사를 하드 게이트로 강제하지 않는다. 선택적 롤백과 history rewrite도 각각 명시한 최종 경로·남길 commit 목록을 기준으로 확인한다.

### Frame slice commit rhythm

`/frame`이 만든 `implementation_plan.slices[]`가 있으면 각 slice는 커밋 후보 단위다. 하드하게 다음 작업을 막기보다, slice closure 시점마다 아래를 기본값으로 수행한다.

1. currentSlice의 claim/scope/evidence를 확인한다.
2. 가까운 검증이 통과하면 explicit `auto_commit` plan 객체를 준비한다. 이미 파일·메시지·판단 근거가 정해졌다면 계획 파일 생성·읽기·수정 왕복을 생략한다. 파일 묶음 도출이 필요할 때만 `work_context action=commit_plan`을 사용한다.
3. plan을 검토할 때 한 commit entry의 primary path가 3개 이상이면 파일 수만 보지 말고 diff 양, layer mix, cluster/surface fan-out을 확인한다. 작은 동일 cluster 변경은 warning allow가 가능하지만, 큰 diff나 layer-mixed 변경은 logical atom 단위로 쪼갠다. test/generated/schema/package metadata와 i18n locale snapshot/generated key type은 companion으로만 붙인다.
4. plan을 검토한 뒤 `auto_commit action=apply plan={...}`로 직접 커밋한다. 이미 있는 `planPath` 파일도 계속 지원한다.
5. 커밋을 미루면 이유를 `work_context checkpoint`에 남긴다.

이 리듬은 my-pi `/ship`의 “commit + verify + push가 기본” 원칙을 구현 중 slice 단위로 앞당긴 것이다. 마지막 ship/final-check에서 한꺼번에 커밋을 발견하는 흐름을 정상 경로로 보지 않는다.

### Commit-complete stop-line

커밋은 다음 작업을 계속하기 위한 중간 implementation detail이 아니라 사용자-visible save point다.

- commit이 만들어지면 먼저 보고한다. UI 검증, PR, push, broad status 확인은 다음 phase로 분리한다.
- 사용자가 이미 “커밋+푸시”, “PR까지”, “검증 리포트까지”를 명시했다면 이어갈 수 있지만, phase가 바뀌었다는 사실은 짧게 표시한다.
- 커밋 후 `git status`, `git log`, `gh pr view` 같은 안심 확인은 기본 실행하지 않는다. 필요한 SHA/message는 commit tool result나 직전 HEAD에서 가져온다.
- push가 포함된 light path에서는 push 성공이 terminal condition이다. 추가 확인 대신 짧은 완료 보고를 우선한다.
- 커밋은 됐지만 UI 검증/환경 검증이 남았으면 “코드 save point 완료, 남은 검증은 별도 phase”로 분리해 caveat를 남긴다.

## Pre-Commit Checks

Before every commit:

```
1. Review what you are committing: git diff --staged
2. Check for secrets: scan for password, secret, api_key, token
3. Run the project's verification:
   - test command
   - lint / format command
   - type check command
```

If the same validation failure has already been proven unrelated to the current branch, record it as a short-lived known baseline instead of re-debugging it in every worktree. This should happen through automatic preflight handling while the agent works: bash validation failures are checked against the cache, and after root-cause review the agent can call `preflight_baseline` with `action="add_last"` to record unrelated baseline noise.

There is no normal user-facing `/preflight` command. If the user wants to inspect or clean cache state, they can ask in natural language and the agent should use `preflight_baseline` with `list`, `clear`, or `prune`.

A baseline cache entry only separates noise from actionable failures. It does not make a required check pass and must not hide a failure that changed with the current diff.

## Change Summaries

After finishing a set of changes, provide a structured summary:

```
CHANGES MADE:
- src/routes/signup.ts: added input validation
- src/lib/validation.ts: added email format rule
- tests/routes/signup.test.ts: added validation error test

NOT TOUCHED (intentionally):
- src/routes/login.ts: similar issue but out of scope

CONCERNS:
- New validation may reject previously accepted input. Confirm this is desired.
```

The "NOT TOUCHED" section shows scope discipline and helps reviewers.

## Worktrees for Parallel Work

### Workspace action / panel activation contract

- “새 branch를 만들어 작업”은 현재 workspace에서 branch만 생성·전환합니다. 격리가 더 안전하다는 이유로 worktree를 만들지 않습니다.
- production 기반 branch 전환은 현재 worktree를 in-place로 바꾸는 `/to-production` 계약을 사용합니다. 기준 브랜치 하나로 배포하는 trunk 저장소에는 production 브랜치가 없어 해당 없습니다.
- `/wt new`, `/wt fork`, `worktree_create`, `worktree_fork`는 사용자가 worktree topology를 명시적으로 허용한 경우에만 실행합니다. slash `/wt new`는 생성 후 현재 panel로 직접 전환합니다. 사용자가 직접 입력한 slash `/wt fork`와 PR review만 `현재 패널`·`새 탭`·`오른쪽 패널` 중 활성화 위치를 묻습니다. 에이전트가 여는 worktree(`worktree_create`·`worktree_fork` tool, Frame/TFT fork)는 위치를 묻지 않습니다. 에이전트가 사용자 말의 뜻으로 `openTarget`을 정하고, 말하지 않았거나 애매하면 오른쪽 패널에 엽니다. 특정 단어를 맞춰 보는 규칙은 두지 않으며, `현재 패널`은 같은 패널에서 이어가길 분명히 원할 때만 고릅니다. 사용자에게 위치를 되묻지 않습니다. 새 탭·오른쪽은 new-panel READY 계약을 따르고, 현재 패널은 slash 명령이면 바로, tool·Frame/TFT처럼 에이전트 응답 중이면 응답이 끝난 뒤 전환합니다. tool 결과가 응답 뒤 전환을 알리면 이번 턴에서 worktree 작업을 시작하지 말고 짧게 알린 뒤 끝냅니다.
- `/wt switch`와 `worktree_switch`만 기존 worktree session을 current panel에서 여는 명시적 이동 경로입니다.
- 새 panel open/READY/continuation 실패를 current-panel switch나 절대경로 작업으로 대체하지 않습니다.

### Pi profiled worktree gate

For repos that a runtime profile marks as protected, do not jump from “this might need a fix” to creating a worktree. Before any worktree creation, classify three things:

1. **Stage** — investigation vs implementation. “확인해볼래?” means investigate first; do not create a worktree yet.
2. **Context carry** — if this session already contains investigation, code paths, decisions, or a plan, use `/wt fork` / `worktree_fork`, not `/wt new` / `worktree_create`. These fork flows carry the full transcript by default so the new worktree continues the actual source conversation. Use the lightweight handoff only when the user explicitly asks for `--minimal-context` / `minimalContext: true` or when copying the transcript would be clearly harmful.
3. **Base branch** — in repos that keep a separate production branch, hotfix/production work must be created with `--hotfix` / `hotfix: true`; do not create a development-based hotfix branch there. Trunk repos (profile or `.pi/worktree.json` `productionBranch` equal to `baseBranch` or empty) have no hotfix base: always branch from the base branch, and `--hotfix` is ignored with a notice.

Fork-panel rule: explicit worktree authorization may create or fork a protected/profiled worktree from `P0`, `P1`, or `P2`. The current panel conversation is the source session, remains visible, and the exact target session opens in the user-selected placement. Use the parent panel only when the user explicitly wants `P0` as the source; `/handoff` is collaboration, not a worktree-creation prerequisite. Panel number never bypasses the stage, context-carry, hotfix/base, or explicit-authorization gates.

If a wrong worktree is created, remove it before continuing and recreate it from the explicitly selected source panel.

### Generic git worktrees

When multiple agents or tasks need separate branches simultaneously outside the managed/profiled flow:

```
git worktree add ../project-feature-a feature/task-sharing
git worktree add ../project-feature-b feature/user-settings
```

Each worktree is a separate directory on its own branch. No branch switching needed. Changes are isolated until explicitly merged.

## Git for Debugging

```
git bisect start / bad / good → binary-search for the commit that introduced a bug
git log --oneline -20          → see recent history
git diff HEAD~5..HEAD -- path  → see what changed recently in a specific area
git blame path                 → find who last changed a line
git log --grep="keyword"       → search commit messages
```

## Handling Generated Files

- Commit lockfiles, checked-in migrations, and generated schemas the project expects
- Commit i18n generator locale snapshots and generated key/types with the consuming feature instead of splitting by locale or generation step
- Do not commit build output, local environment files, or editor config
- Maintain a `.gitignore` that covers generated artifacts, secrets, and local-only files

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "I will commit when the feature is done" | One giant commit is impossible to review or revert safely. Commit each verified slice. |
| "The message does not matter" | Messages are documentation. Future readers need to know what changed and why. |
| "I will squash it later" | Squashing destroys the development narrative. Make clean commits from the start. |
| "Branches add overhead" | Short-lived branches are free. Long-lived ones are the problem — merge within days. |
| "I will split the change later" | Large changes are harder to review, riskier to deploy, and harder to revert. Split before submitting. |

## Red Flags

- Large uncommitted changes accumulating
- Commit messages like "fix", "update", "misc"
- Formatting changes mixed with behavior changes
- No `.gitignore` in the project
- Secrets in committed files
- Long-lived branches diverging from main
- Force-pushing to shared branches

## Verification

For every commit:

- [ ] Commit does one logical thing
- [ ] Message is imperative, descriptive, and follows type conventions
- [ ] Nontrivial commit body preserves only the causal context, judgment, tradeoffs, invariants, or provenance lost from the diff
- [ ] Tests pass before committing
- [ ] No secrets in the diff
- [ ] No formatting changes mixed with behavior changes
- [ ] `.gitignore` covers local-only artifacts
