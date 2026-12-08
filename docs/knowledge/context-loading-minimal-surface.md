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
source:
  - pilee-history:2026-05-01#10
  - pilee-history:2026-05-01#19
  - pilee-history:2026-05-01#24
  - user-direction:2026-05-09-tft-studio-context-return
reviewed_at: 2026-12-08
reviewed_commit: 2ec988f7785c95c165ea2a23026df95f95a04378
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

## Failure Mode

컨텍스트를 많이 넣는 것이 기억력이 아닙니다. 적은 자동 로드와 명시적 회수가 결합될 때 세션은 가볍고 판단은 더 선명해집니다.
