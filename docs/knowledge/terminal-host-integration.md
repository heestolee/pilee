---
title: 터미널 연동은 host adapter로 다룬다
tags:
  - terminal
  - ghostty
  - applescript
  - notify
  - host
  - integration
category: runtime
status: active
confidence: high
applies_to:
  - extensions/fork-panel
  - extensions/notify
  - extensions/custom-style
  - extensions/copy-blocks
  - extensions/mcp-bridge
  - extensions/archive-to-html
  - extensions/utils/glimpse
  - extensions/workspace
source:
  - pilee-history:2026-05-01#15
  - pilee-history:2026-05-03#26
  - pilee-history:2026-05-04#35
  - user-direction:2026-05-09-glimpse-stderr-noise
  - user-direction:2026-05-11-glimpse-cmd-v-paste
  - user-direction:2026-05-12-workspace-save-restore
  - user-direction:2026-05-11-glimpse-zoom-shortcuts
  - user-direction:2026-07-17-tft-visual-native-snapshot
reviewed_at: 2026-12-02
reviewed_commit: 016d23b4b903a4552ab81733b27e738ed3098666
related:
  - fork-panel-spatial-continuity
  - mcp-stderr-isolation
  - theme-information-hierarchy
  - terminal-workspace-restore
---

## Judgment

터미널 기능은 표준이라고 가정하지 말고 host별 adapter로 다룹니다. Ghostty는 어떤 AppleScript 동작은 지원하지 않고, 어떤 설정은 기본 상속 옵션이 우선하며, notification escape sequence도 기대와 다를 수 있습니다.

## Adapter Rule

새 탭, split, focus, notification, config reload, workspace restore는 host capability를 확인하고 fallback을 둡니다. 예를 들어 Cmd+T 동작은 working directory 설정만으로 충분하지 않고 tab inheritance 옵션도 같이 봐야 합니다. 알림은 OSC sequence보다 host에서 실제 동작하는 notifier를 우선합니다. 새 terminal에 Pi를 다시 띄우는 명령은 bare `pi`나 자동 `pi update`에 의존하지 않습니다. Ghostty가 띄운 새 화면은 PATH가 최소라서, 실행 명령은 명시 지정(`PILEE_PI_BIN`/`PI_BIN`) → PATH를 보정하는 사용자 wrapper → 현재 프로세스의 `process.execPath` + `process.argv[1]` 순으로 고른 뒤 `--session`을 실행합니다. 세션을 새 화면에 여는 모든 경로(fork panel, workspace 복원, `/show-report`의 새 탭 열기)는 같은 실행 명령·launch script 생성기를 쓰고, System Events keystroke처럼 포커스된 화면에 명령을 타이핑하는 방식은 쓰지 않습니다. Ghostty `initial input`에는 한글 cwd/session/env가 포함된 raw command나 긴 inline base64 payload를 전달하지 않습니다. UTF-8 launch data는 mode `0700`의 self-deleting 임시 script 안에 두고 `surface configuration.command`에는 256자 미만의 ASCII script path만 전달합니다. Generated script test는 command 길이/ASCII, script 내부 exact Unicode, self-delete 순서를 확인하고, background PTY와 `macos-hidden=always` 별도 Ghostty process E2E로 실제 TTY·cwd·env·session 및 frontmost 불변을 검증합니다. Ghostty workspace 복원처럼 host geometry가 제한적으로만 노출되는 기능은 session continuity와 layout fidelity를 분리해 표시해야 합니다.

## WebView/Open Rule

Glimpse/WebView와 OS browser도 host입니다. static `file://` anchor가 브라우저에서는 동작해도 WebView에서는 기대대로 외부 open을 넘기지 않을 수 있습니다. preview/open 기능은 local server route, allowlisted realpath, host-side opener처럼 host adapter 경계를 명시해 구현합니다.

WebView의 native edit menu가 `Cmd+C`를 항상 페이지 selection에 전달한다고 가정하지 않습니다. 사용자가 검토/계획/리포트 텍스트를 복사해야 하는 Glimpse artifact는 `user-select:text`와 selection 기반 copy shim(`copy` event + `Cmd/Ctrl+C` keydown + clipboard/execCommand fallback)을 함께 넣습니다. 복사는 artifact 검토의 기본 affordance이지 브라우저 전용 편의 기능이 아닙니다.

붙여넣기는 반대로 OS pasteboard를 읽어 현재 focus된 WebView 입력 영역에 전달하는 동작입니다. JS clipboard read workaround에 의존하면 secure context/permission/WKWebView 정책에 막힐 수 있으므로, macOS Glimpse adapter는 native host에서 `Cmd+V`를 key equivalent/local key monitor로 받아 `NSPasteboard`의 plain text를 focused `input`/`textarea`/`contenteditable`에 삽입합니다. 즉 copy는 페이지 selection 보강이고, paste는 host edit shortcut 보강입니다.

확대/축소도 browser 기본값으로 기대하지 않습니다. Chrome의 `Cmd++`, `Cmd+-`, `Cmd+0`은 Chrome app이 처리하는 shortcut이므로, Glimpse에서는 macOS host adapter가 View menu/key equivalent/local key monitor 경로로 받아 `WKWebView.pageZoom`을 조정해야 합니다. `Cmd++`는 keyboard layout에 따라 `Cmd+=` 또는 keyCode 24로 들어올 수 있으므로 문자와 keyCode fallback을 함께 둡니다.

macOS WebView는 기능 실패가 아닌 Text Services/InputMethodKit stderr noise를 터미널에 흘릴 수 있습니다. 예를 들어 Caps Lock LED/IMK runloop wakeup 계열 로그는 사용자가 검토할 report/error가 아니므로 Glimpse host adapter에서 allowlisted noise만 필터링합니다. 단, actionable native host stderr는 계속 stderr로 전달해야 합니다.

WebView에 렌더된 HTML+SVG 혼합 visual을 PNG로 저장할 때 `foreignObject → canvas.toDataURL()`이 모든 host에서 동작한다고 가정하지 않습니다. WKWebView는 이 canvas를 taint해 export를 막을 수 있으므로 macOS Glimpse adapter는 Node→host `snapshot` command를 `WKWebView.takeSnapshot`으로 처리합니다. 가로·세로로 viewport보다 큰 visual은 snapshot rect만 키우지 말고 숨은 WebView 자체를 전체 visual 크기로 먼저 resize해야 빈 영역 없이 캡처됩니다. native snapshot이 없는 host에서는 browser capture fallback을 사용하며, 어느 경우에도 PNG가 canonical visual spec을 대체하지 않습니다.

## Source-based Copy Rule

터미널의 화면 선택은 왼쪽 여백과 자동 줄바꿈까지 복사할 수 있습니다. 실행할 명령이나 긴 주소의 정확성이 필요한 복사는 화면 행이 아니라 응답 원문을 기준으로 해야 합니다. 원문을 문단·목록 항목·코드·표로 나눠 덩어리 단위로 선택하고, 표시 번호와 복사 대상은 같은 파싱 결과에서 만듭니다. 코드 블록은 fence를 제외하되 내부 공백과 줄바꿈을 보존합니다.

번호·선택 배경·화면용 제어문자 정리는 렌더링 전용입니다. 세션과 모델 문맥에 표시용 문자열을 저장하지 않으며, 화면의 들여쓰기나 너비도 복사 내용에 영향을 주지 않습니다. Pi가 한 메시지의 text 구간을 각각 렌더하면 모달도 같은 경계를 유지합니다. 클릭을 제공하더라도 terminal mode와 무관한 키보드 경로를 함께 둡니다.

호스트가 공식 표시 변환 API를 제공하면 내부 prototype 패치보다 그 API를 사용합니다. 해당 API가 없는 이전 호스트에서는 표시 번호만 생략하고 원문 복사는 유지합니다. 실제 소비 경로 검증은 독립 PTY에서 명령 → 선택 → native clipboard까지 닫고, 사용 중인 창/패널을 테스트 fixture로 사용하지 않습니다.

## Local Metadata Rule

Artifact Browser가 worktree metadata, Pi session title, Frame transcript를 읽어 capture group label을 만들 때도 host-local filesystem을 다루는 것입니다. 파일이 없거나 JSON이 깨졌거나 workspace 이름이 맞지 않아도 UI가 실패하면 안 되며, workspace/unclassified fallback으로 내려가야 합니다.

## Failure Mode

host 차이를 숨기면 사용자는 “설정했는데 왜 안 되지?” 상태가 됩니다. pilee는 terminal host를 추상화하되, 실패할 수 있는 경계를 코드와 문서에 남깁니다.
