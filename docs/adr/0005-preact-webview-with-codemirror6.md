---
Status: accepted
---

# Webview UI 스택: Preact + 직접 구현 가상 스크롤 + CodeMirror 6

다중 탭, 지연 로딩 스키마 트리, 가로·세로 가상 스크롤 그리드, 타입별 인라인 편집, 필터 칩, ARIA 그리드 접근성, 향후 원격 DB UI 확장까지 안정적으로 유지보수하기 위해 Webview UI는 **Preact + 직접 구현 가상 스크롤 + CodeMirror 6**을 사용한다.

## Considered Options

- **Vanilla TypeScript (기존 초안)**: 런타임 의존성은 없으나 다중 탭, 가상 스크롤 동기화, 인라인 편집 포커스/키보드 탐색, 동적 필터 칩, `jsdom` 단위 테스트를 순수 DOM 명령형 패치로 관리할 때 상태 불일치와 이벤트 리스너 누수 비용이 급증한다.
- **React + 대형 데이터 그리드 라이브러리(AG Grid 등)**: VSIX 번들 크기(< 6MB 목표)와 VS Code 테마 변수(`--vscode-*`) 완전 연동, CSP 제약 대응 비용이 과도하다.
- **Monaco Editor (SQL 편집기)**: 번들이 수 MB에 달하고 Webview 내 워커·로더 설정이 무겁다.

## Decision

1. **Preact(~4KB) + esbuild JSX**: React 호환 선언적 UI와 깔끔한 `jsdom` 행동 테스트를 최소 번들 크기 증가(~4KB gzip 기준)로 확보한다.
2. **고정 행 높이(24px) 가상 스크롤 직접 구현**: 화면 ±20행과 30컬럼 초과 시 가로 ±5컬럼만 렌더링하는 경량 가상 스크롤을 직접 구현해 외부 그리드 라이브러리 의존 없이 VS Code 테마·ARIA(`role="grid"`)를 100% 제어한다.
3. **CodeMirror 6 (`@codemirror/lang-sql`)**: 모듈 단위 트리쉐이킹으로 SQL 하이라이팅과 스키마 기반 자동완성을 가볍게 제공한다.

## Consequences

- 상태 기반 선언적 렌더링으로 UI 버그와 테스트 난이도가 낮아지고, 2차 원격 DB 카탈로그 트리·연결 상태 UI 확장이 수월하다.
- Webview 번들은 `esbuild`의 `jsx: 'automatic'`, `jsxImportSource: 'preact'` 설정만 추가하면 별도 로더 없이 단일 IIFE로 빌드된다.

## Amendment (v1.1)

- 2항의 "고정 행 높이(24px)"와 3항의 "CodeMirror 6 적용 범위(SQL 쿼리 탭)"는 v1.1 실사용 피드백에 따라 [ADR-0006](./0006-variable-grid-layout-and-unified-cell-inspector.md)으로 확장되었다. `GridLayoutModel` 기반 가변 열 너비·가변 행 높이(prefix-sum 가상 스크롤)와 `CellInspector` 멀티라인 셀 편집기에서도 CodeMirror 6을 재사용한다.
