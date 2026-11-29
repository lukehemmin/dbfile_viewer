# 08. 마일스톤

각 마일스톤은 **세로 슬라이스(동작하고 테스트된 상태)**로 종료한다. 예상 공수는 1인 파트타임 기준.

## M0. 스파이크 — 2일

| 항목 | 내용 |
|---|---|
| 목표 | 3계층 SQLite 엔진 제약, Web CJS `instantiateWasm` 로드, `CustomReadonlyEditorProvider` + Preact 최소 셸 검증 |
| 작업 | `03` S-1~S-9 실행 (`node:sqlite` + `node-sqlite3-wasm` + `@sqlite.org/sqlite-wasm` CJS 번들) / 최소 `CustomReadonlyEditorProvider`로 테이블 목록 표시 |
| 산출물 | `spike/` 검증 스크립트, [09-risks-and-decisions.md](./09-risks-and-decisions.md) & [ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md) 결과 업데이트 |
| 완료 조건 | 500MB 열기(데스크톱), WAL 동작(`node:sqlite`) 및 폴백(`node-sqlite3-wasm`) 확인, `esbuild` CJS 번들에서 Web WASM 왕복 성공 |

## M1. 읽기 전용 뷰어 + Worker 격리 — 5~6일

| 항목 | 내용 |
|---|---|
| 작업 | `DatabaseSession` 깊은 모듈 코어 / `NodeSqliteDriver` & `NodeWasmSqliteDriver`(**M1부터 `worker_threads` 격리**) / `SqlGuard`(읽기 판별) / `ResultSerializer`(4KB/BLOB `ref`) / `ProtocolRouter` / `DbEditorProvider`(`CustomReadonlyEditorProvider`) / Preact UI(`SchemaTree`, 가상 스크롤 `DataGrid`, `CellDrawer`, 에러 화면) / Seam 1~5 1차 TDD 테스트 |
| 완료 조건 | `.db` 더블클릭 → `CatalogNode` & 테이블 목록 → 200행 그리드 표시, 다중 필터(`AND`)·정렬·페이지 이동 동작, 100만 행 스크롤 무중단 |

## M2. 쿼리 실행 및 Worker 취소 — 2~3일

| 항목 | 내용 |
|---|---|
| 작업 | CodeMirror 6 쿼리 탭(스키마 자동완성) / `sql.run` & `request.cancel` / **`worker.terminate()` 취소 + 워커 재시작(`PRAGMA foreign_keys = ON` 재적용)** / 결과 그리드 재사용 / 히스토리(50개) |
| 완료 조건 | `SELECT`/`EXPLAIN` 실행·결과 복사 및 **장기 쿼리 실제 취소 동작**, `read-only`에서 DML/DDL 및 `ATTACH` 거부 |

## M3. 안전한 편집 — 4~5일

| 항목 | 내용 |
|---|---|
| 작업 | `SessionEditor`(epoch 게이트) / `rowIdentity`(`WITHOUT ROWID` 복합 PK 편집 포함) / 인라인 셀 편집·행 추가·다중 삭제 / 낙관적 동시성(`CONFLICT`+`currentRow`, `node:sqlite` `BigInt` 바인딩) / `SqlGuard` 전체 & Host 네이티브 모달(`ConfirmationPort`) / `globalStorageUri` WAL 안전 **Snapshot Backup**(>100MB 3지선다) / 50건 Undo(트리거·`CASCADE` 제외) / `AuditSink` |
| 완료 조건 | 기본 `read-only` 확인, 편집 후 외부 도구 검증, WAL 백업 생성, 충돌 감지, `WHERE` 없는 DML/차단 SQL 방어, Undo 정상 복구 |

## M4. `vscode.dev`, 성능, 안정화 — 4~5일

| 항목 | 내용 |
|---|---|
| 작업 | `"browser"` 엔트리(`extension.web.ts`) + `WebWasmSqliteDriver`(`@sqlite.org/sqlite-wasm` + `VirtualFilePort` + 50MB/읽기전용FS 가드) + `@vscode/test-web` / COUNT 추정치·캐시 / keyset(>50k) / `RelativePattern`+`stat()` 외부 변경 감시 / CSV·JSON 내보내기 / ARIA·키보드 접근성 / `l10n`(한/영) / 벤치마크(`bench/results.md`) |
| 완료 조건 | 데스크톱 성능 예산 충족(`06` §9), `vscode.dev` 에뮬레이터에서 열기·조회·편집 통과, 외부 변경 배너 동작 |

## M5. 배포 및 패키징 — 1~2일

| 항목 | 내용 |
|---|---|
| 작업 | 아이콘 / README(스크린샷·GIF) / CHANGELOG / 듀얼 엔트리(`node` + `web` + `webview` + `wasm`) 단일 VSIX 패키징(< 6MB) / 데스크톱 3 OS + `vscode.dev` 수동 QA / (선택) Marketplace 게시 |
| 완료 조건 | 깨끗한 VS Code와 `vscode.dev` 사이드로드에서 전체 DoD 통과 |

## M6. 그리드 UX · 통합 셀 편집기 & FTS5 추정 보정 (v1.1) — 3~4일

| 항목 | 내용 |
|---|---|
| 목표 | 실사용 피드백(`memory.db`) 해소: 열·행 크기 조절, 말줄임·호버 프리뷰, 멀티라인 안전 편집기, FTS5 행 수 추정 보정 |
| 작업 | `estimateSqliteTableRows` 통합 버그 수정 / `GridLayoutModel`(`Int32Array` `precomputeGridMetrics` + `sliceVirtualWindow`·CJK Auto-fit·`Compact`/`Normal`/`Wrap`·개별 행 리사이즈) / `cellValueFormat` & `resolveEditSurface` / 통합 `CellInspector`(CodeMirror 6 멀티라인 편집·JSON Pretty·Word Wrap·우측/하단 도킹·라이브 추적·`dirty` 전환 보호) / `SUBSTR` 4KB BLOB 청크 뷰어 & 래스터 이미지(`<=5MB` 자동) 미리보기 / 사이드바 리사이저 / `.vscodeignore` `image/**` 정리 / Seam `2·4·5a~5c` TDD 테스트 |
| 산출물 | [11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md), [ADR-0006](../docs/adr/0006-variable-grid-layout-and-unified-cell-inspector.md) |
| 완료 조건 | 긴 문자열 말줄임·호버/드래그 조회, 열·행 리사이즈, 개행 손실 없는 멀티라인 편집 및 `>4KB` 낙관적 동시성 저장, 수 MB BLOB 클릭 무멈춤(4KB 청크·이미지 자동 미리보기), FTS5 `*_data` 실제 행 수 표시, `scripts/build-all.sh` 클린 통과 및 VSIX 재검증 |

## 전체 일정 요약

```
M0 ▓▓             2d
M1   ▓▓▓▓▓▓       5~6d
M2         ▓▓▓    2~3d
M3            ▓▓▓▓▓  4~5d
M4                 ▓▓▓▓▓ 4~5d
M5                      ▓▓ 1~2d
M6                        ▓▓▓▓ 3~4d
                          ─────────
                          약 21~27 작업일
```

## 우선순위 조정 규칙

일정이 빠듯할 경우 아래 순서로 2차로 이연할 수 있다(위에서부터).

1. `export.data` JSON 형식 및 대량 내보내기 편의 옵션 → 2차 (CSV 우선)
2. 쿼리 히스토리 UI → 2차
3. 키보드 단축키 커스터마이즈 → 2차

**절대 타협·축소 금지 항목**: M1 `worker_threads` 격리, 기본 `read-only`, WAL 안전 `globalStorageUri` **Snapshot Backup**, 원자적 `executeBatch` 트랜잭션, `SqlGuard` + Host 네이티브 모달, 낙관적 동시성, 3계층 SQLite 드라이버 계약 테스트.
