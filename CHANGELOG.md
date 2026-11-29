# Changelog

## 0.0.1

- Initial release of DB File Viewer supporting `.db`, `.sqlite`, `.sqlite3`, and `.db3` files across Desktop, Remote, and `vscode.dev`.
- Added 3-tier SQLite driver architecture (`node:sqlite` primary, `node-sqlite3-wasm` fallback, `@sqlite.org/sqlite-wasm` for web).
- Added read-only default mode, WAL-safe Snapshot Backup in `globalStorageUri`, Host native safety modals, `WITHOUT ROWID` composite PK editing, optimistic concurrency, 50-entry Undo, and audit logging.
- Added Preact virtual-scrolling data grid, schema explorer, and CodeMirror 6 SQL query tab with CSV/JSON export.
