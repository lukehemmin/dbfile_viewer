# DB File Viewer — 계획서

VS Code에서 `.db` 파일을 클릭하면 별도 프로그램 설치·실행 없이 바로 열어 조회하고 안전하게 수정까지 끝낼 수 있는 확장 프로젝트 계획서. 향후 원격 DB 서버(MySQL, PostgreSQL 등) 지원까지 같은 사용자 경험으로 확장할 수 있도록 설계되어 있다.

## 현재 상태

| 항목 | 상태 |
|---|---|
| 단계 | **v1(M0–M5) 구현·테스트·VSIX 패키징 완료** / **v1.1(M6) 그리드 UX·셀 편집기 고도화 계획 확정** |
| 1차 대상 | SQLite 3 파일 (`.db`, `.sqlite`, `.sqlite3`, `.db3`) |
| 실행 환경 | 데스크톱(Win/macOS/Linux) + Remote(SSH/WSL/Dev Containers) + **`vscode.dev`(Web Extension Host)** |
| 편집 모델 | **기본 `read-only`** → 명시적 잠금 해제 후 편집, 즉시 커밋(dirty 미사용), `CustomReadonlyEditorProvider` |
| SQLite 엔진 | 3계층 어댑터(`node:sqlite` 우선 + `node-sqlite3-wasm` 레거시 폴백 + `@sqlite.org/sqlite-wasm` 웹), 데스크톱 M1부터 `worker_threads` 격리 |
| UI 스택 | Webview (`Preact` + 직접 구현 가상 스크롤(v1.1 가변 열·행 `GridLayoutModel`) + `CodeMirror 6` 쿼리/셀 편집기), `esbuild` 번들 |
| 2차 비전 | 원격 DB 서버(MySQL, PostgreSQL) 확장 — UI·프로토콜·**Database Session** 재사용 |

## 핵심 결정 요약

1. **도메인 & 아키텍처 기준 문서**: 용어는 [GLOSSARY.md](../GLOSSARY.md), 주요 아키텍처 결정 근거는 [docs/adr/](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md), 1차 출처 기술 검증은 [01-sqlite-engines-and-vscode-apis.md](../docs/research/01-sqlite-engines-and-vscode-apis.md)에 분리 보관한다.
2. **DB 중립 깊은 모듈 (`DatabaseSession` + `SessionEditor`)**: 조회·편집·안전 가드·백업·Undo·감사를 하나의 깊은 모듈 뒤에 모으고, 파일 전용 기능과 엔진 차이는 `DriverFacets` 및 Host 포트 뒤로 숨겨 2차 원격 DB 확장에 대비한다 ([ADR-0003](../docs/adr/0003-db-agnostic-session-and-faceted-driver-seams.md)).
3. **1차 `CustomReadonlyEditorProvider` + 즉시 커밋**: dirty 상태와 Save/Revert 보일러플레이트 없이 파일 클릭 즉시 열리고 편집은 원자적 트랜잭션으로 바로 반영한다 ([ADR-0002](../docs/adr/0002-custom-readonly-editor-and-immediate-commit.md)).
4. **3계층 SQLite 드라이버 + M1 Worker 격리**: VS Code `1.101+` 내장 `node:sqlite`를 우선 사용해 완전한 WAL·성능을 확보하고, 구버전 VS Code(`1.90–1.100`)는 `node-sqlite3-wasm`, `vscode.dev`는 `@sqlite.org/sqlite-wasm`으로 단일 VSIX에서 모두 동작시킨다 ([ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)).
5. **안전장치 4종 세트**: 기본 `read-only`, 첫 쓰기 전 `globalStorageUri` 내 WAL 안전 **Snapshot Backup**(>100MB 3지선다 확인), Host 네이티브 모달 확인, 트리거/`CASCADE` 제외 50건 **Undo Entry** ([ADR-0004](../docs/adr/0004-read-only-default-snapshot-backup-and-host-modals.md)).
6. **Preact + 직접 구현 가상 스크롤 + CodeMirror 6**: 가볍고 테스트 가능하며 테마와 ARIA 규약을 일관되게 지킨다 ([ADR-0005](../docs/adr/0005-preact-webview-with-codemirror6.md)).
7. **v1.1 가변 그리드 UX & 통합 셀 인스펙터 (`M6`)**: `GridLayoutModel`(열 드래그·CJK 가중 Auto-fit·밀도/행 리사이즈·prefix-sum 가상 스크롤)과 CodeMirror 6 재사용 통합 `CellInspector`(우측/하단 도킹·라이브 추적·JSON Pretty·개행 보존 멀티라인 편집) 및 FTS5 행 수 추정 보정을 추가한다 ([11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md), [ADR-0006](../docs/adr/0006-variable-grid-layout-and-unified-cell-inspector.md)).

## 읽는 순서

| 문서 | 내용 |
|---|---|
| [GLOSSARY.md](../GLOSSARY.md) | 구현 상세를 배제한 프로젝트 고유 도메인 용어집 |
| [01-requirements.md](./01-requirements.md) | 문제 정의, 페르소나, 기능/비기능 요구사항, 1차/2차 범위 |
| [02-architecture.md](./02-architecture.md) | 깊은 모듈 & Seam 설계, Design It Twice 비교, 프로토콜, 폴더 구조 |
| [03-sqlite-engine.md](./03-sqlite-engine.md) | 3계층 SQLite 드라이버 전략, `DatabaseDriver` / `DriverFacets`, 타입 매핑 |
| [04-ui-spec.md](./04-ui-spec.md) | Preact 레이아웃, 인터랙션, 상태, 단축키, 접근성 |
| [05-editing-and-safety.md](./05-editing-and-safety.md) | `Working Mode`, `WITHOUT ROWID`, 백업, 가드, Undo, 외부 변경, 감사 로그 |
| [06-performance.md](./06-performance.md) | Worker 격리, `vscode.dev` 50MB 프로파일, 페이지네이션, 가상 스크롤, 취소 |
| [07-testing.md](./07-testing.md) | TDD 5대 공개 Seam, 드라이버 계약 스위트, 수직 슬라이스, CI |
| [08-milestones.md](./08-milestones.md) | M0~M6 단계별 작업, 완료 조건, 우선순위 규칙 |
| [09-risks-and-decisions.md](./09-risks-and-decisions.md) | 리스크 매트릭스, ADR 인덱스, 확정 결정 기록(Q1–Q18) |
| [10-dev-setup.md](./10-dev-setup.md) | Node/Web 듀얼 엔트리 `package.json`, `esbuild.mjs`, 디버깅, VSIX 패키징 |
| [11-grid-ux-and-cell-editor.md](./11-grid-ux-and-cell-editor.md) | **(v1.1)** 열·행 크기 조절, 호버 프리뷰, 통합 `CellInspector`, 멀티라인 편집, 4KB BLOB/이미지 미리보기, FTS5 추정 보정 |
| [12-lazy-cell-handle-reliability.md](./12-lazy-cell-handle-reliability.md) | **(v1.2 제안)** 뷰·가상 테이블·`WITHOUT ROWID BLOB PK`·`rowid` 가려짐·대용량 SQL `Cell Reference` 만료 해결 설계 및 TDD 계획 |
| [연구 노트](../docs/research/01-sqlite-engines-and-vscode-apis.md) | `node:sqlite`, `node-sqlite3-wasm`, `@sqlite.org/sqlite-wasm`, VS Code 문서 1차 검증 |

## 다음 액션

- [x] v1 (M0–M5) 코어 도메인·3계층 SQLite 드라이버·Host·Webview 구현, TDD 5계층 테스트·벤치마크·원클릭 클린 빌드(`scripts/build-all.sh`)·VSIX 패키징 완료
- [x] M6 (v1.1) 그리드 UX · 통합 `CellInspector` · 4KB BLOB 청크/이미지 미리보기 · FTS5 행 수 추정 보정 구현·문서 동기화 및 커밋(`68a0a72`) 완료
- [ ] **(승인 대기)** [12-lazy-cell-handle-reliability.md](./12-lazy-cell-handle-reliability.md) & [ADR-0007](../docs/adr/0007-read-addressable-lazy-cell-handles.md) v1.2 `Cell Reference` 3계층 해소 구현 및 TDD 수직 슬라이스 검증
- [ ] **(승인 대기)** Windows CI 테스트 안정화(`pathToFileURL`/`fileURLToPath`·`EBUSY` 재시도) 및 Dependabot `minimatch` 충돌 대응 ([07-testing.md](./07-testing.md), [10-dev-setup.md](./10-dev-setup.md))
