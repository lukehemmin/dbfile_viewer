# 01. 요구사항

## 1. 문제 정의 및 제품 비전

개발 중 `.db` 파일을 만날 때마다 다음 왕복이 발생한다.

1. DB Browser for SQLite / DBeaver / TablePlus 설치 또는 별도 실행
2. 파일 열기
3. 값 확인 또는 간단한 수정
4. 프로그램 종료 후 VS Code 복귀

이 프로젝트의 1차 목표는 **별도 프로그램을 설치·실행하지 않고 VS Code 안에서 `.db` 파일을 바로 열어 쉽게 조회하고, 안전하게 편집·수정까지 완료**하는 것이다. 데스크톱 VS Code뿐 아니라 Remote(SSH/WSL/Dev Containers)와 **`vscode.dev`** 브라우저 환경까지 지원한다.

장기적으로 제품이 자리를 잡은 뒤(2차)에는 **원격 데이터베이스 서버(MySQL, PostgreSQL 등)**를 지원할 수 있도록, 1차부터 UI·프로토콜·**Database Session** 경계를 특정 파일 포맷에 종속되지 않게 설계한다.

## 2. 대상 사용자

| 페르소나 | 상황 | 원하는 것 |
|---|---|---|
| 백엔드 개발자 | 로컬 테스트 DB, 캐시 DB 확인 | 빠른 조회, 안전한 값 수정 |
| 앱 개발자 | 모바일·데스크톱 앱의 SQLite 파일 디버깅 | 스키마·외래키 파악, 특정 행 찾기 |
| 데이터 분석가 | 전달받은 `.db` 파일 또는 웹 링크 DB 확인 | 필터/정렬, CSV/JSON 내보내기 |
| QA | 버그 재현 시 DB 상태 확인 | 기본 읽기 전용으로 사고 없이 상태 점검 |

## 3. 사용자 스토리

| ID | 스토리 | 우선순위 |
|---|---|---|
| US-01 | Explorer에서 `.db` 파일을 더블클릭하면 VS Code 안에서 즉시 뷰어가 열린다 | Must |
| US-02 | 카탈로그/테이블 목록과 컬럼·인덱스·외래키·트리거 정보를 볼 수 있다 | Must |
| US-03 | 테이블을 선택하면 데이터를 가상 스크롤 그리드로 볼 수 있다 | Must |
| US-04 | 그리드에서 정렬·다중 조건 필터·페이지 이동을 할 수 있다 | Must |
| US-05 | SQL을 직접 작성해 실행하고 결과를 그리드/메시지로 볼 수 있다 | Must |
| US-06 | 편집 모드를 켜서 셀 값을 수정하고 즉시 반영할 수 있다 | Must |
| US-07 | 행을 추가·삭제(단건 및 다중 선택)할 수 있다 | Should |
| US-08 | 실수 방지를 위해 기본 **Working Mode**는 `read-only`다 | Must |
| US-09 | 테이블이나 쿼리 결과를 CSV/JSON으로 내보낼 수 있다 | Should |
| US-10 | 데스크톱에서 500MB / 100만 행 테이블도 버벅이지 않고 스크롤된다 | Must |
| US-11 | DB 파일이 외부에서 바뀌면 상태 배너로 알려준다 | Could |
| US-12 | `.db`를 이 뷰어로 여는 기본 편집기 연결을 자유롭게 켜고 끌 수 있다 | Must |
| US-13 | `vscode.dev`에서도 별도 설치 없이 `.db` 파일을 열어 조회·편집할 수 있다 | Should |

## 4. 기능 요구사항

### 4.1 파일 열기 / 등록
- **F-01** `customEditors`로 `*.db`, `*.sqlite`, `*.sqlite3`, `*.db3` 연결(`priority: "default"`).
- **F-02** 사용자가 `workbench.editorAssociations`로 언제든 해제할 수 있어야 한다(강제 점유 금지).
- **F-03** Explorer 우클릭 → `Open With...` 및 4종 확장자 컨텍스트 메뉴에 노출.
- **F-04** 명령 팔레트: `DB: Open Database File`, `DB: Open Database from Path`.
- **F-05** 같은 파일을 다시 열면 기존 탭에 포커스(중복 세션 방지, 분할 편집기는 동일 **Database Session** 공유).
- **F-06** 파일이 없거나 손상됐거나 SQLite 매직 헤더가 아니면 원인 + 경로 + `다시 시도`/`Output 보기`를 보여주는 에러 화면.
- **F-07** **`vscode.dev` 및 가상 파일 시스템 지원**: `vscode.workspace.fs.isWritableFileSystem`이 `false`인 출처(예: 읽기 전용 원격 가상 FS)는 자동으로 `read-only` 고정 + 사유 배지를 표시하고, 웹 환경 50MB 초과 파일은 읽기 전용 권장 안내를 띄운다.

### 4.2 스키마 탐색
- **F-10** 계층형 **Catalog Node**(1차 `main` → 2차 원격 DB 카탈로그/스키마 확장 대비) 아래 테이블/뷰 목록 + 행 수(추정치는 `~` 표기).
- **F-11** 테이블 펼치기(`schema.detail` 지연 로딩)로 컬럼(`name`, `type`, `notnull`, `pk` 순서, `default`) 표시.
- **F-12** 인덱스 / 트리거 / 외래키(`ON DELETE` 규칙 포함) 표시.
- **F-13** 이름으로 테이블 필터.
- **F-14** 컬럼 우클릭 → 해당 컬럼 정렬 / "이 값으로 필터" / 컬럼명 복사.

### 4.3 데이터 그리드
- **F-20** 페이지 단위 로딩(기본 200행, 50/100/200/500 선택, 500행 상한), 페이지 이동(`offset > 50,000` 자동 keyset 전환).
- **F-21** 헤더 클릭 정렬(asc → desc → 해제).
- **F-22** 컬럼 필터: `=`, `≠`, `>`, `>=`, `<`, `<=`, `contains`, `starts with`, `is null`, `is not null`. 다중 필터는 1차 **`AND` 결합**, 문자열 `contains`/`starts with`는 기본 **대소문자 무시**(`%`/`_` 특수문자 이스케이프 포함).
- **F-23** 셀 클릭 시 전체 값 상세 패널(4KB 절단 TEXT 전문 lazy 조회, BLOB은 크기 + hex 미리보기 + 다운로드).
- **F-24** `NULL` / `BLOB` / `REAL` / `INTEGER`(2^53 초과 `BigInt` 정밀도 보존) / `NaN`·`±Infinity` 시각적 구분.
- **F-25** **편집 가능 판별**: `WITHOUT ROWID` 테이블은 **복합 PK를 통해 1차부터 편집을 지원**한다. 오직 뷰(view), 가상 테이블(virtual table), 고유 식별자(`rowid`/PK/`UNIQUE NOT NULL`)가 전혀 없는 테이블, 그리고 엔진/파일시스템 제약(`Capabilities.writable === false`, 예: WAL 폴백·읽기 전용 FS)인 경우만 "읽기 전용" 배지 + 사유를 표시한다.
- **F-26** 셀/행 우클릭: 값 복사, 행 JSON 복사, `UPDATE` 문 생성, `NULL` 설정(편집 모드).

### 4.4 쿼리 실행
- **F-30** SQL 에디터(CodeMirror 6, 테이블/컬럼 자동완성) + 실행 버튼 / `Ctrl+Enter`.
- **F-31** 결과는 데이터 그리드(정렬/복사/내보내기 재사용) 또는 실행 요약(영향 행 수, 실행 시간)으로 표시.
- **F-32** 실행 중 취소(요청 `id` 기반 취소: 데스크톱/Remote는 워커 종료 후 재시작, 웹은 `progress_handler` 타임아웃 + 워커 정리).
- **F-33** 세션 내 쿼리 히스토리(최근 50개).
- **F-34** `read-only` 모드에서는 `SqlGuard`가 `safe` 등급(`SELECT` / `EXPLAIN` / 조회성 `PRAGMA`)만 허용.

### 4.5 편집 및 안전장치
- **F-40** 툴바 배지 클릭 → Extension Host 네이티브 확인 모달을 거쳐 `editing` 모드로 전환(파일/세션 단위, `dbfile.defaultWorkingMode` 설정 지원).
- **F-41** 셀 더블클릭 → 인라인 편집 → `Enter` 커밋 / `Esc` 취소(낙관적 동시성 `IS ?` 비교, 충돌 시 `CONFLICT` + 최신 행 자동 갱신).
- **F-42** 타입별 입력 보조(`INTEGER`/`BigInt` 정수, `BLOB` 파일 선택/hex, `NULL` 토글).
- **F-43** 행 추가(기본값 표시 폼, 다중 붙여넣기 최대 1,000행 원자적 트랜잭션) 및 행 삭제(단건 또는 체크박스 다중 선택 후 확인).
- **F-44** 첫 쓰기 전 **Snapshot Backup**: VS Code `globalStorageUri` 하위 전용 디렉터리(설정으로 원본 옆 저장 선택 가능)에 WAL 안전 스냅샷 생성. 100MB 초과 DB는 `백업 후 계속 / 백업 건너뛰기 / 취소` 3지선다 Host 모달 제공. 백업 폴더 열기 버튼 지원.
- **F-45** 위험 작업(`WHERE` 없는 `UPDATE`/`DELETE`, `DROP` 테이블명 입력 확인, 영향 행 > 1,000, `ALTER TABLE`)은 Extension Host 네이티브 모달 확인 후 실행; `ATTACH`/`DETACH`/`PRAGMA writable_schema` 차단.
- **F-46** 단일 테이블 가역적 그리드 편집에 한해 50건 **Undo Entry** 지원(트리거/`ON DELETE CASCADE` 대상 테이블, 직접 SQL 실행, DDL은 제외하고 백업 복구 안내).
- **F-47** 모든 쓰기 SQL을 Output 채널에 감사 로그(`Audit Entry`, 파라미터 200자 절단)로 기록.

### 4.6 내보내기
- **F-50** 현재 테이블(필터/정렬 반영) 또는 쿼리 결과를 CSV / JSON 파일로 저장(Host `showSaveDialog` + `vscode.workspace.fs.writeFile`로 데스크톱/`vscode.dev` 공통 지원).
- **F-51** 전체 DB `.sql` 덤프 (2차).

## 5. 비기능 요구사항

| ID | 항목 | 기준 |
|---|---|---|
| N-01 | 시작 속도 | 데스크톱 10MB DB: 탭 열림 → 첫 화면 1.5초 이내 |
| N-02 | 대용량 | 데스크톱/Remote 500MB DB / 100만 행 테이블에서 스크롤 끊김 없음(`vscode.dev`는 50MB 이하 권장) |
| N-03 | 메모리 | Webview 단일 메시지 최대 500행, TEXT 4KB 절단, BLOB 본문 지연 전송 |
| N-04 | 안전성 | 쓰기 중 크래시에도 파일 손상 없음(원자적 트랜잭션 + WAL 안전 백업 + 직렬 쓰기 큐) |
| N-05 | 보안 | CSP 적용, `unsafe-eval` 금지, 경로/확인은 Host에서만, `localResourceRoots`는 `out/webview/`만 허용 |
| N-06 | 호환 | VS Code `1.90+`(데스크톱 Win/macOS/Linux, Remote SSH/WSL/Dev Containers, `vscode.dev`). 단, VS Code `1.101+`(Node `22.15+`)에서 네이티브 `node:sqlite` 및 완전한 WAL 쓰기 활성화 |
| N-07 | 접근성 | 키보드만으로 그리드 탐색·편집(`role="grid"`), VS Code 테마 변수 전용 |
| N-08 | 로컬라이즈 | 사용자 문자열 분리(`l10n`), 1차 한국어 + 영어 |
| N-09 | 프라이버시 | 텔레메트리/외부 네트워크 전송 0건(오프라인 동작) |

## 6. 비목표 (1차)

- **원격 DB 서버 드라이버 및 연결 UI (2차)**: MySQL / PostgreSQL 연결 관리, 인증/`SecretStorage`, SSH 터널, 다중 방언 SQL 빌더 구현은 2차 범위로 둔다(단, 1차에서 UI·프로토콜·**Database Session** 확장 seam은 완비).
- **수동 트랜잭션 스테이징(`BEGIN`/`COMMIT` 보류 + dirty 표시) 및 Redo**: 2차 범위.
- **동시 다중 사용자 잠금 관리 / 사용자 권한 관리 / ER 다이어그램 / 스키마 마이그레이션**.
- **고급 SQL AST 자동완성**: 1차는 테이블·컬럼 이름 수준 자동완성.

## 7. 전체 완료 정의 (DoD)

1. 데스크톱 및 `vscode.dev`에서 `.db` 파일을 열면 3초 안에 테이블 목록이 보인다.
2. `WITHOUT ROWID` 포함 테이블을 열어 정렬·다중 필터·페이지 이동으로 조회할 수 있다.
3. 편집 모드를 Host 모달로 잠금 해제하고 셀 하나를 수정하면 즉시 트랜잭션 커밋되며 VS Code 재시작 후에도 유지된다.
4. 첫 쓰기 시 `globalStorageUri`에 WAL 안전 **Snapshot Backup**이 생성되고, 단일 테이블 편집 Undo와 낙관적 충돌 감지가 동작한다.
5. 모든 공개 seam 테스트(`DatabaseSession`, 3종 **Driver** 계약 테스트, `SqlGuard`, `ProtocolRouter`, Webview `jsdom`, Desktop/Web E2E)가 CI에서 통과한다.
