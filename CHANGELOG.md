# Changelog

## 0.1.0 (Unreleased)

- Added variable column/row sizing (`GridLayoutModel` `Int32Array` prefix-sum virtual scrolling, CJK-weighted double-click Auto-fit, smart initial column widths, `Compact`/`Normal`/`Wrap` row density presets, sidebar resizer splitter, ellipsis & 300ms truncated cell hover preview).
- Replaced read-only `CellDrawer` with unified CodeMirror 6 `CellInspector` supporting right/bottom docking, live-follow with unsaved-draft protection, JSON `Pretty`/`Minify`/`Raw` formatting, `>4KB` lazy full-text editing, and automatic newline-preserving edit routing.
- Added safe 4KB SQLite `SUBSTR`/`LENGTH` byte-range chunked `BLOB` inspection (`Hex` / `UTF-8` pagination), on-demand full download, and magic-header raster image auto-preview (`<= 5 MB` auto, `> 5 MB` opt-in).
- Fixed FTS5 shadow table / sparse & negative `rowid` row count estimation via bounded probe (`LIMIT 10001`).
- Added clean all-in-one verification script `scripts/build-all.sh` (`npm run build:all` / `npm run build:release`).

## 0.0.1

- Initial release of DB File Viewer supporting `.db`, `.sqlite`, `.sqlite3`, and `.db3` files across Desktop, Remote, and `vscode.dev`.
- Added 3-tier SQLite driver architecture (`node:sqlite` primary, `node-sqlite3-wasm` fallback, `@sqlite.org/sqlite-wasm` for web).
- Added read-only default mode, WAL-safe Snapshot Backup in `globalStorageUri`, Host native safety modals, `WITHOUT ROWID` composite PK editing, optimistic concurrency, 50-entry Undo, and audit logging.
- Added Preact virtual-scrolling data grid, schema explorer, and CodeMirror 6 SQL query tab with CSV/JSON export.
