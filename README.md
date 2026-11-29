<p align="center">
  <img src="media/icon.png" alt="DB File Viewer icon" width="128" height="128" />
</p>

<h1 align="center">DB File Viewer</h1>

<p align="center">
  <b>English</b> | <a href="./README.ko.md">한국어</a>
</p>

Open, browse, and **safely edit SQLite files** (`.db`, `.sqlite`, `.sqlite3`, `.db3`) directly inside **VS Code and `vscode.dev`** — no separate database client to install or launch.

## Key Features

- **Open with one click**: Double-click a `.db`-family file in the Explorer, or use `Open With...` / the Command Palette (`DB: Open Database File`, `DB: Open Database from Path`)
- **Automatic 3-tier SQLite engine selection**:
  - **VS Code `1.101+` desktop / Remote**: built-in Node `node:sqlite` isolated in `worker_threads` (full WAL support, native performance)
  - **Older VS Code (`1.90–1.100`) fallback**: `node-sqlite3-wasm` isolated in `worker_threads`
  - **`vscode.dev` (web)**: official `@sqlite.org/sqlite-wasm` + `vscode.workspace.fs` (50MB or smaller recommended; read-only virtual file systems are automatically protected)
- **Safe by design**:
  - Starts in **read-only (`● Read-only`)** mode by default — unlocking requires confirmation in a native VS Code modal
  - Creates a **WAL-safe snapshot backup** in `globalStorageUri` right before the first write (for files over 100MB you choose: back up / skip / cancel)
  - **Editing support for `WITHOUT ROWID` tables with composite PKs** (views, virtual tables, and tables without a unique key are read-only)
  - `NULL`-safe optimistic concurrency (`IS ?`, the latest row is returned automatically on conflict), tokenizer-based `SqlGuard`, 50-step single-table Undo (excluding triggers / `ON DELETE CASCADE`, SQL, and DDL), and an Output channel audit log
- **Flexible large-data grid & unified `CellInspector`**:
  - Draggable column widths, CJK auto-fit on double-click, smart initial widths, resizable sidebar splitter, `50 / 100 / 200 / 500` row paging, automatic keyset switch when `offset > 50,000`
  - Row density presets (`Compact 24px` / `Normal 36px` / `Wrap`), per-row and bulk row-height adjustment, ellipsis (`…`), hover preview, and multiline badge (`↵ N lines`)
  - CodeMirror 6-based **unified `CellInspector`** (dock to the right or bottom, live tracking with unsaved-draft protection, JSON `Pretty` / `Minify` / `Raw` views, newline-preserving multiline editing)
  - **Safe large `BLOB` viewer**: 4KB byte-range chunk paging (`Hex` / `UTF-8`), magic-header image preview (automatic up to `5 MB`, manual above `5 MB`), on-demand download
  - 10 filter operators (`=`, `≠`, `>`, `≥`, `<`, `≤`, `contains`, `starts with`, `is null`, `is not null`) combinable with multiple `AND` conditions
  - CodeMirror 6 SQL editor (schema autocomplete, cancel running worker queries, 50-entry history) and CSV/JSON export

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Ctrl+Enter` / `Cmd+Enter` | Run SQL query, or commit a cell edit in `CellInspector` |
| `Space` / `Shift+Enter` | Open/toggle `CellInspector` for the selected cell (`Shift+Enter` focuses the editor immediately) |
| `Alt+I` / `Alt+B` | Toggle the cell inspector panel / collapse or expand the left schema sidebar |
| `F5` (in the webview) | Refresh the schema and the current table |
| `Ctrl+Z` / `Cmd+Z` | Undo in the focused input / inline / CodeMirror editor first; otherwise undo the last DB change |
| `Ctrl+Shift+C` / `Cmd+Shift+C` | Copy the selected cell value |
| `Ctrl+F` / `Cmd+F` | Search the current page of the grid |
| `Alt+←` / `Alt+→` | Previous / next page |
| `Esc` | Close inline edit, hover preview, or `CellInspector` |

## Key Settings

| Setting | Default | Description |
|---|---|---|
| `dbfile.pageSize` | `200` | Rows per page (`50` / `100` / `200` / `500`) |
| `dbfile.maxRowsPerMessage` | `500` | Upper limit on rows per message (max 500) |
| `dbfile.queryTimeoutMs` | `30000` | Timeout for queries and write batches (ms) |
| `dbfile.countMode` | `"cached"` | Row-count strategy (`"cached"` / `"always"` / `"never"`) |
| `dbfile.defaultWorkingMode` | `"read-only"` | Default working mode (`"read-only"` / `"editing"`) |
| `dbfile.sqlite.foreignKeys` | `true` | Apply `PRAGMA foreign_keys = ON` on all SQLite drivers |
| `dbfile.backup.location` | `"globalStorage"` | Backup location (`"globalStorage"` / `"sibling"`) |
| `dbfile.backup.maxRetained` | `5` | Maximum number of backups to keep |
| `dbfile.backup.autoPrune` | `false` | Automatically prune old backups |
| `dbfile.audit.enabled` | `true` | Enable the `DB File Viewer` Output channel audit log |

## Development & Verification Commands

```bash
npm ci
npm run compile       # esbuild bundles for 4 targets: Node/Worker/Web/Webview
npm run typecheck     # TypeScript strict check
npm test              # Vitest integration/unit tests for the 5 public seams
npm run test:coverage # Measure coverage
npm run bench         # Run performance benchmarks
npm run package       # Package the VSIX
npm run build:all     # Clean caches/artifacts, then full build, test, bench, and VSIX verification
npm run build:release # Production (minified) clean build and verification
```

## License

MIT ([LICENSE](./LICENSE))
