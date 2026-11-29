# DB File Viewer — 계획서

VS Code에서 `.db` 파일을 클릭하면 별도 프로그램 설치·실행 없이 바로 열어 조회하고 안전하게 수정까지 끝낼 수 있는 확장 프로젝트 계획서. 향후 원격 DB 서버(MySQL, PostgreSQL 등) 지원까지 같은 사용자 경험으로 확장할 수 있도록 설계되어 있다.

## 현재 상태

| 항목 | 상태 |
|---|---|
| 단계 | 계획·설계 문서 확정 (코드 구현 전) |
| 1차 대상 | SQLite 3 파일 (`.db`, `.sqlite`, `.sqlite3`, `.db3`) |
| 실행 환경 | 데스크톱(Win/macOS/Linux) + Remote(SSH/WSL/Dev Containers) + **`vscode.dev`(Web Extension Host)** |
| 편집 모델 | **기본 `read-only`** → 명시적 잠금 해제 후 편집, 즉시 커밋(dirty 미사용), `CustomReadonlyEditorProvider` |
| SQLite 엔진 | 3계층 어댑터(`node:sqlite` 우선 + `node-sqlite3-wasm` 레거시 폴백 + `@sqlite.org/sqlite-wasm` 웹), 데스크톱 M1부터 `worker_threads` 격리 |
| UI 스택 | Webview (`Preact` + 직접 구현 가상 스크롤 + `CodeMirror 6`), `esbuild` 번들 |
| 2차 비전 | 원격 DB 서버(MySQL, PostgreSQL) 확장 — UI·프로토콜·**Database Session** 재사용 |

## 핵심 결정 요약

1. **도메인 & 아키텍처 기준 문서**: 용어는 [GLOSSARY.md](../GLOSSARY.md), 주요 아키텍처 결정 근거는 [docs/adr/](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md), 1차 출처 기술 검증은 [01-sqlite-engines-and-vscode-apis.md](../docs/research/01-sqlite-engines-and-vscode-apis.md)에 분리 보관한다.
2. **DB 중립 깊은 모듈 (`DatabaseSession` + `SessionEditor`)**: 조회·편집·안전 가드·백업·Undo·감사를 하나의 깊은 모듈 뒤에 모으고, 파일 전용 기능과 엔진 차이는 `DriverFacets` 및 Host 포트 뒤로 숨겨 2차 원격 DB 확장에 대비한다 ([ADR-0003](../docs/adr/0003-db-agnostic-session-and-faceted-driver-seams.md)).
3. **1차 `CustomReadonlyEditorProvider` + 즉시 커밋**: dirty 상태와 Save/Revert 보일러플레이트 없이 파일 클릭 즉시 열리고 편집은 원자적 트랜잭션으로 바로 반영한다 ([ADR-0002](../docs/adr/0002-custom-readonly-editor-and-immediate-commit.md)).
4. **3계층 SQLite 드라이버 + M1 Worker 격리**: VS Code `1.101+` 내장 `node:sqlite`를 우선 사용해 완전한 WAL·성능을 확보하고, 구버전 VS Code(`1.90–1.100`)는 `node-sqlite3-wasm`, `vscode.dev`는 `@sqlite.org/sqlite-wasm`으로 단일 VSIX에서 모두 동작시킨다 ([ADR-0001](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)).
5. **안전장치 4종 세트**: 기본 `read-only`, 첫 쓰기 전 `globalStorageUri` 내 WAL 안전 **Snapshot Backup**(>100MB 3지선다 확인), Host 네이티브 모달 확인, 트리거/`CASCADE` 제외 50건 **Undo Entry** ([ADR-0004](../docs/adr/0004-read-only-default-snapshot-backup-and-host-modals.md)).
6. **Preact + 직접 구현 가상 스크롤 + CodeMirror 6**: 가볍고 테스트 가능하며 테마와 ARIA 규약을 일관되게 지킨다 ([ADR-0005](../docs/adr/0005-preact-webview-with-codemirror6.md)).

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
| [08-milestones.md](./08-milestones.md) | M0~M5 단계별 작업, 완료 조건, 우선순위 규칙 |
| [09-risks-and-decisions.md](./09-risks-and-decisions.md) | 리스크 매트릭스, ADR 인덱스, 확정 결정 기록(Q1–Q14) |
| [10-dev-setup.md](./10-dev-setup.md) | Node/Web 듀얼 엔트리 `package.json`, `esbuild.mjs`, 디버깅, VSIX 패키징 |
| [연구 노트](../docs/research/01-sqlite-engines-and-vscode-apis.md) | `node:sqlite`, `node-sqlite3-wasm`, `@sqlite.org/sqlite-wasm`, VS Code 문서 1차 검증 |

## 다음 액션

- [ ] M0 스파이크: 3계층 엔진 검증(S-1~S-9) + Web CJS `instantiateWasm` 검증 + `CustomReadonlyEditorProvider` + Preact 최소 동작 확인
- [ ] `npm init` 및 듀얼 엔트리(`main` + `browser`) 프로젝트 스캐폴딩 ([10-dev-setup.md](./10-dev-setup.md))
- [ ] M1 첫 수직 슬라이스(TDD red → green): 파일 열기 → `NodeSqliteDriver` → `DatabaseSession` → 테이블 페이지 조회
