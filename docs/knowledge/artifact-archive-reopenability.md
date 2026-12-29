---
title: 검토 산출물은 다시 열 수 있어야 한다
tags:
  - artifact
  - archive
  - show-report
  - archive-command
  - history
  - html
  - reopen
  - captures
  - frame-studio
  - conductor
category: workflow
status: active
confidence: high
applies_to:
  - extensions/archive-to-html
  - extensions/artifact-archive
  - extensions/file-preview
  - archive
  - show-report
  - extensions/backlog
  - extensions/web-access
  - extensions/mcp-bridge
source:
  - pilee-history:2026-05-01#17
  - pilee-history:2026-05-05#47
  - pilee-history:2026-05-05#48
  - pilee-history:2026-05-05#51
  - pilee-history:2026-05-07#74
  - user-direction:2026-05-07-local-resolver
  - user-direction:2026-05-07-conductor-history-artifact-browser
  - user-direction:2026-05-09-archive-command-name
  - user-direction:2026-05-11-mcp-digest-first-artifacts
  - user-direction:2026-06-02-mcp-scroll-only-no-artifact
  - user-direction:2026-05-25-session-body-search
  - user-direction:2026-05-26-session-search-revive-actions
  - user-direction:2026-10-18-local-file-tui-preview
  - user-direction:2026-12-29-keep-work-artifacts
reviewed_at: 2026-11-30
reviewed_commit: cbb24ed03cabd5ef758c66e84251ac038ba734b4
related:
  - live-artifact-preview-pattern
  - backlog-source-session-provenance
  - frame-studio-interactive-decision-ui
  - tool-output-noise-management
---

## Judgment

검토 산출물은 세션이 끝난 뒤에도 다시 열 수 있어야 합니다. 스크린샷 리포트, 웹 검색 승인 결과, backlog 원 세션 전문은 “그 순간 봤다”로 끝나지 않고 나중에 재검토 가능한 artifact로 남아야 합니다.

## Archive Rule

완료된 HTML report와 web search review는 workspace capture와 사용자 history archive에 저장합니다. `/archive`는 최근 workspace 산출물, archive, TFT Studio transcript, planning markdown, Pi/Conductor session provenance를 함께 탐색하는 primary command입니다. 기존 `/show-report`는 compatibility alias로 남기며, native viewer가 안 되면 browser fallback을 제공합니다. TFT Studio tool result가 `transcriptRef.openCommand`를 반환할 때도 `/archive <transcriptPath>`를 사용해 전문을 context에 붙이지 않고 재개 가능한 artifact로 연결합니다.

화면 캡처 비교 보고서는 작업 공간 안에만 두지 않습니다. 머지 뒤 작업 공간을 지우면 같이 사라지기 때문입니다. 보고서마다 `~/Documents/agent-history/capture-reports/<날짜>_<작업공간>[_<티켓>]_<제목>/` 폴더에 `index.html`, 원본 화질 `assets/`, 다시 만들 수 있는 `manifest.json`, 목록용 `report.json`을 둡니다. 사진을 base64로 HTML에 넣지 않고 파일로 남겨 용량이 늘지 않고 PR 첨부에도 그대로 씁니다. `/show-report`는 이 폴더를 `비교 보고서`로 목록에 보여줍니다. 예전 verify-report HTML(`agent-history/reports/`)도 계속 목록에 남습니다.

사용자에게 보여 준 파일의 보관은 보고서 명령이나 에이전트의 기억에 맡기지 않습니다. 보고서를 만들지 않고 임시 폴더에서 바로 찍어 올린 캡처와 영상은 재부팅하면 원본이 사라지기 때문입니다. `artifact-archive`가 `gh pr`·`gh issue`의 `--attach` 파일과 답변에 경로를 적은 임시 파일을 그 시점에 `capture-reports/<날짜>_<작업공간>[_<티켓>]_자동-보관/`으로 복사하고, 원래 위치와 계기를 `sources.json`에 남깁니다. 작업은 막지 않으며, 경로를 알 수 없는 첨부는 도구 결과에 적어 직접 옮기게 합니다. 스크립트 안에서 올린 파일과 어디에도 적지 않은 파일은 알 수 없으므로, 처음부터 보관 폴더에 만드는 것이 기본입니다.

Archive의 `기획 / Frame`은 재진입 가능한 기획 artifact만 보여줍니다. `.context/work/**/Session <id>.md`처럼 fork-panel/Pi 대화 전문을 markdown으로 내보낸 파일은 session provenance이며, 기획 문서가 아니므로 `Pi 이력` 쪽에 남기고 planning tab에서는 제외합니다. TFT Studio transcript 카드에는 `이어하기` 버튼을 노출해, 사용자가 JSON path나 `/tft open ...` 명령을 직접 입력하지 않아도 archive를 실행한 현재 Pi session에서 같은 identity/timeline으로 이어갈 수 있게 합니다.

TFT Studio transcript preview도 live Studio와 같은 stage run grouping과 markdown/visual renderer를 사용합니다. 같은 work unit에서 Frame/Decide/Verify를 여러 번 수행한 경우 `Frame Run #1`, `Frame Run #2`, `Verify Run #1`처럼 run 카드로 묶어 보여줘야, reopen 시 “같은 tab의 어느 반복 검증/결정인가”를 잃지 않습니다. `tft-visual` fenced block은 archive 전용 markdown preview로 다시 해석하지 않고 live TFT Studio renderer bundle을 재사용해야 합니다. 그렇지 않으면 `architecture-flow`나 `backend-layer-map` 같은 최신 visual payload가 예전 `tables` fallback으로 떨어져 transcript가 보이지 않는 artifact가 됩니다.

## 대화 속 로컬 파일 열람

로컬 Markdown·SQL 경로를 답변에 남기는 것만으로 전달이 완료되지는 않습니다. 사용자가 실제로 읽을 수 있도록 `/preview <경로>`는 읽기 전용 TUI를 제공하고, `/preview`는 현재 대화의 로컬 파일 링크를 다시 찾습니다. Markdown은 문서로 렌더하고 코드는 구문 강조하되, 미리보기에서 파일을 실행하거나 편집하지 않습니다.

클릭 연결은 대화 원문이 아니라 공식 Markdown 렌더 변환 계층에서만 적용합니다. macOS 전용 URL handler와 OSC8 터미널 지원이 확인된 경우 불투명 capability를 원래 Pi 세션으로 전달합니다. 클릭을 지원하지 않으면 원래 경로를 보존하고 키보드 진입을 유지합니다. 임시 세션 URL을 모델 문맥이나 저장된 대화에 남기지 않습니다.

파일 내용은 로컬 뷰어에서만 읽습니다. OS dispatcher는 경로나 명령이 아닌 capability만 전달하고, 같은 세션의 인증된 loopback 연결이 이를 검증합니다. 외부 웹 링크를 가로채거나 SQL을 실행하는 범용 URL handler로 확장하지 않습니다. 자세한 사용법과 설치·제거 경계는 [파일 미리보기](../../extensions/file-preview/README.md)에 둡니다.

## Open Original Rule

artifact browser에서 “원본 열기”는 static `file://` 링크에 기대지 않고 extension host가 허용한 realpath를 system opener로 여는 방식이 안전합니다. Glimpse/WebView가 외부 링크를 삼킬 수 있으므로, 열기 요청은 allowlisted local path와 host-side open 동작으로 처리합니다.

## Preview Navigation Rule

Artifact Browser 안의 `열기`는 새 static wrapper를 또 띄우기보다 현재 local server의 `/preview` route로 이동해 같은 창에서 preview를 보여줍니다. preview top bar에는 artifact browser로 돌아가는 `이전`, host-side browser open, `닫기`가 있어야 합니다. 다시 열 수 있음은 파일이 있다는 뜻을 넘어, 사용자가 preview와 원본 확인 사이를 안전하게 왕복할 수 있음을 뜻합니다.

`이전`은 항상 Artifact Browser 홈으로 보내는 버튼이 아닙니다. work-unit detail, Conductor detail, capture group drill-down 같은 하위 맥락에서 artifact를 열었다면 preview URL에 현재 hash state를 `return`으로 넘기고, `이전`은 그 상태로 복원해야 합니다. 예를 들어 `Pi 이력 목록 → 특정 worktree 상세 → Frame transcript preview` 흐름에서 `이전`은 특정 worktree 상세로 돌아가야 정보 scent가 끊기지 않습니다.

## Artifact Browser Rule

artifact 종류가 늘어나면 한 목록에 섞지 않습니다. `/archive`는 work-unit 축과 artifact-class 축을 동시에 지켜야 합니다. `/show-report` alias도 같은 Artifact Browser를 열어야 하며, 별도 동작으로 갈라지면 안 됩니다.

1. Pi 이력 — `/wt resume`으로 복구한 worktree와 일반 Pi worktree/session을 작업 단위로 묶습니다. 원본 Conductor 세션, Pi 복구 세션, Pi 대화 세션, 복구 컨텍스트, 관련 검증 리포트/Frame/기획 markdown/캡처/웹 검색을 하위 섹션으로 보여줍니다.
2. 컨덕터 이력 — runtime profile이 지정한 Conductor master DB와 project JSONL roots에 남은 원본 이력을 보여줍니다. `/wt resume` 산출물이 아니라 원본 보존 이력이라는 의미가 중심입니다.
3. 웹 검색 — web-search review HTML은 verify report와 섞지 않고 별도 artifact class로 둡니다. worktree/session과 연결되는 검색은 해당 Pi 이력 아래에도 노출하고, 연결되지 않는 검색은 웹 검색 기본 그룹에 남깁니다.
4. MCP — 기본 흐름은 archive artifact가 아니라 한 줄 카드 + 접힘 digest + 세션 내 lazy retrieval입니다. 별도로 저장된 MCP snapshot이 생긴 경우에만 웹 검색처럼 원문 재확인용 artifact class로 분리합니다. 후속 action identifier를 포함할 수 있으므로, 저장된 snapshot을 다른 검증/검색 산출물과 섞지 않습니다.
5. 검증 리포트 — verify report HTML처럼 판정이 있는 검증 산출물입니다.
6. 기획 / Frame — TFT Studio transcript와 `.context/plans`, `.context/work/**/context.md`, `todo.md` 등 planning markdown처럼 생각 과정이나 작업 계획을 남기는 문서입니다.
7. 캡처 / 미디어 — 아직 리포트로 묶이지 않았거나 원본 확인이 필요한 PNG/JPEG/GIF/WebP/SVG evidence입니다.

이 구분은 “작업 단위 이력”, “판정이 있는 리포트”, “생각 과정 전문”, “해석 전 원자료”, “외부 tool 원문 snapshot”을 섞지 않기 위한 정보 구조입니다.

worktree를 정리해도 그 안의 산출물은 계속 열려야 합니다. `/wt prune`이 `~/.pi/agent/worktree-archive/<repo>/<name>/`로 옮긴 `.pi`·`.context`는 profile의 worktree 경로와 같은 방식으로 읽어, 정리 전과 같은 작업 단위로 보여 줍니다.

## Session Body Search Rule

세션을 다시 찾는 1차 경로는 수동 분류가 아니라 대화 본문 검색입니다. 사용자는 “부트스트랩”, “verify-report”, “worktree fork”처럼 기억나는 표현으로 이전 대화를 찾고 싶어 하므로, `/archive`는 카드 metadata 검색과 별도로 Pi/Conductor session JSONL의 user/assistant text를 검색해야 합니다.

본문 검색 결과는 전체 raw JSONL을 펼치는 대신 matching snippet, session title, cwd/workspace, P0/P1/Conductor source를 함께 보여줍니다. system/model/tool/thinking payload는 검색·표시 기본 대상에서 제외해 대화 기억을 복구하는 데 집중합니다.

Pi session 검색 결과는 읽기 전용 preview에서 끝나지 않아야 합니다. 기본 CTA는 검색 화면을 유지하는 `새 탭에서 열기`이고, 보조 CTA로 `현재 패널에서 열기`를 제공합니다. 새 탭은 session cwd에서 `pi --session <sessionFile>`을 실행해 `/revive tab`에 가까운 사용감을 제공하고, 현재 패널은 command context의 `switchSession`으로 전환합니다. 원본 Conductor JSONL은 Pi session header/env 계약이 없으므로 직접 reopen action을 노출하지 않고, 세션 전문 보기나 Pi 복구 세션 매칭/clean continuation으로 연결합니다.

수동 classification sidecar는 보조 색인입니다. 분류를 해두지 않았다는 이유로 세션 회수가 실패하면 안 되며, card 검색 placeholder는 metadata 필터임을 명확히 밝혀 대화 본문 검색과 혼동하지 않게 합니다.

## Capture Group Rule

캡처 / 미디어 축은 raw file을 평면 목록으로만 보여주지 않습니다. workspace 단위로 먼저 묶고, 가능하면 Jira ticket/title, session title, Frame identity를 label로 사용해 “어떤 작업의 원자료인가”를 보여줍니다. 사용자는 group card에서 폴더를 열듯 drill-down한 뒤 개별 이미지/GIF/WebP/SVG를 확인합니다.

metadata가 없으면 workspace fallback이나 미분류 group으로 남깁니다. 그룹화는 raw evidence를 판정 리포트로 승격하는 것이 아니라, 많은 캡처가 쌓였을 때 재탐색 가능한 구조를 제공하는 것입니다.

Raw capture가 verify-report sidecar(`captures/evidence-intent.json`)나 case worker 결과(`verify-workers/results/*.json`)에서 온 경우에는 `purpose`, `inspectFor`, `expected`, `observed`, `role`, `relatedItem` 같은 evidence intent를 card와 preview top guide에 함께 보여줍니다. 원자료 탭은 PASS 판정을 대신하지 않지만, 파일만 보고도 “왜 남긴 캡처인지 / 어디를 봐야 하는지”를 알 수 있어야 reopenability가 실제 검토 가능성으로 이어집니다. Verify Report HTML 안에서는 raw JSON/TXT/network/console/diff의 intent를 별도 섹션으로 떼지 않고 해당 raw 토글 내부에 co-locate해, 원문을 펼친 시점의 시선 흐름 안에서 관찰 가이드를 읽게 합니다.

## Pi / Conductor Provenance Rule

`/wt resume`으로 복구되어 `.pi/conductor-context.loaded.md`가 남아 있는 worktree는 `Pi 이력`의 복구 단위입니다. 이 카드에는 원본 Conductor 세션 링크, Pi 복구 세션, 이후 Pi 대화 세션을 분리해서 보여주고, 관련 검증/기획/캡처/웹 검색 artifact를 하위 섹션으로 묶습니다.

일반 Pi 세션은 fork-panel 세션만의 보조 자료가 아닙니다. Artifact Browser의 `Pi 이력`은 home/pilee/worktree/session directory에 남은 일반 P0 session JSONL까지 모두 보여줘야 하며, 임의의 “최근 12개” 같은 hidden cap으로 과거 세션을 누락시키면 안 됩니다. 각 세션 카드에는 `P0` 또는 fork-panel label(`P1`, `P2`…)과 `부모/P0`/`fork-panel` source badge를 표시해 사용자가 부모 대화와 자식 패널을 구분할 수 있게 합니다.

`컨덕터 이력`은 runtime profile이 제공하는 Conductor master DB와 원본 JSONL root를 기준으로 한 보존 이력입니다. Public Artifact Browser는 특정 로컬 DB 경로나 project directory를 내장하지 않고, profile이 없으면 해당 축을 생략하거나 generic session/archive만 보여줍니다. Conductor 이력 카드에는 ticket/title/branch/status/session id 같은 요약 metadata와 이전 사용자 요청 목록을 보여주되, 원본 Conductor JSONL은 전체 내용을 inline으로 펼치지 않고 allowlisted host-side open/preview로 연결합니다. 큰 원본 세션은 truncate preview와 browser open을 분리해 WebView가 과도한 raw transcript를 직접 삼키지 않게 합니다.

원본 Conductor session이 Pi worktree로 복구된 흔적과 매칭되면 `Pi로 복구됨` badge를 표시합니다. 이 badge는 원본을 대체했다는 뜻이 아니라, 같은 작업 단위가 Pi 세계에도 연결되어 있음을 알려주는 provenance bridge입니다.

## Session Preview Encoding Rule

Pi/Conductor session JSONL은 raw UTF-8 원본입니다. Artifact Browser preview가 이를 iframe/data URI로 감싸면 data URI에도 `charset=utf-8`을 명시해야 합니다. outer HTML에만 `<meta charset>`이 있으면 iframe 내부 data document가 별도 문서로 해석되어 한국어가 mojibake처럼 보일 수 있습니다.

세션 JSONL은 raw line을 그대로 펼치기보다 실제 대화만 추려 보여줍니다. system/model/session/tool/thinking/encrypted payload와 tool result 같은 실행 노이즈는 숨기고, 사용자 메시지와 assistant의 실제 답변 text만 대화 버블로 표시합니다. Pi v3 JSONL의 `type: "message"`와 Conductor/Claude JSONL의 top-level `type: "user" | "assistant"`, `last-prompt` shape를 모두 지원해야 합니다. 한쪽 schema만 파싱하면 다른 쪽 이력이 “비어 있음”으로 보입니다.

Conductor master 탭은 profile이 지정한 원본 project JSONL만 믿지 않습니다. Conductor DB `session_messages`의 user 요청을 함께 preview로 보여줘야 원본 JSONL 파일이 없거나 일부 workspace source lookup이 실패해도 작업 의도를 잃지 않습니다. DB preview는 요청 요약/탐색 보조이고, 전체 대화 근거는 원본 Conductor 세션 전문 export/open으로 분리합니다.

세션 전문 보기는 `/backlog`의 source-session export 방식과 같은 `pi --export <sessionFile> <outputPath>` 렌더러를 재사용합니다. Pi session JSONL은 그대로 export하고, Conductor/Claude JSONL은 원본 파일을 직접 export하지 않습니다. 먼저 로컬 session-export normalized cache 아래에 Pi-compatible session JSONL로 변환한 뒤 exporter에 넘깁니다. 이 guard가 없으면 Pi exporter가 session header 없는 raw JSONL을 열면서 원본을 새 Pi session header로 덮어쓸 수 있습니다.

세션 export HTML은 사람이 읽는 기본값이 되어야 합니다. `Default`가 tool result를 거의 모두 포함해 `All`과 비슷해지는 세션에서는 `No-tools`를 기본 filter로 열고, sidebar/tree filter와 본문 path 렌더링도 같은 filter를 따라야 합니다. 사용자가 tool 결과가 필요한 순간에만 `Default`/`All`로 확장하는 것이 session 전문의 정보 위계를 지킵니다.

세션 export는 source session의 realpath, size, mtime, cache version으로 캐시합니다. 원본이 바뀌지 않았고 cache version이 같으면 기존 HTML을 재사용해 반복 열기를 빠르게 합니다. exporter UI나 post-process 규칙이 바뀌면 cache version을 올려 stale HTML을 자동 무효화합니다.

`브라우저에서 열기`는 macOS file association에 맡기지 않습니다. `.jsonl`처럼 기본 앱이 없어 `open <file>`이 실패할 수 있으므로, session JSONL은 export된 HTML 전문 파일을 열고, 일반 artifact는 Artifact Browser의 allowlisted localhost `/preview?path=...&full=1` URL을 외부 브라우저로 엽니다. 직접 `/archive --browser <session.jsonl>` 또는 alias `/show-report --browser <session.jsonl>`로 연 경우에도 원본 파일을 바로 `open`하지 않고 export된 HTML을 열어야 합니다. 이렇게 하면 원본 경계는 유지하면서도 브라우저 버튼이 파일 확장자에 의존하지 않습니다.

## Failure Mode

artifact가 임시 파일에만 남으면 검증과 의사결정의 근거가 사라집니다. reopenability는 보고서 기능이 아니라 accountability 기능입니다.
