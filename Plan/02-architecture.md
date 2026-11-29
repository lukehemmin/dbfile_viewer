# 02. 아키텍처

이 문서는 `codebase-design` 용어 규약(**Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**)과 [GLOSSARY.md](../GLOSSARY.md) 도메인 어휘를 기준으로 설계를 기술한다.

## 1. 큰 그림과 Seam 구조

```mermaid
flowchart LR
  subgraph VS["VS Code Host (Node / Browser)"]
    direction TB
    V1["DbEditorProvider (v1: CustomReadonlyEditorProvider)"]
    V2["ConnectionPanel (v2: WebviewPanel)"]
    Router["ProtocolRouter (얇은 JSON 검증·라우팅)"]
    subgraph Deep["DatabaseSession & SessionEditor (깊은 Module)"]
      Session["DatabaseSession (조회·모드·취소)"]
      Editor["SessionEditor (회수 가능한 쓰기 핸들)"]
      Internals["내부 모듈: SqlGuard / QueryCompiler / RowKeyCodec / BackupGate / UndoStack"]
    end
    subgraph DriverSeam["내부 Engine Seam: DatabaseDriver + DriverFacets"]
      D1["NodeSqliteDriver (worker_threads, node:sqlite)"]
      D2["NodeWasmSqliteDriver (worker_threads, node-sqlite3-wasm)"]
      D3["WebWasmSqliteDriver (vscode.dev, @sqlite.org/sqlite-wasm)"]
      D4["PostgresDriver / MySqlDriver (v2 원격 확장)"]
    end
    subgraph HostPorts["외부 Host Ports Seam: SessionHostPorts"]
      P1["ConfirmationPort (네이티브 모달)"]
      P2["AuditSink (Output 채널)"]
      P3["BackupStoragePort (globalStorageUri)"]
      P4["ExternalChangeSource (RelativePattern + stat)"]
    end
  end
  subgraph WV["Webview (격리된 브라우저 컨텍스트)"]
    UI["Preact Views (SchemaTree / DataGrid / QueryEditor)"]
  end
  Source[("Database Source (로컬 파일 / 가상 FS / v2 원격 서버)")]

  V1 --> Router
  V2 --> Router
  Router --> Session
  Router --> Editor
  Session --> Internals
  Editor --> Internals
  Internals --> DriverSeam
  Internals --> HostPorts
  D1 --> Source
  D2 --> Source
  D3 --> Source
  D4 --> Source
  UI <--> Router
```

핵심 설계 원칙은 **깊은 `DatabaseSession` 모듈 하나가 모든 도메인 규칙·안전 불변식·방언 처리를 안쪽으로 흡수**하는 것이다. 호출자(`DbEditorProvider`, 향후 `ConnectionPanel`, 통합 테스트)와 Webview는 파일 경로, `rowid`, 백업 조건, `PRAGMA`, `SqlGuard` 순서를 알 필요가 없다.

## 2. Design It Twice 비교 및 채택 근거

핵심 인터페이스(`DatabaseSession` 및 엔진 seam)에 대해 서로 급진적으로 다른 3가지 대안을 병렬 설계해 비교한 결과는 다음과 같다.

| 비교 축 | 안 A: 최소 Command-Bus (`dispatch` / `subscribe` / `close` 3메서드) | 안 B: Capability-Faceted Ports & Adapters (`DatabaseSession` + `DriverFacets`) | 안 C: Typestate-Gated Facade (`DatabaseSession` + 회수 가능한 `SessionEditor`) | **채택안: 하이브리드 (B + C 결합)** |
|---|---|---|---|---|
| **Depth & Leverage** | Webview 브리지가 4줄로 최소이지만, 직접 호출자와 테스트가 매번 요청 유니언을 조립하고 `res.ok`를 좁혀야 함 | 모든 불변식을 한 곳에 모아 높은 Depth 확보. 다만 메서드가 단일 객체에 나열돼 `read-only` 시 쓰기 불가 보장이 런타임에만 있음 | 쓰기 메서드를 `SessionEditor`에만 두어 **컴파일 타임 + 실행 시점(epoch)** 양면에서 읽기 전용 쓰기를 차단 | **안 C의 `SessionEditor` 게이트** + **안 B의 조합형 `DriverFacets` & SDK형 Host Ports** 결합 |
| **Seam Placement** | 단일 `Driver.execute(DriverOp)`로 엔진 seam이 매우 얇으나, `RowCount`/`Backup` 확장 구분이 약함 | 핵심 관계형 계약과 선택적 `DriverFacets`를 분리해 원격 MySQL/Postgres가 파일 백업·감시를 강제 구현하지 않음 | `executeBatch` 대신 클로저 `transaction(tx)` 사용 시 `worker_threads` IPC와 충돌 위험 | **`executeBatch` 선언적 원자 배치**(워커 왕복 1회) + **`DriverFacets` 분리** |
| **Locality** | 검증·라우팅·도메인 규칙 모두 1곳 집중 | 동일 | 동일 | **모든 안전 불변식·직렬화·백업·Undo가 `DatabaseSession` 내부에 집중** |

**결론**: 외부 seam은 **`DatabaseSession` + 회수 가능한 `SessionEditor`**로 잘못된 상태 표현을 막고, 내부 엔진 seam은 **`DatabaseDriver` + 선택적 `DriverFacets` + 선언적 `executeBatch`**로 데스크톱 Worker RPC·웹 WASM·향후 원격 DB 서버를 모두 무리 없이 수용한다.

## 3. 모듈 구조 및 Seam 계약

### 3.1 외부 Seam: `DatabaseSession` & `SessionEditor` (`src/core/session.ts`)

| 대상 | 노출 인터페이스 | 불변식 및 숨겨진 복잡성 |
|---|---|---|
| `openDatabaseSession(source, driverFactories, ports, config?)` | `Promise<SessionResult<DatabaseSession>>` 반환 | 포맷/매직 헤더 검증, `Capabilities` 산출(`facets ∩ hostPorts`), 초기 `read-only` 설정, 외부 변경 감시 연결 |
| `DatabaseSession` | `getSnapshot`, `subscribe`, `listCatalog`, `getTableDetail`, `getPage`, `getRowCount`, `getCellText`, `getBlob`, `query`, `unlockEditing`, `lockReadOnly`, `refresh`, `cancel`, `exportData`, `close` | `subscribe()`는 현재 상태 스냅샷을 즉시 재생해 분할 에디터 동기화 보장; `query()`는 `RiskClass === 'safe'`만 허용; `getPage()`는 500행 상한과 `offset > 50,000` 자동 keyset 전환 적용 |
| `SessionEditor` (`session.editor`) | `isActive`, `updateRow(table, key, patches)`, `insertRows`, `deleteRows`, `executeSql`, `undo` | `unlockEditing()`(Host 모달 확인) 후에만 획득, `lockReadOnly()` 즉시 내부 `editEpoch` 증가로 기존 핸들 무효화; `CellPatch`가 `expected`를 구조적으로 강제; `CONFLICT` 시 최신 `currentRow` 자동 반환 |

### 3.2 내부 엔진 Seam: `DatabaseDriver` + `DriverFacets` (`src/core/driverPort.ts`)

- 실제 프로덕션 **Adapter**가 1차에 3개(`NodeSqliteDriver`, `NodeWasmSqliteDriver`, `WebWasmSqliteDriver`), 2차에 2개(`PostgresDriver`, `MySqlDriver`) 존재하므로 진정한 외부 교체 지점(**Seam**)이다.
- 핵심 계약은 `query`, `executeBatch`, `inspectCatalog`, `inspectTable`, `close` 5개로 제한하고, `snapshotBackup`, `cancellation`, `reload`, `rowCountEstimator`는 `DriverFacets`로 선택 부착한다. 상세 타입은 [03-sqlite-engine.md](./03-sqlite-engine.md)를 따른다.

### 3.3 외부 Host Ports Seam (`src/core/hostPorts.ts`)

`src/core/`는 `vscode` 모듈을 import하지 않고 아래 4개 SDK 스타일 포트만 주입받는다.

- **`ConfirmationPort`**: `confirmUnlockEditing`, `confirmLargeBackup` (`'backup' | 'skip' | 'cancel'`), `confirmDangerousSql` (`requireTypedName` 지원), `confirmUndo` — 4개 전용 메서드로 테스트 대역 작성을 단순화한다.
- **`AuditSink`**: 쓰기 완료·충돌·오류·취소 시 200자 절단 파라미터와 실행 시간 기록.
- **`BackupStoragePort`** *(선택)*: `globalStorageUri` 기반 백업 경로 할당, `Uint8Array` 저장, 보관 목록 관리. 원격 DB에서는 생략된다.
- **`ExternalChangeSource`** *(선택)*: `RelativePattern` 감시 + `stat()` 폴링, 자체 쓰기 억제 펜스(`suppressDuring`) 제공. 원격 DB에서는 생략된다.

### 3.4 얇은 Host 셸 및 `DatabaseSession` 내부 모듈

- **호출자 셸 (`src/host/`)**: `DbEditorProvider`(1차 `CustomReadonlyEditorProvider`), `ConnectionPanel`(2차 원격 연결 `WebviewPanel`), `ProtocolRouter`(비신뢰 Webview JSON 검증 및 `DatabaseSession` / `SessionEditor` 전달), `webviewHtml`(CSP/nonce 생성).
- **`DatabaseSession` 내부 숨김 모듈 (`src/core/internal/`)**:
  - `SqlGuard`: 주석·문자열 리터럴 제거 토크나이저, 다중 문장 `RiskClass` 분류, `WHERE` 없는 DML 영향 행 추정.
  - `DialectSqlBuilder`: 식별자 검증·방언별 쿼팅(`"` vs `` ` ``), 위치 바인딩(`?` vs `$1`), `NULL` 안전 동시성 술어(`IS ?`, `IS NOT DISTINCT FROM`, `<=>`), `offset > 50,000` keyset 변환.
  - `RowIdentity` & `RowKeyCodec`: `rowid` → 단일 PK → `WITHOUT ROWID` 복합 PK → `UNIQUE NOT NULL` 판별 및 불투명 `RowKey` 인코딩/디코딩.
  - `ResultSerializer` & `LazyHandleStore`: `BigInt`/`NaN`/`±Infinity` 변환, 4KB 초과 `TEXT` 절단(`CellHandle`), `BLOB` hex 미리보기(`BlobRef`), 키 기반 lazy 재조회 및 무키 질의 결과용 유한 LRU 캐시.
  - `WriteCoordinator`, `BackupCoordinator`, `UndoStack`, `CacheCoordinator`, `InFlightRegistry`.

## 4. 문서 모델: 왜 `CustomReadonlyEditorProvider`이고, 왜 dirty를 안 쓰는가

| 방식 | 파일 클릭 연동 | 탭/분할/복원 | 편집 | 1차 적합성 |
|---|---|---|---|---|
| `WebviewPanel` 단독 | ✗ | 부분 | 가능 | 2차 원격 DB 연결용(`ConnectionPanel`) |
| **`CustomReadonlyEditorProvider`** | ✓ | ✓ | **Host 경유 즉시 커밋 가능** | **1차 채택** ([ADR-0002](../docs/adr/0002-custom-readonly-editor-and-immediate-commit.md)) |
| `CustomEditorProvider` | ✓ | ✓ | dirty·Save·Revert 강제 | 2차 수동 트랜잭션 모드 도입 시 전환 |

- 1차 편집은 즉시 원자적 트랜잭션으로 커밋되므로 VS Code의 dirty(`●`) 상태와 `save`/`saveAs`/`revert`/`backup` 5개 껍데기 메서드를 만들지 않는다.
- 분할 에디터는 동일한 `DbDocument`(`DatabaseSession` 인스턴스 1개)를 공유하며, `subscribe()`의 초기 스냅샷 재생으로 모든 탭의 **Working Mode**와 백업 상태를 즉시 동기화한다.
- Webview 내 작성 중 SQL, 열린 탭, 스크롤 위치는 `retainContextWhenHidden` 대신 Webview `getState`/`setState`로 복원해 메모리를 절약한다.

## 5. 메시지 프로토콜 (`src/shared/protocol.ts`)

Extension Host와 Webview 사이의 유일한 전송 계약이다. 모든 요청은 반드시 성공/실패 응답을 반환하며, Webview는 절대 파일 경로(`fsPath`)나 원시 SQL 식별자 조립 권한을 받지 않는다.

```ts
export type RequestId = number;
export type WorkingMode = 'read-only' | 'editing';

export interface RelationRef {
  readonly catalog?: string;
  readonly schema?: string;
  readonly name: string;
}

export interface SortSpec {
  readonly column: string;
  readonly dir: 'asc' | 'desc';
}

export type FilterOp =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'startsWith' | 'isNull' | 'isNotNull';

export interface FilterSpec {
  readonly column: string;
  readonly op: FilterOp;
  readonly value?: CellInput;
}

export interface CellPatch {
  readonly column: string;
  readonly expected: CellValue | CellInput;
  readonly next: CellInput;
}

export type Req =
  | { readonly id: RequestId; readonly type: 'schema.list'; readonly forceRefresh?: boolean }
  | { readonly id: RequestId; readonly type: 'schema.detail'; readonly table: RelationRef }
  | {
      readonly id: RequestId; readonly type: 'table.page'; readonly table: RelationRef;
      readonly limit: number; readonly offset?: number; readonly cursor?: string;
      readonly orderBy?: readonly SortSpec[]; readonly filters?: readonly FilterSpec[];
    }
  | {
      readonly id: RequestId; readonly type: 'table.count'; readonly table: RelationRef;
      readonly filters?: readonly FilterSpec[]; readonly forceExact?: boolean;
    }
  | { readonly id: RequestId; readonly type: 'cell.get'; readonly handle: string }
  | { readonly id: RequestId; readonly type: 'blob.get'; readonly ref: string; readonly offset?: number; readonly length?: number }
  | { readonly id: RequestId; readonly type: 'row.update'; readonly table: RelationRef; readonly key: string; readonly patches: readonly [CellPatch, ...CellPatch[]] }
  | { readonly id: RequestId; readonly type: 'row.insert'; readonly table: RelationRef; readonly rows: readonly Readonly<Record<string, CellInput>>[] }
  | { readonly id: RequestId; readonly type: 'row.delete'; readonly table: RelationRef; readonly keys: readonly { readonly key: string; readonly expected?: Readonly<Record<string, CellValue | CellInput>> }[] }
  | { readonly id: RequestId; readonly type: 'sql.run'; readonly sql: string; readonly maxRows?: number }
  | { readonly id: RequestId; readonly type: 'request.cancel'; readonly targetId: RequestId }
  | { readonly id: RequestId; readonly type: 'mode.set'; readonly mode: WorkingMode }
  | { readonly id: RequestId; readonly type: 'edit.undo' }
  | {
      readonly id: RequestId; readonly type: 'export.data'; readonly format: 'csv' | 'json';
      readonly table?: RelationRef; readonly sql?: string;
      readonly filters?: readonly FilterSpec[]; readonly orderBy?: readonly SortSpec[];
    }
  | { readonly id: RequestId; readonly type: 'backup.openFolder' };

export type Evt =
  | { readonly type: 'session.state'; readonly state: SessionSnapshot }
  | { readonly type: 'table.countReady'; readonly table: RelationRef; readonly filterHash: string; readonly count: number; readonly exact: boolean }
  | { readonly type: 'file.changedExternally'; readonly mtime: number; readonly size: number }
  | { readonly type: 'sql.progress'; readonly targetId: RequestId; readonly rowsSoFar: number }
  | { readonly type: 'backup.created'; readonly backup: SnapshotBackupInfo }
  | { readonly type: 'log'; readonly level: 'info' | 'warn' | 'error'; readonly message: string };

export type ErrCode =
  | 'READ_ONLY'
  | 'NOT_EDITABLE'
  | 'CONFLICT'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'BACKUP_FAILED'
  | 'SQL_ERROR'
  | 'TABLE_NOT_FOUND'
  | 'HANDLE_EXPIRED'
  | 'INVALID_REQUEST'
  | 'IO_ERROR'
  | 'UNDO_UNAVAILABLE'
  | 'SESSION_CLOSED'
  | 'UNSUPPORTED';

export type Res<T = unknown> =
  | { readonly id: RequestId; readonly ok: true; readonly data: T }
  | { readonly id: RequestId; readonly ok: false; readonly error: { readonly code: ErrCode; readonly message: string; readonly detail?: unknown } };
```

## 6. 폴더 구조

```
dbfile_viewer/
├─ GLOSSARY.md
├─ docs/
│  ├─ adr/                         0001~0005 ADR
│  └─ research/                    01-sqlite-engines-and-vscode-apis.md
├─ Plan/                           01~10 계획서
├─ package.json                    듀얼 엔트리 ("main" + "browser")
├─ tsconfig.json
├─ esbuild.mjs                     4타깃 번들 (node host, worker, web host, webview)
├─ src/
│  ├─ extension.node.ts            데스크톱/Remote 엔트리 (Node 드라이버 팩토리 조립)
│  ├─ extension.web.ts             vscode.dev 엔트리 (Web WASM 드라이버 + VirtualFilePort 조립)
│  ├─ shared/
│  │  ├─ protocol.ts               Host <-> Webview 메시지 & 에러 코드
│  │  └─ sqlTypes.ts               CellValue, CellInput, RowKey 공통 타입
│  ├─ core/
│  │  ├─ session.ts                openDatabaseSession, DatabaseSession, SessionEditor
│  │  ├─ driverPort.ts             DatabaseDriver, DriverFacets, DriverBatchOp
│  │  ├─ hostPorts.ts              ConfirmationPort, AuditSink, BackupStoragePort, ExternalChangeSource
│  │  └─ internal/
│  │     ├─ sqlGuard.ts            토크나이저 기반 Risk Class 분류기
│  │     ├─ dialectSqlBuilder.ts   방언별 식별자 검증·쿼리·keyset 빌더
│  │     ├─ rowIdentity.ts         rowid / PK / WITHOUT ROWID 복합 PK / UNIQUE 판별
│  │     ├─ resultSerializer.ts    BigInt / NaN / 4KB TEXT / BLOB ref 직렬화
│  │     ├─ writeCoordinator.ts    직렬 쓰기 큐, Snapshot Backup, UndoStack, CacheCoordinator
│  │     └─ sqliteIntrospector.ts  3종 SQLite 드라이버 공통 스키마 추출기
│  ├─ drivers/
│  │  └─ sqlite/
│  │     ├─ nodeSqliteDriver.ts    node:sqlite + worker_threads + backup()
│  │     ├─ nodeWasmSqliteDriver.ts node-sqlite3-wasm + worker_threads + WAL 가드
│  │     ├─ sqliteWorker.ts        Node 워커 엔트리
│  │     └─ webWasmSqliteDriver.ts @sqlite.org/sqlite-wasm + instantiateWasm + VirtualFilePort
│  ├─ host/
│  │  ├─ dbEditorProvider.ts       CustomReadonlyEditorProvider
│  │  ├─ dbDocument.ts             DatabaseSession 수명주기 보유
│  │  ├─ protocolRouter.ts         비신뢰 Webview 요청 검증 & 라우팅
│  │  ├─ webviewHtml.ts            CSP + nonce + 자산 URI
│  │  └─ vscodePorts.ts            HostPorts 어댑터 (모달, Output, globalStorageUri, RelativePattern+stat)
│  └─ webview/
│     ├─ main.tsx                  Preact 마운트 + getState/setState
│     ├─ messageBus.ts             요청 id 매칭·타임아웃·취소
│     ├─ state/                    스토어·필터·페이지·탭 상태
│     ├─ views/                    SchemaTree.tsx, DataGrid.tsx, QueryEditor.tsx, CellDrawer.tsx, StatusBar.tsx
│     └─ styles.css                VS Code 테마 변수 전용
└─ test/
   ├─ unit/                        SqlGuard, Webview Preact jsdom 행동 테스트
   ├─ integration/                 DatabaseSession, 3종 Driver 계약 스위트, ProtocolRouter
   ├─ e2e/                         Desktop(@vscode/test-electron) + Web(@vscode/test-web)
   └─ fixtures/                    결정론적 .db 생성 스크립트
```

## 7. 주요 흐름

### 파일 열기

```mermaid
sequenceDiagram
  participant U as 사용자
  participant VS as VS Code
  participant P as DbEditorProvider
  participant S as openDatabaseSession
  participant D as DatabaseDriver
  participant W as Webview
  U->>VS: ".db 클릭"
  VS->>P: "openCustomDocument(uri)"
  P->>S: "openDatabaseSession(source, driverFactories, hostPorts)"
  S->>D: "적합 드라이버 선택 -> 헤더 검증 + foreign_keys=ON"
  alt "손상 파일 / 미지원 포맷 / 접근 오류"
    P->>W: "init-error (원인 + 경로 + 다시 시도 + Output 보기)"
  else "정상 열림"
    VS->>P: "resolveCustomEditor(doc, panel)"
    P->>W: "session.state (read-only, capabilities, warnings)"
    W->>P: "schema.list"
    P->>W: "CatalogNode[] 반환"
  end
```

### 셀 편집 (안전 게이트 + 낙관적 동시성 + 백업)

```mermaid
sequenceDiagram
  participant W as Webview
  participant R as ProtocolRouter
  participant E as SessionEditor
  participant H as ConfirmationPort
  participant B as BackupStoragePort
  participant D as DatabaseDriver
  W->>R: "row.update(table, key, patches)"
  alt "Working Mode가 read-only"
    R->>W: "READ_ONLY 에러 반환"
  else "editing 모드"
    R->>E: "updateRow(table, key, patches)"
    opt "세션 첫 쓰기 & supportsBackup"
      opt "파일 크기 > 100MB"
        E->>H: "confirmLargeBackup (백업/건너뛰기/취소)"
      end
      E->>B: "Snapshot Backup 생성 (실패 시 쓰기 중단)"
    end
    E->>D: "executeBatch (UPDATE ... WHERE key AND col IS ?)"
    alt "changes === 0"
      D-->>E: "롤백 후 현재 행 재조회"
      E->>W: "CONFLICT + currentRow 반환"
    else "changes === 1"
      E->>W: "갱신 행 + undoDepth + backupCreated"
    end
  end
```

## 8. 보안 및 격리 규칙

- **Webview 무권한 원칙**: Webview는 파일 시스템·Node·`vscode` 호스트 저장소를 모른다. 모든 경로·식별자 검증·백업·감사 로그는 Host만 다룬다.
- **최소 `localResourceRoots`**: `webview.options.localResourceRoots`에는 오직 `[vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')]`만 허용한다. Host 측 `.wasm` 파일(`out/wasm/`)은 Extension Host가 읽으므로 절대 `localResourceRoots`에 넣지 않는다.
- **CSP**: `default-src 'none'; script-src 'nonce-<random>'; style-src ${cspSource} 'nonce-<random>'; font-src ${cspSource}; img-src ${cspSource} data:;`. `unsafe-eval` 금지.
- **SQL 안전**: 테이블/컬럼 식별자는 캐시된 스키마로 존재 여부를 확인한 뒤 방언별 쿼팅을 적용하고, 모든 값은 바인딩 파라미터로 전달한다. `ATTACH`/`DETACH`/`PRAGMA writable_schema`는 1차에서 무조건 차단한다.
- **Host 네이티브 확인**: 편집 해제, 대용량 백업 선택, 위험 SQL 실행, Undo 실행은 Webview HTML 모달이 아니라 Extension Host의 VS Code 네이티브 모달로 확인한다.

## 9. 2차 원격 DB 서버 확장 지점 (MySQL / PostgreSQL)

2차 확장 시 변경이 필요한 영역과 재사용되는 영역을 명확히 분리한다.

- **변경 없음 (100% 재사용)**: `DatabaseSession`·`SessionEditor` 인터페이스, `ProtocolRouter`와 `src/shared/protocol.ts`, Preact Webview UI 전체(`SchemaTree` 카탈로그 트리, `DataGrid`, `QueryEditor`), `SqlGuard` 핵심 흐름, `AuditSink`, `ConfirmationPort`.
- **2차에 추가하는 어댑터**:
  1. `PostgresDriver` / `MySqlDriver`: `DatabaseDriver` 구현 + `CancellationFacet`(`pg_cancel_backend` / `KILL QUERY`) + `RowCountEstimatorFacet` 장착, `SnapshotBackupFacet`·`ReloadFacet` 생략(`supportsBackup: false`, `supportsFileWatch: false`).
  2. `PostgresDialect` / `MySqlDialect`: `DialectSqlBuilder`에 방언 테이블 등록(`$1` vs `?`, `IS NOT DISTINCT FROM` vs `<=>`, 카탈로그·스키마 탐색).
  3. `ConnectionPanel` & 연결 트리 뷰(`src/host/`): `vscode.SecretStorage`로 자격증명을 관리하고 `openDatabaseSession({ kind: 'server', ... })`를 호출해 `WebviewPanel`에 연결한다.
