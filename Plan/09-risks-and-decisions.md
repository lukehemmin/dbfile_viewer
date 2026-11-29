# 09. 리스크, ADR 인덱스, 확정 결정 기록

## 1. 리스크 매트릭스

| # | 리스크 | 확률 | 영향 | 대응 |
|---|---|---|---|---|
| R-1 | **`node:sqlite` JS `number` → `REAL` 바인딩 함정** | 높 | **상** | `rowid`, 정수 PK, `IS ?` 비교의 정수 파라미터를 반드시 JS `bigint`로 바인딩하고 3종 드라이버 계약 테스트로 회귀 방지 |
| R-2 | Electron `37.2.0–37.2.2` `node:sqlite` GN 빌드 결함 | 낮 | 상 | `require('node:sqlite')`를 런타임 피처 탐지로 감싸 실패 시 즉시 `NodeWasmSqliteDriver`로 폴백 |
| R-3 | `node-sqlite3-wasm` WAL 미지원 및 `.lock` 디렉터리 제약 | 높 | 중 | Node `>= 22.13`(VS Code `1.101+`)에서 `node:sqlite`를 기본 사용; 구버전 폴백 시 WAL DB를 읽기 전용 + 체크포인트 안내로 처리 |
| R-4 | `@sqlite.org/sqlite-wasm` CJS 번들 WASM 로드 및 버전 변동 | 중 | 상 | `Module['instantiateWasm']`으로 `workspace.fs.readFile` 바이트 직접 주입(`wasmBinary` 미사용), 패키지 버전 고정, `@vscode/test-web` CI 검증 |
| R-5 | `vscode.dev` 50MB 초과 파일 메모리 고갈(OOM) | 중 | **상** | 브라우저 환경 `maxRecommendedBytes = 50MB` 경고 및 읽기 전용 권장 안내; 대용량 처리는 데스크톱/Remote로 유도 |
| R-6 | 브라우저 `FileSystemObserver` 미지원으로 외부 변경 누락 | 중 | 중 | `RelativePattern` 감시와 `workspace.fs.stat()` 폴링 병행, 수동 새로고침 버튼 항상 제공 |
| R-7 | 편집 중 파일 손상 또는 실수로 데이터 변경 | 낮 | **상** | 기본 `read-only`, 직렬 쓰기 큐, 원자적 `executeBatch`, 첫 쓰기 전 `globalStorageUri` WAL 안전 백업, Host 네이티브 모달, `SqlGuard`, 50건 Undo |
| R-8 | 외부 프로세스와 동시 접근 (`SQLITE_BUSY`) | 중 | 중 | `PRAGMA busy_timeout = 5000` 적용, 초과 시 명확한 `IO_ERROR` + 재시도 안내 |
| R-9 | Webview 메시지 크기 초과로 UI 멈춤 | 중 | 중 | 워커 측 500행·4KB TEXT 절단, BLOB `ref` 지연 조회 |
| R-10 | `.db` 확장자를 SQLite 외 용도로 쓰는 파일과 충돌 | 중 | 낮 | `priority: "default"` 유지(`editorAssociations`로 해제 가능), 매직 헤더 검증 후 원인·경로 안내 |
| R-11 | `node-sqlite3-wasm` 수동 `close()`/`finalize()` 누수 | 중 | 중 | 편의 메서드(`all`/`get`/`run`) 위주 사용 + `try/finally` 문장 해제 + 워커 종료 시 메모리 완전 회수 |
| R-12 | 2차 원격 DB(MySQL/Postgres) 확장 시 방언·성능 차이 | 중 | 중 | 1차에서 `DatabaseSession`/`DriverFacets`/`DialectSqlBuilder` seam을 분리해 2차 변경을 드라이버·방언 테이블로 국소화 |
| R-13 | 멀티라인 `<input>` 개행 손실 및 가변 높이 가상 스크롤 오프셋 어긋남 | 높 | **상** | `resolveEditSurface`로 개행/장문/JSON 셀을 `CellInspector`(CodeMirror 6)로 자동 분기하고 `<= 500`행/페이지 prefix-sum(`Int32Array`) + 이진 탐색으로 가상 윈도우 일치 보장([11](./11-grid-ux-and-cell-editor.md)) |
| R-14 | FTS5 섀도 테이블(`*_data`)·희소 `rowid`에서 `MAX(rowid)` 행 수 추정 폭증 | 중 | 중 | `LIMIT 10001` 바운디드 프로브 우선 실행 + `sqlite_stat1`/섀도/음수 폴백 차단으로 `estimateSqliteTableRows` 통합 |
| R-15 | 수 MB `BLOB` 전체 로드 및 수십 MB Hex DOM 렌더링으로 Webview 프리징 | 높 | **상** | SQLite `SUBSTR`/`LENGTH` 4KB 바이트 범위 청크 조회 + 온디맨드 다운로드 + `<= 5 MB` 이미지 자동 미리보기([11](./11-grid-ux-and-cell-editor.md)) |
| R-16 | 읽기 전용(`VIEW`/가상 테이블/`rowid` 가려짐)·`BLOB PK` `WITHOUT ROWID`·`>4MB` SQL 쿼리 `Cell Reference` 즉시 만료(`HANDLE_EXPIRED`) | 높 | **상** | *(승인 대기)* 읽기 전용 `rowAddressColumn` 분리 + 키 컬럼 스필 한정 + 3계층 `LazyCellResolver`(CTE 재조회 & 지문 검증)([12](./12-lazy-cell-handle-reliability.md), [ADR-0007](../docs/adr/0007-read-addressable-lazy-cell-handles.md)) |
| R-17 | Windows CI·런타임에서 `file://` 드라이브 경로(`new URL().pathname`) 오파싱 및 워커 종료 직후 `EBUSY` 파일 잠금 | 높 | 중 | *(승인 대기)* `pathToFileURL`/`fileURLToPath` 일괄 전환([nodeWorkerDriverBase.ts](../src/drivers/sqlite/nodeWorkerDriverBase.ts#L53-L55) + 테스트 픽스처), 세션 `try/finally` 정리 및 `withTempDir` `rmSync` 재시도([07](./07-testing.md), [10](./10-dev-setup.md)) |

## 2. ADR 인덱스

상세 맥락과 대안·결과는 [docs/adr/](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)에 개별 보관한다.

| ADR | 제목 | 상태 |
|---|---|---|
| [ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md) | 3계층 SQLite 드라이버 전략과 M1 Worker 격리 | Accepted |
| [ADR-0002](../docs/adr/0002-custom-readonly-editor-and-immediate-commit.md) | `CustomReadonlyEditorProvider` 기반 즉시 커밋 모델 (1차) | Accepted |
| [ADR-0003](../docs/adr/0003-db-agnostic-session-and-faceted-driver-seams.md) | DB 중립 `DatabaseSession`과 Facet 기반 Driver Seam 설계 | Accepted |
| [ADR-0004](../docs/adr/0004-read-only-default-snapshot-backup-and-host-modals.md) | 기본 읽기 전용, WAL 안전 Snapshot Backup, Host 네이티브 안전 확인 정책 | Accepted |
| [ADR-0005](../docs/adr/0005-preact-webview-with-codemirror6.md) | Webview UI 스택: Preact + 직접 구현 가상 스크롤 + CodeMirror 6 (v1.1 개정) | Accepted |
| [ADR-0006](../docs/adr/0006-variable-grid-layout-and-unified-cell-inspector.md) | 가변 그리드 레이아웃(Prefix-Sum 가상 스크롤)과 통합 셀 인스펙터(CodeMirror 6 재사용) | Accepted |
| [ADR-0007](../docs/adr/0007-read-addressable-lazy-cell-handles.md) | 읽기 전용 행 주소 분리와 3계층 Cell Reference 해소(`LazyCellResolver`) | Proposed |

## 3. 확정 결정 기록 (Q1–Q19)

인터뷰, 1차 출처 리서치 및 v1 실사용 피드백을 통해 확정된 결정이다.

| # | 주제 | 확정 결정 | 반영 문서 |
|---|---|---|---|
| Q1 | 원격 DB(2차) 대비 범위 | 1차는 SQLite에 집중하되 UI·프로토콜·`DatabaseSession`·`DriverFacets` seam만 DB 중립으로 유지(연결 UI·서버 드라이버 구현은 2차) | `01`, `02`, `03`, ADR-0003 |
| Q2 | 이번 작업 산출물 범위 | 코드 구현 없이 계획·설계 문서 + `GLOSSARY.md` + `docs/adr/` + 1차 리서치 노트 + Design It Twice + TDD seam 합의까지 완성 | `README`, 전체 |
| Q3 | 1차 지원 환경·확장자·배포 | `.db`/`.sqlite`/`.sqlite3`/`.db3`, 데스크톱 + Remote + **`vscode.dev`**, 초기 VSIX 우선(Marketplace는 M5), 텔레메트리 없음, MIT | `01`, `03`, `10` |
| Q4 | SQLite 엔진 & Worker 격리 | `node:sqlite` 우선 + `node-sqlite3-wasm` 폴백, **M1부터 `worker_threads` 격리** | `03`, `06`, `08`, ADR-0001 |
| Q5 | 편집 커밋 모델 | 1차는 기본 `read-only`(설정 변경 가능) + 즉시 커밋 + 세션 Undo; 수동 트랜잭션 스테이징은 2차 | `01`, `02`, `05`, ADR-0002 |
| Q6 | `WITHOUT ROWID` 편집 여부 | **1차부터 복합 PK 기반으로 편집 지원** (뷰·가상 테이블·식별자 없음만 읽기 전용) | `01`, `04`, `05`, `07` |
| Q7 | 백업 위치 & 방식 | 기본 `globalStorageUri` 전용 폴더(설정으로 원본 옆 선택) + WAL 안전 스냅샷 백업 | `05`, `10`, ADR-0004 |
| Q8 | Webview UI 스택 | **Preact(~4KB) + 직접 구현 가상 스크롤 + CodeMirror 6** | `02`, `04`, `10`, ADR-0005 |
| Q9 | `vscode.dev` 웹 엔진 & 정책 | `@sqlite.org/sqlite-wasm`(`instantiateWasm` 주입 + `deserialize`/`export`), 쓰기 가능 FS 편집 + 50MB 안내, M4 구현 | `01`, `03`, `06`, `08`, `10` |
| Q10 | VS Code Editor Provider | 1차 `CustomReadonlyEditorProvider` (2차 수동 트랜잭션 시 `CustomEditorProvider`) | `02`, `08`, ADR-0002 |
| Q11 | 외래키 & Undo 안전 범위 | 전 드라이버 `PRAGMA foreign_keys = ON` 통일; 트리거·`ON DELETE CASCADE`·직접 SQL·DDL은 Undo 제외(Redo는 2차) | `03`, `05`, `07` |
| Q12 | 대용량 백업 & 위험 확인 UI | `>100MB`는 `백업/건너뛰기/취소` 3지선다; 모든 위험 확인은 Host VS Code 네이티브 모달로 통일 | `02`, `04`, `05` |
| Q13 | 프로토콜·필터·외부 변경 배너 | `schema.detail`/`cell.get`/`export.data`/`edit.undo`/`backup.openFolder` 추가, `>=`/`<=`·`AND`·대소문자 무시, 즉시 커밋 기준 배너 | `01`, `02`, `04`, `05` |
| Q14 | Design It Twice & TDD Seam | `DatabaseSession`·`DriverFacets` 하이브리드 채택; 5대 공개 Seam 계약 및 수직 슬라이스 TDD 확정 | `02`, `07` |
| Q15 | 열·행 크기 조절 & 가변 가상 스크롤 | `GridLayoutModel` prefix-sum(`<= 500`행/페이지) 기반 열 드래그·CJK 가중 Auto-fit·밀도(`Compact`/`Normal`/`Wrap`)·개별 행 높이 리사이즈 채택 | `04`, `06`, `11`, ADR-0006 |
| Q16 | 통합 셀 인스펙터 & 멀티라인 편집 | 기존 `CellDrawer`를 CodeMirror 6 재사용 `CellInspector`(우측/하단 도킹, 라이브 추적, JSON Pretty, `resolveEditSurface` 안전 분기)로 대체 | `04`, `05`, `11`, ADR-0006 |
| Q17 | FTS5/희소 `rowid` 행 수 추정 | `LIMIT 10001` 바운디드 프로브 우선 실행 및 섀도 테이블·음수·희소 `MAX(rowid)` 생략을 `estimateSqliteTableRows`로 단일화 | `06`, `07`, `11` |
| Q18 | 대용량 BLOB 청크 뷰어 & 이미지 미리보기 | SQLite `SUBSTR`/`LENGTH` 4KB 청크 페이징 + 온디맨드 전체 다운로드 + 매직 헤더 이미지(`<=5MB` 자동 / `>5MB` 수동) | `04`, `06`, `11`, ADR-0006 |
| Q19 | 읽기 전용·특수 PK·대용량 SQL `Cell Reference` 해소 *(제안/승인 대기)* | `Row Key`와 `TableDetail.rowAddressColumn` 분리, 키 컬럼 스필(`retainSpilloverColumns`) + 3계층 `LazyCellResolver`(CTE 재조회 & 지문 검증) | `07`, `12`, ADR-0007 |
