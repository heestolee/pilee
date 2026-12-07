---
title: 화면과 로그를 함께 보여줄 때는 원본 출처와 관찰 시점을 드러낸다
tags:
  - live-evidence
  - screen
  - log
  - gif
  - recording
  - native
  - analytics
  - capture
  - 화면
  - 로그
  - 증거
category: verification
status: active
confidence: medium
applies_to:
  - extensions/live-evidence
source:
  - user-direction:2026-12-02-screen-and-live-log
reviewed_at: 2026-12-07
reviewed_commit: 4c0d1953c2be36e97e06cf7ac3fb0a96756afef7
related:
  - evidence-first-verification-gate
  - live-artifact-preview-pattern
  - atomic-evidence-workflow
  - artifact-archive-reopenability
---

## Judgment

네이티브 앱의 Analytics·네트워크·오류 동작은 화면 캡처만으로 증명되지 않습니다. 실제 기기 화면과 그 동작을 만든 실제 프로세스의 로그를 나란히 보여줘야 검토자가 “이 화면에서 이 기록이 나왔다”를 직접 대조할 수 있습니다.

다만 나란히 놓았다는 사실이 같은 순간에 생성됐다는 증거는 아닙니다. 그래서 두 원본의 갱신 시각과 고정 시점을 함께 남기고, 대응 관계는 로그 타임스탬프와 조작 순서로 판단합니다.

## Responsibility Split

공개 도구(`live_evidence`)는 아래만 맡습니다.

- 지정한 화면 PNG(왼쪽)와 로그 파일(오른쪽 터미널 창)의 최신 상태를 1초 간격으로 함께 보여주는 loopback 창
- 터미널 머리말의 `원본:`(실제 수집 명령·조건)과 `표시:`(골라 보여주는 기준), 시각·라벨·강조색이 있는 표시 줄
- 한 번 읽은 관찰값을 고정해 PNG·자체 완결 HTML·표시 로그·출처 manifest로 보존(`capture`)
- 화면 PNG나 표시 줄이 바뀐 순간의 프레임을 모아 MP4와 GIF로 만드는 녹화(`record_start`→`record_stop`)
- 알려진 자격증명·이메일 형태의 표시 전 마스킹, 자신이 연 서버·창·녹화의 종료

범용 producer(예: `producers/ios-log.mjs`)는 기기에서 screenshot과 log stream만 실행해 위 두 파일을 갱신합니다. 걸러 읽는 조건(log predicate)은 인자로 받습니다. 정리 규칙이 있는 로그(Firebase Analytics)는 보기 좋은 줄로 바꾸고, 그 밖의 로그는 원본 줄을 시각·분류·내용으로만 나눠 보여 줍니다. 원본 로그도 별도 파일로 남겨, 표시 줄이 원본의 어느 줄에서 왔는지 다시 확인할 수 있게 합니다. 기기 사용권, 앱 조작, 계정과 같은 프로젝트별 실행값은 private provider가 맡고, 공개 코드에는 특정 서비스·계정·기기 값을 넣지 않습니다.

## Honesty Rule

- 과거 로그나 손으로 만든 콘솔을 “실시간”으로 소개하지 않습니다. 상태줄의 화면·로그 갱신 시각이 멈춰 있으면 producer부터 확인합니다.
- 화면과 로그를 나란히 놓았다고 같은 순간에 생성됐다는 증거는 아닙니다. 대응 관계는 로그 시각과 조작 순서로 판단하고, 두 원본의 갱신 시각을 상태줄에 함께 남깁니다.
- 표시 로그는 최근 64KB·200줄이며, 쓰는 중인 마지막 줄은 개행 뒤에 보여 쪼개진 비밀 값이 마스킹을 빠져나가지 않게 합니다.
- 녹화는 변화가 있는 순간만 프레임으로 남기고 오래 같은 화면이 이어진 구간은 줄입니다. 실제 경과 시간은 각 프레임 상태줄의 관찰 시각이 기준입니다. GIF는 기본 256색 팔레트 대신 영상에서 만든 팔레트를 써서 글자가 깨지지 않게 합니다.
- 마스킹은 보조 처리입니다. 화면 속 정보와 자유 형식 개인정보는 자동 제거하지 않으므로 공유 전에 확인합니다.
- 보존본을 만들었다고 제품 동작이 PASS인 것은 아니며, 외부 업로드도 별도 결정입니다.

## Revisit Trigger

Android(logcat)나 다른 로그 원본이 반복해서 필요해지면 producer를 같은 표시 줄 형식으로 추가합니다. 조작 단계마다 구간을 잘라 이어 붙이는 하이라이트 영상이 반복 요구되면 녹화에 단계 표시를 넣을지 다시 판단합니다.
