# 06. 성능 및 실행 격리

목표: **데스크톱·Remote에서 500MB / 100만 행 테이블을 끊김 없이 스크롤**하고, **`vscode.dev` 브라우저 환경에서도 안전 메모리 한도 내에서 부드럽게 동작**시키는 것이다. 전체 행을 메모리에 올리지 않는 것이 핵심이다.

## 1. 페이지네이션

| 방식 | 쿼리 전략 | 특징 |
|---|---|---|
| OFFSET (기본) | `LIMIT ? OFFSET ?` | 임의 페이지 점프 지원, offset이 커지면 느려짐 |
| Keyset (자동 전환) | `WHERE (<key>) > (?) ORDER BY <key> LIMIT ?` | 끝 페이지도 `O(log N)` 일정 속도 유지 |

- **자동 전환**: `offset > 50,000`이거나 불투명 `PageCursor`가 전달되면(기본 키/rowid 정렬 시) keyset 방식으로 자동 전환한다.
- **`limit + 1` 조회**: `hasMore` 판별을 위해 내부적으로 `limit + 1`행을 조회해 매 페이지마다 `COUNT(*)`를 강제 실행하지 않는다.
- **페이지 크기**: 기본 `200`행, 선택지 `50` / `100` / `200` / `500`행(단일 메시지 상한 500행과 일치).
- 개발 모드에서는 정렬·필터가 적용된 페이지 쿼리의 `EXPLAIN QUERY PLAN`을 Output 로그에 남겨 인덱스 누락을 진단한다.

## 2. 총 행 수 (`RowCountEstimatorFacet`)

`SELECT COUNT(*)`는 대용량 테이블에서 수 초가 걸릴 수 있으므로 3단계로 처리한다.

1. 세션 캐시에 유효한 값이 있으면 즉시 반환(`4,912행`, `exact: true`).
2. 캐시가 없으면 드라이버의 `RowCountEstimatorFacet`(`sqlite_stat1` 또는 `SELECT MAX(rowid)`, v2 원격 DB는 `pg_class.reltuples`)으로 즉시 추정치(`~4,912행`, `exact: false`)를 반환하고, 백그라운드에서 중복 제거된 `COUNT(*)`를 계산해 `table.countReady` 이벤트로 갱신한다.
   - *(v1.1 보정)* FTS5 섀도 테이블(`*_data` 등)의 비트패킹 `rowid` 왜곡을 막기 위해 바운디드 프로브(`LIMIT 10001`)를 먼저 수행해 1만 행 이하는 즉시 정확한 행 수를 반환하고, 초과 테이블에서만 `sqlite_stat1`/폴백 추정을 사용한다([11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md)).
3. `INSERT`/`DELETE` 실행 또는 외부 변경 감지 시 해당 테이블 행 수 캐시를 무효화한다.

## 3. 가상 스크롤 (Webview Preact)

- **v1 기본 / v1.1 가변 레이아웃**: 페이지당 `<= 500`행 불변식 위에서 v1의 24px 고정 계산을 v1.1 **`GridLayoutModel` `precomputeGridMetrics`(`Int32Array` `rowTopOffsets`/`colLeftOffsets`) + `sliceVirtualWindow` (`O(log N)` 이진 탐색)** 분리 구조로 확장한다([ADR-0006](../docs/adr/0006-variable-grid-layout-and-unified-cell-inspector.md)). 스크롤 틱마다 wrap 높이 재계산 없이 `< 0.1ms`로 가시 영역만 슬라이싱한다.
- DOM에는 **화면 표시 영역 + 위아래 20행**만 유지한다(약 60~80행).
- 컬럼이 30개를 넘으면 가로 가상화(보이는 컬럼 ±5)를 적용한다.
- 셀 값은 Preact 텍스트 노드로만 렌더링하고 HTML 파싱(`dangerouslySetInnerHTML`)을 금지해 XSS와 레이아웃 재계산을 동시에 막는다.

## 4. 메시지 크기 상한

- 단일 응답 최대 **500행**(`dbfile.maxRowsPerMessage` 상한 500 고정 클램핑).
- 긴 `TEXT`는 **워커/드라이버 계층에서 먼저 4KB(UTF-8 기준)로 절단**해 `CellHandle`과 함께 전송한다. 전문 조회·편집은 통합 `CellInspector`에서 `cell.get`으로 요청한 뒤 활성화한다.
- `BLOB`은 본문을 전송하지 않고 32바이트 hex 미리보기 + `BlobRef`만 전달한다. 인스펙터 `Hex`/`UTF-8` 뷰는 `compileSelectBlobSliceByKey`(`SUBSTR`/`SUBSTRING` + `LENGTH`) 기반 **4KB 바이트 범위 청크**로 페이징하고, 매직 헤더 이미지 `<= 5 MB`는 자동 미리보기(`> 5 MB`는 수동 로드), 전체 바이너리는 `BLOB 다운로드` 시점에만 온디맨드로 수신한다.

## 5. Worker 격리 (M1부터 적용)

| 환경 | 무거운 작업 실행 위치 | 이유 |
|---|---|---|
| **데스크톱 / Remote** | **M1부터 `worker_threads` 전용 워커** | `node:sqlite`와 `node-sqlite3-wasm` 모두 동기 API이므로 메인 Extension Host 이벤트 루프 블로킹 방지 및 `worker.terminate()` 취소 지원 |
| **`vscode.dev` (M4)** | 브라우저 Web Extension Host Worker + `WebWasmSqliteDriver` | Node `worker_threads` 미지원 환경; 비동기 `vscode.workspace.fs` + `sqlite3_progress_handler` 타임아웃 활용 |

- **단일 왕복 배치(`executeBatch`)**: 스레드 간 트랜잭션 클로저 직렬화 교착을 막기 위해 쓰기 배치와 낙관적 검증(`expectChanges`)은 워커로 1회 메시지만 보내 원자적으로 완결한다.
- 대용량 내보내기(`export.data`) 역시 워커 내 읽기 전용 스냅샷 트랜잭션에서 청크 단위로 스트리밍한다.

## 6. `vscode.dev` 성능 프로파일

- **전체 바이트 로드/저장**: `vscode.workspace.fs` 제약상 열 때 파일 전체 `Uint8Array`를 역직렬화하고, 쓰기 커밋 시 `sqlite3_js_db_export`로 전체 바이트를 기록한다.
- **50MB 권장 상한 (`maxRecommendedBytes`)**: 브라우저 탭 메모리 보호를 위해 50MB 초과 파일은 열 때 `read-only` 권장 안내를 띄운다.
- 대용량(500MB / 100만 행) 무중단 스크롤 목표는 데스크톱·Remote 환경 기준으로 적용한다.

## 7. 취소 (`request.cancel`)

- 모든 요청은 Webview의 요청 `id`로 `InFlightRegistry`에 등록되며 `dbfile.queryTimeoutMs`(기본 30초)가 적용된다.
- 사용자가 `■ 취소`를 누르면 `request.cancel({ targetId: req.id })`를 전송한다.
- **데스크톱/Remote**: 진행 중인 워커를 `worker.terminate()`로 즉시 종료하고 새 워커를 재기동한 뒤 `PRAGMA foreign_keys = ON`·`PRAGMA busy_timeout = 5000`을 자동 재적용한다(미완료 트랜잭션은 SQLite 저널/WAL이 자동 롤백).
- **`vscode.dev`**: `capi.sqlite3_progress_handler` 콜백에서 취소/타임아웃 플래그(`performance.now()`)를 검사해 `SQLITE_INTERRUPT`를 반환한다.
- 취소된 요청은 반드시 `CANCELLED` 응답을 돌려 UI 스피너를 즉시 해제한다.

## 8. 캐시 무효화 규칙

| 대상 | 무효화 시점 |
|---|---|
| 카탈로그/테이블 스키마 | DDL 실행, `schema.list({ forceRefresh: true })`, 외부 변경 감지 |
| 테이블 행 수 | `INSERT`/`DELETE`/쓰기 SQL 실행, 외부 변경 감지, 새로고침 |
| 첫 페이지 결과 | 동일 정렬·필터 조건 재요청 시 TTL 2초(DML 시 즉시 무효화) |

## 9. 벤치마크 및 성능 예산

- `scripts/bench.mjs`: 10MB / 100MB / 500MB 픽스처 DB에서 `open`, `inspectCatalog`, `firstPage`, `deepPage(offset > 50k)`, `countAll`, `updateRow` 측정, 결과를 `bench/results.md`에 기록.
- 데스크톱 성능 예산(`NodeSqliteDriver`): `open < 300ms`(10MB), `firstPage < 150ms`, `updateRow < 50ms`.

## 10. 설정 (`10-dev-setup.md`와 1:1 동기화)

| 설정 | 기본값 | 설명 |
|---|---|---|
| `dbfile.pageSize` | `200` | 페이지당 행 수 (`50` / `100` / `200` / `500`) |
| `dbfile.maxRowsPerMessage` | `500` | 메시지당 최대 행 수 상한(500 초과 불가) |
| `dbfile.queryTimeoutMs` | `30000` | 쿼리 및 배치 실행 타임아웃(ms) |
| `dbfile.countMode` | `'cached'` | 행 수 계산 모드 (`'cached'` / `'always'` / `'never'`) |
