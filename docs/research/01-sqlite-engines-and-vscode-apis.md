# 1차 출처 기반 기술 조사 보고서: SQLite 엔진 및 VS Code Extension API

본 문서는 `dbfile_viewer` 아키텍처와 드라이버 전략 수립을 위해 **공식 문서, 소스 코드, 공식 릴리스 메타데이터 등 1차 출처**만을 직접 검증하여 정리한 기술 근거 자료이다.

---

## 1. `node:sqlite` (Node.js 내장 SQLite)

### 1.1 버전 이력 및 안정성 현황
- **최초 도입**: Node.js `v22.5.0` (`--experimental-sqlite` 플래그 필요).
  - 출처: [Node.js `doc/api/sqlite.md` (`main`)](https://github.com/nodejs/node/blob/main/doc/api/sqlite.md) (`added: v22.5.0`)
- **기본 활성화(플래그 제거)**: Node.js **`v22.13.0`** 및 **`v23.4.0`** ([nodejs/node#55890](https://github.com/nodejs/node/pull/55890)). 단, `v22.x`의 [`lib/sqlite.js`](https://github.com/nodejs/node/blob/v22.x/lib/sqlite.js)는 import 시 런타임 `ExperimentalWarning`을 1회 출력하나 CLI 플래그는 필요하지 않다.
- **안정성 승격**:
  - `v22.x` LTS: `Stability: 1.1 - Active development` ([`v22.x/doc/api/sqlite.md`](https://github.com/nodejs/node/blob/v22.x/doc/api/sqlite.md))
  - `v24.15.0` / `v25.7.0`: `Stability: 1.2 - Release Candidate` ([nodejs/node#61262](https://github.com/nodejs/node/pull/61262))
  - `v27.0.0-alpha.0.2.0` (`main`): `Stability: 2 - Stable` ([nodejs/node#67654](https://github.com/nodejs/node/pull/67654))
- **클래스명 호환성**: Node `v26.11.0`([nodejs/node#65988](https://github.com/nodejs/node/pull/65988))에서 `DatabaseSync` / `StatementSync`가 `Database` / `Statement`로 개명되었으나 기존 이름도 별칭으로 유지된다(문서상 `DEP0210`/`DEP0211`, [`doc/api/deprecations.md`](https://github.com/nodejs/node/blob/main/doc/api/deprecations.md)). 전 버전 호환을 위해 `sqlite.Database ?? sqlite.DatabaseSync` 패턴을 사용한다.

### 1.2 `DatabaseSync` 옵션 및 API 버전 매트릭스
[`v22.14.0/doc/api/sqlite.md`](https://github.com/nodejs/node/blob/v22.14.0/doc/api/sqlite.md), [`v22.x/doc/api/sqlite.md`](https://github.com/nodejs/node/blob/v22.x/doc/api/sqlite.md), [`main/doc/api/sqlite.md`](https://github.com/nodejs/node/blob/main/doc/api/sqlite.md) 대조 결과:

| 옵션 / API | 기본값 | 최초 도입 | Node 22.14–22.17 대응 전략 |
|---|---|---|---|
| `open` (`boolean`) | `true` | `v22.5.0` | 기본 사용 가능 |
| `readOnly` (`boolean`) | `false` | `v22.5.0` | 파일 미존재 시 에러 |
| `enableForeignKeyConstraints` | **`true`** | `v22.5.0` | 기본 활성화, `PRAGMA foreign_keys`로 제어 가능 |
| `enableDoubleQuotedStringLiterals` | `false` | `v22.5.0` | 기본 비활성(안전) |
| `allowExtension` | `false` | `v22.5.0` | 확장 로드 차단 유지 |
| `timeout` (`number`, ms) | `0` | **`v22.16.0` / `v24.0.0`** ([PR #57752](https://github.com/nodejs/node/pull/57752)) | `22.14–22.15` 미지원 → **`PRAGMA busy_timeout = 5000`** 통일 사용 |
| `readBigInts` (`DatabaseSync` 옵션) | `false` | **`v22.18.0` / `v24.4.0`** ([PR #58697](https://github.com/nodejs/node/pull/58697)) | `22.14–22.17` 미지원 → 문장별 **`stmt.setReadBigInts(true)`**(`v22.5.0+`) 사용 |
| `sqlite.backup(sourceDb, path, opts)` | 비동기 `Promise<number>` | **`v22.16.0` / `v23.8.0`** | 피처 탐지 후 사용, 미지원 시 **`VACUUM INTO`** 폴백 |
| `statement.columns()` | 컬럼 메타데이터 | `v22.16.0` | `PRAGMA table_xinfo` 병행으로 안전 확보 |
| `defensive` (`boolean`) | `true` (`v24.14+`) | `v24.12.0` / `v25.1.0` ([PR #60217](https://github.com/nodejs/node/pull/60217)) | `SQLITE_DBCONFIG_DEFENSIVE` 래핑 |
| `serialize()` / `deserialize()` | `Uint8Array` | `v24.16.0` / `v26.1.0` | 웹 어댑터에서만 필요(`@sqlite.org/sqlite-wasm`) |

### 1.3 BigInt, 숫자 바인딩, BLOB, 쿼리 취소
- **`stmt.setReadBigInts(true)`**: `v22.5.0`부터 지원. 비활성 시 안전 정수 범위($\pm(2^{53}-1)$) 초과 `INTEGER` 조회 시 **`ERR_OUT_OF_RANGE`** 예외가 발생한다.
- **중요한 쓰기 바인딩 함정 (`number` → `REAL`)**: [`v22.x/src/node_sqlite.cc`](https://github.com/nodejs/node/blob/v22.x/src/node_sqlite.cc) 및 [`main/doc/api/sqlite.md`](https://github.com/nodejs/node/blob/main/doc/api/sqlite.md) 확인 결과, `node:sqlite`는 **JS `number`를 정수 여부와 무관하게 모두 `sqlite3_bind_double`(`REAL`)로 바인딩**한다. `sqlite3_bind_int64`(`INTEGER`)는 오직 JS `bigint`만 사용한다.
  - 영향: `rowid`, PK, 무타입 컬럼, 또는 `WHERE col IS ?` 낙관적 동시성 비교 시 정수 값을 `number`로 바인딩하면 `REAL`과 `INTEGER` 불일치가 발생할 수 있으므로, 정수 값을 `BigInt`로 바인딩해야 한다.
- **BLOB 및 미조회 반환값**: BLOB 읽기는 항상 `Uint8Array`를 반환하고, 쓰기도 `Uint8Array`를 받는다(`v22.5.0+`). `stmt.get()`은 행이 없을 때 `undefined`를 반환한다.
- **쿼리 취소 (`interrupt`) 미지원**: [`src/node_sqlite.cc`](https://github.com/nodejs/node/blob/main/src/node_sqlite.cc)에 `sqlite3_interrupt`/`sqlite3_progress_handler` 바인딩이 없으며 [nodejs/node#62227](https://github.com/nodejs/node/issues/62227)이 `not_planned`로 종결되었다. 따라서 **전용 `worker_threads` 워커 격리 + `worker.terminate()` 후 재시작**으로 취소를 구현해야 한다.

### 1.4 Electron 및 VS Code 내장 Node.js 매트릭스
[Electron `releases.json`](https://releases.electronjs.org/releases.json) 및 [`microsoft/vscode` `.npmrc`/`package.json`](https://github.com/microsoft/vscode/blob/release/1.101/.npmrc) 검증 결과:

| VS Code 버전 | Electron 버전 | 내장 Node.js | `node:sqlite` 상태 |
|---|---|---|---|
| `1.99` – `1.100` | `34.3.2` – `34.5.1` | `20.18.x` – `20.19.x` | **없음** (`node-sqlite3-wasm` 폴백 필요) |
| **`1.101`** – `1.102` | `35.5.1` – `35.6.0` | **`22.15.1`** | 플래그 없이 사용 가능 ([electron#45532](https://github.com/electron/electron/issues/45532)), `backup()`/`options.timeout` 미지원 |
| **`1.103`** | `37.2.3` | **`22.17.0`** | `backup()`, `options.timeout`, `columns()` 추가 ([electron#47756](https://github.com/electron/electron/pull/47756)) |
| `1.104` – `1.106` | `37.3.1` – `37.7.0` | `22.18.0`+ | `options.readBigInts` 추가 |
| `1.107` – `1.109` | `39.2.3` – `39.3.0` | `22.20` – `22.22` | Node 22 전체 기능 |
| `main` (`1.149.0`) | `43.8.13` | `24.22.3` | `Stability: 1.2` (RC) |

- **주의**: Electron `37.2.0`–`37.2.2`(및 패치 전 `36.x`)에는 GN 빌드 누락으로 `No such binding: sqlite` 버그([electron#47671](https://github.com/electron/electron/issues/47671))가 존재했다. 반드시 `try { require('node:sqlite') } catch` 런타임 피처 탐지로 폴백을 보장해야 한다.

---

## 2. `node-sqlite3-wasm` (`tndrle/node-sqlite3-wasm`, v0.8.61 / SQLite 3.54.1)

출처: [`README.md`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/README.md), [`node-sqlite3-wasm.d.ts`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/node-sqlite3-wasm.d.ts), [`Makefile`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/Makefile), [`src/api.js`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/src/api.js), [`src/vfs.c`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/src/vfs.c), [`src/vfs.js`](https://github.com/tndrle/node-sqlite3-wasm/blob/main/src/vfs.js).

- **생성자 및 런타임**: `new Database(filename?, { fileMustExist?, readOnly? })`만 존재한다(`timeout`, `readBigInts`, `vfs` 옵션 없음). `Makefile`상 `-s ENVIRONMENT=node -s MODULARIZE=0 -s WASM_ASYNC_COMPILATION=0`으로 빌드되어 **Node.js 전용**이며 브라우저(`vscode.dev`)에서는 사용할 수 없다.
- **API 및 컴파일 플래그**:
  - 동기식 `all` / `get`(행 없음 시 **`null`** 반환) / `run` / `exec` / `prepare` 제공. 명명 파라미터는 `{ ":k": v }`처럼 접두어 포함이 필수다.
  - `-DSQLITE_OMIT_PROGRESS_CALLBACK`(진행 콜백/중단 불가), `-DSQLITE_OMIT_DESERIALIZE`, `-DSQLITE_DQS=0`, `-DSQLITE_TEMP_STORE=3`, **`-DSQLITE_DEFAULT_FOREIGN_KEYS=1`**(외래키 기본 `ON`)로 컴파일되어 있다.
- **BigInt 및 메모리 관리**:
  - `toNumberOrNot()`가 안전 정수 범위 내이면 `Number`, 초과 시 자동으로 `BigInt`를 반환한다. 바인딩 시 `number` 정수는 `bind_int`/`bind_int64`로, `Uint8Array`는 BLOB으로 바인딩한다.
  - `FinalizationRegistry`가 없어 **`db.close()` 및 `db.prepare()`로 만든 모든 `stmt.finalize()`를 수동 호출**해야 하며, `db.close()`가 미해제 문장을 자동 정리하지 않는다.
- **치명적 WAL 및 잠금 제약 (`src/vfs.c`, `src/vfs.js`)**:
  1. `nodejsio` VFS는 `sqlite3_io_methods.iVersion = 1`만 구현해 `xShmMap` 등 공유 메모리 메서드(`iVersion = 2/3`)가 없다. [SQLite WAL 문서 §8](https://www.sqlite.org/wal.html#noshm) 및 [tndrle/node-sqlite3-wasm#105](https://github.com/tndrle/node-sqlite3-wasm/issues/105)에서 확인되듯 **일반 WAL 모드 DB를 열거나 조회할 수 없다**.
  2. `nodejsLock()`은 공유 읽기 잠금(`SQLITE_LOCK_SHARED`)을 포함한 **모든 잠금 단계에 `fs.mkdirSync(path + '.lock')`**를 사용한다. 이로 인해 ① 동시 다중 리더도 `SQLITE_BUSY`가 발생하고, ② OS 네이티브 파일 잠금(`fcntl`/`LockFileEx`)과 상호 배제가 되지 않으며, ③ `readOnly: true`여도 **읽기 전용 디렉터리에서 `SQLITE_IOERR_LOCK`으로 실패**하고 크래시 시 `.lock` 디렉터리가 잔류한다.

---

## 3. `@sqlite.org/sqlite-wasm` (공식 SQLite WASM, v3.54.1-build1)

출처: [SQLite WASM 공식 문서](https://sqlite.org/wasm/doc/trunk/index.md), [`sqlite/sqlite-wasm`](https://github.com/sqlite/sqlite-wasm) (`README.md`, `src/index.d.ts`, `src/bin/sqlite3-bundler-friendly.mjs`).

- **OPFS / COOP·COEP 없이 `Uint8Array` 왕복 (`persistence.md`, `cookbook.md`)**:
  - COOP/COEP 헤더는 `"opfs"` VFS(`SharedArrayBuffer`)에만 필요하며, `vscode.workspace.fs.readFile`로 읽은 `Uint8Array`를 인메모리 DB로 역직렬화하고 수정 후 내보내는 방식에는 불필요하다.
  - 역직렬화: `sqlite3.wasm.allocFromTypedArray(bytes)` + `sqlite3.capi.sqlite3_deserialize(db.pointer, 'main', p, len, len, SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE)`(공식 빌드에서는 `allocFromTypedArray`가 `sqlite3_malloc` 기반으로 통일됨). 단, **WAL 모드 DB는 읽을 수 없다**([`cookbook.md`](https://sqlite.org/wasm/doc/trunk/cookbook.md)).
  - 내보내기: `sqlite3.capi.sqlite3_js_db_export(db)`가 `Uint8Array`를 반환하므로 `vscode.workspace.fs.writeFile`로 즉시 저장한다.
- **`BigInt` 및 `progress_handler`**:
  - 공식 빌드는 `bigIntEnabled === true`이며 `oo1.Stmt`가 안전 정수 초과 시 `BigInt`를 반환하고 `BigInt`/`Uint8Array` 바인딩을 지원한다.
  - `capi.sqlite3_interrupt`와 `capi.sqlite3_progress_handler`가 모두 노출되어 있다. 단일 스레드 Web Worker에서도 `progress_handler` 콜백 내 `performance.now()` 경과 시간 체크로 **타임아웃 중단**이 가능하다.
  - 참고: `@sqlite.org/sqlite-wasm`의 `Worker1`/`Promiser1` API는 2026-04-15부로 deprecated 되었으므로(`README.md`) `oo1`과 `capi`를 직접 사용한다.
- **VS Code Web Extension(CJS Web Worker) 번들 주의사항 (`sqlite3-bundler-friendly.mjs`)**:
  1. 패키지가 ESM(`import.meta.url`) 기반이므로 VS Code Web Extension의 단일 CJS 번들(`format: 'cjs'`)에서는 기본 `sqlite3.wasm` 경로 탐색이 깨진다.
  2. 소스 코드상 **`Module['wasmBinary']`는 읽히지 않으므로** 이를 넘기면 무시된다!
  3. 실제로 읽히는 훅은 `Module['locateFile']`과 **`Module['instantiateWasm'](imports, successCallback)`** 뿐이다. 따라서 `vscode.workspace.fs.readFile(Uri.joinPath(extensionUri, 'out', 'wasm', 'sqlite3.wasm'))`로 바이트를 읽어 `Module['instantiateWasm']`에서 `WebAssembly.instantiate`하는 방식이 가장 이식성이 높다. 또한 공식 `.d.ts`는 사전 설정 옵션을 노출하지 않으므로 패키지 버전을 고정하고 `@vscode/test-web`으로 자동 검증해야 한다.

---

## 4. VS Code Extension API

출처: [`vscode.d.ts`](https://github.com/microsoft/vscode/blob/main/src/vscode-dts/vscode.d.ts), [`custom-editors.md`](https://github.com/microsoft/vscode/blob/main/api/extension-guides/custom-editors.md), [`web-extensions.md`](https://github.com/microsoft/vscode/blob/main/api/extension-guides/web-extensions.md), [`webview.md`](https://github.com/microsoft/vscode/blob/main/api/extension-guides/webview.md), [`virtual-workspaces.md`](https://github.com/microsoft/vscode/blob/main/api/extension-guides/virtual-workspaces.md), [`extHostFileSystemEventService.ts`](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/api/common/extHostFileSystemEventService.ts), [`htmlFileSystemProvider.ts`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/browser/htmlFileSystemProvider.ts).

- **`CustomReadonlyEditorProvider` vs `CustomEditorProvider`**:
  - `CustomReadonlyEditorProvider`는 `openCustomDocument` + `resolveCustomEditor` 2개 메서드만 요구하며, dirty 표시·Save/Save As/Revert·Hot-Exit 백업을 쓰지 않을 뿐 Webview 인터랙션과 Host 측 직접 파일 쓰기는 자유롭다([`custom-editors.md`](https://github.com/microsoft/vscode/blob/main/api/extension-guides/custom-editors.md)). 1차 즉시 커밋 모델에는 `CustomReadonlyEditorProvider`가 적합하며, 2차 수동 트랜잭션(dirty 표시) 시 `CustomEditorProvider`로 전환한다.
- **이중 엔트리포인트 (`"main"` + `"browser"`)**:
  - `package.json`에 `"main": "./out/node/extension.js"`와 `"browser": "./out/web/extension.js"`를 함께 선언하면 데스크톱/Remote와 `vscode.dev`를 모두 지원할 수 있다. `"browser"` 타깃은 Node 내장 모듈을 쓸 수 없는 Web Worker 환경의 단일 CJS 번들이어야 한다.
- **`vscode.workspace.fs` 및 `globalStorageUri`**:
  - 모든 파일/백업 I/O는 가상 파일 시스템 및 `vscode.dev` 호환을 위해 `vscode.workspace.fs`(`readFile`, `writeFile`, `stat`, `createDirectory`, `isWritableFileSystem`)를 사용한다.
  - `context.globalStorageUri`는 부모만 보장되고 자체 디렉터리는 없을 수 있으므로 첫 쓰기 전 `vscode.workspace.fs.createDirectory`를 호출해야 한다.
- **`createFileSystemWatcher` 제약**:
  - 문자열 glob은 열린 워크스페이스 폴더 내부만 감시하므로 단일 파일/워크스페이스 외부 파일 감시에는 `new vscode.RelativePattern(...)`이 필요하다.
  - 브라우저(`htmlFileSystemProvider.ts`)에서는 `FileSystemObserver` 미지원 브라우저나 `vscode-vfs://` 환경에서 조용히 no-op이 되므로 `workspace.fs.stat()` 기반 폴링(`mtime` + `size`)을 병행해야 한다.
- **`webview.options.localResourceRoots`**:
  - Webview가 `asWebviewUri`로 접근할 수 있는 정적 자산(Webview JS/CSS/아이콘 등 `out/webview/`)만 허용해야 하며, Extension Host가 읽는 `.wasm` 디렉터리(`out/wasm/`)는 포함하지 않는다.

---

## 5. `dbfile_viewer` 설계 반영 요약

| 검증 항목 | 검증된 1차 사실 | `Plan/` 반영 사항 |
|---|---|---|
| 데스크톱 엔진 선택 | `node-sqlite3-wasm` WAL 미지원·`.lock` 제약; VS Code `1.101+`에 `node:sqlite` 내장 | `node:sqlite` 우선 + `node-sqlite3-wasm` 레거시 폴백(`Plan/03`, ADR-0001) |
| `node:sqlite` 호환성 & 바인딩 | `timeout`/`backup()`/`readBigInts` 버전 차이; JS `number`는 `REAL` 바인딩 | `PRAGMA busy_timeout`, `stmt.setReadBigInts(true)`, 정수 `BigInt` 바인딩(`Plan/03`, `05`) |
| 쿼리 취소 | `node:sqlite`/`node-sqlite3-wasm` 모두 C-level interrupt 불가 | M1부터 `worker_threads` 격리 + `worker.terminate()` 재시작(`Plan/03`, `06`, `08`) |
| `vscode.dev` WASM | `Module['wasmBinary']` 미사용; `Worker1` deprecated | `instantiateWasm` 주입 + `oo1`/`capi` + `progress_handler` 타임아웃(`Plan/03`, `06`, `10`) |
| Editor Provider | 즉시 커밋 시 `CustomReadonlyEditorProvider`가 불필요한 5개 메서드 제거 | 1차 `CustomReadonlyEditorProvider`, 2차 수동 트랜잭션 시 승격(`Plan/02`, ADR-0002) |
| 보안 & 파일 감시 | Host WASM은 `localResourceRoots` 불필요; 브라우저는 `RelativePattern`+`stat()` 폴링 필요 | `localResourceRoots: [out/webview]`, `RelativePattern`+폴링(`Plan/02`, `05`, `10`) |
