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
- SQL 조립은 `src/core/internal/dialectSqlBuilder.ts`에만 두고, `node:sqlite` 정수 파라미터는 반드시 `BigInt`로 바인딩한다.
- 사용자 노출 문자열은 `l10n` 번들로 분리한다.
- 개발 워크플로는 [07-testing.md](./07-testing.md)의 5대 공개 Seam 수직 슬라이스(`Red → Green → Review`)로 진행한다.
- 커밋 메시지 규칙: `feat:`, `fix:`, `docs:`, `test:`, `perf:`, `chore:`.
