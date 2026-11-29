# 05. 편집과 안전장치

DB 뷰어에서 최악의 실패 모드는 "조회하려고 열었는데 데이터가 바뀌는 것"과 "복구 불가능하게 데이터가 손상되는 것"이다. 본 문서는 **Database Session**과 `SessionEditor`가 구조적으로 강제하는 안전 규칙을 정의한다([ADR-0004](../docs/adr/0004-read-only-default-snapshot-backup-and-host-modals.md)).

## 1. 5대 불변 원칙

1. **기본은 읽기 전용(`read-only`)**: 명시적 잠금 해제 없이는 어떠한 쓰기도 실행되지 않는다(`dbfile.defaultWorkingMode` 설정으로 변경 가능하나 기본값은 `read-only`).
2. **원자적 트랜잭션 + 직렬 쓰기 큐**: 모든 쓰기는 단일 트랜잭션으로 커밋되고, 세션 내 쓰기 큐를 통해 직렬화된다.
3. **첫 쓰기 전 WAL 안전 Snapshot Backup**: 백업 실패 또는 거부 시 쓰기를 중단한다.
4. **모든 위험 결정은 Host 네이티브 모달**: Webview를 거치지 않고 Extension Host에서 확인한다.
5. **모든 쓰기 SQL 감사 기록**: 파라미터를 200자로 절단해 Output 채널에 남긴다.

## 2. Working Mode 및 외래키 규칙

| Working Mode | 셀 편집 | DML | DDL | 표시 |
|---|---|---|---|---|
| `read-only` (기본) | ✗ | ✗ | ✗ | `● Read-only` |
| `editing` | ✓ | ✓ | Host 확인 후 | `○ Editing` |

- **엔진 차원 방어**: `read-only` 상태에서는 `SessionEditor`가 `null`일 뿐 아니라 SQLite 연결도 가능 시 `PRAGMA query_only = ON` 또는 `readOnly` 모드로 열어 이중 차단한다.
- **외래키 일관성**: `node-sqlite3-wasm`의 기본 `ON`과 표준 SQLite 기본 `OFF` 차이를 없애기 위해 **모든 SQLite 드라이버가 연결 및 워커 재시작 시 `PRAGMA foreign_keys = ON`을 명시 적용**한다(`dbfile.sqlite.foreignKeys` 설정으로 해제 가능, 툴바에 상태 표시).
- **잠금 타임아웃**: `PRAGMA busy_timeout = 5000`을 모든 SQLite 연결에 적용해 일시적 잠금 경합을 흡수하고, 초과 시 `IO_ERROR`(`busy: true`)로 매핑한다.
- **편집 가능 대상**: 일반 테이블 및 **`WITHOUT ROWID` 복합 PK 테이블(1차 지원)**은 편집 가능하다. 뷰, 가상 테이블, 고유 식별자가 없는 테이블, `Capabilities.writable === false` 출처(WAL 폴백, 웹 50MB 초과, 읽기 전용 가상 FS)는 항상 읽기 전용이다.

## 3. 행 식별자 (`RowKey`) 우선순위

`src/core/internal/rowIdentity.ts`가 방언별로 아래 우선순위에 따라 행 식별 전략을 결정하고 불투명 `RowKey`를 발급한다.

1. `rowid` / `_rowid_` / `oid` 별칭이 존재하는 일반 SQLite 테이블 → `rowid`
2. 단일 `INTEGER PRIMARY KEY` 컬럼
3. `WITHOUT ROWID` 테이블 또는 다중 컬럼 PK (1차부터 복합 키 전체를 `RowKey`로 사용; 2차 MySQL/PostgreSQL 표준 경로)
4. `UNIQUE NOT NULL` 단일 컬럼 또는 비-NULL 복합 유니크 인덱스
5. 위 1~4가 모두 없음 / 뷰 / 가상 테이블 → **편집 불가 (`NOT_EDITABLE`)**

## 4. 낙관적 동시성 (Optimistic Concurrency)

모든 셀·행 수정은 변경 전 **Cell Value**를 `WHERE` 절에 함께 검증한다.

```sql
UPDATE "users"
   SET "name" = ?
 WHERE "rowid" = ?
   AND "name" IS ?;      -- SQLite NULL 안전 비교 (Postgres: IS NOT DISTINCT FROM, MySQL: <=>)
```

- **`node:sqlite` 타입 보존 주의**: `node:sqlite`는 JS `number`를 `REAL`로 바인딩하므로, `rowid`·정수 PK·정수 비교 값(`expected`)은 반드시 JS `bigint`로 바인딩해 `INTEGER`와 정확히 일치시킨다([연구 노트](../docs/research/01-sqlite-engines-and-vscode-apis.md)).
- **`changes === 0` 처리**: 즉시 트랜잭션을 롤백한 뒤 동일 배치 내에서 최신 행을 재조회해 `CONFLICT` + `currentRow`를 반환한다. Webview는 경고 토스트와 함께 최신 행을 즉시 렌더링한다.
- **대형 값(4KB 초과 TEXT / BLOB) 낙관적 비교**: Webview로 전체 바이트를 왕복시키지 않기 위해, `CellHandle`/`BlobRef`에 콘텐츠 해시/바이트 길이·접두 바이트 검증을 포함시켜 Host 내부 트랜잭션에서 현재 DB 값과 비교한다.
- **멀티라인·4KB 초과 `CellInspector` 편집 보호**: 개행(`\n`/`\r`) 포함, 80자 초과, JSON, `text-truncated` 셀을 더블클릭하면 단일행 `<input>` 대신 CodeMirror 6 기반 통합 `CellInspector`로 자동 전환해 개행 손실을 막는다. `text-truncated` 셀은 `cell.get` 전문 로드 완료 후에만 편집을 활성화하며 커밋 시 원본 `CellValue`를 `expected`로 전달해 동일한 **Optimistic Conflict** 검증을 수행한다([11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md)).

## 5. 트랜잭션 경계

| 작업 | 트랜잭션 경계 | 비고 |
|---|---|---|
| 셀 1개 수정 / 행 추가 | 1 트랜잭션, 즉시 커밋 | `executeBatch` 단일 왕복 |
| 여러 행 붙여넣기 / 다중 행 삭제 | 1 트랜잭션 | 붙여넣기 상한 1,000행 |
| SQL 탭 실행(다중 문장) | 1 트랜잭션 | 문장별 `SqlGuard` 통과 필수 |
| 데이터 내보내기 | 읽기 전용 스냅샷 트랜잭션 | 일관된 시점 보장 |

- 기본 타임아웃: `dbfile.queryTimeoutMs` = 30,000ms. 초과 시 롤백 및 `CANCELLED`.

## 6. WAL 안전 Snapshot Backup

- **저장 위치**: 기본값은 **`context.globalStorageUri` 하위 확장 전용 백업 디렉터리**(파일명 해시 + 타임스탬프: `<hash>-mydata.db.20261129-143012.bak`). 워크스페이스 git 오염 및 읽기 전용 폴더 실패를 막기 위함이며, `dbfile.backup.location: "sibling"` 설정 시에만 원본 옆에 저장한다. 첫 쓰기 전 `vscode.workspace.fs.createDirectory`를 보장한다.
- **WAL 일관성 보장 방식**:
  - `NodeSqliteDriver`: `node:sqlite`의 `sqlite.backup()` API 우선 사용(미지원 Node `22.15`에서는 `VACUUM INTO`). `-wal` 미반영 변경분까지 포함한 완전한 스냅샷을 생성한다.
  - `NodeWasmSqliteDriver`: `VACUUM INTO` 우선(또는 비-WAL 검증 후 `vscode.workspace.fs.copy`).
  - `WebWasmSqliteDriver`: `sqlite3_js_db_export`로 얻은 `Uint8Array`를 `vscode.workspace.fs.writeFile`로 `globalStorageUri`에 기록.
- **대용량(100MB 초과) 정책**:
  - `<= 100MB`: 세션 첫 쓰기 직전 자동 백업(실패 시 쓰기 중단).
  - `> 100MB`: 진행 예상 부담을 알리는 Host 모달로 **`백업 후 계속` / `백업 건너뛰기(위험)` / `취소`** 3가지 선택을 제공한다. `백업 후 계속` 시 진행률 알림을 띄운다.
- **보관 및 복구**: 기본 최근 `5`개 보관(`dbfile.backup.maxRetained`, 자동 삭제 `dbfile.backup.autoPrune` 기본 `false`), 백업 생성 알림에 `백업 폴더 열기` 버튼 제공, 2차에 `DB: Restore from Backup` 명령 제공.

## 7. 위험 작업 가드 (`SqlGuard`)

정규식이 아닌 **주석(`--`, `/* */`) 및 문자열/식별자 리터럴 인식 토크나이저**로 문장을 분리하고 선행 키워드·CTE 내부 DML을 분석해 **Risk Class**를 판정한다.

| 작업 | Risk Class | 처리 |
|---|---|---|
| `SELECT` / `EXPLAIN` / 조회성 `PRAGMA` | `safe` | `read-only`에서도 즉시 실행 |
| 조건부 `INSERT` / `UPDATE` / `DELETE` | `write` | `editing` 모드 필요 |
| `WHERE` 없는 `UPDATE` / `DELETE` | `dangerous` | 영향 행 수 사전 `COUNT(*)` 추정 → Host 모달 확인 |
| `DROP TABLE` / `DROP INDEX` / `DROP VIEW` | `dangerous` | Host `showInputBox`로 대상 이름 직접 입력 확인 |
| 추정 영향 행 > 1,000건 / `ALTER TABLE` | `dangerous` | Host 모달 확인 |
| `ATTACH` / `DETACH` / `PRAGMA writable_schema` / 확장 로드 | `blocked` | **항상 거부** (`BLOCKED`) |
| 다중 문장 | 최대 등급 적용 | 문장 중 하나라도 `blocked`면 전체 미실행 |

## 8. Undo 정책

- **적용 대상**: **단일 테이블에 대한 그리드 편집(`updateRow`, `insertRows`, `deleteRows`)**에 한해 세션 내 최대 **50건**(`Undo Entry`) 보관.
  - `UPDATE`: 이전 값으로 복원하는 역 `UPDATE` (낙관적 검증 포함)
  - `INSERT`: 삽입된 `RowKey`로 역 `DELETE`
  - `DELETE`: 삭제 직전 배치(`preImageSelect`)에서 캡처한 전체 컬럼 값으로 역 `INSERT`
- **제외 대상 (안전 경계)**:
  - 대상 테이블에 **트리거**가 있거나 **`ON DELETE CASCADE` 외래키**가 연결된 경우: 실행 전 안내 배지/모달로 알리고 **Undo 스택에 넣지 않으며** "백업에서 복구"를 안내한다.
  - **SQL 탭 직접 실행(`executeSql`) 및 DDL**: Undo 불가. DDL 실행 시 기존 Undo 스택도 비워 무효화된 스키마 기반 역연산을 방지한다.
  - **Redo**: 2차 범위로 분리한다.
- **`Ctrl+Z`**: 셀 인라인 편집 중이면 입력 취소를, 아니면 `edit.undo`를 호출해 Host 확인 후 되돌린다. 세션 종료 시 스택은 소멸한다.

## 9. 외부 변경 감지 (`ExternalChangeSource`)

- **하이브리드 감시**: `vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dirUri, filename))` + `vscode.workspace.fs.stat(uri)` 기반 `mtime`/`size` 폴링(1초 간격, 500ms 디바운스). `vscode.dev`에서 `FileSystemObserver`가 무음일 때도 폴링이 누락을 보완한다.
- **자체 쓰기 무시**: 우리 세션의 모든 쓰기 커밋을 `suppressDuring(...)` 펜스로 감싸 자기 변경으로 인한 허위 배너를 막는다.
- **즉시 커밋 모델에 맞는 배너**: 파일 자체가 dirty 상태를 갖지 않으므로, 외부 변경 감지 시 일반 상태에서는 *"외부에서 파일이 변경되었습니다"* + `새로고침`만 표시하고, **미커밋 인라인/인스펙터(`CellInspector`) 셀 편집 초안이나 미실행 SQL 초안(`hasPendingUnsentWork`)이 있을 때만** *"지금 새로고침하면 작성 중인 입력이 사라집니다"* 경고를 표시한다(자동 새로고침 금지).

## 10. 감사 로그 (`AuditSink`)

Output 채널 `DB File Viewer`에 모든 쓰기·Undo·충돌·오류 기록:

```
[2026-11-29 14:30:12] mydata.db  UPDATE "users" SET "name"=? WHERE "rowid"=? AND "name" IS ?
  params: ["김철수", 12, "홍길동"]  changes: 1  outcome: ok  (3ms)
```

- 각 파라미터 값은 200자까지만 기록해 민감 정보·대형 BLOB 폭주를 방지한다.
- 설정 `dbfile.audit.enabled` (기본 `true`).
