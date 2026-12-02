---
title: 화면과 로그를 함께 보여줄 때는 원본 출처와 관찰 시점을 드러낸다
tags:
  - live-evidence
  - screen
  - log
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
reviewed_at: 2026-12-02
reviewed_commit: 4df911afd65eab52c1739623929f7ecfdf46b24f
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

- 지정한 화면 PNG와 로그 파일의 최신 상태를 1초 간격으로 함께 보여주는 loopback 창
- 한 번 읽은 관찰값을 고정해 PNG·자체 완결 HTML·표시 로그·출처 manifest로 보존
- 알려진 자격증명·이메일 형태의 표시 전 마스킹
- 자신이 연 서버와 창의 종료

기기 선택, 앱 조작, 화면 촬영 반복, 로그 수집·필터는 프로젝트별 provider가 맡습니다. provider는 PNG를 임시 파일로 찍은 뒤 교체하고, 필요한 로그만 줄 단위로 기록하며, 자신이 시작한 수집기만 종료합니다. 공개 도구에는 특정 서비스·계정·기기 값을 넣지 않습니다.

## Honesty Rule

- 과거 로그나 손으로 만든 콘솔을 “실시간”으로 소개하지 않습니다. 창의 원본 갱신 시각이 멈춰 있으면 producer부터 확인합니다.
- 표시 로그는 최근 64KB·200줄이며 시작 전 기록도 섞일 수 있습니다. 쓰는 중인 마지막 줄은 개행 뒤에 보여 쪼개진 비밀 값이 마스킹을 빠져나가지 않게 합니다.
- 마스킹은 보조 처리입니다. 화면 속 정보와 자유 형식 개인정보는 자동 제거하지 않으므로 공유 전에 확인합니다.
- 보존본을 만들었다고 제품 동작이 PASS인 것은 아니며, 외부 업로드도 별도 결정입니다.

## Revisit Trigger

같은 조작을 영상과 로그 구간으로 묶어야 하는 요구가 반복되거나, provider마다 같은 촬영 반복 코드를 복제하기 시작하면 공개 도구에 녹화·구간 보존을 추가할지 다시 판단합니다.
