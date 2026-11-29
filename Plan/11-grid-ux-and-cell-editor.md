# 11. 그리드 레이아웃 UX · 통합 셀 인스펙터 · 멀티라인 편집 (v1.1)

본 문서는 v1 실제 테스트([image.png](../image/image.png))에서 확인된 **데이터 가독성, 열·행 크기 조절, 긴/멀티라인 텍스트 편집 불편**을 해결하기 위한 v1.1 상세 설계 명세다([ADR-0006](../docs/adr/0006-variable-grid-layout-and-unified-cell-inspector.md)).

## 1. 배경 및 실사용 피드백 진단

실제 SQLite 파일(`memory.db`)을 확장으로 열어 검증한 결과, 현재 v1 Webview와 카탈로그 추정에 아래 5가지 구조적 불편과 결함이 확인되었다.

| # | 관찰 현상 (`memory.db`) | 현재 코드 원인 | 사용자 영향 |
|---|---|---|---|
| 1 | 긴 문자열(`permalink`, `title`)이 `…` 없이 글자 중간에서 뚝 끊김 | [DataGrid.tsx](../src/webview/views/DataGrid.tsx#L19-L23) 고정 `APPROX_COL_WIDTH = 160` + [styles.css](../src/webview/styles.css#L372-L385) flex 자식 `.cell-text`의 `min-width: 0; overflow: hidden; text-overflow: ellipsis` 누락 | 가려진 부분이 있는지 구분 어렵고, 마우스 드래그로도 보이지 않는 구간을 읽거나 선택할 수 없음 |
| 2 | 짧은 정수 컬럼(`id`)과 긴 텍스트 컬럼이 모두 동일 폭(160px), 행 높이도 24px 고정 | [DataGrid.tsx](../src/webview/views/DataGrid.tsx#L462) 단일 `ROW_HEIGHT = 24`, 열/행 리사이즈 상태 모델 부재 | 원하는 대로 열·행을 넓히거나 줄여볼 수 없고 멀티라인 행을 펼쳐 보기 불가 |
| 3 | 인라인 편집 시 좁은 셀 폭에 갇히고 멀티라인 입력 불가 | [DataGrid.tsx](../src/webview/views/DataGrid.tsx#L517-L542) 단일행 `<input type="text">`만 사용 | 긴 문장·JSON·멀티라인 텍스트 편집이 불편하며 **줄바꿈(`\n`) 포함 셀 더블클릭 시 개행 손실 위험** |
| 4 | 상세 패널이 4KB 초과 `text-truncated`·`BLOB` 전용 및 읽기 전용 | 기존 `CellDrawer.tsx`(현 [CellInspector.tsx](../src/webview/views/CellInspector.tsx)로 대체)가 일반 텍스트 편집과 4KB 이하 텍스트 상세 조회를 지원하지 않았음 | 일반 길이(50~4,000자) 문자열을 넓은 창에서 선택·복사·수정할 수 없음 |
| 5 | 좌측 긴 테이블명(`search_vector_embeddings_vector_chu`) 절단 및 FTS5 `search_index_data ~1,236,950,581,261` 왜곡 | [App.tsx](../src/webview/views/App.tsx#L69-L70)의 `sidebarWidth` 리사이저 핸들 미구현 + [sqliteIntrospector.ts](../src/core/internal/sqliteIntrospector.ts#L131-L143)·[sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts#L571-L596)·[webWasmSqliteDriver.ts](../src/drivers/sqlite/webWasmSqliteDriver.ts#L253-L279) 중복 `MAX("rowid")` 추정 | 사이드바 폭 조절 불가 및 FTS5 비트패킹 블록 ID가 1.2조 행으로 오인 표시됨 |

---

## 2. 목표 UX 및 인터랙션 명세

### 2.1 셀 가독성, 멀티라인 배지 및 호버 프리뷰

- **정상 말줄임(`…`)**: `.grid-cell` 내부 `.cell-text`에 `min-width: 0; overflow: hidden; text-overflow: ellipsis;`를 적용해 가려진 텍스트가 있음을 명확히 드러낸다.
- **멀티라인 배지**: 문자열에 `\n` 또는 `\r`이 포함된 경우 단일행 표시 상태에서 우측 끝에 `↵ N줄` 배지를 함께 표시해 읽기 전용 모드에서도 여러 줄 데이터임을 즉시 인지하게 한다.
- **잘린 셀 호버 프리뷰**: 텍스트가 셀 너비보다 넓어 잘린 경우(또는 멀티라인인 경우) 마우스를 **300ms** 이상 올리면 가려진 전문(최대 1,000자, 10줄 요약)을 보여주는 읽기용 프리뷰 팝오버를 표시한다. 포인터가 벗어나거나 스크롤하거나 `Esc`를 누르면 즉시 닫힌다.

### 2.2 열(Column) 리사이즈 및 스마트 초기 폭

- **드래그 리사이즈**: 모든 헤더 셀 우측 끝에 **6px 히트 영역 리사이즈 핸들**(`cursor: col-resize`)을 배치한다. 드래그로 **`64px` ~ `640px`** 범위에서 자유롭게 조절하며, 드래그 완료 시 클릭 정렬(`onToggleSort`)이 오발화되지 않도록 클릭 가드를 둔다.
- **핸들 더블클릭 → Auto-fit**: 헤더 우측 핸들을 더블클릭하면 헤더명 + 현재 페이지 행 값의 표시 폭을 측정해 **`72px` ~ `480px`** 범위로 자동 맞춤한다(한글·CJK 전각 문자는 영문 대비 2배 폭 가중치 적용).
- **초기 로드 스마트 기본 폭**: **Table**을 처음 열 때 모든 열을 일률 160px로 두지 않고, 컬럼 타입(`INTEGER`/`REAL`/PK → `80~110px`, `TEXT` → `180~320px`)과 첫 50행 샘플 길이를 바탕으로 초기 폭을 자동 배분한다.
- **헤더 우클릭 메뉴 확장**: 기존 메뉴 아래 `이 열 자동 맞춤`, `모든 열 자동 맞춤`, `열 너비 초기화` 항목을 추가한다.
- **상태 유지**: 테이블별로 조절한 열 너비는 탭 전환·페이지 이동 후에도 유지되며 `PersistedWebviewState`에 저장된다.

### 2.3 행(Row) 높이 조절 및 보기 밀도

- **행 밀도 프리셋 (그리드 상단 바)**:
  - **`Compact` (`24px`, 기본값)**: 기존과 동일한 고밀도 단일행 보기(대량 행 스캔 최적화).
  - **`Normal` (`36px`)**: 상하 여백이 넉넉한 행 높이(짧은 2줄 또는 여백 있는 가독성).
  - **`Wrap` (가변 줄바꿈, 최대 4줄 / `112px`)**: 셀 내 `\n` 및 자동 줄바꿈(`white-space: pre-wrap; overflow-wrap: anywhere;`)을 활성화하고 해당 행에서 가장 줄 수가 많은 셀 기준으로 행 높이를 산출한다.
- **행 경계 드래그 리사이즈**:
  - 각 행 좌측 거터(체크박스/행 번호 열) 하단 경계선에 4px 리사이즈 핸들(`cursor: row-resize`)을 둔다.
  - **일반 드래그**: 해당 **개별 행** 높이를 **`24px` ~ `320px`** 범위로 조절(키가 있는 행 또는 현재 행 인덱스 기준). 높이가 `32px` 이상으로 늘어난 행은 자동으로 `white-space: pre-wrap`으로 전환되어 여러 줄 내용을 셀 안에서 직접 드래그 조회할 수 있다.
  - **`Shift + 드래그`**: 페이지 전체의 기본 행 높이를 일괄 조절한다.
  - **핸들 더블클릭**: 해당 행의 개별 높이를 기본 밀도 높이로 복원한다.

### 2.4 통합 셀 인스펙터 & 멀티라인 편집기 (`CellInspector`)

기존의 4KB/BLOB 전용 읽기 전용 `CellDrawer`를 모든 **Cell Value**를 지원하는 통합 **`CellInspector`**로 승격·대체한다.

- **열기 경로**:
  1. 포커스되거나 호버한 셀 우측 끝 **확장 아이콘(`⤢`)** 클릭
  2. 키보드 **`Space`**(인스펙터 열기) 또는 **`Shift+Enter`**(열고 즉시 편집 포커스)
  3. 셀 우클릭 메뉴 `상세 보기 / 편집`
  4. 그리드/툴바 상단 **`인스펙터`** 토글 버튼 (`Alt+I`)
  5. 멀티라인/장문 셀 더블클릭 자동 라우팅(§2.5)
- **도킹 위치 전환 & 리사이즈**:
  - 인스펙터 헤더에 **도킹 전환 버튼(`우측 도킹` ↔ `하단 도킹`)**을 제공한다.
  - **우측 도킹**: 폭 `280px ~ 680px` 드래그 리사이즈(긴 JSON·문서 세로 비교에 유리).
  - **하단 도킹**: 높이 `160px ~ 440px` 드래그 리사이즈(가로 폭이 넓은 한 줄 URL/로그·SQL 결과 비교에 유리).
- **라이브 추적 모드 (Live Follow, 기본 ON)**:
  - 인스펙터가 열려 있을 때 그리드에서 다른 셀을 클릭하거나 방향키로 이동하면 인스펙터 내용이 실시간으로 따라온다.
  - **미저장 초안 보호**: 인스펙터에서 값을 수정 중(`dirty === true`)인데 다른 셀로 이동하려 하면 자동 덮어쓰기를 막고 상단에 *"저장하지 않은 변경이 있습니다 — [저장 후 이동] [변경 버리고 이동] [계속 편집]"* 인라인 확인 바를 띄운다. (`핀 고정` 토글로 추적 일시 중지도 가능)
- **타입별 뷰어 & 포맷터**:
  - **일반/멀티라인 텍스트**: 전체 드래그 선택·복사 지원, `Word Wrap` 토글, 상단 메타 바에 `줄 수 · 문자 수 · UTF-8 바이트 수`를 **실시간(`analysis.utf8Bytes`)** 으로 표시한다(NULL 상태일 때는 `4자 · 4 B` 대신 **`NULL`** 로 표시).
  - **JSON 자동 감지**: 값이 `{` 또는 `[`로 시작해 `JSON.parse`에 성공하면 자동으로 **`Raw` ↔ `Pretty JSON`** 보기 탭과(편집 중) `포맷(Pretty)` / `압축(Minify)` 버튼을 활성화한다. 편집 중 JSON 문법 오류가 나면 실시간 오류 배지를 보여주되 `TEXT` 컬럼 특성상 사용자가 원하면 그대로 저장할 수 있다.
  - **숫자 / `BigInt` / `NaN` / `±Infinity` / `NULL`**: 정확한 문자열 원문 표시·복사 및 `NULL` 초안 토글 지원.
  - **`BLOB`**: §2.4.1의 4KB 바이트 범위 청크 뷰어 및 이미지 자동 미리보기 규약을 따른다.
- **CodeMirror 6 재사용 멀티라인 편집**:
  - `Working Mode === 'editing'`이고 편집 가능한 **Table**이면 인스펙터 내부가 바로 편집 가능한 **CodeMirror 6** 에디터로 동작한다(`read-only`일 때는 읽기 전용 뷰어 + 상단 `편집 잠금 해제` 유도 버튼 표시).
  - 에디터 내 **`Enter`**는 줄바꿈, **`Ctrl+Enter` / `Cmd+Enter`**는 즉시 커밋(`row.update`), **`Esc`**는 초안 취소, **`∅ NULL`** 버튼은 **초안 NULL 상태 토글**(이후 `저장 (Ctrl+Enter)` 로 커밋)을 수행한다.
  - `> 4KB` 절단 셀(`text-truncated`)은 인스펙터가 열리자마자 `cell.get`으로 전문을 로드한다. **로드 완료(`!loading`) 후에만 `EditorView` 를 마운트**해(미리보기 문자열이 `cmHistory`에 오염되는 것을 방지) 잘린 문자열로 덮어쓰는 사고를 막는다.

#### 2.4.1 대용량 BLOB 안전 조회 & 이미지 자동 미리보기

수 MB 이상 큰 `BLOB` 을 클릭할 때 전체 바이트 로드·Hex 문자열 렌더링으로 UI가 멈추지 않도록 아래 계약을 적용한다.

- **4KB 바이트 범위 청크 조회**: `DatabaseSession.getBlob`은 `compileSelectBlobSliceByKey`(방언별 `SUBSTR`/`SUBSTRING` + `LENGTH`)를 사용해 요청한 `[offset, offset + length)` 슬라이스만 읽는다(`offset > 0`이고 `length` 생략 시에도 끝까지 정확히 슬라이싱).
- **경계 입력 검증**: `ProtocolRouter`와 `DatabaseSession.getBlob`은 `offset` · `length` 가 0 이상의 안전한 정수(`Number.isSafeInteger(v) && v >= 0`)인지 검증하며 소수/`NaN`/`Infinity`/음수는 `INVALID_REQUEST`로 거부한다.
- **독립 요청 시퀀스 가드**: 인스펙터 셀 전환(`cellSeq`), 4KB 청크 페이지 이동(`chunkSeq`), 이미지 로드(`imageSeq`)를 서로 다른 시퀀스 카운터로 분리해 청크 페이지 이동이 진행 중인 이미지 로드를 취소시켜 `imageLoading` 이 고착되지 않도록 한다.
- **매직 헤더 시그니처 판별 & 이미지 미리보기**: 그리드 `previewHex`(앞 32바이트)로 `PNG`/`JPEG`/`GIF`/`WebP`/`BMP`/`ICO`(미리보기 가능 이미지) 및 `PDF`/`GZIP`/`ZIP`/`SQLite`/`Binary` 배지를 판별한다. 이미지가 **`<= 5 MB`** 이면 `이미지` 탭으로 자동 미리보기(원본 해상도 `W × H px` 표시)하고, **`> 5 MB`** 면 `[이미지 미리보기 불러오기]` 수동 로드 버튼을 제공한다.
- **`Hex` / `UTF-8` 페이지네이션 & 온디맨드 다운로드**: 현재 4KB 청크(`0x00000000 – 0x00000FFF`)와 `[⏮ 처음]` `[◀ 이전 4KB]` `[다음 4KB ▶]` 탐색만 렌더링하며, 전체 바이트 다운로드(0바이트 `BLOB` 포함)는 `BLOB 다운로드` 클릭 시점에만 온디맨드로 수행한다.

> **v1.2 확장 설계(승인 대기)**: `VIEW`, 가상 테이블(`FTS5`/`RTREE`), `BLOB`/`>4KB TEXT` PK `WITHOUT ROWID`, `rowid` 가려진 키 없는 테이블 및 `>4 MB` SQL 쿼리 탭에서 발생하는 `HANDLE_EXPIRED` 해소는 [12-lazy-cell-handle-reliability.md](./12-lazy-cell-handle-reliability.md)와 [ADR-0007](../docs/adr/0007-read-addressable-lazy-cell-handles.md)에 별도 정의한다.

### 2.5 안전한 인라인 vs 멀티라인 편집 분기 (`resolveEditSurface`)

편집 가능 상태에서 셀을 더블클릭했을 때 아래 규칙에 따라 편집 방식을 자동 선택한다.

| 조건 | 선택 편집기 | 이유 |
|---|---|---|
| 문자열에 `\n` 또는 `\r` 포함 | **`CellInspector` (자동 오픈 & 편집 포커스)** | `<input type="text">`는 개행을 공백으로 뭉개거나 잘라내 데이터 손실 유발 |
| 문자열 길이 `> 80`자 또는 현재 열 너비보다 길어 잘린 상태 | **`CellInspector` (자동 오픈 & 편집 포커스)** | 좁은 인라인 입력창 안에서 좌우 스크롤하며 편집하는 불편 해소 |
| `text-truncated` (> 4KB) 또는 `BLOB` | **`CellInspector`** | 전문 `cell.get` 로드 또는 hex/파일 다운로드 전용 흐름 필요 |
| JSON 객체/배열로 파싱되는 문자열 | **`CellInspector` (Pretty 지원)** | 구조화된 데이터 가독성 및 포맷팅 지원 |
| 짧은 단일행 스칼라 (`INTEGER`, `REAL`, 짧은 `TEXT`, `NULL`) | **기존 인라인 `<input>`** | 빠른 Tab 연속 입력 워크플로우 유지 |

> 단, 인라인 `<input>` 편집 도중에도 우측 확장 버튼(`⤢`) 또는 `Shift+Enter`를 누르면 현재 입력 중이던 `draftText`를 잃지 않고 `CellInspector`로 즉시 승격(handoff)할 수 있다.

### 2.6 좌측 스키마 사이드바 리사이즈 & 접기

- [App.tsx](../src/webview/views/App.tsx#L69-L70)에 이미 선언된 `sidebarWidth`(기본 `250px`)와 `sidebarCollapsed` 상태를 실제 UI와 연결한다.
- 사이드바 우측 경계선에 **6px 스플리터 핸들**(`180px ~ 480px`)을 배치하고, 상단 툴바 좌측에 사이드바 접기/펼치기 아이콘 버튼(`Alt+B`)을 추가한다. 조정된 폭과 접힘 상태는 `PersistedWebviewState`에 영속 저장한다.

### 2.7 추가 단축키 (기존 [04-ui-spec.md](./04-ui-spec.md) 확장)

| 키 | 동작 |
|---|---|
| `Space` | 포커스된 셀을 `CellInspector`로 열기 (이미 열려 있으면 닫기) |
| `Shift+Enter` | 포커스된 셀을 `CellInspector` 편집 모드로 즉시 열기(인라인 입력 중이면 `CellInspector`로 승격) |
| `Ctrl+Enter` / `Cmd+Enter` (`CellInspector` 포커스 시) | 현재 수정 중인 셀 값 즉시 커밋 (`row.update`) |
| `Alt+I` | 셀 인스펙터 패널 토글 |
| `Alt+B` | 좌측 스키마 사이드바 접기/펼치기 |

### 2.8 보너스 버그 수정: SQLite FTS5 섀도 테이블 / 희소 `rowid` 행 수 추정 보정

스크린샷에서 `search_index_data`가 `~1,236,950,581,261`행으로 표시된 원인은 `sqlite_stat1`이 없을 때 `SELECT COALESCE(MAX("rowid"), 0)`을 실행하는데, FTS5 `*_data` 섀도 테이블이 비트패킹된 64비트 블록 ID를 `rowid`로 저장하기 때문이다. 또한 같은 로직이 `sqliteIntrospector.ts`, `sqliteWorker.ts`, `webWasmSqliteDriver.ts` 3곳에 중복되어 있다.

- **수정 설계**: 단일 내부 헬퍼 `estimateSqliteTableRows(exec, schema, name, statMap?, meta?)`를 `sqliteIntrospector.ts`(또는 공유 내부 모듈)로 통합하고 3곳 모두에서 재사용한다( **Locality** 확보).
  1. 먼저 비용이 사실상 0인 바운디드 프로브 `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM "schema"."table" LIMIT 10001)`을 실행한다. `cnt < 10001`이면 테이블 규모와 무관하게 **1ms 이내에 정확한 행 수**를 얻는다(FTS5 `*_data` 및 소·중형 테이블 왜곡 영구 제거).
  2. `cnt === 10001`(1만 행 초과 테이블)일 때만 `sqlite_stat1` 추정치를 우선 사용한다.
  3. `sqlite_stat1`이 없는 대형 테이블에서, FTS5/RTREE 섀도 테이블 패턴(`%\_data`, `%\_idx`, `%\_content`, `%\_docsize`, `%\_config`, `%\_node`, `%\_parent`, `%\_rowid`) 또는 `WITHOUT ROWID` 테이블은 `MAX("rowid")` 추정을 건너뛰고 `null`을 반환해 백그라운드 `COUNT(*)` 정산(`table.countReady`)에 위임한다. 또한 음수(`est < 0`)나 스노우플레이크 희소 PK(`est > 1,000,000,000`) 역시 `null` 로 처리한다.
  4. **탭 격리 & 쿼리 결과 행 추적**: `QueryEditor`는 클릭된 셀의 실제 `rowIndex`를 전달하고 `<DataGrid key={activeTab.id} />`로 탭별 스크롤·포커스·호버 프리뷰 상태 누수를 차단한다.

---

## 3. 깊은 모듈 설계 & Design It Twice

### 3.1 Design It Twice 비교

| 후보 설계 | **Interface** 복잡도 | **Depth** / **Leverage** | 테스트 용이성 | 판단 |
|---|---|---|---|---|
| **A. HTML `<table>` + 브라우저 자동 레이아웃** | 낮음 | 낮음 (DOM 엔진에 위임) | E2E 의존, 30+ 컬럼 가로 가상화 충돌 | 기각 (열/행 가상 스크롤과 리사이즈 리플로우 제어 불가) |
| **B. `DataGrid.tsx` 내부에 리사이즈·포맷터·CodeMirror 직접 내장** | 높음 (`DataGridProps` 40+개 비대) | 얕음 (UI·레이아웃·포맷 강결합) | DOM + 타이머 결합으로 테스트 취약 | 기각 (**Locality** 훼손) |
| **C. 순수 깊은 Module 2개 (`GridLayoutModel`, `cellValueFormat`) + 통합 `CellInspector` UI Module** | **작음** (순수 값 입출력 + 4개 UI 액션) | **깊음** (prefix-sum 이진 탐색·CJK 가중 Auto-fit·JSON/멀티라인 판별을 은닉) | DOM 없이 Vitest 순수 단위 테스트 즉시 가능 | **채택** |

### 3.2 `GridLayoutModel` Module (`src/webview/state/gridLayout.ts`)

가변 열 너비, 스마트 초기 폭, 밀도 프리셋, 개별 행 높이, prefix-sum 기반 `O(log N)` 가상 윈도우 산출을 캡슐화하는 순수 상태/계산 **Module**이다.

```typescript
export type RowDensityMode = 'compact' | 'normal' | 'wrap';

export interface GridLayoutState {
  readonly colWidths: Readonly<Record<string, number>>;
  readonly rowDensity: RowDensityMode;
  readonly baseRowHeight: number; // compact=24, normal=36, Shift+드래그 조정값
  readonly rowHeights: Readonly<Record<string, number>>; // rowKey 기준 개별 행 높이 오버라이드
  readonly smartSeeded: boolean;
}

export interface GridLayoutMetrics {
  readonly totalHeight: number;
  readonly rowTopOffsets: Int32Array;       // 길이 = rows.length + 1 (prefix-sum)
  readonly resolvedRowHeights: Int32Array;
  readonly totalWidth: number;
  readonly colLeftOffsets: Int32Array;      // 길이 = visibleCols.length + 1
  readonly resolvedColWidths: Int32Array;
}

export interface VirtualWindow extends GridLayoutMetrics {
  readonly startRow: number;
  readonly endRow: number;     // exclusive
  readonly startCol: number;
  readonly endCol: number;     // exclusive
}

export function createGridLayout(saved?: PersistedTableLayout): GridLayoutState;
export function seedSmartColumnWidths(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  sampleRows: readonly GridRow[],
): GridLayoutState;
export function resizeColumn(state: GridLayoutState, colName: string, widthPx: number): GridLayoutState;
export function autoFitColumn(
  state: GridLayoutState,
  col: ColumnInfo,
  rows: readonly GridRow[],
): GridLayoutState;
export function autoFitAllColumns(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
): GridLayoutState;
export function resetColumnWidths(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  sampleRows: readonly GridRow[],
): GridLayoutState;
export function setRowDensity(state: GridLayoutState, mode: RowDensityMode): GridLayoutState;
export function resizeRow(state: GridLayoutState, rowKey: string, heightPx: number): GridLayoutState;
export function resetRowHeight(state: GridLayoutState, rowKey: string): GridLayoutState;
export function isCellTextTruncated(value: CellValue, colWidthPx: number): boolean;
export function precomputeGridMetrics(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
): GridLayoutMetrics;
export function sliceVirtualWindow(
  metrics: GridLayoutMetrics,
  colCount: number,
  rowCount: number,
  viewport: { readonly scrollTop: number; readonly scrollLeft: number; readonly width: number; readonly height: number },
): VirtualWindow;
export function computeVirtualWindow(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
  viewport: { readonly scrollTop: number; readonly scrollLeft: number; readonly width: number; readonly height: number },
): VirtualWindow;
```

- **CJK 가중 표시 폭 계산**: Auto-fit 및 `Wrap` 줄바꿈 높이를 추정할 때 ASCII는 `1`, 한글/한자/일본어 전각 문자(`[\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF]`)는 `2` 단위로 계산해 한글 제목이 조기 절단되지 않도록 한다.
- **성능 불변식**: `dbfile.maxRowsPerMessage <= 500` 불변식 덕분에 한 페이지 내 `rowTopOffsets` prefix-sum 길이와 `lowerBound` 이진 탐색은 최대 501개 원소에 불과하여, 행 높이 드래그 중 60fps 리렌더에서도 계산 비용 `< 0.1ms`를 보장한다.

### 3.3 `cellValueFormat` & `CellInspector` Module

- **`src/webview/state/cellValueFormat.ts`** (DOM 없는 순수 판별/변환 **Module**):

```typescript
export type EditSurfaceTarget = 'inline-input' | 'inspector';

export interface EditSurfaceDecision {
  readonly target: EditSurfaceTarget;
  readonly reason: 'multiline' | 'long-text' | 'truncated-ref' | 'blob' | 'json' | 'scalar';
}

export interface CellFormatAnalysis {
  readonly lineCount: number;
  readonly charCount: number;
  readonly utf8Bytes: number;
  readonly isMultiline: boolean;
  readonly isJson: boolean;
  readonly jsonValid: boolean;
  readonly jsonError?: string;
}

export function resolveEditSurface(
  value: CellValue,
  opts?: { readonly truncatedInGrid?: boolean },
): EditSurfaceDecision;

export function analyzeCellText(text: string): CellFormatAnalysis;
export function tryPrettyJson(text: string): { readonly ok: true; readonly formatted: string } | { readonly ok: false; readonly error: string };
export function tryMinifyJson(text: string): { readonly ok: true; readonly minified: string } | { readonly ok: false; readonly error: string };
```

- **`src/webview/views/CellInspector.tsx`** (상태 머신):

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> LoadingFull: "inspect truncated cell"
    Closed --> Inspecting: "inspect ready cell"
    Closed --> Editing: "open directly for edit"
    LoadingFull --> Inspecting: "cell.get ok"
    LoadingFull --> LoadError: "cell.get fail"
    Inspecting --> Editing: "focus editor in editing mode"
    Editing --> DraftSwitchGuard: "cell changed while dirty"
    DraftSwitchGuard --> Editing: "keep editing"
    DraftSwitchGuard --> Saving: "save then move"
    Editing --> Saving: "commit Ctrl+Enter"
    Saving --> Inspecting: "row.update ok"
    Saving --> ConflictReview: "Optimistic Conflict"
    ConflictReview --> Editing: "overwrite or reload currentRow"
    Inspecting --> Closed: "close or Esc"
    Editing --> Closed: "Esc after discard"
```

- **`PersistedWebviewState` 확장 ([store.ts](../src/webview/state/store.ts#L77-L84))**:
  - 기존 필드를 유지한 채 선택 필드 `inspectorDock?: 'right' | 'bottom'`, `inspectorSize?: number`, `inspectorLiveFollow?: boolean`, `tableLayouts?: Record<string, PersistedTableLayout>`를 추가해 기존 저장 상태를 가진 Webview에서도 깨지지 않고 복원된다.

### 3.4 프로토콜 및 백엔드 영향도

- `src/shared/protocol.ts`의 요청/응답 스키마(`cell.get`, `blob.get`, `row.update`, `table.page`)는 기존 필드를 **하위 호환 그대로 유지**하며, `ProtocolRouter`에서 `blob.get.offset` / `blob.get.length`에 대한 **음이 아닌 안전 정수 검증(`INVALID_REQUEST`)** 만 강화한다.
- Core 계층 변경은 두 가지다:
  1. §2.8의 **`estimateSqliteTableRows` 통합**(FTS5 섀도 테이블 / 희소·음수 `rowid` 행 수 추정 왜곡 보정).
  2. §2.4.1의 **`compileSelectBlobSliceByKey` & `DatabaseSession.getBlob` 바이트 슬라이싱**(방언 중립 `SUBSTR`/`SUBSTRING` + `LENGTH`로 4KB 청크만 조회해 대용량 BLOB 전체 IPC 전송 차단).

---

## 4. 편집 안전성 및 낙관적 동시성 연동

[05-editing-and-safety.md](./05-editing-and-safety.md)의 5대 불변 원칙은 모두 그대로 강제한다.

1. **`hasPendingUnsentWork` 확장**: [store.ts](../src/webview/state/store.ts#L142-L150)의 `hasPendingUnsentWork`가 `inlineEdit` 뿐 아니라 `CellInspector`의 미저장 편집 상태(`inspectorDirty === true`)도 함께 검사한다. **External Change** 배너가 떴을 때 *"지금 새로고침하면 작성 중인 입력이 사라집니다"* 경고가 멀티라인 편집 중에도 정확히 표시된다.
2. **`> 4KB` `text-truncated` 편집 동시성**: `cell.get`으로 전체 문자열을 불러온 뒤 편집을 커밋할 때, `row.update`의 `CellPatch.expected`에는 페이지에서 받은 원본 **Cell Value**(`text-truncated` 핸들 또는 전문 문자열)를 넘긴다. [dialectSqlBuilder.ts](../src/core/internal/dialectSqlBuilder.ts#L401-L432)의 `compileOptimisticColumnPredicate`가 바이트 길이+접두 해시를 원자적 `WHERE` 절로 검증하므로, 다른 프로세스가 그사이 값을 바꿨다면 **Optimistic Conflict**가 감지되어 최신 `currentRow`로 인스펙터와 그리드를 동기화한다.
3. **`Ctrl+Z` 충돌 방지**: [App.tsx](../src/webview/views/App.tsx)의 전역 `Ctrl+Z` 핸들러는 `.cm-editor`, `<input>`, `<textarea>`, `[contenteditable="true"]` 내부 포커스 시 세션 `edit.undo`를 가로채지 않고 입력 요소 자체 Undo가 우선 동작한다. 또한 `> 4KB` 셀은 `fullText` 로드 완료 후에만 CodeMirror를 마운트해 `cmHistory`에 절단 미리보기가 섞이지 않게 보장한다.
4. **기본 `read-only` 존중**: 읽기 전용 **Working Mode** 또는 읽기 전용 **Table**에서는 인스펙터가 드래그 조회·복사·JSON Pretty 보기만 허용하며, 실수로 내용을 수정하려 할 경우 상단 `편집 잠금 해제` 버튼을 안내한다.

---

## 5. TDD Seam 확장 및 수직 슬라이스 구현 계획

구현 단계는 [`tdd` 스킬](./07-testing.md) 원칙에 따라 아래 사전 합의 **Seam**에서 Red → Green 수직 슬라이스로 진행한다.

### 5.1 사전 합의 테스트 Seam

| Seam | 테스트 대상 & 도구 | 검증 범위 (Catches) | 미검증 범위 (Misses) |
|---|---|---|---|
| **Seam 2 & 4 보강** | `estimateSqliteTableRows` / `getBlob` / `ProtocolRouter` (Vitest + 실제 SQLite FTS5 & BLOB 픽스처) | FTS5 `*_data` 섀도·음수/희소 `rowid` 추정, `offset > 0`(`length` 생략 포함) 바이트 슬라이스, 소수/`NaN`/음수 `offset`/`length` `INVALID_REQUEST` 거부 | 실제 수천만 행 디스크 I/O 프로파일 |
| **Seam 5a** | `GridLayoutModel` (`vitest`, 순수 함수) | 열 드래그 클램핑, CJK 가중 Auto-fit, `Compact`/`Normal`/`Wrap` 높이 산출, 개별 행 리사이즈, `precomputeGridMetrics`(`Int32Array`) + `sliceVirtualWindow` 경계, `isCellTextTruncated`, 직렬화 복원 | 실제 브라우저 폰트 메트릭 미세 차이 |
| **Seam 5b** | `cellValueFormat` (`vitest`, 순수 함수) | `\n`/`\r`·장문·`text-truncated`·JSON·BLOB vs 스칼라에 대한 `resolveEditSurface` 라우팅, JSON Pretty/Minify·오류 진단, 줄/바이트 계산, BLOB 매직 시그니처(`PNG`/`JPEG`/`GIF`/`WebP`/`BMP`/`ICO`/`PDF`/`GZIP`/`ZIP`/`SQLite`) 및 `formatHexDump` | DOM 내 CodeMirror 키바인딩 이벤트 전달 |
| **Seam 5c** | `DataGrid` + `CellInspector` + `App` (`vitest` + `jsdom`) | 멀티라인 더블클릭 시 `<input>` 대신 `CellInspector` 열림(개행 보존), `cell.get` 완료 전 편집 잠금, `NULL` 메타 표시, `Ctrl+Enter` 저장, `dirty` 전환 보호 및 `External Change` 경고, 열/행 리사이즈·`Wrap`(>=32px)·호버 `⤢`·`Space` 토글 닫기, 4KB BLOB 청크 페이지네이션 및 `<=5MB`/`>5MB` 이미지 미리보기 | 실제 VS Code Webview 스크롤바 픽셀 렌더링 |

### 5.2 수직 슬라이스 구현 순서

1. **Slice 1 — FTS5 / 희소 `rowid` 행 수 추정 보정 (`estimateSqliteTableRows`)**: Red 테스트(FTS5 가상 테이블 및 `*_data` 섀도 테이블 포함 DB 생성 후 `listCatalog` / `getRowCount`가 1.2조 대신 실제 행 수 반환) → 3곳 중복 로직 통합 구현 → Green.
2. **Slice 2 — `GridLayoutModel` + 열 리사이즈·Auto-fit·말줄임(`…`)·사이드바 스플리터**: `.cell-text` ellipsis CSS 수정 + 열 드래그/더블클릭 Auto-fit + 사이드바 리사이저/접기 연결.
3. **Slice 3 — 행 밀도(`Compact`/`Normal`/`Wrap`) + 행 경계 리사이즈 + Prefix-sum 가상 스크롤**: `DataGrid`의 고정 `ROW_HEIGHT = 24`와 `APPROX_COL_WIDTH = 160` 하드코딩을 `GridLayoutModel.computeVirtualWindow`로 교체.
4. **Slice 4 — `cellValueFormat` & 통합 `CellInspector` (읽기·포맷·도킹·라이브 추적)**: `CellDrawer`를 `CellInspector`로 전환하고 우측/하단 도킹, JSON `Raw`/`Pretty`, Word Wrap, `Space`/`Alt+I` 단축키 구현.
5. **Slice 5 — `CellInspector` CodeMirror 6 멀티라인 편집 + `resolveEditSurface` 분기 + 동시성/초안 보호**: 개행 보존 편집, `>4KB` 지연 로드 후 편집, `dirty` 전환 가드, `CONFLICT` 동기화, `hasPendingUnsentWork` 연동.
6. **Slice 6 — 잘린 셀 호버 프리뷰 + 상태 영속화 + `build-all.sh` 클린 검증 & VSIX QA**: 테스트/커버리지(≥ 80%)·벤치마크·실제 `memory.db` 수동 검증 완료.
