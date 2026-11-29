# 12. 읽기 전용·특수 PK 테이블 및 대용량 쿼리 Cell Reference 신뢰성 설계 (v1.2 계획)

> **관련 결정**: [ADR-0007](../docs/adr/0007-read-addressable-lazy-cell-handles.md) (`Status: accepted` — **구현 및 검증 완료**) · **용어**: [GLOSSARY.md](../GLOSSARY.md) (**Row Key**, **Cell Value**, **Cell Reference**)

---

## 1. 문제 진단 (`diagnosing-bugs` Phase 1–3)

사용자가 왼쪽 스키마 트리에서 테이블·뷰를 연 **Table** 탭(및 대용량 `+ SQL 쿼리` 결과 탭)에서 `BLOB` 또는 `> 4 KB TEXT` 셀을 클릭했을 때, 우측 `CellInspector` 패널에 **`Ad-hoc BLOB handle expired; re-run query.`** (또는 `Ad-hoc result handle expired; re-run query.`) 오류가 즉시 발생하며 내용을 열람·다운로드할 수 없는 결함이다.

### 1.1 재현 결과 (Phase 1–2 확정 증상)

`DatabaseSession` 공개 Seam(`NodeSqliteDriver` 실제 `worker_threads` 실행)에 9개 시나리오를 통과시킨 결정론적 재현 결과는 다음과 같다.

| 재현 대상 | `editable` / `rowKey` 상태 | `getBlob(ref, { offset: 0, length: 64 })` | `getCellText(handle)` | 비고 |
|---|---|---|---|---|
| `assets` (일반 `INTEGER PK`) | `true` / `present` | **`OK(136B)`** | **`OK(5000B)`** | 기준 대조군 |
| `v_assets` (`VIEW`) | `false` (`view`) / 없음 | **`HANDLE_EXPIRED`** | **`HANDLE_EXPIRED`** | 좌측 트리 뷰 클릭 시 100% 발생 |
| `fts_docs` (`FTS5` 가상 테이블) | `false` (`virtual-table`) / 없음 | — | **`HANDLE_EXPIRED`** | `rowid` 존재하나 미활용 |
| `fts_docs_data` (`FTS5` 섀도) | `true` / `present` | `OK(3B)` | — | `rowid` 존재하여 정상 |
| `fts_docs_idx` (`WITHOUT ROWID`) | `true` / `present`(단건 예시 `pgno` 정수) | *1건 입력 시 `number`* | — | 다건/큰 `term` BLOB 시 `blob_pk_wor` 경로와 동일 |
| `blob_pk_wor` (`WITHOUT ROWID`, `BLOB PK`) | `true` / **`NULL_BUG`** | **`HANDLE_EXPIRED`** | **`HANDLE_EXPIRED`** | `EditableRow.key`에 `null` 누수 |
| `text_pk_wor` (`WITHOUT ROWID`, `>4KB TEXT PK`) | `true` / **`NULL_BUG`** | **`HANDLE_EXPIRED`** | — | `EditableRow.key`에 `null` 누수 |
| `rowid_shadow` (`rowid TEXT` 컬럼, 키 없음) | `false` (`no-unique-key`) / 없음 | **`HANDLE_EXPIRED`** | **`HANDLE_EXPIRED`** | `_rowid_`/`oid` 미탐색 |
| `adhoc_sql_5mb_blob` (`SELECT` `5 MB` BLOB) | SQL 쿼리 결과 | **`HANDLE_EXPIRED`** | — | `4 MB` 스필 상한 초과로 즉시 `evicted` |

> 오류 메시지는 [session.ts:808](../src/core/session.ts#L808) 및 [session.ts:865](../src/core/session.ts#L865)의 하드코딩 문자열과 100% 일치한다.

### 1.2 근본 원인 및 연쇄 결함 분석

핵심 원인은 **쓰기 안전 식별자(`TableEditability` / Row Key)와 읽기 전용 셀 조회 위치 정보(Cell Reference)를 단일 `rowKey`로 혼용**한 데 있다.

1. **`getPage()` 스필 상한 `0` + `rowKey === null` 즉시 `evicted` 발급**:
   - [session.ts:630-636](../src/core/session.ts#L630-L636)의 `getPage()`는 `driver.query()` 호출 시 `retainSpilloverBytes`를 전달하지 않아 기본값 `0`으로 실행된다 ([resultSerializer.ts:149](../src/core/internal/resultSerializer.ts#L149)).
   - 그 결과 `extractRowKeyAndCells`([session.ts:510-558](../src/core/session.ts#L510-L558))가 `rowKey = null`을 반환하면, [resultSerializer.ts:258-312](../src/core/internal/resultSerializer.ts#L258-L312)는 `src: 'cache'` · `cacheId: 'evicted'` 토큰을 발급한다. 즉 캐시에 바이트를 한 번도 넣지 않은 채 만료 토큰을 내려주어 **열자마자 클릭해도 100% 실패**한다.
2. **가상 테이블·`rowid` 가려진 테이블의 읽기 주소 미활용**:
   - [sqliteIntrospector.ts:327-328](../src/core/internal/sqliteIntrospector.ts#L327-L328)는 `kind === 'table' && !rowidShadowed`일 때만 `hasRowid`를 검사한다. `FTS5`/`RTREE` 가상 테이블은 편집만 금지(`virtual-table`)될 뿐 SQLite `rowid` 조회가 가능하며, `rowid` 컬럼이 사용자 컬럼에 가려진 테이블도 `_rowid_`·`oid` 별칭이 남아 있을 수 있으나 전혀 탐색하지 않는다.
3. **`WITHOUT ROWID` `BLOB`/`>4KB TEXT` PK의 `Row Key` 실패 및 `null` 누수**:
   - [rowIdentity.ts:133-150](../src/core/internal/rowIdentity.ts#L133-L150)의 `driverCellToKeyScalar`는 `$k === 'blob'`에서 `cell.spilledBody`를 요구하고(`getPage`에서는 항상 `undefined`), `$k === 'text-truncated'` 분기는 아예 없다.
   - 설상가상으로 [session.ts:670](../src/core/session.ts#L670)에서 `parsed.key as RowKey`로 강제 캐스팅해 `EditableRow.key === null`이 그대로 UI/편집 경로로 누수된다.
   - [session.ts:1883-1912](../src/core/session.ts#L1883-L1912)의 `buildMultiKeySelect` 역시 `scalar.t === 'u'`(BLOB PK)를 누락해 `else params.push(null)`로 바인딩한다.
4. **진단 중 함께 확인된 3가지 숨은 결함**:
   - **형제 대용량 BLOB 동반 로드**: [session.ts:819](../src/core/session.ts#L819)의 `getCellText`가 단일 컬럼 대신 `compileSelectRowByKey`로 행 전체 컬럼을 `inlineLimits: 'unbounded'`로 조회해, 같은 행의 40 MB 무관 BLOB 컬럼까지 IPC로 끌어온다.
   - **0바이트 BLOB 검증 실패 위험**: SQLite `node:sqlite`에서 0바이트 `BLOB`(`X''`)에 `SUBSTR(col, 1, 1)`을 호출하면 `null`이 반환되어 순진한 비널(head non-null) 검증 시 정상 0바이트 `BLOB`을 만료로 오판한다.
   - **Ad-hoc SQL `4 MB` / `8 MB` 한도 및 오해 유발 문구**: [session.ts:950](../src/core/session.ts#L950)·[session.ts:1644](../src/core/session.ts#L1644)의 `4 MB` 캡과 [LazyHandleStore](../src/core/internal/resultSerializer.ts#L66-L116)의 `8 MB` RAM 상한을 넘기면 즉시 만료되며, 테이블 탭에서도 *"Ad-hoc ... re-run query."* 문구가 그대로 노출된다.

### 1.3 검증 가능한 가설 순위 (Phase 3)

| 순위 | 가설 | 반증 가능한 예측 (Prediction) |
|---|---|---|
| **H1** | `VIEW`·가상 테이블·`rowid` 가려진 테이블에서 `rowKey === null`인데 `getPage`가 `retainSpilloverBytes = 0`으로 `cacheId: 'evicted'`를 발급한다. | 읽기 전용 `rowAddressColumn` 프로젝션 + 키 없는 결과의 CTE 재조회를 도입하면 `v_assets`, `fts_docs`, `rowid_shadow`의 `HANDLE_EXPIRED`가 모두 사라지고 `OK(...)`가 된다. |
| **H2** | `WITHOUT ROWID`의 `BLOB` / `>4 KB TEXT` PK는 `getPage` 스필 부재와 `driverCellToKeyScalar` 누락 때문에 `rowKey: null`이 된다. | 키 컬럼에 한정해 `64 KiB` 스필(`retainSpilloverColumns`)을 허용하고 `driverCellToKeyScalar`·`buildMultiKeySelect`를 보강하면 `blob_pk_wor`, `text_pk_wor`의 `NULL_BUG`와 `HANDLE_EXPIRED`가 동시에 사라지고 수정/삭제까지 동작한다. |
| **H3** | ad-hoc SQL에서 `>4 MB` 단일 또는 `>8 MB` 누적 BLOB은 8 MiB RAM 캐시를 초과하거나 담기지 못해 즉시 만료된다. | 안전한 읽기 쿼리(`SELECT`/`WITH`/`VALUES`)에 `LazyCellResolver` CTE 슬라이싱을 연결하면 `5 MB`/`50 MB` BLOB 조회 시 전체를 RAM에 적재하지 않고 `4 KB` 청크가 통과한다. |
| **H4** | 키 없는 테이블/뷰에서 외부 행 이동·삭제나 `randomblob()` 재실행 시 재조회만 하면 엉뚱한 행 데이터를 조용히 반환할 수 있다. | `(typeof, totalBytes, headBytes, tailBytes[, sha256])` 검증을 걸면 행 삭제/변경·비결정적 식에서 정확히 `HANDLE_EXPIRED`로 차단된다. |
| **H5** | 0바이트 `BLOB`(`X''`) 키·값은 `SUBSTR(col, 1, 1)`이 `null`을 반환해 일반 `head` 비교에서 깨진다. | `totalBytes === 0`일 때 `len === 0`과 비문자열 여부를 검증하는 전용 가드를 두면 0바이트 `BLOB` PK/값이 통과한다. |

---

## 2. Design It Twice 아키텍처 비교 (`codebase-design`)

### 2.1 문제 제약 & 의존성 분류 (`DEEPENING.md`)

- **외부 제약**: Host ↔ Webview 프로토콜(`src/shared/protocol.ts`), UI(`CellInspector`, `DataGrid`), `DatabaseSession` 공개 시그니처 무변경; 읽기 전용 관계의 쓰기 안전(`NOT_EDITABLE`) 엄수; `vscode.dev` `50 MB` 메모리 프로파일 내 동작; SQLite 외 2차 원격 DB(PostgreSQL·MySQL) 호환([ADR-0003](../docs/adr/0003-db-agnostic-session-and-faceted-driver-seams.md)).
- **의존성 분류**:
  1. **In-process**: `LazyCellResolver`(토큰 코덱·LRU·지문 검증), `rowIdentity`, `dialectSqlBuilder`, `sqliteIntrospector`, `SqlGuard` → 별도 포트 없이 `DatabaseSession` 내부에 깊게 통합.
  2. **Local-substitutable**: 3종 SQLite 드라이버(`NodeSqliteDriver`, `NodeWasmSqliteDriver`, `WebWasmSqliteDriver`) → 기존 `DatabaseDriver` Seam 재사용 및 실제 SQLite 픽스처로 통합 검증.
  3. **Remote-but-owned (v2)**: `PostgresDriver`(`ctid`), `MySqlDriver` → 동일 `DatabaseDriver` / `SqlDialectSpec` Seam 뒤에 수용.

### 2.2 후보 대안 비교 (3인 병렬 설계 결과)

| 비교 항목 | Option A — 최소 Seam + `LazyHandleStore` 확장 | Option B — 통합 3계층 `LazyCellResolver` | Option C — `DatabaseDriver` 메서드 확장 + 디스크 스필 | **채택: Hybrid (A + B)** |
|---|---|---|---|---|
| **Seam 변경 폭** | `TableDetail` +1, `DriverQueryOptions` +1 (외부 무변경) | `TableDetail` +1, `DriverQueryOptions` +2, `DriverCell` +1 | `DatabaseDriver` 신규 2메서드 + 1 Facet + Worker RPC 확장 | **Option B 수준 최소 선택 필드 (외부/프로토콜 무변경)** |
| **Depth / Locality** | 중 (캐시·예산·지문 로직이 `session.ts`/`resultSerializer.ts`에 분산) | **최상** (`LazyCellResolver` 단일 깊은 **Module** 집중) | 상 (드라이버 쪽으로 이동) | **최상 (`LazyCellResolver` 집중, `session.ts` 슬림화)** |
| **`50 MB` BLOB 초기 스캔** | 전수 `sha256` 계산 비용 잔존 | `maxHashBytes` 상한 + `tailBase64`로 초기 스캔 경량화 | 디스크 256 MiB 덤프 + `sha256` 비용 | **`maxHashBytes` + `tailBase64` 경량 지문** |
| **`vscode.dev` (`50 MB`) 적합성** | 고정 8 MiB 캡 | **`desktop` ↔ `web-50mb` 자동 예산 전환** | 브라우저 RAM `64 MiB` 제한 | **환경별 예산 자동 전환** |
| **v2 원격 DB 부담** | 최소 (방언 SQL 헬퍼만 추가) | 최소 (`SqlDialectSpec` + 선택적 `rowAddressColumn`) | 높음 (원격 드라이버마다 슬라이스·스필 구현 강제) | **최소 (`SqlDialectSpec` + 선택적 `rowAddressColumn`)** |
| **구현/유지보수 리스크** | 0바이트 `BLOB`·초대형 해시 보완 필요 | `randomblob()` 대용량 시 fail-closed | OS 임시 폴더 권한/정리 리스크 | **낮음 (읽기 전용 실패 안전 설계)** |

### 2.3 채택 아키텍처: 3계층 해소 파이프라인

```mermaid
flowchart TD
    Req["getCellText(handle) / getBlob(ref, slice)"] --> Decode["토큰 디코드 & 입력 검증 (INVALID_REQUEST)"]
    Decode --> T0{"Tier 0: Hot RAM LRU / 정렬 윈도우 캐시 적중?"}
    T0 -- "예 (소형 캐시 또는 인접 4KB 청크)" --> Ok["안전 응답 반환"]
    T0 -- "아니오" --> T1{"Tier 1: 키 또는 rowAddressColumn 존재? (Row Key / rowid / _rowid_ / oid / ctid)"}
    T1 -- "예" --> Q1["단일 컬럼 점 조회 / 방언별 SUBSTR·LENGTH 실행"]
    T1 -- "아니오" --> Safe{"SqlGuard 재실행 안전? (safe & SELECT/WITH/VALUES & 등록 유효)"}
    Safe -- "아니오 (PRAGMA / RETURNING / 퇴거)" --> Exp1["HANDLE_EXPIRED (맥락별 안내 문구)"]
    Safe -- "예" --> Q2["Tier 2: 위치 기반 CTE 래핑 재실행 (LIMIT 1 OFFSET rowOffset)"]
    Q1 --> Verify{"무결성 지문 일치? (typeof, totalBytes, headBytes, tailBytes, 전체 sha256)"}
    Q2 --> Verify
    Verify -- "불일치 (행 삭제·이동·randomblob 드리프트)" --> Exp2["HANDLE_EXPIRED (fail-closed 차단)"]
    Verify -- "일치" --> CacheUpdate["소형 결과 또는 64KB/256KB 정렬 윈도우 LRU 적재"]
    CacheUpdate --> Ok
```

---

## 3. 모듈 인터페이스·불변식·구현 변경 명세

### 3.1 유지되는 외부 경계 (`Zero Breaking Changes`)

- [session.ts](../src/core/session.ts) 공개 **Interface**: `getPage`, `getCellText`, `getBlob`, `query`, `SessionEditor` 메서드 시그니처 불변.
- [protocol.ts](../src/shared/protocol.ts), [protocolRouter.ts](../src/host/protocolRouter.ts), Webview UI ([CellInspector.tsx](../src/webview/views/CellInspector.tsx), [DataGrid.tsx](../src/webview/views/DataGrid.tsx)) 계약 불변.

### 3.2 추가·수정되는 내부 Seam 및 타입

#### A. [sqlTypes.ts](../src/shared/sqlTypes.ts) (`TableDetail` +1 선택 필드)
```ts
export interface TableDetail {
  // ...기존 필드 유지...
  /**
   * 읽기 전용 관계(가상 테이블의 'rowid', rowid 가려진 테이블의 '_rowid_'/'oid',
   * PostgreSQL 키 없는 힙 테이블의 'ctid')에서 점 조회용으로 SELECT 가능한 숨김 행 주소 컬럼.
   * 편집 가능 여부(editability)나 Row Key에는 절대 영향을 주지 않는다.
   */
  readonly rowAddressColumn?: string;
}
```

#### B. [driverPort.ts](../src/core/driverPort.ts) (`DriverQueryOptions` / `DriverCell` 확장)
- `DriverQueryOptions`:
  - `readonly retainSpilloverColumns?: readonly string[];` — 지정 시 해당 컬럼(예: `getPage()`의 키 컬럼)에만 `retainSpilloverBytes`를 적용하고 나머지 비키 대용량 `BLOB`은 `0 B`로 유지한다. 생략 시 기존 `query()` 전체 적용 동작을 유지한다.
  - `readonly maxHashBytes?: number;` — 초기 페이지/쿼리 스캔 시 전수 SHA-256 해시를 계산할 최대 바이트 상한(초과 시 `contentHash: null` + 32B `tailBase64`만 계산).
  - `readonly readOnly?: boolean;` — Tier 2 재조회 실행 시 어댑터가 읽기 전용 트랜잭션 경계를 적용할 수 있는 힌트.
- `DriverCell` (`text-truncated` / `blob`):
  - `readonly contentHash: string | null;`
  - `readonly tailBase64?: string;` — `totalBytes`가 미리보기 길이를 초과할 때 끝 32바이트를 담아 대용량 청크 지문 검증에 사용.

#### C. `src/core/internal/lazyCellResolver.ts` *(신규, `LazyHandleStore` 승계 · 깊은 Module)*
- **환경별 메모리 예산 (`LazyCellMemoryBudget`, `Capabilities.maxRecommendedBytes` 기준 자동 분기)**:

| 예산 항목 | Desktop (`maxRecommendedBytes === null`) | Web (`vscode.dev`, `50 MB` 프로파일) | 목적 |
|---|---|---|---|
| `maxLruBytes` | `8 MiB` | `2 MiB` | Tier 0 바이트 + 슬라이스 윈도우 총량 상한 |
| `maxQuerySources` | `64`건 | `32`건 | 등록된 `QuerySource` LRU 상한 |
| `keySpilloverBytes` | `64 KiB` | `64 KiB` | `WITHOUT ROWID` BLOB/장문 PK `Row Key` 확보 상한 |
| `wrappableSpilloverBytes` | `256 KiB` | `128 KiB` | 재실행 가능 SQL 쿼리 결과의 RAM 적재 상한 |
| `ephemeralSpilloverBytes` | `4 MiB` | `1 MiB` | `PRAGMA`/`RETURNING` 등 비재실행 쿼리 RAM 상한 |
| `sliceWindowBytes` | `256 KiB` | `64 KiB` | Tier 2 청크 조회 시 정렬 윈도우 캐시 크기 |
| `maxFullHashBytes` | `4 MiB` | `2 MiB` | 초기 스캔 시 전체 SHA-256 계산 상한 (`>상한`은 head+tail) |
| `maxFullMaterializeBytes` | `64 MiB` | `16 MiB` | `getCellText`/`length` 생략 전체 다운로드 방어 상한 |

- **외부 토큰 포맷 (`v: 2`, 불투명 Base64URL — `CellHandle` / `BlobRef` 내부 구조)**:
  - `src: 'key'` (`table` + `kind: 'text'|'blob'` + `keyKind` + `keyCols` + `keyVals` + `column` + `fingerprint`) — 편집 `Row Key` **또는** 읽기 전용 `rowAddressColumn`으로 O(log N) 점 조회.
  - `src: 'query'` (`sourceId` + `rowOffset` + `colIndex` + `cacheId?` + `origin: 'table-view' | 'sql-query'` + `fingerprint`) — 세션 로컬 `sourceId` 매핑으로 **원시 SQL 문자열이나 바인드 파라미터는 Webview로 일절 전송하지 않음**.
  - **역호환**: `decodeRefPayload`는 기존 v1 테스트/호출의 `'table'` / `'cache'` 형태도 안전하게 거부 또는 정규화하며, 음수/비정수 `totalBytes`·`rowOffset`·`colIndex`는 `INVALID_REQUEST`로 차단한다.
- **`extractCellFingerprint(token)`**: `dialectSqlBuilder.ts`의 낙관적 동시성(`compileOptimisticColumnPredicate`)이 토큰 인코딩 내부를 직접 알지 않도록 지문만 추출하는 순수 헬퍼 제공 (`sha256 === null`일 때는 `totalBytes + headBase64 + tailBase64` 또는 `LENGTH`/`SUBSTR` 비교로 보완).

### 3.3 보안·정합성·오류 메시지 불변식

1. **쓰기 권한 불변**: `TableDetail.rowAddressColumn`이 존재해도 `editability.editable === false`인 뷰·가상 테이블·키 없는 테이블의 `ReadOnlyRow`에는 `key`가 생기지 않으며 `SessionEditor` 쓰기는 항상 `NOT_EDITABLE`로 거부된다.
2. **안전한 `EditableRow.key` 보장**: `getPage()`는 `detail.editability.editable && capabilities.writable`일지라도, 페이지 내 한 행이라도 `64 KiB` 초과 PK 또는 레거시 SQLite nullable PK의 `NULL` 값 때문에 유효한 `Row Key`를 만들지 못하면 해당 페이지를 `editable: false, nonEditableReason: 'no-unique-key'`로 안전 강등한다(`null as RowKey` 영구 추방).
3. **방어적 SQL 재실행 게이트**: `registerResultSet`은 `SqlGuard`가 `riskClass === 'safe'` 및 `leadingKeyword ∈ {'SELECT', 'WITH', 'VALUES'}`로 판별한 단일 문장 또는 내부 `compilePageQuery` SELECT만 `reexecutable: true`로 등록한다. `PRAGMA`, `EXPLAIN`, `INSERT`/`UPDATE`/`DELETE ... RETURNING`은 절대 재실행하지 않고 Tier 0 캐시 전용으로만 다룬다.
4. **CTE 래핑 방언 견고성**:
   - SQLite 테스트를 통해 검증된 `WITH "__dbv_src" ("__dbv_c0", ...) AS (\n<sql>\n)` 형식을 사용한다 (`SELECT ... FROM (...) AS q(c0)` 문법은 SQLite 파서 오류 유발).
   - 끝 세미콜론(`;`)을 제거하고 closing `)` 앞에 줄바꿈을 강제해 trailing `--` 주석이 괄호를 삼키지 않게 한다.
   - `MySQL`에서 내부 `ORDER BY`만 있고 `LIMIT`이 없을 때 파생 테이블 순서가 무시되는 문제를 막기 위해 `LIMIT <rowOffset + 1>` 보완 또는 최상위 `LIMIT` 처리를 적용하고, 비별칭 중복 컬럼 `ER 1060` 시 명확한 `HANDLE_EXPIRED` 안내로 폴백한다.
   - 바깥쪽 `SUBSTR`/`OFFSET` 인자는 검증된 정수 리터럴로 방출해 원본 쿼리의 `?`/`$N` 파라미터 번호가 전혀 밀리지 않는다.
5. **무결성 검증 & `firstPageCache` 일관성**:
   - `SELECT` 단일 컬럼 조회 시 SQLite `TEXT`의 바이트 길이 오차를 막기 위해 `LENGTH(CAST(c AS BLOB))`·`SUBSTR(CAST(c AS BLOB), ...)`를 사용하고 `typeof(c)`로 타입 드리프트를 검증한다.
   - **0바이트 `BLOB` 규칙**: `totalBytes === 0`이면 `len === 0`이고 `headCell`이 `string`이 아닌 경우(`null` 또는 빈 `BLOB`)를 정상 통과시키고 `NULL`(`len === null`)이나 빈 `TEXT`는 거부한다. 또한 Node 22 `node:sqlite`(Node.js `#67188`)에서 `worker_threads` 경유 0바이트 `Uint8Array`가 `NULL`로 오바인딩되는 문제를 막기 위해 [sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts)가 1바이트 non-null backing store의 0길이 뷰(`new Uint8Array(new ArrayBuffer(1), 0, 0)`)로 파라미터를 정규화한다.
   - `query` 기반(`src: 'query'`) 핸들을 포함하는 `TablePage`는 `CacheCoordinator.firstPage`에 넣지 않아 탭 전환/페이지 재방문 시 퇴거된 `sourceId`가 재공급되지 않게 한다.
6. **맥락별 오류 메시지 분리**:

| 상황 | 오류 코드 | 메시지 |
|---|---|---|
| 테이블/뷰 탭에서 행 삭제·이동·갱신 또는 캐시 만료 | `HANDLE_EXPIRED` | `Cell data changed or expired; refresh table view.` |
| SQL 쿼리 탭에서 대용량 비결정적(`randomblob`)·재실행 불가(`PRAGMA`/`RETURNING`)·퇴거 | `HANDLE_EXPIRED` | `Query result cell handle expired or value changed; re-run query.` |
| 잘못된/변조된 핸들 또는 비정상 `offset`/`length` | `INVALID_REQUEST` | 기존 검증 메시지 유지 |

### 3.4 파일별 수정 계획 (승인 후 착수 대상)

| 파일 | 변경 요지 |
|---|---|
| [sqlTypes.ts](../src/shared/sqlTypes.ts) | `TableDetail.rowAddressColumn?: string` 추가 (읽기 전용) |
| [driverPort.ts](../src/core/driverPort.ts) | `DriverQueryOptions.retainSpilloverColumns`, `maxHashBytes`, `readOnly` 및 `DriverCell.tailBase64` / `contentHash: string \| null` |
| [sqliteIntrospector.ts](../src/core/internal/sqliteIntrospector.ts) | `kind === 'virtual-table'` 또는 `rowidShadowed`일 때 `['rowid', '_rowid_', 'oid']` 순차 탐색 → `rowAddressColumn` 기록 |
| [portableEncoding.ts](../src/core/internal/portableEncoding.ts) & [resultSerializer.ts](../src/core/internal/resultSerializer.ts) | `shapeRawValueForDriver`의 `maxHashBytes` + `tailBase64` 지원; `LazyHandleStore`를 `lazyCellResolver.ts`로 흡수/단순화 |
| [rowIdentity.ts](../src/core/internal/rowIdentity.ts) | `driverCellToKeyScalar`에 `text-truncated(spilledBody)` & empty `BLOB` 분기 보강, `resolveReadAddressColumn` 추가 |
| [dialectSqlBuilder.ts](../src/core/internal/dialectSqlBuilder.ts) | `CompiledPageQuery`의 `baseSql`/`baseParams` + 읽기 주소 프로젝션(`__dbv_rowid`); `compileSelectCellByKey`, `compileSelectBlobSliceByKey`(`head` 포함), `compileSelectCellFromQuery`, `compileSelectBlobSliceFromQuery`; `buildKeyPredicate`에 `detail.rowAddressColumn` 허용; `extractCellFingerprint` 연동 |
| `src/core/internal/lazyCellResolver.ts` *(신규)* | 3계층 해소(Tier 0/1/2), `QuerySource` & `sliceWindow` LRU, `desktop`/`web-50mb` 예산, 지문 검증, v2 토큰 코덱 |
| [session.ts](../src/core/session.ts) | `getPage` 스필 컬럼 한정·`null as RowKey` 제거·페이지 안전 강등·`firstPageCache` 가드; `getCellText`/`getBlob`/`query`/`executeSql`/`refresh`/`close`를 `LazyCellResolver`에 위임; `buildMultiKeySelect`의 `scalar.t === 'u'` 수정; `executeBatch` 단일행 리턴 스필 `64 KiB` 상한 |
| SQLite 어댑터 ([sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts), [sqliteWorkerProtocol.ts](../src/drivers/sqlite/sqliteWorkerProtocol.ts), [nodeWorkerDriverBase.ts](../src/drivers/sqlite/nodeWorkerDriverBase.ts), [webWasmSqliteDriver.ts](../src/drivers/sqlite/webWasmSqliteDriver.ts)) | `retainSpilloverColumns`, `maxHashBytes` 전달 및 워커/WASM `rowsToColumnsAndCells` 컬럼별 스필 필터링 적용 |

---

## 4. TDD 공개 Seam 및 수직 슬라이스 계획 (`tdd`)

### 4.1 사전 합의 대상 공개 Seam

| # | 테스트 Seam | 어댑터 범위 | 검증하는 것 (Catches) | 검증하지 않는 것 (Misses) |
|---|---|---|---|---|
| **Seam 1** | **`DatabaseDriver` 계약 스위트** (`test/integration/driverContract.test.ts`) | `NodeSqliteDriver`, `NodeWasmSqliteDriver`, `WebWasmSqliteDriver` 3종 공통 | 가상 테이블/`rowid` 가려진 테이블 `rowAddressColumn` 탐색, `retainSpilloverColumns` 워커 IPC 경계, `WITHOUT ROWID` BLOB PK(`0 B` 포함) CRUD, 3종 엔진 `SUBSTR`/`BigInt` 일관성 | PostgreSQL `ctid` / MySQL `ER 1060` 실제 네트워크 실행 |
| **Seam 2** | **`DatabaseSession` / `SessionEditor`** (`test/integration/databaseSession.test.ts`) | 실제 `NodeSqliteDriver` + `web-50mb` 설정 변형 | `VIEW`·`FTS5`/`RTREE`·`WITHOUT ROWID` BLOB/장문 PK(`>64 KiB` 강등 포함)·삼중 가려진 테이블·대용량(`5 MB`+) SQL 쿼리·지문 변조/행 이동 시 `HANDLE_EXPIRED`·맥락별 오류 문구·`refresh()`/DDL 무효화 | Webview UI DOM 렌더링 |
| **Seam 4** | **`ProtocolRouter` 경계** (`test/integration/protocolRouter.test.ts`) | Host JSON 라우터 + `DatabaseSession` | `VIEW`/가상 테이블/대용량 SQL 결과의 `table.page` · `sql.run` → `cell.get` · `blob.get` 청크 직렬화, 변조 토큰 `INVALID_REQUEST`, 만료 `HANDLE_EXPIRED` 응답 형식 | Webview iframe `postMessage` 프레임 전달 |

> **내부 구현 결합 테스트 금지 (`tdd` & `DEEPENING.md`)**: `LazyHandleStore` 내부 메서드나 Base64 토큰 JSON 내부 필드에 직접 결합하는 단위 테스트는 작성하지 않으며, 실제 SQL 드라이버가 없는 v2 PostgreSQL/MySQL CTE·`web-50mb` 한계 계산처럼 Seam 2로 닿지 않는 경우에만 얇은 가짜 실행기(`CellQueryExecutor`) 테스트를 보충한다.

### 4.2 수직 슬라이스 실행 순서 (Red → Green → Refactor)

1. **Slice 1 — 가상 테이블(`FTS5`/`RTREE`) & 부분 가려진 테이블(`_rowid_`/`oid`) 점 조회**:
   - *Red*: `fts_docs`, `rtree_box`, `rowid_shadow` 테이블에서 `getPage()` → `editable: false` 유지, `getCellText()`/`getBlob()` 성공, `updateRow()` → `NOT_EDITABLE` 검증 테스트 작성.
   - *Green*: `TableDetail.rowAddressColumn`, `sqliteIntrospector` 3별칭 탐색, `__dbv_rowid` 읽기 프로젝션, `compileSelectCellByKey` 단일 컬럼 조회 구현.
2. **Slice 2 — `WITHOUT ROWID` `BLOB`/`>4KB TEXT` PK & `0 B` BLOB 안전성**:
   - *Red*: `blob_pk_wor`, `fts_idx`(0바이트 `X''` `term` 포함), `text_pk_wor`의 `EditableRow.key` 비널·`getBlob`·`updateRow`·`deleteRows`·Undo + `>64 KiB` PK 테이블의 안전 읽기 전용 강등 테스트 작성.
   - *Green*: `retainSpilloverColumns` 3종 SQLite 드라이버 전달, `driverCellToKeyScalar` 보완, `buildMultiKeySelect` `scalar.t === 'u'` 수정, `0 B BLOB` 검증 가드, `null as RowKey` 제거.
3. **Slice 3 — `VIEW` & 삼중 가려진 키 없는 테이블(`logs_nokey`) CTE 청크 조회 & 무결성 검증**:
   - *Red*: `v_assets` 뷰 및 `(rowid, _rowid_, oid)` 삼중 가려진 테이블의 `getCellText`, `getBlob(4KB 청크 + 전체)`, 행 삭제/이동 후 `HANDLE_EXPIRED` 차단 테스트 작성.
   - *Green*: `LazyCellResolver` Tier 2 위치 기반 CTE 래핑 + `head`/`tail`/`totalBytes`/`sha256` 검증 + `firstPageCache` 제외 적용.
4. **Slice 4 — 대용량 SQL 쿼리(`>4 MB` 단일 / `>8 MB` 누적) & 안전 가드**:
   - *Red*: `session.query` & `editor.executeSql`에서 `5 MB` BLOB, 누적 `>8 MB` 다건 BLOB, 중복 컬럼 `SELECT a.b, c.b`, `WITH RECURSIVE`, 소형 vs 대형 `randomblob()`, `INSERT ... RETURNING` / `PRAGMA` 비재실행, `refresh()`/DDL 만료, `web-50mb` 예산 테스트 작성.
   - *Green*: `maxHashBytes` + `tailBase64`, `SqlGuard` 재실행 게이트, 정렬 슬라이스 윈도우 LRU, `desktop`/`web-50mb` 예산 완성.
5. **Slice 5 — 오류 문구 분리 · `ProtocolRouter` 왕복 · 전체 빌드 검증**:
   - *Red*: 테이블/뷰 탭 만료 vs SQL 쿼리 탭 만료 메시지 구분 및 `ProtocolRouter` 경유 왕복 테스트 작성.
   - *Green*: 에러 문구 정리 및 전체 `./scripts/build-all.sh`(클린 빌드·`tsc --noEmit`·Vitest 3종 드라이버 계약 + 통합 + `jsdom`·벤치마크·VSIX 패키징) 통과 확인.
