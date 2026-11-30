---
title: 반복 워크플로 실패는 guard/flow로 고정한다
tags:
  - workflow
  - guard
  - intent
  - audit
  - hotfix
  - continuation
  - validation
  - fan-out
  - mixed-intent
category: workflow
status: active
confidence: high
applies_to:
  - extensions/workflow-guard
  - extensions/preflight
  - extensions/tui-ask
  - extensions/frame-studio
source:
  - user-direction:2026-05-12-conductor-like-guards
reviewed_at: 2026-11-16
reviewed_commit: 42dcf5da538670f7c57156d2191d470131c5b077
related:
  - workflow-weight-proportionality
  - validation-baseline-failure-cache
  - ask-user-question-decision-gates
  - tui-ask-decision-overlay
  - frame-studio-interactive-decision-ui
  - change-integration-discipline
  - ultra-proactive-delegation-mode
  - astra-adaptive-thinking-effort
  - study-hard-worker-flexible-generation-strict-apply
title_en: Repeated workflow failures become enforced guard flows
---

## Overview

반복해서 같은 종류의 UX 실패가 발생하면 “다음부터 조심”이라는 문장만으로는 부족합니다. pilee에서는 요청 의도, 작업 무게, 이미 고친 항목과 남은 gap 구분, 선택 후 다음 행동을 turn-level guard/flow로 고정합니다.

이 guard는 모든 규칙을 hard gate로 만들지 않습니다. 요청 분류는 사용자 문장을 짐작한 결과이므로 안내 문구와 경고에만 씁니다. 2026-10~11월 한 달 기록에서 명시한 요청이 분류에서 빠져 막히는 마찰이 반복됐기 때문입니다. 하드 차단은 ① 사용자가 이번 요청에서 직접 금지·취소한 동작, ② 명령의 대상과 현재 상태로 확인되는 되돌릴 수 없는 손실, ③ 큰 commit·비정상 병합·status note·사내가 아닌 저장소 게시처럼 구조적 사실로 판단되는 경계에만 둡니다. 가드가 명령을 해석하지 못하면 막지 않고 경고만 남깁니다.

## Guard Classes

| 축 | 성격 | 강제 방식 |
|---|---|---|
| 요청 의도 분류 | soft default | `before_agent_start`에서 turn intent/weight를 주입하되 answer/investigate 분류만으로 일반 edit/write/file-producing bash를 막지 않음 |
| Astra·GPT-6.1 Sol adaptive thinking | session-local state transition | Astra 또는 정확한 `gpt-6.1-sol`의 `xhigh`에서 아키텍처·보안/동시성 깊이 신호·어려운 장애·실패 재시도만 `max`로 승격하고 `agent_settled` 뒤 복귀. 순수 trivial artifact edit·수동 max·분류된 상태 노트·그 외 모델은 건드리지 않고, 명시 deep analysis에 보조·부정 artifact edit가 섞여도 승격을 보존 |
| 파일·workspace mutation 경계 | soft general + 금지·손실 기반 hard | 일반 edit/write·commit·push·install·worktree 생성·전환은 분류와 무관하게 허용하고, 사용자의 명시 금지·취소와 대상·상태로 확인되는 되돌릴 수 없는 손실만 차단 |
| fixed-vs-unfixed audit | hard audit path | “이미 대응/미대응/남은 gap” 요청에는 local history snapshot을 자동 주입하고 `friction → response evidence → current state → remaining gap` 형식을 요구 |
| 작은 hotfix 기본 경로 | soft lightweight default | light turn에서도 subagent fan-out, deep session/context mining을 막지 않고 결과에 `lightPathNote`를 남겨 scope lock → focused change → nearest validation을 권함 |
| fast response pace | hard prompt + result annotation | tool result 이후 none/light는 30초, standard는 60초, full은 120초 판단 예산 안에 다음 좁은 tool call·중간 결론·scope-gate 질문·최종 보고 중 하나로 전환하게 함 |
| search/history fan-out 예산 | soft prompt + result annotation | 첫 조사 명령 전에 ref/path/history/output fan-out을 가볍게 추정하고, symbol/file/URL/PR/commit/branch anchor가 있으면 narrow lookup을 기본값으로 삼음. broad search는 fallback으로 허용하되 이유와 범위를 먼저 드러냄 |
| light push 종료 | soft terminal nudge | PR/status 작업을 명시하지 않은 light 작업은 push 성공을 종료 신호로 보고, 이후 도구 호출에 `postPushNote`를 남겨 한 줄 완료 보고를 유도. 호출 자체는 막지 않음 |
| 판단 드리프트 억제 | hard prompt discipline + selective block | 코드 가능 여부와 제품 요구 충족을 분리하고, 사용자 지정 환경·dev 절차·SQL 안전장치를 과확장하지 않게 turn guard에 주입 |
| UI choice continuity | hard result annotation | `tui_ask`/TFT Studio 선택 결과에 `nextActionRequired`를 붙여 선택 요약으로 멈추지 않게 함 |
| 큰 commit 분리 | hard commit guard | staged diff가 크거나 여러 area를 섞으면 direct `git commit`을 차단하고 logical commit split을 요구 |
| 상태 노트 오인 방지 | hard status-note path | dependency bootstrap READY, worktree cwd binding, workflow guard 같은 환경/상태 메시지는 사용자 task 지시가 아니므로 old work 재개와 tool call을 차단 |
| 혼합 요청 분해 | hard prompt discipline | 작은 구현 지시와 독립 조사 질문이 한 턴에 섞이면 `mixed=implement+investigate`로 표기하고, main은 구현을 진행하며 조사 축은 subagent 병렬 위임을 기본 리듬으로 삼음 |
| 검증 명령 fan-out 체크 | soft prompt + known-risk hard guard | `pnpm <script> -- <path>` wrapper가 실제로 path를 좁힌다고 가정하지 않도록 예상 fan-out 체크리스트와 direct executable 추천을 주입한다. 알려진 fan-out 위험 패턴은 bash 실행 직전 hard guard로 차단하고, 필요한 broad validation은 명시 bypass와 이유를 요구한다. |

## File Mutation Rule

요청 의도 분류는 실행 계획을 돕는 soft signal이지 파일 mutation 권한 판정기가 아닙니다. 자연어 continuation, 질문형 수정 요청, subagent wrapper, “제품 코드는 수정하지 말고 artifact만 작성” 같은 문장은 같은 작업 의도를 여러 방식으로 표현하므로 classifier가 항상 정확할 수 없습니다.

따라서 answer/investigate/audit로 분류된 turn도 일반 `edit`, `write`, 파일 생성용 bash를 도구 수준에서 차단하지 않습니다. read-only는 기본 행동 지침으로 남기되, 실제 사용자 요청과 직접 연결된 산출물이나 수정이 확인되면 `workflow_guard adopt`로 분류를 바로잡고 진행합니다. 분류를 다시 맞추는 목적은 context·무게·후속 discipline을 정렬하는 것이지 막힌 파일 쓰기의 우회권을 얻는 것이 아닙니다.

Hard block은 문장 짐작이 아니라 사실로 판단되는 경우에 한정합니다.

- 사용자가 이번 요청에서 직접 금지·취소한 commit·push·install·삭제·PR/Issue 생성·worktree 생성·전환, "실행하지 말고"류의 read-only 요청 중 고위험 bash
- "새 브랜치"처럼 현재 작업 공간에서 브랜치만 바꾸라는 요청 중 worktree 생성·전환
- worktree fork로 넘어온 자식 세션이 같은 요청으로 다시 worktree를 만드는 것
- 되돌릴 수 없는 손실(아래 Irreversible Loss Rule)
- 사내 profile에 없는 저장소의 Issue/PR 게시
- 큰 staged diff의 단일 commit, 미해결 충돌·비정상 병합
- 실행 요청이 아닌 status note

## Irreversible Loss Rule

되돌릴 수 없는 작업은 사용자가 "강제"·"삭제"라고 말했는지가 아니라 명령의 대상과 현재 상태로 판단합니다. 명령 문자열이 아니라 shell token을 해석하고, `cd`·`git -C`·단순 변수 대입·`mktemp`를 따라가며 heredoc 본문과 검색어 안의 `rm -rf` 같은 글자는 명령으로 보지 않습니다.

| 명령 | 막는 경우 | 통과하는 경우 |
|---|---|---|
| 강제·삭제 push | 보호 브랜치(main/master/develop/development/production/prod/staging/release*) 대상, `--mirror`/`--prune` | 내 작업 브랜치의 `--force-with-lease`·원격 삭제. 맨 `--force`는 lease 권장 경고 |
| `git reset --hard` | 커밋하지 않은 tracked 변경이 있을 때 | 깨끗한 상태, 같은 명령에서 먼저 `git stash`한 경우 |
| `git clean -f` | 같은 옵션의 dry run이 지울 파일을 보여줄 때 | 지울 파일이 없을 때, force 없는 호출 |
| `rm -r` | 작업 공간(git work tree 내부)과 임시 폴더 밖, work tree 루트 자체, `.git` | `/tmp`·`$TMPDIR`·`mktemp` 경로, work tree 내부, 없는 경로 |
| `git commit --amend` | 막지 않음(reflog로 복구 가능) | |

대상을 해석하지 못하면(`$UNKNOWN/x`, 알 수 없는 현재 브랜치) 막지 않고 `lossCheck` 경고를 남깁니다. 막힌 작업은 사용자가 그 작업 자체(강제·삭제·reset·clean)를 말했거나, 에이전트가 원 요청에 근거해 `workflow_guard adopt`로 그 정확한 명령 하나를 보정했을 때만 실행합니다.

Working Context Card의 slice scope는 해당 card가 소유한 repository 내부 mutation에만 적용합니다. 한 제품 worktree에서 별도 global artifact나 다른 repository의 pilee 파일을 다룬다고 해서 제품 slice 밖이라는 이유로 막지 않습니다. 반대로 같은 repository 안의 out-of-scope 변경과 commit gate는 계속 유지합니다.

[Study Hard worker](./study-hard-worker-flexible-generation-strict-apply.md)가 지정된 `workerResultPath`에 결과 artifact를 쓰는 것은 제품 코드 mutation이 아니라 strict apply 전에 필요한 sidecar 생성입니다. 이 write는 허용하고, canonical Study Hard state 직접 수정과 최신 state 병합은 P0 coordinator에서 계속 엄격하게 통제합니다.

## Semantic Authorization Rule

자연어 classifier는 workflow 조언을 만들 뿐 실행 승인의 최종 판정기가 아닙니다. `unknown`은 거절이 아니라 `unassessed`입니다. 명시 요청을 놓쳤다고 해서 사용자가 표현을 바꾸거나 같은 작업을 다시 승인해야 해서는 안 됩니다.

worktree 생성·전환과 일반 commit·push·사내 PR은 분류와 무관하게 진행되므로 adopt가 필요 없습니다. adopt는 주로 사용자가 요청했지만 그 작업 이름을 말하지 않은 되돌릴 수 없는 명령(예: 보호 브랜치 동기화 강제 push) 하나를 보정하는 데 씁니다.

에이전트는 `workflow_guard status`가 반환한 원 요청 ID에 연결해 `adopt.assessment`로 의미 판단을 보정합니다. `intent`/`weight`와 실행할 `authorization: {toolName, input}`을 분리하고, 원 요청에 근거한 `reason`을 남깁니다. `prompt`를 더 강한 명령으로 재작성해 키워드 분류를 통과시키는 방식은 실행 권한을 만들지 않습니다.

- 권한은 원 요청·cwd·도구·입력에 한정됩니다. worktree는 기존 durable event와 consumer proof를 실제 활성화 단계까지 재사용합니다. 다른 대상·base·action으로 확대하지 않습니다.
- base가 중요하면 `authorization.base`에 의미상 요청된 `production`, `development`, `pr-head`를 기록합니다. base와 `hotfix` 값의 일치 검사는 production 브랜치를 따로 두는 저장소에만 적용하고, trunk 저장소는 기준 브랜치 하나라 검사하지 않습니다. 문장에 `production`이 등장한다는 이유만으로 부정문까지 production 요청으로 단정하지 않습니다.
- 코드 수정 금지와 리뷰 checkout 허용은 공존할 수 있습니다. commit 금지와 push 금지도 별도 부작용이며 `auto_commit status`나 `commit-only`를 push로 보지 않습니다.
- 명시 금지는 semantic 자기승인으로 뒤집지 않습니다. 이후 실제 사용자가 TUI에서 선택을 바꾸면 최신 provenance가 우선하며, 금지 선택도 allow로 오인하지 않습니다.
- 짧은 continuation과 동일 요청의 반복만 원 권한을 계승합니다. 다른 저장 task, 상태 알림, 학습·리뷰 질문은 이전 실행 권한을 빌리지 않습니다.
- adopt 권한은 만료·1회 소비 경계를 유지합니다. worktree 도구는 기본 허용이라 adopt가 소비돼도 다음 호출이 막히지 않고, 재사용된 adopt 기록이 다른 호출의 증명으로 재발급되지도 않습니다.

이 계약은 새로운 자연어 허용 단어 목록이나 별도 승인 UI를 늘리지 않습니다. trusted agent가 사용자 의미를 판단하고, runtime은 출처·범위·소비 같은 구조적 경계를 검증합니다. 모호함이 실제 사용자 의도에 있을 때만 질문합니다.

## Merge Commit / Approval Rule

정상 병합의 upstream 반영량은 새로 작성한 변경량이 아닙니다. pending merge는 `HEAD`, `MERGE_HEAD`, `ORIG_HEAD`, 공통 조상과 실제 index를 확인하고, Git의 `merge-tree --write-tree` 자동 병합 tree 대비 충돌 해결·추가작성 delta에만 큰 commit 기준을 적용합니다. upstream 파일 안에 추가한 변경도 이 delta에 남습니다. 일반 commit은 기존 staged 기준을 유지합니다.

- 미해결 충돌, 비어 있거나 잘못된 parent, 여러 merge parent/공통 조상, 원 HEAD 불일치, 자동 병합 계산 실패는 승인과 무관하게 안전 차단합니다. binary 잔여 변경도 보수적으로 큰 delta로 봅니다.
- 병합 중이 아닌 상태에서 가드가 git 검사 자체를 실행하지 못하면(예: 변수로 지정한 경로를 해석 못함) 커밋을 막지 않고 `commitInspection` 경고만 남깁니다. 병합 중 검사 실패는 비정상 병합으로 보고 계속 막습니다.
- commit inspection은 merge state·index·parents를 reset하거나 다시 stage하지 않습니다. Git object tree 계산만 수행합니다. 정상 경로는 충돌을 먼저 별도 `git add`로 해결한 뒤 index-only `git commit -m <message>`로 이어갑니다.
- 일반 `tui_ask`의 옵션 라벨·자유텍스트는 단일 commit 승인이 아닙니다. `approval: { kind: "single-commit", command: "git -C <repo> commit -m <message>" }` 전용 계약만 사용합니다. 이 모드에서는 host가 질문·승인/분리/거절 라벨과 action을 함께 소유하며, custom options·action mapping·multi/text/default selection을 허용하지 않습니다. 일반 질문의 기존 선택·복수선택·자유텍스트 계약은 유지합니다.
- 질문 호출 ID·원 요청·실제 target의 Git snapshot을 기록하고, 실제 overlay 실행이 host event bus로 전달한 action과 submitted 결과가 모두 일치할 때만 한 번 승인합니다. result metadata만 주입하거나 일반 옵션에 단일 커밋이라는 문구를 넣어서는 권한을 만들지 못합니다. canonical 분리/거절/취소는 이전 미사용 승인을 회수하고, session tree 이동은 대기 질문을 회수합니다.
- 승인은 원 요청·cwd·repository·branch·HEAD·merge parent·index tree에 묶고 기존 TTL과 consumer ID를 사용해 한 번 소비합니다. 다른 요청, 상태 메시지, 대상 변경, 만료, 새 index에는 적용하지 않습니다. push 권한은 발급하지 않습니다.
- 실제 사용자 요청의 단일 commit 지시도 해당 snapshot에 한정합니다. agent가 쓴 legacy `adopt.prompt`나 환경변수의 허용 문구로 승인을 만들지 않습니다.
- `git -C`의 상대·복수 경로를 먼저 해석한 실제 target에서만 commit 검사·요청/질문 snapshot·실패 재시도·scope card를 확인합니다. source cwd의 미해결/dirty 상태나 non-Git 여부는 다른 target을 대신 판정하지 않습니다. repository/index를 바꾸는 env override는 계속 거절합니다.
- 실패한 index-only commit 뒤 Git이 동일 parents/index/target임을 증명하면 같은 범위의 재시도만 허용합니다. 성공·상태 변경·판정 불가 실패는 승인 재발급이 아닙니다.
- preflight는 bash 호출 전체보다 먼저 실행됩니다. stage/commit/push를 묶은 호출, path commit·자동 stage 옵션, 판정할 수 없는 wrapper는 별도 단계로 나눕니다. 차단됐을 때 앞선 `git add`가 실행됐다고 보고하지 않습니다.

이 정책은 저장소의 Git hook 검사 범위를 바꾸거나 hook을 자동 생략하지 않습니다. upstream 전체를 다시 검사하는 저장소별 hook의 비용과 기존 실패는 별도 경계입니다.

## Audit Rule

워크플로 마찰을 재분석할 때는 old friction log를 곧바로 “미대응”으로 보지 않습니다.

1. friction: 사용자가 불편하다고 느낀 지점
2. response evidence: 이후 commit, pilee-history, 현재 코드에 이미 들어간 대응
3. current state: 지금 runtime/code에서 실제로 남아 있는 상태
4. remaining gap: 아직 guard/flow가 없는 항목

`workflow_guard(action="audit")`는 이 과정을 돕기 위해 최근 `docs/pilee-history.md` 후보를 보여줍니다. 후보는 판정이 아니라 evidence seed입니다.

다만 사용자가 “사례를 뒤져보고”, “로그를 확인해서”, “추상화해서” 같은 조사 동사 뒤에 “개선해”, “반영해”, “작업해봐”, “고쳐” 같은 실행 동사를 붙이면 read-only audit가 아닙니다. 이 경우 evidence collection은 구현 전 단계일 뿐이며 guard는 `implement`로 승격해야 합니다. `audit=required` 신호는 유지해도 되지만, `HARD AUDIT PATH`나 mutation block이 명시 구현 지시를 다시 확인 질문으로 돌리면 안 됩니다.

반대로 `커밋 diff`, `어제 커밋`, `반영 여부`, `반영 상태`처럼 `커밋`/`반영`이 분석 대상이나 상태 명사로 쓰이면 ship/implement 신호가 아닙니다. Guard classifier는 bare keyword 포함이 아니라 실행형 동사 맥락(`커밋해`, `푸시해`, `반영해`, `개선해`)을 mutation으로 보고, 명사+확인/분석/비교/여부 맥락은 read-only investigation으로 유지해야 합니다.

진행 중 구현 결과에 대한 QA 피드백은 별도 correction axis로 봅니다. 사용자가 `와이어프레임에는 여기인데`, `니가 구현한 건 위에 있잖아`, `아래쪽에 있게는 못해?`처럼 방금 구현한 결과와 요구사항의 불일치를 지적하면, 표면 동사가 `확인해봐`/`못해?`여도 read-only investigation이 아니라 follow-up fix입니다. Guard가 이미 read-only로 시작된 뒤 agent가 근거 있게 오분류를 확인한 경우에는 `workflow_guard(action="adopt")`로 새 분류를 현재 세션 state에 반영해 같은 edit/write 차단을 반복하지 않습니다. 분류만 고칠 때는 기존 adopt를 쓰고, 고위험 동작의 명시 승인을 놓쳤을 때는 위 semantic assessment 계약으로 필요한 호출만 보정합니다.

## Lightweight Rule

작은 hotfix나 문구 수정은 안전을 버리지 않고 절차를 줄입니다. 기본 경로는 다음 네 단계입니다.

1. scope lock
2. focused change
3. nearest validation
4. atomic commit/push

문구·라벨 같은 micro-hotfix에서 commit plan 파일을 만드는 절차가 작업보다 커지면, `auto_commit action=quick`으로 message와 paths를 명시해 commit+safe upstream push를 한 번에 닫는다. 이때 결과가 `committed_not_pushed`이면 guard는 완료 보고 전에 push 해결을 요구한다.

문제의 핵심은 사용자가 폭발한 뒤 말하는 “걍 커밋푸시해”가 아니라, 그 전에 light 작업이 이미 커밋/푸시로 닫혔는데도 agent가 추가 확인을 이어가는 지점이다. 따라서 PR/status 작업을 명시하지 않은 light turn에서는 `git push` 또는 pushed `auto_commit` 성공을 terminal condition으로 본다. 이후 추가 `git status`, `git log`, `gh pr view`, `work_context`, PR/branch 확인을 도구 수준에서 막지는 않되 `postPushNote`로 `완료: <sha> <message>` 같은 짧은 최종 보고를 유도한다. 분류가 light로 틀렸을 때 후속 작업 전체가 멈추는 비용이 더 컸기 때문이다. `push 상태 확인해줘`처럼 읽기 의도가 명시된 요청은 이 종료 규칙이 아니라 investigate path로 남긴다.

검증 축이 새로 늘어나면 standard/full로 승격할 수 있지만, 그 이유가 관찰된 risk여야 합니다. “늘 하던 full report”는 이유가 아닙니다.

Light PR/ship에서는 현재 diff, 최근 커밋, 사용자가 방금 확인한 intent를 우선합니다. PR 템플릿을 채우기 위해 `.context/work/**`, raw session jsonl, Frame Studio transcript를 깊게 훑는 것은 새 risk가 있거나 사용자가 맥락 감사를 명시한 경우에만 허용합니다.

## Validation Fan-out Rule

검증은 필요하지만, 검증 명령 자체가 작업 범위를 과하게 넓히면 workflow 실패가 됩니다. pilee는 validation을 “실행해야 할 의무”와 “실제 fan-out을 예측해야 할 의무”로 나눕니다.

1. lint/test/type-check/build/bootstrap을 실행하기 전에는 해당 명령이 실제로 몇 개 파일·패키지·앱을 건드리는지 한 문장으로 예측합니다.
2. `pnpm <script> -- <path>`는 자동으로 targeted validation으로 믿지 않습니다. wrapper script가 고정 glob을 갖거나 인자를 무시할 수 있으므로, package.json을 확인했거나 직접 실행 파일을 호출할 때만 확실한 targeted evidence로 봅니다.
3. 파일 단위가 필요하면 wrapper보다 `pnpm exec eslint <file>`, `pnpm vitest run <file>`, 앱 cwd의 direct executable처럼 fan-out이 명시적인 명령을 우선합니다.
4. Wrapper 불확실성은 처음에는 soft nudge였지만, 실제 실패가 확인된 known-risk pattern은 hard guard 대상입니다.
   - package validation script 뒤 `-- <path>`를 붙인 명령은 차단합니다. 예: `pnpm test -- src/foo.test.ts`, `pnpm -F app test -- src/foo.test.ts`.
   - path/filter 없는 `test`/`lint`/`type-check`/`build` script는 broad validation으로 간주하고 기본 차단합니다.
   - filter 없는 `turbo run <validation>` 또는 wildcard filter는 workspace fan-out 가능성이 크므로 차단합니다.
5. 파일 단위 검증은 package cwd에서 direct executable로 실행합니다. 예: `pnpm exec vitest run src/foo.test.ts`, `pnpm exec jest src/foo.test.ts`, `pnpm exec eslint src/foo.ts`.
6. package/module resolve 실패는 dependency readiness 문제일 수 있지만, 곧바로 wildcard workspace build로 승격하지 않습니다. 첫 실패 후에는 해당 package 수준의 좁은 recovery만 허용하고, 두 번째 package/module resolve 실패부터는 broad bootstrap/build 전에 BLOCKED 보고 또는 사용자 확인이 필요합니다.
7. `turbo build --filter='@scope*'` 같은 wildcard workspace build는 dependency recovery 목적이면 broad action입니다. 명시적으로 필요한 경우에는 이유를 밝히고 `ALLOW_BROAD_VALIDATION=1` 같은 guard bypass marker를 남겨야 합니다.

이 규칙은 validation을 덜 하라는 뜻이 아닙니다. 현재 diff를 닫는 가장 가까운 증거를 먼저 만들고, 더 넓은 검증은 실제 risk가 관찰되거나 사용자가 요청할 때 승격합니다.

## Search / History Fan-out Rule

질질 끌리는 조사는 보통 “도구가 느림”보다 “첫 탐색 범위를 너무 크게 잡음”에서 시작합니다. 그래서 workflow guard는 validation뿐 아니라 검색·히스토리 조회에도 fan-out 예산을 적용합니다.

1. 첫 `git log -S`, `git grep`, `rg`, `find`, `gh search`, `vcc_recall` 전에 ref/path/history/output 범위를 가볍게 추정합니다.
2. 사용자가 symbol, file, URL, PR, commit, branch 같은 anchor를 준 경우에는 해당 anchor로 좁은 lookup을 먼저 실행합니다.
3. repo 전체, 모든 branch, 넓은 directory, raw transcript 전체 검색은 첫 수가 아니라 fallback입니다.
4. broad search가 필요하면 hard block하지 않고, “무엇을 못 찾았고 어디까지 넓히는지”를 한 줄로 드러낸 뒤 실행합니다.
5. 명령이 abort/timeout/no-result이면 같은 broad path를 반복하지 않고 strategy reset을 알립니다. 예: `범위가 넓어 끊겼습니다. 먼저 symbol 위치를 target branch에서 좁혀 다시 찾겠습니다.`

이 규칙은 질문을 늘리라는 뜻이 아닙니다. 사용자가 이미 anchor를 줬다면 되묻기보다 narrow lookup으로 바로 답을 찾아야 합니다. anchor가 없고 다음 search가 범위를 크게 넓힐 때만 scope-gate 질문을 사용합니다.

## Judgment Drift Rules

반복 지연 사례에서 확인된 실패는 다음 runtime discipline으로 고정합니다.

- **조사 범위 잠금**: 조사/원인 확인 요청에서는 먼저 사용자가 발화에 직접 포함한 범위만 봅니다. crash/log 확인을 작업물 상태, diff, commit, worktree 진행률, 복구/구현 상태 추적으로 바꾸지 않습니다.
- **범위 확장 확인**: 다음 확인이 crash/log → worktree 진행률, 증상 확인 → 수정, dev/preview → production, 직접 증거 → unrelated session history처럼 많이 넓어지는 순간에는 멈추고 사용자에게 먼저 묻습니다.
- **못 찾음 handoff**: 현재 범위에서 답을 못 찾으면 어디까지 봤고 무엇을 못 찾았는지 먼저 보고한 뒤, 다음으로 더 찾아볼 수 있는 방향 1–3개를 제시하고 어느 쪽을 볼지 묻습니다.
- **중간 진행 공유**: 빠른 lookup/triage에서 첫 경로가 30초 이상 막히거나 abort/timeout/no-result가 나오면 즉시 무엇을 확인했고 어떤 전략으로 좁히거나 넓히는지 짧게 공유합니다. 장시간 조사는 최소 3분마다 진행 상태와 지연 이유를 공유합니다.
- **tool result 판단 예산**: 운영 triage·light investigation·answer/audit처럼 빠른 판별이 중요한 none/light 경로는 tool result 이후 30초 안에 다음 좁은 tool call, 중간 결론, scope-gate 질문, 최종 보고 중 하나를 선택합니다. standard는 60초, full은 120초를 기본 예산으로 둡니다. 이 예산은 “정확도 포기”가 아니라 조용히 몇 분씩 내부 판단에 머무르지 않기 위한 실행 리듬입니다. 다음 step이 broad/long이거나 직전 명령이 결과 없이 끝났다면 다음 tool call 전에 strategy reset을 사용자에게 보입니다.
- **tool 탐색 절제**: 스킬이나 프롬프트가 사용할 도구를 이미 가리키면 `mcp list`, broad `describe`, digest 원문 전체 조회, raw transcript/context mining을 먼저 열지 않습니다. 직접 호출이 schema 불확실성으로 실패했거나 사용자가 도구/스키마 자체를 묻거나 현재 evidence로 필요한 도구를 식별하지 못할 때만 tool 탐색으로 승격합니다.
- **환경 범위 고정**: 사용자가 dev/preview/특정 증상 확인을 요청했으면 그 범위를 넘지 않습니다. production, 외부 서비스, 실제 write 경로로 확장하려면 먼저 묻습니다.
- **제품 판단 분리**: “코드상 계산 가능”과 “제품 요구를 충족”은 다릅니다. 실제 소비 경로(UI, 알림, 지급, 운영자 확인)가 값을 쓰는지 확인하기 전에는 완료 판단을 하지 않습니다.
- **사용자 제안 절차 존중**: 사용자가 dev down/up, 임시 백업 후 복구처럼 구체적 검증 절차를 제안하면 먼저 그 목적을 수행 가능한 dev 검증으로 해석합니다. prod 배포 정석으로 일반화하려면 확인 질문을 둡니다.
- **SQL ceremony 비례**: DB write/runbook에서 backup, rollback, DELETE SQL은 row 수·가역성·side effect에 비례해야 합니다. 작은 reversible 변경에 큰 안전장치를 자동으로 붙이지 않습니다.
- **worker 절제**: standard 작업에서도 worker/subagent는 기본값이 아닙니다. 병렬 소유권, readiness 진단, explicit user request가 있을 때만 사용하고 이유를 남깁니다. 단, reasoning selector에서 Ultra를 선택한 turn은 [Ultra proactive delegation mode](./ultra-proactive-delegation-mode.md)에 따라 explicit-request 조건을 해제하되 trivial task와 기존 safety gate는 그대로 유지합니다.
- **혼합 요청 병렬화**: `width 100으로 줄이자. 상태 칸 뱃지는 뭐가 있어?`처럼 작은 구현 지시와 독립 질문이 한 턴에 섞이면 answer/read-only로 낮추지 않습니다. Guard는 `intent=implement · mixed=implement+investigate · parallel=investigation-subagent`를 주입하고, main agent는 구현을 먼저 진행합니다. 독립 조사 질문은 subagent에 위임하되, 조사 답이 구현 방향을 결정하는 blocker이면 한 문장 scope-gate 질문으로 좁힙니다.

## Status Note Rule

`[dependency-bootstrap] READY`, `## Worktree cwd binding`, `Workflow guard for this turn`, `WORKTREE DEPENDENCY BOOTSTRAP` 같은 메시지는 실행 상태 또는 context binding을 설명하는 노트입니다. 이 노트는 최신 사용자 의도를 대체하지 않습니다.

압축 직후나 follow-up 메시지 이후에도 agent는 상태 노트만 보고 이전 구현·검증·PR 작업을 재개하면 안 됩니다. 최신 prompt가 status note로 분류되면 guard는 tool call을 차단하고, 필요하면 짧게 상태만 확인합니다. 실제 작업 재개는 사용자가 새 요청을 명시했을 때만 합니다.

## Continuation Rule

사용자가 TUI/TFT Studio에서 옵션을 선택한 뒤에는 선택 결과 자체가 다음 행동을 요구합니다. agent는 “선택 완료”만 보고 멈추지 않고 선택된 branch를 실행하거나, 실행이 위험하면 바로 짧은 확인 질문으로 전환해야 합니다.

## Boundary

- Guard는 사용자 의도를 대체하지 않습니다. 분류 오류는 의미 보정으로 회복하고, 원 사용자 의도가 실제로 모호한 경우에만 확인합니다.
- Baseline cache는 validation noise를 분리할 뿐 required check를 pass로 만들지 않습니다.
- Full workflow는 금지된 것이 아니라 opt-in/승격 대상입니다.
- Audit snapshot은 private/local history를 현재 세션에서만 참고하는 실행 맥락입니다. public knowledge에는 raw session text를 복사하지 않습니다.
