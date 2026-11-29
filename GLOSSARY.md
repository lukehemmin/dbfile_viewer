# DB File Viewer

별도 외부 프로그램 없이 편집기 안에서 데이터베이스 파일을 직접 열어 조회하고 안전하게 수정하며, 향후 원격 데이터베이스 서버까지 동일한 사용자 경험으로 확장하기 위한 도메인 언어 정의.

## Language

### Sources & Sessions

**Database Source**:
사용자가 열어서 조회하거나 수정하려는 대상 데이터베이스의 원본 출처(로컬 파일, 가상 파일, 또는 원격 서버 접속 대상).
_Avoid_: File path, DB file, Connection string

**Database Session**:
열린 **Database Source** 하나에 1:1로 대응하는 활성 작업 단위로, **Working Mode**, **Capabilities**, **Snapshot Backup** 상태, **Undo Entry** 이력을 소유한다.
_Avoid_: Document, Connection, Tab, Service

**Capabilities**:
특정 **Database Source**와 실행 환경 조합이 제공하는 쓰기 가능 여부, 백업·변경 감지·취소 지원 여부, 권장 크기 상한을 나타내는 불변 특성 집합.
_Avoid_: Features, Flags, Settings

**Working Mode**:
**Database Session**의 현재 변경 허용 상태로, 조회만 허용하는 `read-only`와 수정을 허용하는 `editing` 두 가지 중 하나를 가진다.
_Avoid_: Lock state, Dirty state, Edit flag

### Schema & Data

**Catalog Node**:
**Database Source** 내부 구조를 계층적으로 나타내는 탐색 트리의 구성 요소로, 카탈로그·스키마·**Table**을 포함한다.
_Avoid_: Tree item, Schema object

**Table**:
컬럼 정의와 행 집합으로 구성된 관계형 데이터 객체로, 고유 행 식별 수단 유무에 따라 편집 가능 여부가 판별된다.
_Avoid_: Grid, Sheet, Dataset

**Row Key**:
특정 **Table** 안의 단일 행을 유일하게 가리키는 불투명 식별자로, 행 단위 수정과 삭제의 기준이 된다.
_Avoid_: Row ID, Primary key, Index

**Cell Value**:
행과 컬럼의 교차점이 가지는 타입 보존 데이터 값으로, 빈 값·수치·문자·긴 문자 지연 참조·이진 데이터 참조를 포함한다.
_Avoid_: Raw value, Field, String value

**Cell Reference**:
지연 로딩 대상인 긴 텍스트나 이진 **Cell Value**를 나중에 안전하게 다시 읽어오기 위한 불투명 읽기 전용 참조로, 행 수정·삭제 권한의 기준인 **Row Key**와 구분된다.
_Avoid_: Cache ID, Row pointer, Blob token

### Safety & Recovery

**Risk Class**:
사용자 요청이 데이터나 구조에 미치는 위험도를 기준으로 나눈 4단계 등급(`safe`, `write`, `dangerous`, `blocked`).
_Avoid_: Permission level, Query type

**Snapshot Backup**:
파일 기반 **Database Source**에 세션 첫 쓰기를 반영하기 직전에 생성하는 일관된 복구용 복제본.
_Avoid_: Temp copy, Auto-save, Hot-exit backup

**Undo Entry**:
단일 **Table**에서 수행한 가역적 행 변경을 되돌리기 위해 보관하는 역연산 기록으로, 부수 효과가 예측 불가능한 변경은 포함하지 않는다.
_Avoid_: Command history, Transaction log, Dirty diff

**Optimistic Conflict**:
행이나 셀을 수정하려 할 때 대상 **Table**의 실제 현재 값이 편집 시작 시점의 기대 **Cell Value**와 달라 쓰기를 중단한 상태.
_Avoid_: Write lock, Merge conflict, Stale error

**Audit Entry**:
**Database Session**에서 실행된 쓰기 연산의 대상·작업 내용·영향 행 수·소요 시간을 사후 추적용으로 남긴 불변 기록.
_Avoid_: Debug log, Console output

**External Change**:
현재 **Database Session** 외부의 다른 프로그램이나 프로세스가 **Database Source**를 수정하여 발생한 변경 사건.
_Avoid_: File event, Reload trigger
