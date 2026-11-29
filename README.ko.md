<p align="center">
  <img src="media/icon.png" alt="DB File Viewer icon" width="128" height="128" />
</p>

<h1 align="center">DB File Viewer</h1>

<p align="center">
  <a href="./README.md">English</a> | <b>한국어</b>
</p>

별도 데이터베이스 클라이언트 설치나 실행 없이 **VS Code 및 `vscode.dev` 내부에서 SQLite 파일(`.db`, `.sqlite`, `.sqlite3`, `.db3`)을 바로 열어 조회하고 안전하게 편집**할 수 있는 확장입니다.

## 주요 기능

- **클릭 즉시 열기**: Explorer에서 `.db` 계열 파일을 더블클릭하거나 `Open With...` / 명령 팔레트(`DB: Open Database File`, `DB: Open Database from Path`)로 바로 조회
- **3계층 SQLite 엔진 자동 선택**:
  - **VS Code `1.101+` 데스크톱 / Remote**: Node 내장 `node:sqlite` + `worker_threads` 격리 (완전한 WAL 지원, 네이티브 성능)
  - **구버전 VS Code (`1.90–1.100`) 폴백**: `node-sqlite3-wasm` + `worker_threads` 격리
  - **`vscode.dev` (웹)**: 공식 `@sqlite.org/sqlite-wasm` + `vscode.workspace.fs` (50MB 이하 권장, 읽기 전용 가상 FS 자동 보호)
- **안전한 기본 설계**:
  - 기본 **읽기 전용(`● Read-only`)** 시작 — 잠금 해제 시 VS Code 네이티브 모달 확인
  - 첫 쓰기 직전 `globalStorageUri` 내 **WAL 안전 Snapshot Backup** 생성(100MB 초과는 백업/건너뛰기/취소 선택)
  - **`WITHOUT ROWID` 복합 PK 테이블 편집 지원** (뷰·가상 테이블·고유 키 없는 테이블은 읽기 전용)
  - `NULL` 안전 낙관적 동시성(`IS ?`, 충돌 시 최신 행 자동 반환), 토크나이저 `SqlGuard`, 단일 테이블 편집 50건 Undo(트리거/`ON DELETE CASCADE`·SQL·DDL 제외), Output 채널 감사 로그
- **유연한 대용량 그리드 & 통합 `CellInspector`**:
  - 가변 열 너비 드래그·더블클릭 CJK Auto-fit·초기 스마트 폭·사이드바 스플리터 조절, `50 / 100 / 200 / 500`행 페이징, `offset > 50,000` 자동 keyset 전환
  - 행 밀도 프리셋(`Compact 24px` / `Normal 36px` / `Wrap`), 개별·일괄 행 높이 조절, 말줄임(`…`)·호버 프리뷰·멀티라인 배지(`↵ N줄`)
  - CodeMirror 6 기반 **통합 `CellInspector`**(우측/하단 도킹 전환, 라이브 추적 + 미저장 초안 보호, JSON `Pretty`/`Minify`/`Raw` 보기, 개행 보존 멀티라인 안전 편집)
  - **대용량 `BLOB` 안전 뷰어**: 4KB 바이트 범위 청크 페이징(`Hex`/`UTF-8`), 매직 헤더 이미지(`<= 5 MB` 자동 / `> 5 MB` 수동) 미리보기, 온디맨드 다운로드
  - 10종 필터(`=`, `≠`, `>`, `≥`, `<`, `≤`, `contains`, `starts with`, `is null`, `is not null`) 다중 `AND` 조합
  - CodeMirror 6 SQL 편집기(스키마 자동완성, 실행 중 워커 취소, 히스토리 50개) 및 CSV/JSON 내보내기

## 단축키

| 키 | 동작 |
|---|---|
| `Ctrl+Enter` / `Cmd+Enter` | SQL 쿼리 실행 또는 `CellInspector` 셀 수정 커밋 |
| `Space` / `Shift+Enter` | 선택 셀 `CellInspector` 열기/토글 (`Shift+Enter`는 즉시 편집 포커스) |
| `Alt+I` / `Alt+B` | 셀 인스펙터 패널 토글 / 좌측 스키마 사이드바 접기·펼치기 |
| `F5` (웹뷰 내) | 스키마 및 현재 테이블 새로고침 |
| `Ctrl+Z` / `Cmd+Z` | 입력창·인라인/CodeMirror 편집 포커스 우선 Undo, 그 외 마지막 DB 변경 Undo |
| `Ctrl+Shift+C` / `Cmd+Shift+C` | 선택 셀 값 복사 |
| `Ctrl+F` / `Cmd+F` | 현재 페이지 그리드 검색 |
| `Alt+←` / `Alt+→` | 이전 / 다음 페이지 이동 |
| `Esc` | 인라인 편집·호버 프리뷰·`CellInspector` 닫기 |

## 주요 설정

| 설정 | 기본값 | 설명 |
|---|---|---|
| `dbfile.pageSize` | `200` | 페이지당 행 수 (`50` / `100` / `200` / `500`) |
| `dbfile.maxRowsPerMessage` | `500` | 메시지당 최대 행 수 상한 (최대 500) |
| `dbfile.queryTimeoutMs` | `30000` | 쿼리 및 쓰기 배치 타임아웃(ms) |
| `dbfile.countMode` | `"cached"` | 행 수 계산 방식 (`"cached"` / `"always"` / `"never"`) |
| `dbfile.defaultWorkingMode` | `"read-only"` | 기본 작업 모드 (`"read-only"` / `"editing"`) |
| `dbfile.sqlite.foreignKeys` | `true` | 전 SQLite 드라이버 `PRAGMA foreign_keys = ON` 적용 |
| `dbfile.backup.location` | `"globalStorage"` | 백업 저장 위치 (`"globalStorage"` / `"sibling"`) |
| `dbfile.backup.maxRetained` | `5` | 보관할 최대 백업 수 |
| `dbfile.backup.autoPrune` | `false` | 오래된 백업 자동 정리 여부 |
| `dbfile.audit.enabled` | `true` | `DB File Viewer` Output 채널 감사 로그 활성화 |

## 개발 및 검증 명령

```bash
npm ci
npm run compile       # Node/Worker/Web/Webview 4타깃 esbuild 번들
npm run typecheck     # TypeScript strict 검사
npm test              # Vitest 5대 공개 Seam 통합·단위 테스트
npm run test:coverage # 커버리지 측정
npm run bench         # 성능 벤치마크 실행
npm run package       # VSIX 패키징
npm run build:all     # 캐시/산출물 정리 후 전체 빌드·테스트·벤치·VSIX 검증
npm run build:release # 프로덕션(minify) 클린 빌드·검증
```

## 라이선스

MIT ([LICENSE](./LICENSE))
