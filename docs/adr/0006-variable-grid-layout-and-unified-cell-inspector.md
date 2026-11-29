---
Status: accepted
---

# 가변 그리드 레이아웃(Prefix-Sum 가상 스크롤)과 통합 셀 인스펙터(CodeMirror 6 재사용)

v1 실사용 테스트([image.png](../../image/image.png))에서 드러난 고정 `160px × 24px` 셀 잘림, 단일행 `<input>` 편집 시 개행 손실 위험, 4KB 초과 전용 읽기 전용 `CellDrawer` 한계를 해결하기 위해, 페이지당 `<= 500`행 불변식을 활용해 순수 `GridLayoutModel` 기반 가변 열/행 가상 스크롤과 CodeMirror 6 재사용 통합 `CellInspector`로 확장한다.

## Considered Options

- **외부 대형 데이터 그리드(AG Grid / TanStack Table+Virtual) 도입**: 컬럼 리사이즈와 가변 행 높이를 기본 제공하지만, VSIX 번들 크기(< 6MB 목표)와 VS Code 테마 변수(`--vscode-*`)·ARIA 그리드 제어권이 급격히 저하되고 Webview CSP 제약 대응 비용이 크다.
- **고정 24px 행 높이 유지 + 단순 `<textarea>` 편집 모달만 추가**: 열 너비·행 높이 조절과 긴 한 줄 텍스트의 직접 드래그 조회 문제를 해결하지 못하며, 줄바꿈 토글·JSON Pretty 보기·구문 강조·검색이 모두 부재하다.
- **순수 `GridLayoutModel`(prefix-sum + 이진 탐색) + CodeMirror 6 재사용 통합 `CellInspector`**: 이미 번들에 포함된 `@codemirror/state`·`@codemirror/view`·`@codemirror/commands`를 재사용하고, 레이아웃·포맷 로직을 DOM 없는 순수 **Module**로 분리해 depth와 테스트 가능성을 모두 확보한다.

## Decision

1. **`GridLayoutModel` 깊은 Module 분리 (`src/webview/state/gridLayout.ts`)**: 열 너비 드래그·CJK 가중 Auto-fit·초기 스마트 기본 폭·행 밀도 프리셋(`Compact 24px` / `Normal 36px` / `Wrap`)·개별 행 높이 드래그를 하나의 작은 **Interface** 뒤에 두고, **`precomputeGridMetrics` (`Int32Array` `rowTopOffsets` / `colLeftOffsets`)** 와 스크롤 틱마다 실행되는 **`sliceVirtualWindow` (`O(log N)` 이진 탐색)** 를 분리한다.
2. **통합 `CellInspector`로 `CellDrawer` 대체 (`src/webview/views/CellInspector.tsx`)**: 크기와 무관하게 **모든 셀**의 조회와 편집을 한 패널에서 처리한다. 우측/하단 도킹 전환, 라이브 추적(Live Follow) + 미저장 초안 보호, Word Wrap 토글, JSON 자동 감지(`Raw`/`Pretty` 및 포맷/압축)를 제공한다. 대용량 `BLOB` 멈춤을 막기 위해 `Hex`/`UTF-8` 뷰는 **4KB 바이트 범위 청크** 단위로 조회하고, 앞 32바이트 매직 헤더로 판별한 **래스터 이미지(`PNG`/`JPEG`/`GIF`/`WebP`/`BMP`/`ICO`)는 `<= 5 MB` 자동 미리보기 · `> 5 MB` 수동 로드**를 제공하며, 전체 바이너리는 `BLOB 다운로드` 시점에만 온디맨드로 수신한다.
3. **`resolveEditSurface` 안전 편집 분기 (`src/webview/state/cellValueFormat.ts`)**: 개행(`\n`, `\r`) 포함, 80자 초과 또는 열 너비 초과 절단, `text-truncated`(>4KB), JSON 문자열, BLOB 셀을 더블클릭할 때는 단일행 `<input>` 진입을 차단하고 자동으로 `CellInspector` 멀티라인 편집기로 라우팅해 개행 손실을 원천 차단한다.
4. **`>4KB` 지연 로드 편집 및 방언 중립 BLOB 슬라이스 쿼리**: `text-truncated` 셀은 `cell.get` 전문 로드가 끝나 에디터가 마운트된 뒤에만 편집을 활성화하며 기존 `row.update` 낙관적 동시성을 사용한다. `src/shared/protocol.ts` 스키마 변경 없이, `DatabaseSession.getBlob`은 **`compileSelectBlobSliceByKey`(방언별 `SUBSTR`/`SUBSTRING` + `LENGTH`)** 로 요청된 4KB 바이트 범위만 읽어 대용량 BLOB 전체 IPC 전송을 차단한다.

## Consequences

- [ADR-0005](./0005-preact-webview-with-codemirror6.md)의 "고정 24px 행 높이" 전제를 v1.1에서 안전하게 완화한다(`dbfile.maxRowsPerMessage <= 500` 불변식 덕분에 `Int32Array` prefix-sum 구축은 레이아웃 변경 시에만 실행되고 스크롤 틱당 이진 탐색 비용이 `< 0.1ms`로 유지된다).
- 이미 번들에 포함된 CodeMirror 6 모듈만 재사용하므로 VSIX 용량 증가가 거의 없다.
- 수십 MB `BLOB` 셀 클릭 시에도 SQLite 워커·IPC·Webview가 첫 4KB만 처리하므로 UI 프리징이 발생하지 않는다.
- 레이아웃 오프셋 계산(`GridLayoutModel`)과 편집기 분기/포맷/시그니처 판별(`cellValueFormat`)이 DOM과 분리되어 빠른 단위 TDD 검증이 가능해진다.
