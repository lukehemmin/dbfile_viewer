---
Status: proposed
---

# 읽기 전용 행 주소 분리와 3계층 Cell Reference 해소(`LazyCellResolver`)

왼쪽 사이드바에서 연 **Table** 탭(`VIEW`, `FTS5`/`RTREE` 가상 테이블, `BLOB`·장문 `TEXT` PK를 가진 `WITHOUT ROWID` 테이블, `rowid` 컬럼이 가려진 키 없는 테이블)과 대용량 `> 4 MB`/`> 8 MB` **SQL 쿼리 탭** 결과에서 `BLOB`·장문 셀 클릭 시 즉시 `Ad-hoc BLOB handle expired; re-run query.`(`HANDLE_EXPIRED`)가 발생하는 결함을 해결하기 위해, 쓰기 안전 식별자(**Row Key**)와 읽기 전용 행 주소(**Cell Reference**)를 분리하고 `DatabaseSession` 내부의 단일 깊은 **Module**(`LazyCellResolver`)로 3계층 해소를 통합한다.

## Considered Options

- **Option A — 최소 Seam(`TableDetail.rowAddressColumn` + `DriverQueryOptions.retainSpilloverColumns`) + `LazyHandleStore` 쿼리 재실행 링**: 외부 `DatabaseSession`·프로토콜·Webview **Interface** 변경 없이 선택 필드 2개만 추가하고, 기존 `LazyHandleStore` 옆에 32건 쿼리 서술자 LRU를 붙여 CTE 래핑으로 재조회한다. 변경 폭은 최소이지만 `50 MB` BLOB 초기 스캔 시 전체 `SHA-256` 계산 비용과 정렬된 청크 윈도우 캐시·환경별(`desktop`/`web-50mb`) 메모리 예산 규칙이 분산될 여지가 있다.
- **Option B — 통합 쿼리 기반 3계층 `LazyCellResolver` (`src/core/internal/lazyCellResolver.ts`)**: `LazyHandleStore`를 대체하는 하나의 깊은 **Module**에 Hot RAM LRU(Tier 0) → 키/읽기 전용 행 주소 단건 조회(Tier 1) → 위치 기반 `CTE` 래핑 재실행 및 `(typeof, totalBytes, headBytes, tailBytes, sha256)` 무결성 검증(Tier 2)을 통합한다. 대용량 초기 스캔 시 `maxHashBytes`를 초과하면 전수 해시 대신 head+tail 지문을 사용해 `50 MB` BLOB 프리징도 함께 제거한다.
- **Option C — `DatabaseDriver` 필수 메서드 확장 + OS 임시 디스크 스필 저장소**: `DatabaseDriver`에 `readCellText`·`readBlobSlice`·`DriverSpillToken`과 Node 워커 측 `256 MiB` 디스크 스필 저장소를 신설한다. 드라이버 계약과 v2 원격 어댑터(`PostgresDriver`·`MySqlDriver`) 부담이 커지고, 초기 페이지/쿼리 스캔 시점에 대용량 BLOB을 디스크로 덤프하는 비용과 비정상 종료·권한 제한 환경에서의 임시 폴더 관리 복잡도가 급증해 **기각**했다.

## Decision

**Option A와 Option B의 하이브리드(최소 Seam `LazyCellResolver`)**를 채택한다 ([12-lazy-cell-handle-reliability.md](../../Plan/12-lazy-cell-handle-reliability.md)).

1. **쓰기 식별자(`TableEditability` / Row Key)와 읽기 주소(`TableDetail.rowAddressColumn`) 엄격 분리**:
   - `VIEW`·가상 테이블(`FTS5`/`RTREE`)·고유 키 없는 테이블은 계속 `editability.editable === false`를 유지해 `SessionEditor`의 쓰기를 `NOT_EDITABLE`로 차단한다.
   - `TableDetail`에 선택 필드 `rowAddressColumn?: string`을 추가해, 가상 테이블(`rowid`)과 `rowid`만 가려진 일반 테이블(`_rowid_` → `oid`), 향후 PostgreSQL 키 없는 힙 테이블(`ctid`)에서 읽기 전용 O(log N) 점 조회를 수행한다.
2. **최소 엔진 Seam 추가 (외부 프로토콜·`DatabaseSession` 시그니처 무변경)**:
   - `DriverQueryOptions`에 선택 필드 `retainSpilloverColumns?: readonly string[]`와 `maxHashBytes?: number`를, `DriverCell`에 `tailBase64?: string`·`contentHash: string | null`을 추가한다.
   - `getPage()`는 복합·`WITHOUT ROWID`·`UNIQUE NOT NULL` PK 테이블에 한해 키 컬럼만 `64 KiB` 상한으로 인라인 스필을 유지해, `BLOB`/`>4 KB TEXT` PK 행(`FTS5` `*_idx` 포함)이 `Row Key` 누락 없이 편집·조회 모두 동작하도록 하며 비키 `50 MB` BLOB은 IPC로 복사하지 않는다.
3. **3계층 `LazyCellResolver` 깊은 Module 통합 (`src/core/internal/lazyCellResolver.ts`)**:
   - **Tier 0 (Hot RAM LRU)**: `desktop` `8 MiB` / `web-50mb` `2 MiB` 상한 내에서 소·중형 애드혹 결과와 정렬된 슬라이스 윈도우(`desktop` `256 KiB` / `web-50mb` `64 KiB`)를 캐싱해 연속 `4 KB` Hex 넘김을 O(1)로 처리한다.
   - **Tier 1 (Key / Read-Address Lookup)**: `Row Key` 또는 `rowAddressColumn`이 있으면 대상 1컬럼만 단건 `SELECT`(또는 방언별 `SUBSTR`/`SUBSTRING` + `LENGTH`/`OCTET_LENGTH`)로 읽어 **기존 `getCellText`가 같은 행의 다른 대용량 BLOB까지 함께 끌어오던 결함**을 함께 제거한다.
   - **Tier 2 (Positional CTE Replay + 지문 검증)**: 키가 없는 `VIEW`·삼중 가려진 테이블·`>256 KiB` 또는 LRU 퇴거 SQL 쿼리는 `SqlGuard`가 `riskClass === 'safe'` 및 `SELECT`/`WITH`/`VALUES`로 판별한 경우에 한해 `WITH "__dbv_src" ("__dbv_c0", ...) AS (\n<sql>\n) ... LIMIT 1 OFFSET ?`로 재조회하며, `(타입, totalBytes, headBytes, tailBytes[, 전체 읽기의 sha256])` 불일치 시 조용히 다른 행을 보여주지 않고 fail-closed `HANDLE_EXPIRED`를 반환한다. `PRAGMA`·`EXPLAIN`·`INSERT ... RETURNING`은 절대 재실행하지 않는다.
4. **진단 중 발견된 연쇄 결함 일괄 차단**:
   - `getPage()`의 `parsed.key as RowKey` null 단언 누수 제거(PK `> 64 KiB` 또는 `NULL` PK 행이 포함된 페이지는 안전하게 `editable: false, nonEditableReason: 'no-unique-key'`로 강등하고 `queryRef`로 셀 조회 보장).
   - `buildMultiKeySelect`의 `BLOB` PK(`scalar.t === 'u'`) `null` 바인딩 버그 수정 및 `driverCellToKeyScalar`의 `>4 KB TEXT` PK 지원 추가.
   - `node:sqlite`에서 0바이트 `BLOB`(`X''`)에 대해 `SUBSTR(col, 1, 1)`이 `null`을 반환하는 특성 처리(`totalBytes === 0` 검증 규칙 보완).
   - `queryRef` 의존 페이지의 `firstPageCache` 캐싱 제외 및 테이블/뷰 탭과 SQL 쿼리 탭 간 맥락별 에러 문구 분리.

## Consequences

- `ProtocolRouter`, Webview UI, `TablePage` 공개 계약 변경 없이 왼쪽 목록의 모든 관계(`VIEW`, `FTS5`/`RTREE`, `WITHOUT ROWID BLOB PK`, `rowid` 가려진 테이블)와 대용량 SQL 쿼리 탭의 `Cell Reference` 만료 오류가 해소된다.
- `50 MB` BLOB을 `VIEW`·키 없는 테이블·SQL 쿼리에서 열어도 초기 스캔 해싱 지연이나 IPC 메모리 폭발 없이 `4 KB` 청크 단위로 안전하게 조회할 수 있다.
- 키 없는 깊은 오프셋(`VIEW`의 5만 번째 행 등)은 청크 윈도우 미적중 시 `O(offset)` 스캔 비용이 발생하며, 대용량(`>256 KiB`) 비결정적 식(`randomblob(...)`)이나 기저 행 이동은 지문 검증에 의해 의도적으로 `HANDLE_EXPIRED`로 차단된다.
- `GLOSSARY.md`에 도메인 용어 **Cell Reference**를 추가해 **Row Key**와의 책임 경계를 고정했다.
