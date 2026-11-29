---
Status: accepted
---

# DB 중립 Database Session과 Facet 기반 Driver Seam 설계

1차 목표인 로컬/웹 SQLite 파일 뷰어·편집기를 구현하면서 향후 2차 원격 DB 서버(MySQL, PostgreSQL) 확장 시 Webview UI, 프로토콜, 안전 규칙을 재작성하지 않도록, **DB 중립 `DatabaseSession` 깊은 모듈**과 **기능 조합(Facet) 기반 `DatabaseDriver` seam**을 분리한다.

## Considered Options

- **SQLite 전용 단일 `SqliteAdapter` + 얇은 서비스 다수 분산**: `DatabaseService`, `SqlGuard`, `BackupService`, `ResultSerializer`, `RowIdentity` 등을 각각 호출자 앞단에 노출하고 프로토콜에 `rowid`·`PRAGMA`를 직접 싣는 구조. 호출자(Provider)가 호출 순서와 안전 규칙을 매번 조합해야 해 depth가 낮고, 원격 DB 추가 시 프로토콜과 UI를 전면 수정해야 한다.
- **최소 3메서드 Command-Bus 단일 인터페이스(`dispatch`, `subscribe`, `close`)**: 호출 표면은 가장 작지만 타입 안전성(예: 읽기 전용 상태에서 쓰기 불가 보장)이 약하고 직접 호출자·TDD 테스트 가독성이 떨어진다.
- **파일 기능까지 단일 `DatabaseDriver`에 모두 포함**: 원격 MySQL/PostgreSQL 드라이버가 불필요한 파일 백업·감시 메서드를 더미 구현해야 한다.

## Decision

Design It Twice 비교 결과, 아래 **하이브리드 구조**를 채택한다.

1. **외부 `DatabaseSession` + 회수 가능한 `SessionEditor` seam**: 조회 메서드는 `DatabaseSession`에 두고, 쓰기 메서드는 `unlockEditing()`이 반환하는 `SessionEditor`에만 두어 `read-only` 상태에서 쓰기를 구조적·실행 시점(epoch 검증) 양면으로 차단한다. 내부에 `SqlGuard`, `DialectSqlBuilder`, `RowKey`/`CellValue` 코덱, 낙관적 동시성, 백업 게이트, Undo 스택, 감사 로그를 숨겨 깊은 모듈을 만든다.
2. **조합형 `DatabaseDriver` + 선택적 `DriverFacets` seam**: 모든 드라이버가 구현하는 핵심 계약(`query`, `executeBatch`, `inspectCatalog`, `inspectTable`, `close`)과 선택 기능(`snapshotBackup`, `cancellation`, `reload`, `rowCountEstimator`)을 분리한다. 선언적 `executeBatch`는 `worker_threads` 왕복 1회로 원자적 트랜잭션을 실행해 스레드 간 락 교착을 없앤다.
3. **진입점 분리 + SDK 스타일 Host Ports**: 1차 `DbEditorProvider`(`CustomReadonlyEditorProvider`)와 2차 `ConnectionPanel`(`WebviewPanel`)은 동일한 `ProtocolRouter`와 Webview UI를 공유하며, 외부 의존성은 `ConfirmationPort`(전용 메서드 4종), `AuditSink`, 선택적 `BackupStoragePort`·`ExternalChangeSource`로 주입한다.

## Consequences

- 2차 원격 DB 추가 시 `PostgresDriver` / `MySqlDriver` 어댑터(파일 관련 facet 생략)와 방언 규칙만 추가하면 기존 안전 가드·가상 스크롤 그리드·쿼리 탭이 그대로 동작한다.
- 관계형 SQL 질의 가정은 남아 있으므로 비관계형 저장소(NoSQL)까지 포용하는 것은 비목표로 둔다.
- Webview와의 경계는 JSON 직렬화 계층이므로 `ProtocolRouter`가 런타임 입력 검증과 `session.editor` 가드를 얇게 수행한다.
