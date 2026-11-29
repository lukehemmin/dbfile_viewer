---
Status: accepted
---

# 3계층 SQLite 드라이버 전략과 M1 Worker 격리

VS Code 데스크톱·Remote(Node 20~24+)와 `vscode.dev`(브라우저 Web Extension Host) 모두에서 단일 VSIX로 동작하면서도 WAL 모드·취소·대용량 성능을 확보하기 위해, 런타임별로 자동 선택되는 **3계층 SQLite 드라이버 전략**을 채택하고 데스크톱·Remote 드라이버는 M1부터 `worker_threads`에 격리한다.

## Considered Options

- **`node-sqlite3-wasm` 단독 사용**: 1차 출처 검증 결과 VFS `iVersion=1`로 공유 메모리(`xShmMap`)가 없어 일반 WAL 모드 DB를 열지 못하거나 오류가 발생하며, 읽기 잠금(`SQLITE_LOCK_SHARED`)에도 `.lock` 디렉터리를 생성해 읽기 전용 폴더에서 실패하고 외부 프로세스 OS 잠금과 호환되지 않는다. 또한 동기 WASM이라 메인 스레드에서 실행 시 취소(`sql.cancel`)가 불가능하며 `ENVIRONMENT=node` 빌드라 `vscode.dev`에서 동작하지 않는다.
- **`@vscode/sqlite3` 또는 `better-sqlite3` 네이티브 모듈**: 완전한 WAL과 높은 성능을 제공하지만 플랫폼·아키텍처별 VSIX 빌드 매트릭스와 네이티브 바이너리 배포 관리가 필요하며 `vscode.dev`에서 사용할 수 없다.
- **최소 지원 VS Code를 1.101+로 상향해 `node:sqlite` 단독 사용**: 구버전 VS Code(`1.90`–`1.100`) 및 `vscode.dev` 요구사항을 충족할 수 없다.

## Decision

1. **Tier 1 (`NodeSqliteDriver`)**: VS Code `1.101+`(Node `>= 22.13`) 데스크톱·Remote에서 `require('node:sqlite')`를 런타임 피처 탐지로 우선 사용한다(Electron `37.2.0`–`37.2.2` GN 빌드 결함 방어 포함). 완전한 WAL, `sqlite.backup()` 피처 탐지(Node `22.16+` / 미지원 시 `VACUUM INTO`), `PRAGMA busy_timeout = 5000`, 문장별 `setReadBigInts(true)`를 사용한다.
2. **Tier 2 (`NodeWasmSqliteDriver`)**: VS Code `1.90`–`1.100` 데스크톱·Remote 폴백으로 `node-sqlite3-wasm`을 사용한다. WAL 파일 감지 시 읽기 전용 모드 + 체크포인트 안내를 노출하고, 수동 `close()`/`finalize()` 누수를 방지한다.
3. **Tier 3 (`WebWasmSqliteDriver`)**: `vscode.dev`(`"browser"` 엔트리)에서는 `@sqlite.org/sqlite-wasm`(`oo1`/`capi`)을 `vscode.workspace.fs`의 `Uint8Array` 직렬화(`sqlite3_deserialize` / `sqlite3_js_db_export`)와 결합한다. COOP/COEP가 필요한 OPFS 대신 순수 인메모리 왕복을 쓰며, CJS 번들 호환을 위해 `Module['instantiateWasm']`으로 WASM을 주입하고 `sqlite3_progress_handler`로 타임아웃을 구현한다.
4. **M1 Worker 격리**: `node:sqlite`에는 `sqlite3_interrupt`가 없고 `node-sqlite3-wasm`은 `SQLITE_OMIT_PROGRESS_CALLBACK`으로 빌드되므로, 두 Node 드라이버는 M1부터 `worker_threads`로 격리해 `worker.terminate()` 후 재시작(PRAGMA 재적용 포함)으로 취소를 보장한다.

## Consequences

- `node:sqlite`는 모든 JS `number`를 `sqlite3_bind_double`(`REAL`)로 바인딩하므로, `rowid`·정수 PK·낙관적 동시성 `IS ?` 조건에서는 정수 값을 `BigInt`(`sqlite3_bind_int64`)로 명시 바인딩해야 한다.
- `node-sqlite3-wasm` 폴백 환경과 `vscode.dev` 웹 환경에서는 WAL 모드 DB 쓰기가 제한되므로 `Capabilities`를 통해 UI에 읽기 전용 사유를 명확히 안내해야 한다.
