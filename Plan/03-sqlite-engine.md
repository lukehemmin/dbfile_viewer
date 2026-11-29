# 03. SQLite 엔진 전략 및 Driver Seam

상세한 1차 출처 검증 근거와 버전 매트릭스는 [01-sqlite-engines-and-vscode-apis.md](../docs/research/01-sqlite-engines-and-vscode-apis.md)에 기록되어 있다.

## 1. 후보 엔진 비교

| 후보 | 실행 환경 | 네이티브 빌드 | WAL 지원 | `BigInt` | 취소 메커니즘 | 비고 |
|---|---|---|---|---|---|---|
| **`node:sqlite` (내장)** | Node `>= 22.13` (VS Code `1.101+`) | 불필요 | **완전 지원** | `setReadBigInts(true)` | `worker.terminate()` | **데스크톱/Remote 1순위**, VSIX 크기 0 증가 |
| **`node-sqlite3-wasm`** | Node `18+` (구버전 VS Code `1.90–1.100`) | 불필요 | **미지원** (VFS `iVersion=1`) | 자동 전환 | `worker.terminate()` | **데스크톱 레거시 폴백**, `.lock` 디렉터리 제약 |
| **`@sqlite.org/sqlite-wasm`** | 브라우저 Web Worker (`vscode.dev`) | 불필요 | **미지원** (`deserialize`) | 기본 지원 | `progress_handler` 타임아웃 | **`vscode.dev` 전용**, COOP/COEP 불필요 |
| `@vscode/sqlite3` | Node/Electron N-API | 플랫폼별 `.node` 필요 | 완전 지원 | 변환 주의 | 제한적 | OS/아키텍처별 VSIX 매트릭스 부담 |
| `better-sqlite3` | Node C++ 애드온 | Electron ABI별 재빌드 | 완전 지원 | `safeIntegers()` | 없음 | 배포 복잡도 높음(향후 선택적 고속 어댑터 후보) |
| `sql.js` | 브라우저/Node 메모리 | 불필요 | 미지원 | 수동 처리 필요 | 없음 | `@sqlite.org/sqlite-wasm` 대비 공식 유지보수/64비트 열위 |

## 2. 결정: 3계층 자동 선택 + M1부터 Worker 격리

단일 VSIX로 모든 OS·VS Code 버전·`vscode.dev`까지 포용하면서 WAL 호환성과 취소를 지키기 위해 런타임별로 드라이버를 자동 선택한다([ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)).

### Tier 1: `NodeSqliteDriver` (데스크톱/Remote 우선, VS Code `1.101+`)
- **탐지 및 호환성**:
  - `try { require('node:sqlite') } catch` 런타임 피처 탐지로 Electron `37.2.0–37.2.2`의 `No such binding: sqlite` 빌드 결함까지 안전하게 우회한다.
  - Node `26.11+` 클래스 개명을 반영해 `sqlite.Database ?? sqlite.DatabaseSync`를 사용한다.
  - VS Code `1.101–1.102`(Node `22.15.1`) 호환을 위해 생성자 옵션 `timeout`/`readBigInts` 대신 **`PRAGMA busy_timeout = 5000`**과 문장별 **`stmt.setReadBigInts(true)`**를 사용한다.
  - `sqlite.backup()`(`22.16+`)을 피처 탐지해 사용하고, 미지원 구버전 Node에서는 `VACUUM INTO`로 폴백한다.
- **필수 바인딩 규칙 (`sqlite3_bind_double` 함정)**:
  - `node:sqlite` C++ 바인딩은 모든 JS `number`를 정수 여부와 상관없이 `REAL`(`sqlite3_bind_double`)로 바인딩하고, 오직 JS `bigint`만 `sqlite3_bind_int64`로 바인딩한다.
  - 따라서 `rowid`, 정수 PK, 무타입 컬럼, 낙관적 동시성 `WHERE col IS ?` 조건의 정수 파라미터는 반드시 `BigInt`로 변환해 바인딩한다.
- **Worker 격리 (M1부터)**: `node:sqlite`는 `sqlite3_interrupt`를 제공하지 않으므로 전용 `worker_threads`에서 실행하고, 사용자 취소·타임아웃 시 `worker.terminate()` 후 새 워커를 띄워 `PRAGMA foreign_keys = ON`·`busy_timeout`을 재적용한다.

### Tier 2: `NodeWasmSqliteDriver` (데스크톱/Remote 레거시 폴백, VS Code `1.90–1.100`)
- **대상**: `node:sqlite`가 없거나 로드에 실패한 Node Extension Host.
- **제약 대응 (1차 출처 검증 기반)**:
  - **WAL 모드 불가**: VFS `iVersion=1`로 공유 메모리(`xShmMap`)가 없어 일반 WAL DB를 열 수 없다. 열기 전 헤더 바이트(18/19 = `2`) 또는 `-wal` 동반 파일 감지 시 `Capabilities.writable = false`, `walSupported = false`로 두고 *"WAL 모드 DB를 쓰려면 최신 VS Code(`1.101+`)로 업데이트하거나 체크포인트(`PRAGMA wal_checkpoint(TRUNCATE)`) 후 열어주세요"* 안내를 표시한다.
  - **`.lock` 디렉터리 제약**: `readOnly: true`에서도 공유 잠금을 위해 `${path}.lock` 디렉터리를 생성하므로, 읽기 전용 디렉터리에서는 `IO_ERROR` 안내 + 쓰기 가능 위치 복사 유도를 제공한다.
  - **수동 메모리 해제**: `FinalizationRegistry`가 없으므로 `db.close()` 및 명시적으로 생성한 `Statement`의 `stmt.finalize()`를 `finally` 블록에서 100% 정리한다. (`db.get()`은 미조회 시 `null` 반환.)
  - **Worker 격리**: `-DSQLITE_OMIT_PROGRESS_CALLBACK`으로 컴파일되어 있으므로 동일하게 `worker_threads` + `worker.terminate()`로 취소를 구현한다.

### Tier 3: `WebWasmSqliteDriver` (`vscode.dev` Web Extension Host, M4 구현)
- **엔진 및 로드**: `@sqlite.org/sqlite-wasm`의 `oo1`/`capi`를 직접 사용한다(deprecated된 `Worker1`/`Promiser1` 미사용).
- **WASM 바이너리 주입**: CJS 단일 번들에서 `import.meta.url`이 깨지고 `Module['wasmBinary']`는 소스상 읽히지 않으므로, `vscode.workspace.fs.readFile(Uri.joinPath(extensionUri, 'out', 'wasm', 'sqlite3.wasm'))`로 읽은 바이트를 **`Module['instantiateWasm']`** 훅으로 전달한다.
- **읽기/쓰기 왕복**: `VirtualFilePort`(`vscode.workspace.fs`)로 읽은 `Uint8Array`를 `sqlite3.wasm.allocFromTypedArray` + `sqlite3_deserialize(..., SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE)`로 열고, 트랜잭션 커밋 시 `sqlite3_js_db_export(db)` 결과를 `writeFile`로 저장한다(OPFS 및 COOP/COEP 불필요).
- **웹 안전 제약**:
  - `isWritableFileSystem(uri.scheme)`이 `false`이면 자동 `read-only`.
  - 권장 크기 상한 **50MB** 초과 시 경고 배너 + `read-only` 안내(메모리 보호).
  - WAL 모드 DB는 직접 읽기 미지원이므로 읽기 전용/체크포인트 안내 노출.
  - 타임아웃 취소는 `capi.sqlite3_progress_handler` 콜백 내 `performance.now()` 검사로 `SQLITE_INTERRUPT`를 유발한다.

### 공통 불변 규칙
- **외래키 강제 통일**: `node-sqlite3-wasm`은 기본 `ON`, 표준 SQLite는 버전/빌드마다 다를 수 있으므로 3종 드라이버 모두 연결·재시작 시 `PRAGMA foreign_keys = ON`(또는 `dbfile.sqlite.foreignKeys` 설정값)을 명시 실행한다.

## 3. `DatabaseDriver` + `DriverFacets` 인터페이스 (`src/core/driverPort.ts`)

`NodeSqliteDriver`와 `NodeWasmSqliteDriver`는 `worker_threads` 메시지 왕복 중 스레드 간 클로저 교착을 피하기 위해 단일 왕복 배치(`executeBatch`)를 사용한다.

```ts
export type DialectId = 'sqlite' | 'postgres' | 'mysql';
export type DriverId = 'node-sqlite' | 'node-wasm-sqlite' | 'web-wasm-sqlite' | 'postgres' | 'mysql';
export type DriverParam = null | number | bigint | string | Uint8Array;

export interface Capabilities {
  readonly writable: boolean;
  readonly walSupported: boolean;
  readonly supportsBackup: boolean;
  readonly supportsFileWatch: boolean;
  readonly supportsCancel: boolean;
  readonly maxRecommendedBytes: number | null; // Web: 50MB, Node: null
  readonly dialect: DialectId;
}

export interface DriverQueryOptions {
  readonly requestId: number;
  readonly signal: AbortSignal;
  readonly maxRows: number;                  // <= 500
  readonly inlineLimits: { readonly maxTextBytes: number; readonly blobPreviewBytes: number } | 'unbounded';
}

export interface DriverBatchOp {
  readonly readOnly: boolean;
  readonly preImageSelect?: { readonly sql: string; readonly params: readonly DriverParam[] };
  readonly statements: readonly {
    readonly sql: string;
    readonly params: readonly DriverParam[];
    readonly expectChanges?: number;         // 불일치 시 즉시 롤백 -> conflictIndex 반환
    readonly returningSql?: { readonly sql: string; readonly params: readonly DriverParam[] };
  }[];
}

export interface SnapshotBackupFacet {
  createSnapshot(storage: BackupStoragePort, source: FileSource): Promise<{ readonly backupUri: string; readonly bytes: number }>;
}
export interface CancellationFacet {
  cancel(requestId: number): Promise<{ readonly cancelled: boolean; readonly restarted: boolean }>;
}
export interface ReloadFacet {
  reload(): Promise<{ readonly capabilities: Capabilities; readonly notices: readonly SessionNotice[] }>;
}
export interface RowCountEstimatorFacet {
  estimateRowCount(table: RelationRef, signal: AbortSignal): Promise<number | null>;
}

export interface DriverFacets {
  readonly snapshotBackup?: SnapshotBackupFacet;
  readonly cancellation?: CancellationFacet;
  readonly reload?: ReloadFacet;
  readonly rowCountEstimator?: RowCountEstimatorFacet;
}

export interface DatabaseDriver {
  readonly id: DriverId;
  readonly capabilities: Capabilities;
  readonly notices: readonly SessionNotice[];
  readonly facets: DriverFacets;

  query(sql: string, params: readonly DriverParam[], opts: DriverQueryOptions): Promise<DriverQueryResult>;
  executeBatch(batch: DriverBatchOp, opts: { readonly requestId: number; readonly signal: AbortSignal }): Promise<DriverBatchResult>;
  inspectCatalog(signal: AbortSignal): Promise<readonly CatalogNode[]>;
  inspectTable(table: RelationRef, signal: AbortSignal): Promise<TableDetail>;
  close(): Promise<void>;
}
```

## 4. M0 스파이크 검증 체크리스트

| # | 검증 항목 | 통과 기준 |
|---|---|---|
| S-1 | 10MB / 100MB / 500MB DB 열기 (`node:sqlite`) | 500MB에서 3초 내 첫 쿼리 및 메모리 안정 |
| S-2 | WAL 모드 DB 열기·쓰기 (`node:sqlite` vs `node-sqlite3-wasm`) | `node:sqlite` WAL 쓰기 유실 없음; `node-sqlite3-wasm` WAL 감지 및 읽기 전용 폴백 확인 |
| S-3 | `executeBatch` 트랜잭션 롤백 + `worker.terminate()` 취소 | 중간 예외·중단 시 파일 원상 복구 및 워커 재시작 후 `foreign_keys = ON` 유지 |
| S-4 | 1MB BLOB 및 UTF-8 4KB 초과 TEXT 왕복 | 워커 측 절단 및 `blob.get`/`cell.get` 바이트 정확 일치 |
| S-5 | 64비트 정수(> 2^53) 및 `NaN`/`Infinity` | `BigInt` 정밀도 손실 없음, `node:sqlite` 정수 `BigInt` 바인딩으로 `IS ?` 일치 |
| S-6 | 동시 접근(`SQLITE_BUSY`) & `node-sqlite3-wasm` 읽기 전용 디렉터리 | 명확한 `IO_ERROR` 정규화 및 재시도 가능 |
| S-7 | `@sqlite.org/sqlite-wasm` CJS 번들 (`vscode.dev` 에뮬) | `esbuild` CJS 번들에서 `Module['instantiateWasm']` 로드 및 `deserialize`/`export` 왕복 성공 |
| S-8 | 패키징 (`vsce package`) | `.wasm` 자산 포함, 오프라인 VSIX 크기 < 6MB |
| S-9 | `CustomReadonlyEditorProvider` + Preact 최소 셸 | 더블클릭 → 테이블 목록 표시 및 `localResourceRoots` 제한 검증 |

검증 결과는 [09-risks-and-decisions.md](./09-risks-and-decisions.md)와 [ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)에 최종 기록한다.

## 5. 타입 매핑 및 경계 직렬화

SQLite 동적 타입(`typeof(col)`)과 JS/JSON 비호환 값을 `ResultSerializer`가 아래 규격으로 정규화한다.

| SQLite | 드라이버/Host | 전송 `CellValue` | UI 표현 |
|---|---|---|---|
| `NULL` | `null` | `null` | 회색 이탤릭 `NULL` |
| `INTEGER` (안전 범위 내) | `number` / `bigint` | `number` | 우측 정렬 숫자 |
| `INTEGER` (2^53 초과) | `bigint` | `{ $t: 'bigint', v: string }` | 우측 정렬 정수 문자열 |
| `REAL` (유한) | `number` | `number` | 우측 정렬 숫자 |
| `REAL` (`NaN` / `±Infinity`) | `number` | `{ $t: 'nan' }` / `{ $t: 'infinity', sign }` | 특수 배지(`NaN`, `∞`, `-∞`) |
| `TEXT` (<= 4KB UTF-8) | `string` | `string` | 이스케이프 텍스트 |
| `TEXT` (> 4KB UTF-8) | `string` (드라이버 절단) | `{ $t: 'text-truncated', preview, totalBytes, handle }` | 미리보기 + `전문 보기`(`cell.get`) |
| `BLOB` | `Uint8Array` (앞 32B 미리보기) | `{ $t: 'blob', bytes, previewHex, ref }` | `BLOB · 크기` + hex 미리보기 + 다운로드(`blob.get`) |

- `cell.get` / `blob.get` 요청 시 키가 있는 테이블 셀은 `RowKey`로 지연 재조회해 Host 메모리를 점유하지 않으며, 키가 없는 뷰나 직접 `sql.run` 결과의 대형 값은 세션 내 유한 LRU 캐시에서 조회한다(만료 시 `HANDLE_EXPIRED`).
