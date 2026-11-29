# 07. 테스트 전략 (TDD & Seam 기반)

본 문서의 테스트 설계는 **`tdd` 스킬 원칙**을 따른다.

- **내부 구현 결합 테스트 금지**: 내부 SQL 조립기(`dialectSqlBuilder`) 문자열 조합 테스트나 내부 협력자 모킹, 구현을 복제한 동어반복(tautological) 단언을 작성하지 않는다.
- **SQLite 모킹 금지**: 실제 SQLite 엔진 픽스처에 대해 공개 Seam 경계로 행동만 검증한다.
- **수직 슬라이스(Vertical Slice)**: 모든 기능을 한 번에 테스트하지 않고 `Red(실패 테스트) → Green(최소 구현) → 다음 슬라이스` 순환으로 한 Seam씩 전진한다.

## 1. 사전 합의된 5대 공개 Seam

| # | 테스트 Seam | 도구 | 검증 범위 (Catches) | 미검증 범위 (Misses) |
|---|---|---|---|---|
| **1** | **`DatabaseSession` / `SessionEditor`** | Vitest + 실제 SQLite | 읽기 전용 기본값, 잠금 해제/재잠금 epoch 무효화, 페이징·필터·정렬·keyset, `WITHOUT ROWID` CRUD, 낙관적 동시성(`CONFLICT`+`currentRow`), WAL 안전 백업(>100MB 3지선다), 50건 Undo 및 트리거/CASCADE 제외, 감사 로그 | VS Code UI 렌더링 및 실제 네이티브 모달 창 표시 |
| **2** | **`DatabaseDriver` 공유 계약 스위트** | Vitest (`NodeSqliteDriver`, `NodeWasmSqliteDriver`, `WebWasmSqliteDriver` + `InMemoryFilePort`) | 3종 어댑터 간 `BigInt` 정밀도(`node:sqlite` 정수 `BigInt` 바인딩 포함), `NaN`/`Infinity`, 1MB BLOB/4KB TEXT 절단, WAL 지원 vs 폴백 판별, `PRAGMA foreign_keys = ON` 일관성, `executeBatch` 롤백, 워커 재시작 취소, 백업 | 실제 `vscode.workspace.fs` 원격 가상 FS 네트워크 지연 |
| **3** | **`SqlGuard` 분류기** | Vitest (순수 함수) | 주석(`--`, `/* */`)·문자열 리터럴·식별자 따옴표 우회 시도, 다중 문장 최대 위험 등급, CTE 내 DML, `WHERE` 없는 DML/DDL·`ATTACH`·`writable_schema` 차단 | 실제 DB 스키마의 행 수 정확도(`DatabaseSession`에서 검증) |
| **4** | **`ProtocolRouter` & 직렬화 경계** | Vitest | 비신뢰 JSON 입력 검증(`INVALID_REQUEST`), 모든 요청의 응답 보장(타임아웃/취소 포함), 500행·4KB TEXT·BLOB `ref` 상한 강제, `SessionEditor` 게이트 | Webview iframe 실제 `postMessage` 직렬화 |
| **5** | **Webview Preact (`jsdom`) + 레이아웃/인스펙터 순수 Seam (`5a~5c`) + 최소 E2E** | Vitest+`jsdom` / `@vscode/test-electron` / `@vscode/test-web` | 그리드 상태 전이(정렬·필터·편집·키보드·ARIA), `GridLayoutModel` 가변 열·행, `CellInspector` 멀티라인 편집·초안 보호([11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md)), 데스크톱/웹 확장 활성화 스모크 | 세밀한 픽셀 레이아웃(수동 QA로 확인) |

> **v1.2 `Cell Reference` 신뢰성 테스트 계획(Seam 1·2·4 확장)**: `VIEW`·가상 테이블(`FTS5`/`RTREE`)·`WITHOUT ROWID` BLOB/장문 PK·`rowid` 가려진 테이블·대용량 SQL 쿼리(`>4 MB`) 5개 수직 슬라이스는 [12-lazy-cell-handle-reliability.md §4](./12-lazy-cell-handle-reliability.md#4-tdd-공개-seam-및-수직-슬라이스-계획-tdd)를 따른다.

## 2. 결정론적 픽스처 (`test/fixtures/`)

바이너리 `.db` 파일을 Git에 커밋하지 않고, `test/fixtures/build.ts` 스크립트로 재현 가능하게 생성한다.

| 픽스처 | 내용 |
|---|---|
| `basic.db` | `users`, `orders`, 외래키, 인덱스, 1,000행 |
| `types.db` | `NULL`, `INTEGER`(±2^53 초과 `BigInt`), `REAL`(`NaN`, `Infinity`, `-Infinity`), `TEXT`(한글·이모지·개행·10KB 장문), `BLOB`(1MB) |
| `edge.db` | `WITHOUT ROWID` 복합 PK 테이블, 단일 PK 테이블, `UNIQUE NOT NULL` 테이블, 식별자 없는 테이블, 뷰, 가상 테이블 |
| `cascade_triggers.db` | `AFTER INSERT/UPDATE` 트리거 테이블, `ON DELETE CASCADE` 부모·자식 테이블 |
| `wal.db` | WAL 저널 모드 + 미체크포인트 `-wal` 상태 포함 DB |
| `large.db` | 100만 행(약 100MB~500MB, CI 스킵·로컬 벤치/수동 테스트용) |

## 3. 필수 행동 테스트 케이스 체크리스트

### 안전성 및 백업 (최우선)
- [ ] 기본 `read-only`에서 `SessionEditor`는 `null`이며 쓰기 요청 시 `READ_ONLY` 반환, 파일 `mtime` 불변
- [ ] `lockReadOnly()` 호출 직후 기존에 보관해 둔 `SessionEditor` 참조로 쓰기 시 `READ_ONLY` 반환
- [ ] `WHERE` 없는 `UPDATE`/`DELETE`는 Host `confirmDangerousSql` 확인 없이 실행되지 않음
- [ ] `DROP TABLE`은 대상 테이블명 입력(`requireTypedName`) 일치 시에만 실행됨
- [ ] `ATTACH`/`DETACH`/`PRAGMA writable_schema`가 단독 또는 다중 문장에 섞여 있으면 전체 미실행(`BLOCKED`)
- [ ] 100MB 이하 첫 쓰기 전 `globalStorageUri`에 WAL 안전 **Snapshot Backup** 생성, 백업 실패 시 DB 무수정
- [ ] 100MB 초과 DB 첫 쓰기 시 `confirmLargeBackup` 3지선다(`backup` / `skip` / `cancel`) 동작
- [ ] `executeBatch` 도중 제약 조건 예외 발생 시 전체 원자적 롤백

### 식별자, 동시성, Undo, 취소
- [ ] **`WITHOUT ROWID` 복합 PK 테이블**: 인라인 수정·행 추가·삭제 성공 (`DatabaseDriver` 3종 공통)
- [ ] 식별자 없는 테이블·뷰 → `editable: false` 및 `NOT_EDITABLE` 거부
- [ ] 낙관적 동시성: 변경 전 기대값이 다르면 `CONFLICT` + 최신 `currentRow` 자동 반환, DB 미변경
- [ ] **`node:sqlite` 정수 `BigInt` 바인딩**: `INTEGER` 64비트 값 및 `NULL`(`IS ?`) 비교가 `REAL` 변환 오류 없이 정확히 일치
- [ ] 트리거 테이블 및 `ON DELETE CASCADE` 부모 테이블 삭제/수정 시 Undo 스택 미적재(제외 사유 반환)
- [ ] 단일 테이블 가역 수정 50건 초과 시 가장 오래된 Undo 엔트리 퇴거, DDL 실행 시 Undo 스택 초기화
- [ ] 3종 SQLite 드라이버 모두 열기 및 **워커 강제 종료 재시작(`cancel`) 후에도 `PRAGMA foreign_keys = ON` 유지**

### 직렬화, 프로토콜, `vscode.dev`
- [ ] `NaN`, `±Infinity`, 2^53 초과 `BigInt`, 10KB TEXT(4KB 절단 + `cell.get`), 1MB BLOB(`ref` + `blob.get`), 한글/이모지 왕복
- [ ] 모든 `ProtocolRouter` 요청은 에러/타임아웃/취소 시에도 응답 정산(`CANCELLED`), UI 스피너 고착 없음
- [ ] `WebWasmSqliteDriver`: 읽기 전용 `VirtualFilePort`(`isWritableFileSystem === false`)에서 `read-only` 강제
- [ ] `WebWasmSqliteDriver`: 50MB 초과 시 경고 + 읽기 전용 안내, `sqlite3_deserialize`/`export` 왕복 정확

### 그리드 UX, 통합 셀 편집기 및 추정 보정 (v1.1 — [11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md))
- [ ] `GridLayoutModel`: 열 드래그 클램핑, CJK 가중 Auto-fit, `Compact`/`Normal`/`Wrap` 행 높이, `precomputeGridMetrics`(`Int32Array`) + `sliceVirtualWindow` 이진 탐색
- [ ] `resolveEditSurface` & `CellInspector`: 개행(`\n`)/장문(>80자)/JSON/`text-truncated` 더블클릭 시 단일행 `<input>` 대신 `CellInspector` 오픈, `>4KB` 로드 완료 후 에디터 마운트, `NULL` 메타(`NULL` 표시), `Space` 토글 닫기, `Ctrl+Z` 입력창 가드
- [ ] `dirty` 상태 전환 가드 및 `hasPendingUnsentWork` (`CellInspector` 미저장 초안 포함 시 **External Change** 경고 배너)
- [ ] 대용량 BLOB 4KB 슬라이스(`offset > 0` 및 `length` 생략 포함), `ProtocolRouter`/`getBlob` 소수·`NaN`·음수 `INVALID_REQUEST` 거부, `<=5MB`/`>5MB` 이미지 자동·수동 미리보기
- [ ] SQLite FTS5 섀도 테이블(`*_data`)·음수/희소 `rowid`에서 `estimateSqliteTableRows`가 과대 추정·음수 반환 없이 실제 행 수(또는 `null` 후 `COUNT(*)`) 반환

## 4. CI (GitHub Actions)

```yaml
strategy:
  matrix:
    os: [ubuntu-latest, windows-latest, macos-latest]
steps:
  - npm ci
  - npm run typecheck
  - npm run compile
  - npm test                 # vitest (단위 + 통합 + 3종 Driver 계약 스위트 + jsdom)
  - npm run test:e2e         # @vscode/test-electron (xvfb-run on linux)
  - npm run test:web         # @vscode/test-web (linux runner에서 headless chromium 1회 실행)
  - npm run package          # vsix 생성 및 구성물 검증
```

- 커버리지 목표: `src/core/**`, `src/drivers/**`, `src/host/**` 공개 seam 기준 80% 이상.

### Windows CI 크로스플랫폼 테스트 규율 (실패 진단 반영)

GitHub Actions `CI` 워크플로([ci.yml](../.github/workflows/ci.yml), 실행 [`#46250490919`](https://github.com/lukehemmin/dbfile_viewer/actions/runs/46250490919))에서 `ubuntu-latest`·`macos-latest`는 40개 테스트 전량 통과했으나 `windows-latest`에서만 [driverContract.test.ts](../test/integration/driverContract.test.ts) 4건이 실패(`36 passed / 4 failed`)했다. 크로스플랫폼 재발을 막기 위해 아래 규율을 적용한다.

- **URI ↔ 파일 경로 변환 규율**: Windows에서는 `` `file://${filePath}` `` 문자열 조합과 `new URL(uri).pathname` 파싱이 드라이브 문자(`C:`)를 호스트로 해석하거나 `/C:/...` 선행 슬래시를 남겨 `ENOENT`·쓰기 실패(`driverContract.test.ts:106,108`)를 유발한다. Node 런타임과 테스트 픽스처 전반에서 반드시 `node:url`의 `pathToFileURL` · `fileURLToPath`를 사용한다.
  - 수정 대상: [nodeWorkerDriverBase.ts:53-55](../src/drivers/sqlite/nodeWorkerDriverBase.ts#L53-L55)(프로덕션 Windows `file://` 폴백 경로), [test/fixtures/build.ts](../test/fixtures/build.ts#L279-L309), [test/integration/driverContract.test.ts](../test/integration/driverContract.test.ts#L106-L114), [test/integration/protocolRouter.test.ts](../test/integration/protocolRouter.test.ts#L58)
- **Windows 파일 잠금(`EBUSY`) 방지 규율**: Windows 커널은 열린/종료 직전 SQLite 파일의 `unlink`를 거부한다.
  - 모든 세션 생성 테스트는 `try / finally`로 `await session.close()`를 보장해 앞선 단언 실패 시에도 워커 핸들이 남지 않게 한다(`edge.db` `EBUSY` 방지).
  - [test/fixtures/build.ts:24](../test/fixtures/build.ts#L24) `withTempDir`의 `fs.rmSync`에 `maxRetries: 10, retryDelay: 100` 옵션을 적용해 `worker.terminate()` 취소 테스트 직후 `wal.db` 해제 지연으로 인한 `EBUSY`를 방지한다.
  - (`#46256073059` 진단 반영) `node:sqlite`(`#62227`, `sqlite3_interrupt()` 미지원)에서 `worker.terminate()`는 실행 중인 동기 C++ 쿼리가 끝날 때까지 파일 핸들을 유지하므로, `NodeWorkerSqliteDriver`([nodeWorkerDriverBase.ts](../src/drivers/sqlite/nodeWorkerDriverBase.ts))가 모든 종료 중 워커(`terminatingWorkers`)를 추적하고 `close()`에서 `Promise.allSettled`로 OS 핸들 해제까지 대기해야 한다.
  - `session.cancel()`([session.ts](../src/core/session.ts))은 드라이버 취소를 먼저 실행해 워커 재기동 및 캐시 무효화가 누락되지 않게 하고, 취소 계약 테스트([driverContract.test.ts](../test/integration/driverContract.test.ts))의 재귀 CTE 반복 수는 `8_000_000`(50ms 후 취소, 1~2초 내 정리)으로 적정화한다.
- **검증 Seam**: 기존 **Seam 1**(`driverContract.test.ts`), **Seam 2**(`databaseSession.test.ts` — `resolveSqliteFilePath` Windows `file:///C:/...` 회귀 포함), **Seam 4**(`protocolRouter.test.ts`) 및 GitHub Actions `windows-latest` 매트릭스 전량 통과로 검증한다.

### Node 22 `node:sqlite` 런타임 호환 규율 (CI 실패 진단 반영)

GitHub Actions `CI` 워크플로([ci.yml](../.github/workflows/ci.yml), 실행 [`#46254542290`](https://github.com/lukehemmin/dbfile_viewer/actions/runs/46254542290))에서 `ubuntu-latest`(Node `v22.23.5`)의 [driverContract.test.ts](../test/integration/driverContract.test.ts#L263-L268) `NodeSqliteDriver` `wor_blob_pk` 0바이트 `BLOB` PK(`X''`) 조회가 `HANDLE_EXPIRED`로 실패(`45 passed / 1 failed`)하고, 기본 `fail-fast: true`로 인해 `windows-latest`·`macos-latest` 잡이 자동 취소(`cancelled`)되었다.

- **근본 원인 (Node.js `#67188`)**: `worker_threads`의 `postMessage` 구조화 복제가 0바이트 `Uint8Array`를 `new Uint8Array(new ArrayBuffer(0))`로 역직렬화하며, Node 22 `node:sqlite`는 0바이트 `ArrayBuffer`의 `nullptr` backing-store 포인터를 `sqlite3_bind_blob()`에 그대로 전달해 빈 `BLOB`(`X''`) 대신 **SQL `NULL`**로 오바인딩한다(VS Code 데스크톱 Electron/Node 22 런타임에서도 동일하게 영향받음).
- **워커 바인딩 규율**: `openNodeSqliteEngine`([sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts))의 모든 `stmt.all` · `stmt.run` 호출 직전에 `ArrayBuffer.isView(p) && p.byteLength === 0`인 파라미터를 **1바이트 non-null backing store를 가진 0길이 뷰**(`new Uint8Array(new ArrayBuffer(1), 0, 0)`)로 정규화해 항상 `X''`로 바인딩되도록 보장한다.
- **CI 매트릭스 수집 규율**: [ci.yml](../.github/workflows/ci.yml) `strategy.fail-fast: false`를 적용해 특정 OS에서 실패하더라도 `ubuntu-latest`·`windows-latest`·`macos-latest` 3개 OS 결과를 모두 끝까지 수집한다.

## 5. 수동 QA 체크리스트 (릴리스 전)

- [ ] Windows / macOS / Linux 데스크톱 및 `vscode.dev` 사이드로드에서 `.db` 열기·조회·편집 동작
- [ ] 500MB 파일(데스크톱)에서 첫 화면 3초 이내 및 100만 행 스크롤 무중단
- [ ] WAL 모드 DB 수정 후 DB Browser for SQLite / `sqlite3` CLI로 열어 정합성 확인
- [ ] 외부 프로세스에서 DB 수정 시 배너 표시(일반 상태 vs 인라인 편집 중 경고 문구 구분)
- [ ] 다크 / 라이트 / 고대비 테마 및 키보드 전용 탐색 확인
