# 10. 개발 환경, 빌드 및 패키징

## 1. 사전 준비

| 도구 | 버전 |
|---|---|
| Node.js | 22 LTS 이상 권장 (로컬 `node:sqlite` + Vitest 실행; 구버전 타깃 테스트 시 Node 20 병행) |
| VS Code | 1.90 이상 (`1.101+`에서 내장 `node:sqlite` 및 완전한 WAL 쓰기 활성화) |
| npm | 10 이상 |

## 2. 스캐폴딩 의존성 (M0/M1 시작 시 설치)

```bash
npm init -y
# 런타임: 웹/노드 WASM + Webview UI/SQL 에디터
npm i preact node-sqlite3-wasm @sqlite.org/sqlite-wasm \
  @codemirror/state @codemirror/view @codemirror/lang-sql

# 개발/테스트/패키징
npm i -D typescript esbuild @types/vscode @types/node \
  @vscode/test-electron @vscode/test-web @vscode/vsce \
  vitest jsdom @vitest/coverage-v8
```

> `node:sqlite`는 Node 내장 모듈이므로 별도 npm 패키지가 없다(`external: ['vscode', 'node:sqlite']` 처리).

## 3. `package.json` 핵심 매니페스트

```json
{
  "name": "dbfile-viewer",
  "displayName": "DB File Viewer",
  "description": "Open, inspect, and safely edit SQLite .db files directly in VS Code and vscode.dev",
  "version": "0.0.1",
  "publisher": "your-publisher",
  "license": "MIT",
  "engines": { "vscode": "^1.90.0" },
  "main": "./out/node/extension.js",
  "browser": "./out/web/extension.js",
  "capabilities": {
    "virtualWorkspaces": { "supported": true },
    "untrustedWorkspaces": {
      "supported": "limited",
      "description": "Opens databases in read-only mode inside untrusted workspaces."
    }
  },
  "categories": ["Other", "Data Science"],
  "keywords": ["sqlite", "database", "db", "viewer", "sql"],
  "activationEvents": [
    "onCustomEditor:dbfile.viewer",
    "onCommand:dbfile.openFile",
    "onCommand:dbfile.openPath"
  ],
  "contributes": {
    "customEditors": [
      {
        "viewType": "dbfile.viewer",
        "displayName": "DB File Viewer",
        "selector": [
          { "filenamePattern": "*.db" },
          { "filenamePattern": "*.sqlite" },
          { "filenamePattern": "*.sqlite3" },
          { "filenamePattern": "*.db3" }
        ],
        "priority": "default"
      }
    ],
    "commands": [
      { "command": "dbfile.openFile", "title": "DB: Open Database File" },
      { "command": "dbfile.openPath", "title": "DB: Open Database from Path" }
    ],
    "menus": {
      "explorer/context": [
        {
          "command": "dbfile.openFile",
          "when": "resourceExtname =~ /^\\.(db|sqlite|sqlite3|db3)$/",
          "group": "navigation"
        }
      ]
    },
    "configuration": {
      "title": "DB File Viewer",
      "properties": {
        "dbfile.pageSize": { "type": "number", "enum": [50, 100, 200, 500], "default": 200 },
        "dbfile.maxRowsPerMessage": { "type": "number", "default": 500, "maximum": 500 },
        "dbfile.queryTimeoutMs": { "type": "number", "default": 30000, "minimum": 1000 },
        "dbfile.countMode": { "type": "string", "enum": ["cached", "always", "never"], "default": "cached" },
        "dbfile.defaultWorkingMode": { "type": "string", "enum": ["read-only", "editing"], "default": "read-only" },
        "dbfile.sqlite.foreignKeys": { "type": "boolean", "default": true },
        "dbfile.backup.location": { "type": "string", "enum": ["globalStorage", "sibling"], "default": "globalStorage" },
        "dbfile.backup.maxRetained": { "type": "number", "default": 5, "minimum": 1 },
        "dbfile.backup.autoPrune": { "type": "boolean", "default": false },
        "dbfile.audit.enabled": { "type": "boolean", "default": true }
      }
    }
  },
  "scripts": {
    "compile": "node esbuild.mjs",
    "watch": "node esbuild.mjs --watch",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:e2e": "node ./out/test/runTest.js",
    "test:web": "vscode-test-web --extensionDevelopmentPath=. --browserType=chromium",
    "bench": "node ./scripts/bench.mjs",
    "package": "vsce package --no-dependencies"
  }
}
```

## 4. 4타깃 빌드 (`esbuild.mjs`)

| 엔트리 | 출력 | 주요 `esbuild` 설정 |
|---|---|---|
| `src/extension.node.ts` | `out/node/extension.js` | `platform: 'node'`, `format: 'cjs'`, `external: ['vscode', 'node:sqlite']` |
| `src/drivers/sqlite/sqliteWorker.ts` | `out/node/sqliteWorker.js` | `platform: 'node'`, `format: 'cjs'`, `external: ['node:sqlite']` |
| `src/extension.web.ts` | `out/web/extension.js` | `platform: 'browser'`, `format: 'cjs'`, `external: ['vscode']` (단일 CJS Web Worker 번들) |
| `src/webview/main.tsx` | `out/webview/main.js` | `platform: 'browser'`, `format: 'iife'`, `jsx: 'automatic'`, `jsxImportSource: 'preact'` |

- **정적 자산 복사**:
  - `src/webview/styles.css` → `out/webview/styles.css`
  - `node-sqlite3-wasm` 및 `@sqlite.org/sqlite-wasm`의 `.wasm` 바이너리 → `out/wasm/`
- **중요 보안 규칙**: `out/wasm/`은 **Extension Host 전용**이므로 `webview.options.localResourceRoots`에 절대 포함하지 않는다. `localResourceRoots`는 오직 `[vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')]`만 허용한다.
- 개발 시 `--watch`, 배포 빌드 시 `--minify`를 적용한다.

## 5. 디버깅 (데스크톱 & `vscode.dev`)

`.vscode/launch.json`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run Extension (Desktop)",
      "type": "extensionHost",
      "request": "launch",
      "args": ["--extensionDevelopmentPath=${workspaceFolder}"],
      "outFiles": ["${workspaceFolder}/out/node/**/*.js"],
      "preLaunchTask": "npm: compile"
    },
    {
      "name": "Run Extension (Web)",
      "type": "extensionHost",
      "request": "launch",
      "args": [
        "--extensionDevelopmentPath=${workspaceFolder}",
        "--extensionDevelopmentKind=web"
      ],
      "outFiles": ["${workspaceFolder}/out/web/**/*.js"],
      "preLaunchTask": "npm: compile"
    }
  ]
}
```

- Webview 디버깅: 명령 팔레트 → `Developer: Open Webview Developer Tools`.
- Extension Host 로그: Output 채널 `DB File Viewer` 및 `Developer: Show Running Extensions`.
- `vscode.dev` 로컬 사이드로드 시 개발 서버 응답에 `Cross-Origin-Resource-Policy: cross-origin` 헤더가 필요하다.

## 6. 패키징 (`.vscodeignore`)

```
src/**
test/**
spike/**
Plan/**
docs/**
scripts/**
bench/**
node_modules/**
**/*.ts
**/*.tsx
**/*.map
.vscode/**
esbuild.mjs
tsconfig.json
GLOSSARY.md
```

```bash
npm run typecheck && npm run compile && npm run package
unzip -l dbfile-viewer-0.0.1.vsix | grep -E "out/(node|web|webview|wasm)"
```

- 번들 빌드 후 `vsce package --no-dependencies`로 단일 VSIX를 생성하며, `out/node/`, `out/web/`, `out/webview/`, `out/wasm/*.wasm`이 모두 포함됐는지 반드시 확인한다.

## 7. 코딩 및 설계 규율

- TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `any` 금지(경계는 `unknown` + 런타임 검증).
- 모든 도메인 어휘는 [GLOSSARY.md](../GLOSSARY.md), 모듈·Seam 어휘는 [02-architecture.md](./02-architecture.md) 및 [docs/adr/](../docs/adr/0001-tiered-sqlite-drivers-and-worker-isolation.md)를 따른다.
- SQL 조립은 `src/core/internal/dialectSqlBuilder.ts`에만 두고, `node:sqlite` 정수 파라미터는 반드시 `BigInt`로 바인딩한다. 또한 0바이트 `Uint8Array` 파라미터는 Node 22(`#67188`)의 `NULL` 오바인딩 방지를 위해 [sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts)에서 1바이트 non-null backing store의 0길이 뷰로 정규화한다.
- 사용자 노출 문자열은 `l10n` 번들로 분리한다.
- 개발 워크플로는 [07-testing.md](./07-testing.md)의 5대 공개 Seam 수직 슬라이스(`Red → Green → Review`)로 진행한다.
- 커밋 메시지 규칙: `feat:`, `fix:`, `docs:`, `test:`, `perf:`, `chore:`.

## 8. CI·릴리즈 및 의존성 운영 가이드

GitHub Actions 운영 중 확인된 4가지 실패/대기 유형별 원인과 표준 대응 절차는 다음과 같다.

| 유형 | 최근 실행 / 상태 | 근본 원인 | 대응 및 운영 지침 |
|---|---|---|---|
| **Windows `CI` 테스트 실패** | `#46250490919`, `#46241438222`, `#46235596737` (`windows-latest` `36 passed / 4 failed`), `#46256073059` (`wal.db` `EBUSY`) | `` `file://${...}` `` + `new URL().pathname`의 Windows 드라이브 경로 오파싱, 워커 종료 직후 `EBUSY`, 및 분리된 강제 종료 워커(`node:sqlite` `#62227`)의 OS 핸들 해제 미대기 | [07-testing.md](./07-testing.md#windows-ci-크로스플랫폼-테스트-규율-실패-진단-반영) 규율에 따라 `pathToFileURL`/`fileURLToPath`, 세션 `try/finally`, `rmSync` 재시도, [nodeWorkerDriverBase.ts](../src/drivers/sqlite/nodeWorkerDriverBase.ts) `terminatingWorkers` 추적·`close()` 대기 적용 완료 |
| **Node 22 `node:sqlite` 0B BLOB 바인딩 실패** | `#46254542290` (`ubuntu-latest` Node `v22.23.5` `45 passed / 1 failed`, `windows`/`macos` `cancelled`) | `worker_threads` 구조화 복제된 0바이트 `Uint8Array`(`ArrayBuffer(0)`)가 Node 22 `node:sqlite`(Node.js `#67188`)에서 `nullptr`→SQL `NULL`로 바인딩됨 + [ci.yml](../.github/workflows/ci.yml) 기본 `fail-fast: true` | [sqliteWorker.ts](../src/drivers/sqlite/sqliteWorker.ts) `normalizeNodeSqliteParams`로 non-null 1B backing store 0길이 뷰 정규화, [ci.yml](../.github/workflows/ci.yml) `fail-fast: false` 적용 ([07-testing.md](./07-testing.md#node-22-nodesqlite-런타임-호환-규율-ci-실패-진단-반영)) |
| **Release PR `CI` 대기 (`action_required`)** | `#46250513501`, `#46254562286` (`chore(main): release 0.1.0`, `jobs: []`, `0s`) | [release.yml](../.github/workflows/release.yml)(`#46250490840`, `#46254542254`)는 정상 성공했으나 `release-please`가 생성한 PR에 대해 저장소 PR 실행 승인 정책으로 잡 시작 전 대기 | GitHub Actions 해당 실행에서 `Approve and run` 수동 승인, 또는 저장소 `Settings → Actions → General`의 PR 실행 승인 정책/`release-please` PAT 검토 |
| **Dependabot `minimatch` 업데이트 실패** | `#46250502007`, `#46235601147` (`Dependabot Updates`) | `GHSA-g3hv-75wg-m249` (`moderate`, `CWE-405`, `>=7.0.0 <11.0.1`) 패치 경로 계산 중 `devDependencies`의 `@vscode/vsce@4.1.1`이 `minimatch@^10.2.6`을 고정 요구해 `vsce@3.9.1` 다운그레이드 충돌 발생 | `@vscode/vsce`는 VSIX 패키징 전용 개발 의존성이므로 배포 VSIX 런타임 미포함. [package.json](../package.json) `overrides`에 `"minimatch": "^11.0.1"`을 적용하고 `npm run package` + `npm audit`(0건) 호환성 검증 및 GitHub Dependabot 오픈 알림 0건 해소 확인 |
