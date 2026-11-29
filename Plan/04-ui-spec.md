# 04. UI 명세

## 1. 레이아웃 및 스택

Webview UI는 **Preact(~4KB, `esbuild` JSX) + 직접 구현 가상 스크롤(24px 고정 행 높이) + CodeMirror 6**을 사용한다([ADR-0005](../docs/adr/0005-preact-webview-with-codemirror6.md)).

```
┌──────────────────────────────────────────────────────────────────────┐
│ 🗄 mydata.db   [FK: ON]   ● Read-only   [🔓 편집 잠금 해제] [↩ Undo]  │ 툴바
├──────────────────┬───────────────────────────────────────────────────┤
│ 🔍 테이블 필터    │ [ users ✕ ] [ orders ] [ 쿼리 1 ]                 │ 탭
│ ▾ main (카탈로그) ├───────────────────────────────────────────────────┤
│   ▾ users        │ id │ name    │ email        │ created_at          │
│      id INTEGER  ├────┼─────────┼──────────────┼─────────────────────┤
│      name TEXT   │  1 │ 홍길동   │ h@ex.com     │ 2026-01-02          │
│      email TEXT  │  2 │ 김철수   │ k@ex.com     │ 2026-01-03          │
│   ▸ kv_store 🔑  │  3 │ NULL     │ —            │ 2026-01-05          │
│   ▸ v_summary 🔒 │  …                                                 │
├──────────────────┼───────────────────────────────────────────────────┤
│                  │ ◀ 1 / 25 ▶ [200행▾] 총 ~4,912행  [내보내기▾] [+ 행]│ 하단 바
│                  │ 필터: email contains "ex.com"  [ + 필터 ]          │
└──────────────────┴───────────────────────────────────────────────────┘
```

- **좌측 스키마 패널**: 220~320px, 드래그 폭 조절·접기 가능. 1차 `main` 카탈로그 아래 테이블/뷰를 표시하며 2차 원격 DB의 다중 카탈로그/스키마 트리를 그대로 수용한다.
- **우측 탭 영역**: 여러 테이블 탭 + SQL 쿼리 탭.
- **툴바**: **Database Source** 이름, **Capabilities** 경고 칩(예: `WAL 읽기 전용`, `웹 50MB 제한`), 외래키 상태(`FK: ON/OFF`), **Working Mode** 배지(`● Read-only` / `○ Editing`), 잠금 전환 버튼, `Undo (n)` 버튼, 백업 생성 후 `백업 폴더 열기` 액션.

## 2. 화면 상태

| 상태 | 표현 |
|---|---|
| 로딩 | 그리드 영역에 스켈레톤 행 5개 (전체 화면 스피너 금지) |
| 빈 테이블 | "행이 없습니다" + 편집 가능한 모드면 "행 추가" 버튼 |
| 에러 | 원인 + 출처 이름 + `다시 시도` / `Output 보기` 버튼 |
| 읽기 전용 (기본) | 툴바 `● Read-only`. 편집 시도 시 안내 토스트 + 잠금 해제 유도 |
| 읽기 전용 (구조적) | 뷰(`🔒`), 가상 테이블, 고유 식별자 없는 테이블, WAL 폴백, 읽기 전용 FS(`vscode.dev`)는 잠금 해제 불가 사유 툴팁 |
| 편집 가능(`WITHOUT ROWID`) | 🔑(복합 PK) 아이콘 표시, 잠금 해제 시 일반 테이블과 동일하게 인라인 편집·추가·삭제 가능 |
| 편집 모드 활성 | 배지 `○ Editing`, 툴바 상단 강조 테두리 |
| **External Change** | 상단 배너: 일반 상태면 *"외부에서 파일이 변경되었습니다"* + `새로고침`; **인라인 셀 편집 중이거나 미실행 SQL 초안이 있을 때만** *"지금 새로고침하면 작성 중인 입력이 사라집니다"* 경고 |
| 큰 값 상세 | 오른쪽 Drawer 패널(`CellDrawer`: 4KB 초과 TEXT 전문 로드, BLOB hex 뷰어 + 다운로드, `BigInt` 복사) |

## 3. 확인 UI 분리 원칙 (보안 경계)

- **Extension Host 네이티브 모달 (`ConfirmationPort`)**: 편집 잠금 해제, 100MB 초과 DB 백업 3지선다(`백업 후 계속`/`건너뛰기`/`취소`), `WHERE` 없는 DML, `DROP`(테이블명 타이핑 확인), >1,000행 영향, Undo 확인은 Webview가 아닌 **VS Code 네이티브 모달(`showWarningMessage`, `showInputBox`)**로만 확인한다.
- **Webview 오버레이/폼**: 셀 상세 Drawer, `+ 행 추가` 폼, 컬럼 필터 팝오버, CSV/JSON 내보내기 옵션.

## 4. 인터랙션

### 스키마 트리
| 동작 | 결과 |
|---|---|
| 테이블/뷰 클릭 | 해당 테이블 탭 열기(이미 열려 있으면 포커스) |
| 테이블 펼치기 (`▸`) | `schema.detail` 요청으로 컬럼·인덱스·외래키·트리거 지연 로딩(세션 캐시) |
| 컬럼 우클릭 | `이 컬럼으로 정렬`, `이 컬럼 필터 추가`, `컬럼명 복사` |
| 배지 툴팁 | 🔒(`뷰/식별자 없음/WAL 읽기 전용` 사유), 🔑(`WITHOUT ROWID` 복합 PK 편집 가능), ⚡(`트리거/CASCADE로 Undo 불가`) |

### 데이터 그리드
| 동작 | 결과 |
|---|---|
| 헤더 클릭 | asc → desc → 해제 (아이콘 표시) |
| 헤더 우클릭 | 정렬 해제, 필터 추가, 컬럼 숨기기 |
| 필터 추가 | `=`, `≠`, `>`, `>=`, `<`, `<=`, `contains`, `starts with`(대소문자 무시), `is null`, `is not null`. 다중 필터 `AND` 칩 표시 |
| 셀 클릭 | 선택 + 키보드 포커스; 4KB 초과 TEXT/BLOB은 상세 Drawer 열기 버튼 |
| 셀 더블클릭 | 인라인 편집 시작(편집 모드 & 편집 가능 테이블). 타입별 입력 보조(`BigInt`, `NULL` 토글, BLOB 파일 선택/hex) |
| 셀 우클릭 | 값 복사, 행 JSON 복사, `UPDATE` 문 생성, `NULL` 설정 |
| `Enter` / `Esc` / `Tab` | 편집 중: 커밋 / 취소 / 커밋 후 우측 셀 이동. 선택 중: 아래 셀 이동 |
| 행 체크박스 | 다중 선택 → 일괄 삭제(`row.delete`) |
| 하단 `+ 행` / `내보내기▾` | 새 행 폼(컬럼 기본값 표시) / 현재 테이블 CSV·JSON 저장(`export.data`) |

### 쿼리 탭
- CodeMirror 6 (`@codemirror/lang-sql`, 스키마 기반 테이블/컬럼 자동완성).
- `Ctrl+Enter` 실행 → 실행 중 `■ 취소` 버튼(`request.cancel`)으로 전환.
- 결과 행이 있으면 데이터 그리드 재사용(정렬·복사·내보내기), 0행/DML이면 요약 카드(`영향 행 3건, 12ms`).
- 세션 내 최근 50개 쿼리 히스토리 드롭다운.

## 5. 단축키

| 키 | 동작 |
|---|---|
| `Ctrl+Enter` / `Cmd+Enter` | 쿼리 실행 |
| `F5` (webview 내) | 현재 테이블 및 스키마 새로고침 |
| `Ctrl+Z` / `Cmd+Z` | 셀 인라인 편집 중이면 편집 취소, 아니면 `edit.undo` 요청(Host 확인 후 적용) |
| `Ctrl+Shift+C` / `Cmd+Shift+C` | 선택 셀 값 복사 |
| `Ctrl+F` / `Cmd+F` (webview 내) | 현재 페이지 그리드 내 텍스트 검색 |
| `Alt+←` / `Alt+→` | 이전 / 다음 페이지 이동 |
| `Esc` | 인라인 편집 취소 / 상세 Drawer / 필터 팝오버 닫기 |

> VS Code 기본 단축키와 충돌하는 항목은 `package.json`의 `keybindings`에서 `when: activeCustomEditorId == 'dbfile.viewer'`로 한정한다.

## 6. 시각 규칙 및 접근성

- **테마**: 색상은 **VS Code 테마 변수만** 사용(`--vscode-editor-background`, `--vscode-editor-foreground`, `--vscode-panel-border`, `--vscode-list-hoverBackground`, `--vscode-focusBorder`, `--vscode-editorWarning-foreground`, `--vscode-testing-iconFailed` 등). 하드코딩 색상 금지.
- **폰트·셀 표현**: 모노스페이스 그리드(`--vscode-editor-font-family`), 고정 행 높이 24px. `NULL`은 회색 이탤릭 `NULL`, `NaN`/`∞`는 배지, `BLOB`은 `BLOB · 크기` + 아이콘, 숫자/`BigInt`는 우측 정렬.
- **ARIA**: `role="grid"`, `role="row"`, `role="gridcell"`, `aria-rowindex`, `aria-colindex`, 방향키/`Home`/`End` 탐색, `2px solid var(--vscode-focusBorder)` 포커스 링.
- **라이브 리전 & 문구**: 스크린리더 알림("200행 로드됨", "1개 셀 저장됨", "충돌로 최신 값을 불러왔습니다"). 에러는 항상 **원인 + 다음 행동**을 함께 안내하며, 색만으로 상태를 구분하지 않는다.
