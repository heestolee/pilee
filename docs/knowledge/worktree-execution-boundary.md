---
title: Worktree는 실행 경계다
tags:
  - worktree
  - workspace
  - repo
  - branch
  - execution-boundary
  - cwd-binding
  - 워크트리
category: workflow
status: active
confidence: high
applies_to:
  - extensions/worktree
  - worktree_create
  - worktree_switch
  - worktree_fork
  - frame_worktree_fork
source:
  - pilee-history:2026-05-01#8
  - pilee-history:2026-05-03#25
  - user-direction:2026-05-07-local-resolver
  - user-direction:2026-05-11-worktree-cwd-binding
  - user-direction:2026-09-02-pr-review-current-panel-or-tab
reviewed_at: 2026-12-28
reviewed_commit: e0f29c30214b5f5875655caf4eb9bec8a2bda90e
related:
  - worktree-session-continuity
  - session-identity-over-filenames
  - workspace-action-panel-activation-contract
---

## Judgment

Worktree는 단순한 디렉터리 편의 기능이 아니라 작업 실행 경계입니다. 레포, 브랜치, 세션, 로컬 서버, 검증 산출물이 섞이지 않게 분리하는 단위이기 때문에 AI가 임의로 현재 cwd에서 회사 레포 파일을 수정하면 안 됩니다.

## Boundary Rule

홈 세션은 범용 조사와 계획에 쓰고, profile이 protected로 지정한 업무 레포 코드를 수정할 때는 사용자가 명시적으로 허용한 worktree 세션을 사용합니다. 새 branch 요청만으로 worktree를 만들지 않으며, branch는 현재 workspace에서 in-place로 생성·전환합니다. worktree 생성은 최신 base, hotfix 여부, repo registry, setup 명령까지 함께 다뤄야 하며, 수동 `git worktree add`보다 pilee의 worktree workflow를 우선합니다. 구체 repo 이름·root·base branch는 public doctrine이 아니라 runtime profile이 제공합니다.

## Runtime Binding Rule

worktree session이 활성화됐다면 session header의 cwd와 exact session file이 실행 경계의 source of truth입니다. Slash `/wt new`는 worktree/session 생성 후 현재 panel을 그 exact target으로 직접 전환하고 compact continuation을 전달합니다. Slash `/wt fork`는 공통 생성 후 현재 panel을 직접 전환하거나 새 탭·오른쪽 panel의 durable READY를 확인한 뒤 full-lineage continuation을 전달합니다. 어느 진입점에서 열었든 session 로딩이 초기 대기 시간을 넘겨도 실행 실패 근거가 아니므로 새 panel을 닫지 않고 pending activation을 유지합니다. `worktree_create`·`worktree_fork` tool과 Frame/TFT workflow도 같은 `현재 패널 | 새 탭 | 오른쪽 패널` 중 하나로 열되 묻지 않고(기본 오른쪽), 에이전트 턴 안에서 실행되므로 현재 패널은 응답이 끝난 뒤 전환합니다. PR review는 head-pinned review worktree를 실행 경계로 유지하면서도 활성화 위치를 같은 선택지에서 사용자가 고릅니다. 현재 패널 선택은 source worktree의 HEAD를 직접 바꾸지 않고 exact review session으로 전환하는 동작입니다. `/wt switch`·`worktree_switch`는 current panel을 기존 worktree session으로 전환합니다. 어떤 경로든 session 전환이 실패했다면 절대경로만 들고 구현을 계속하지 않습니다. `/frame`과 Frame Studio 같은 identity 계산도 `ctx.cwd`만 믿지 말고 현재 session file의 header cwd를 먼저 읽어 worktree-bound artifact로 승격해야 합니다.

planning frame에서 `fork해서 시작`을 선택한 경우 실행 경계는 “worktree가 생겼다”가 아니라 “새 작업 panel의 exact session이 READY이고 첫 implementation slice continuation이 전달됐다”가 기준입니다. `frame_worktree_fork`는 저장된 `/frame` command context를 사용하되 일반 slash `/wt fork`와 분리된 composed workflow runner를 호출하고, source panel을 보존한 채 planning frame/task를 승격합니다. command context나 READY가 없으면 worktree를 만들지 않거나 생성 artifact를 정리하고 BLOCKED로 멈춥니다.

## Artifact Boundary

worktree 안에서 만든 검증 리포트, frame, local context는 해당 worktree의 실행 결과입니다. `/archive`가 여러 workspace artifact를 다시 열 수 있더라도, 수정·검증·커밋의 기준 브랜치는 현재 worktree 경계를 따라야 합니다. 다른 workspace의 artifact는 참고 자료이지 현재 diff의 증거로 자동 승격되지 않습니다.

Capture media는 workspace별로 group화될 수 있고, label은 worktree metadata, session title, Frame identity에서 보강될 수 있습니다. 이 label은 탐색 affordance일 뿐이며, 어떤 branch/diff를 검증했는지의 실행 경계는 여전히 worktree와 report 기준 커밋이 결정합니다.

## Cleanup Rule

실행 경계는 다 쓰면 거둡니다. 다만 정리는 남는 것이 없을 때만 합니다. 커밋이 모두 기준 브랜치(release 저장소는 production 포함)에 들어갔거나 마지막 커밋 그대로 PR이 머지됐고, 미커밋 변경이 없고, 열린 Pi 패널이 그 경계를 쓰지 않아야 합니다. 머지 PR이 있어도 로컬에 그 뒤 커밋이 더 있으면 유지합니다. 날짜나 원격 브랜치 삭제 여부만으로 지우지 않고, 유지하는 경계는 이유를 함께 보여 줍니다. 지울 때는 worktree 기록과 로컬 브랜치를 같이 정리하고, 세션 기록은 보존합니다.

"남는 것이 없다"는 git 기준이고, worktree에는 git이 모르는 산출물도 있습니다. `.pi`(frame·작업 기록·worktree 메타)와 `.context`(캡처·보고서)는 다시 만들 수 없으므로 지우기 전에 `~/.pi/agent/worktree-archive/<repo>/<name>/`로 옮기고, 브랜치·마지막 커밋·정리 이유를 `prune.json`에 남깁니다. iOS 빌드 캐시·의존성 로그·빌드 산출물처럼 다시 만들 수 있는 것과 `.env` 백업처럼 비밀값을 담은 것은 버립니다. 저장소마다 따로 남길 파일(예: 로컬 작업 로그)은 profile의 `prune.preservePaths`로 지정합니다. 보관에 실패하면 그 worktree는 지우지 않습니다.

## Failure Mode

실행 경계 없이 cwd만 바꿔 작업하면 세션 맥락, 브랜치, 검증 산출물이 서로 섞입니다. 새 panel open이나 READY가 실패했는데 current-panel `switchSession`으로 몰래 대체하면 사용자가 보존하려던 source conversation을 빼앗습니다. 반대로 current-panel switch가 명시됐는데 sibling panel을 만들면 사용자가 고른 위치를 어깁니다. 두 경우 모두 `BLOCKED`로 멈춥니다. 다만 target terminal close가 확인되지 않았거나 child가 continuation을 이미 소유했다면 살아 있는 실행 경계를 삭제하지 말고 descriptor·panel record·session·worktree를 recovery artifact로 보존해야 합니다.
