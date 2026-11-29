# Changelog

## [0.1.0](https://github.com/lukehemmin/dbfile_viewer/compare/v0.0.1...v0.1.0) (2026-11-29)


### Features

* DB File Viewer 1차 코어 도메인, 3계층 SQLite 드라이버, VS Code Host 및 Preact Webview 구현 ([12798f4](https://github.com/lukehemmin/dbfile_viewer/commit/12798f4f010b30d0efdfff689ed9415c61e71396))
* 가변 그리드 레이아웃·통합 CellInspector·4KB BLOB/이미지 미리보기 구현 및 문서 동기화 ([6376f2d](https://github.com/lukehemmin/dbfile_viewer/commit/6376f2d6eca1d8b4458b43b12e14fd295b9dbbdb))


### Bug Fixes

* Node 22 node:sqlite 0바이트 BLOB 바인딩([#67188](https://github.com/lukehemmin/dbfile_viewer/issues/67188)) 우회 및 CI fail-fast 비활성화 ([4b5c6f9](https://github.com/lukehemmin/dbfile_viewer/commit/4b5c6f9ee3317fe172c12a78eff5efe8c2ba68df))
* 읽기 전용·특수 PK·대용량 SQL Cell Reference 3계층 해소(ADR-0007) 및 Windows CI·minimatch 안정화 ([ce79e75](https://github.com/lukehemmin/dbfile_viewer/commit/ce79e75b72cf40b0241fe5da5c0344fd086cdd81))
* 취소된 SQLite 워커 종료 추적·close() 대기 보강으로 Windows wal.db EBUSY 해결 ([3d1187b](https://github.com/lukehemmin/dbfile_viewer/commit/3d1187b1b16568189a4762f186076d07bad59a31))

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
