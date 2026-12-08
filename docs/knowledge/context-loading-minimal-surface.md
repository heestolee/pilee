---
title: 자동 로드 컨텍스트는 최소 surface만 가진다
tags:
  - context
  - agents-md
  - memory
  - system-prompt
  - token
  - autoload
category: workflow
status: active
confidence: high
applies_to:
  - AGENTS.md
  - extensions/context-loader
  - extensions/dynamic-agents-md
  - extensions/memory-layer
  - extensions/cc-system-prompt
  - extensions/claude-hooks-bridge
  - extensions/workflow-guard
  - extensions/worktree
  - extensions/idle-compaction
source:
  - pilee-history:2026-05-01#10
  - pilee-history:2026-05-01#19
  - pilee-history:2026-05-01#24
  - user-direction:2026-05-09-tft-studio-context-return
reviewed_at: 2026-12-08
reviewed_commit: 4b39017a514927624c1dc25734040198e1154648
related:
  - private-journal-public-doctrine
  - tool-output-noise-management
---

## Judgment

세션 시작 시 자동으로 들어오는 컨텍스트는 최소 surface만 가져야 합니다. 모든 과거 기록과 일반론 스킬을 항상 넣으면 토큰을 소모하고, 현재 작업과 무관한 지시가 판단을 흐립니다.

## Loading Rule

AGENTS.md에는 핵심 원칙만 짧게 두고, 긴 history/knowledge는 필요할 때 검색하거나 read합니다. 동적으로 AGENTS.md를 주입하더라도 파일 탐색 결과와 관련된 범위로 제한합니다. cc-system-prompt처럼 매 턴 큰 비용을 만드는 일반 프롬프트는 제거하거나 skill로 분리합니다.

TFT Studio transcript처럼 긴 전문도 같은 원칙을 따릅니다. 전문 전체를 매 tool result마다 LLM context에 주입하지 말고, 현재 turn에 필요한 `contextDigest`/`tabSnapshot`과 `/archive <transcriptPath>` reopen reference만 반환합니다. 중요한 판단은 전문에만 두지 않고 canonical structured data에 반영합니다.

## Prompt Cache Rule

시스템 프롬프트는 세션 안에서 바뀌지 않아야 합니다. provider 캐시는 도구 정의 → 시스템 프롬프트 → 대화 순서로 앞부분이 같아야 적중하므로, 시스템 프롬프트가 한 글자만 바뀌어도 그 뒤 대화 전체를 다시 씁니다. 턴마다 바뀌는 안내(workflow guard 분류, 진행 중인 bootstrap 상태)는 `before_agent_start`의 `message`로 보내 대화에 저장하고, `systemPrompt`에는 덧붙이지 않습니다. 여러 세션이 공유하는 데이터(memory)를 시스템 프롬프트에 넣을 때는 세션의 첫 턴에 고정하고, 어차피 캐시를 다시 쓰는 압축 때만 새로 읽습니다. 다른 패널이 추가한 memory는 새 세션·reload·압축 뒤에 보이고, 같은 세션에서 추가한 내용은 이미 대화에 남아 있습니다.

## Memory Rule / Record

memory는 매 호출 시스템 프롬프트에 들어가는 규칙(rule)과, 저장만 하고 `recall`로 찾는 기록(record)을 나눕니다. 규칙은 사용자 선호, 작업 규칙, 교훈, runbook처럼 다음 작업의 판단을 바꾸는 내용입니다. 기록은 배포·커밋·버전, 백업·영수증 경로, 조사 결과, 진행 현황처럼 "무엇이 있었는가"이며, git log·receipt·history에도 남아 있습니다. 기록까지 매 호출 넣으면 대부분의 턴에서 쓰이지 않는 내용이 수만 토큰씩 따라다니고 압축 뒤 남는 바닥도 커집니다. 시스템 프롬프트에는 주제별 기록 개수와 `recall` 안내 한 줄만 둡니다. `remember`는 kind를 반드시 고르게 해 저장 시점에 구분하고, 잘못 분류된 항목은 `/memory`의 `t`로 바꿉니다.

## Compaction Threshold

매 호출은 대화 전체를 캐시에서 읽으므로 context가 클수록 호출당 비용이 커집니다. 1M 모델의 기본 압축은 약 98만 토큰에서야 일어나므로, 응답이 완전히 끝난 뒤(`agent_settled`) 50만 토큰을 넘으면 압축합니다. 기준은 "압축 직후 남는 바닥 + 한 턴이 늘리는 양"으로 정합니다. 턴당 증가는 중앙값 6k, 99% 20만 수준이라, 기준이 바닥에 너무 가까우면 파일을 많이 읽은 턴 하나만으로 압축되고, 다시 읽으면 또 압축되는 반복이 생깁니다. 압축은 작업 도중이 아니라 응답이 끝난 뒤에만 하고, 기본 압축은 큰 턴을 위한 안전장치로 둡니다. 대화형이 아닌 실행(print 모드, 서브에이전트)은 응답 뒤 바로 끝나므로 압축하지 않습니다.

## Failure Mode

컨텍스트를 많이 넣는 것이 기억력이 아닙니다. 적은 자동 로드와 명시적 회수가 결합될 때 세션은 가볍고 판단은 더 선명해집니다.
