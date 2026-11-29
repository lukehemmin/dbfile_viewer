/**
 * Dedicated Node worker_threads executor for node:sqlite and node-sqlite3-wasm.
 * Runs synchronous SQLite engines off the Extension Host event loop and supports
 * hard cancellation via worker.terminate() + clean respawn.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { parentPort } from 'node:worker_threads';
import {
  buildSqliteCatalog,
  buildSqliteTableDetail,
  estimateSqliteTableRows,
  quoteSqliteIdent,
  type SqliteRawExecutor,
} from '../../core/internal/sqliteIntrospector';
import { resolveColumnSpilloverLimit, shapeRawValueForDriver } from '../../core/internal/resultSerializer';
import type {
  Capabilities,
  RelationRef,
  SessionNotice,
} from '../../shared/sqlTypes';
import type {
  DriverBatchResult,
  DriverCell,
  DriverParam,
  DriverQueryResult,
} from '../../core/driverPort';
import type {
  WorkerEngineKind,
  WorkerOpenResponse,
  WorkerRequestMessage,
} from './sqliteWorkerProtocol';

const SQLITE_MAGIC = 'SQLite format 3\0';
const nodeRequire = createRequire(__filename);

interface NodeSqliteStatementLike {
  setReadBigInts?(enabled: boolean): void;
  columns?(): readonly { readonly name: string }[];
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { readonly changes: number | bigint; readonly lastInsertRowid: number | bigint };
}

interface NodeSqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  Database?: new (path: string, opts?: { readonly readOnly?: boolean }) => NodeSqliteDbLike;
  DatabaseSync?: new (path: string, opts?: { readonly readOnly?: boolean }) => NodeSqliteDbLike;
  backup?: (src: NodeSqliteDbLike, path: string, opts?: unknown) => Promise<number>;
}

interface WasmStmtLike {
  all(values?: unknown): Record<string, unknown>[];
  get(values?: unknown): Record<string, unknown> | null;
  run(values?: unknown): { readonly changes: number; readonly lastInsertRowid: number | bigint };
  finalize(): void;
}

interface WasmDbLike {
  readonly isOpen: boolean;
  exec(sql: string): void;
  prepare(sql: string): WasmStmtLike;
  close(): void;
}

interface WasmModuleLike {
  Database: new (path?: string, opts?: { readonly fileMustExist?: boolean; readonly readOnly?: boolean }) => WasmDbLike;
}

interface ActiveEngine {
  readonly engine: WorkerEngineKind;
  readonly filePath: string;
  readonly capabilities: Capabilities;
  readonly notices: readonly SessionNotice[];
  readonly foreignKeysEnabled: boolean;
  runQuery(
    sql: string,
    params: readonly DriverParam[],
    maxRows: number,
    inlineLimits: { readonly maxTextBytes: number; readonly blobPreviewBytes: number } | 'unbounded',
    retainSpilloverBytes?: number,
    retainSpilloverColumns?: readonly string[],
    maxHashBytes?: number,
  ): DriverQueryResult;
  executeBatch(batch: Extract<WorkerRequestMessage, { kind: 'executeBatch' }>['batch']): DriverBatchResult;
  rawExecutor(): SqliteRawExecutor;
  backup(targetPath: string): Promise<{ readonly bytes: number }>;
  close(): void;
}

function inspectFileHeader(filePath: string): {
  readonly exists: boolean;
  readonly isWalHeader: boolean;
  readonly hasWalSidecar: boolean;
  readonly isDirReadOnly: boolean;
} {
  if (filePath === ':memory:') {
    return { exists: true, isWalHeader: false, hasWalSidecar: false, isDirReadOnly: false };
  }
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }
  if (st.size > 0 && st.size < 100) {
    throw new Error(`Invalid SQLite database header (file too small: ${st.size} bytes): ${filePath}`);
  }
  let isWalHeader = false;
  if (st.size >= 100) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(100);
      fs.readSync(fd, header, 0, 100, 0);
      const magic = header.subarray(0, 16).toString('utf8');
      if (magic !== SQLITE_MAGIC) {
        throw new Error(`File does not have a valid SQLite 3 header: ${filePath}`);
      }
      isWalHeader = header[18] === 2 || header[19] === 2;
    } finally {
      fs.closeSync(fd);
    }
  }
  const hasWalSidecar = fs.existsSync(`${filePath}-wal`);
  let isDirReadOnly = false;
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch {
    isDirReadOnly = true;
  }
  return { exists: true, isWalHeader, hasWalSidecar, isDirReadOnly };
}

function rowsToColumnsAndCells(
  rawRows: readonly Record<string, unknown>[],
  explicitColumns: readonly string[] | undefined,
  maxRows: number,
  inlineLimits: { readonly maxTextBytes: number; readonly blobPreviewBytes: number } | 'unbounded',
  retainSpilloverBytes = 0,
  retainSpilloverColumns?: readonly string[],
  maxHashBytes?: number,
): { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[]; readonly truncated: boolean } {
  const truncated = rawRows.length > maxRows;
  const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
  const columns =
    explicitColumns && explicitColumns.length > 0
      ? explicitColumns
      : sliced[0]
        ? Object.keys(sliced[0])
        : [];

  const rows: DriverCell[][] = sliced.map((obj) =>
    columns.map((col) =>
      shapeRawValueForDriver(
        obj[col],
        inlineLimits,
        resolveColumnSpilloverLimit(col, retainSpilloverBytes, retainSpilloverColumns),
        maxHashBytes,
      ),
    ),
  );
  return { columns, rows, truncated };
}

// Work around Node 22 node:sqlite (#67188): a zero-length Uint8Array backed by
// ArrayBuffer(0) (e.g. after worker_threads structured clone) yields a nullptr
// backing-store pointer that sqlite3_bind_blob interprets as SQL NULL instead of X''.
const EMPTY_NON_NULL_BLOB = new Uint8Array(new ArrayBuffer(1), 0, 0);

function normalizeNodeSqliteParams(params: readonly unknown[]): readonly unknown[] {
  let hasEmptyView = false;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (ArrayBuffer.isView(p) && p.byteLength === 0) {
      hasEmptyView = true;
      break;
    }
  }
  if (!hasEmptyView) return params;
  return params.map((p) => (ArrayBuffer.isView(p) && p.byteLength === 0 ? EMPTY_NON_NULL_BLOB : p));
}

function openNodeSqliteEngine(
  filePath: string,
  foreignKeysEnabled: boolean,
  queryTimeoutMs: number,
): ActiveEngine {
  const header = inspectFileHeader(filePath);
  const sqlite = nodeRequire('node:sqlite') as NodeSqliteModuleLike;
  const DatabaseCtor = sqlite.Database ?? sqlite.DatabaseSync;
  if (!DatabaseCtor) {
    throw new Error('node:sqlite Database constructor unavailable');
  }

  const readOnly = header.isDirReadOnly;
  const db = new DatabaseCtor(filePath, { readOnly });
  db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Math.floor(queryTimeoutMs))}`);
  db.exec(`PRAGMA foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);

  const notices: SessionNotice[] = [];
  if (readOnly) {
    notices.push({
      code: 'READONLY_FILESYSTEM',
      severity: 'info',
      message: 'Database file is read-only on disk; opened in read-only mode.',
    });
  }

  const runPreparedAll = (
    sql: string,
    params: readonly DriverParam[],
  ): { readonly columns: readonly string[]; readonly rows: Record<string, unknown>[] } => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts?.(true);
    const rows = stmt.all(...normalizeNodeSqliteParams(params));
    const cols = typeof stmt.columns === 'function' ? stmt.columns().map((c) => c.name) : undefined;
    return {
      columns: cols && cols.length > 0 ? cols : rows[0] ? Object.keys(rows[0]) : [],
      rows,
    };
  };

  const rawExec: SqliteRawExecutor = {
    all<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T[] {
      const stmt = db.prepare(sql);
      stmt.setReadBigInts?.(true);
      return stmt.all(...normalizeNodeSqliteParams(params)) as T[];
    },
    canSelectRowid(schema: string, table: string, alias = 'rowid'): boolean {
      try {
        db.prepare(`SELECT ${quoteSqliteIdent(alias)} FROM ${quoteSqliteIdent(schema)}.${quoteSqliteIdent(table)} LIMIT 0`).all();
        return true;
      } catch {
        return false;
      }
    },
  };

  const capabilities: Capabilities = {
    writable: !readOnly,
    walSupported: true,
    supportsBackup: filePath !== ':memory:',
    supportsFileWatch: filePath !== ':memory:',
    supportsCancel: true,
    maxRecommendedBytes: null,
    dialect: 'sqlite',
    driverId: 'node-sqlite',
  };

  return {
    engine: 'node-sqlite',
    filePath,
    capabilities,
    notices,
    foreignKeysEnabled,
    runQuery(sql, params, maxRows, inlineLimits, retainSpilloverBytes, retainSpilloverColumns, maxHashBytes) {
      const t0 = performance.now();
      const { columns, rows } = runPreparedAll(sql, params);
      const shaped = rowsToColumnsAndCells(
        rows,
        columns,
        maxRows,
        inlineLimits,
        retainSpilloverBytes,
        retainSpilloverColumns,
        maxHashBytes,
      );
      return {
        columns: shaped.columns,
        rows: shaped.rows,
        truncated: shaped.truncated,
        elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
      };
    },
    executeBatch(batch) {
      if (batch.readOnly) {
        db.exec('BEGIN DEFERRED');
      } else {
        db.exec('BEGIN IMMEDIATE');
      }
      try {
        let preImageRows: DriverBatchResult['preImageRows'] = null;
        if (batch.preImageSelect) {
          const pre = runPreparedAll(batch.preImageSelect.sql, batch.preImageSelect.params);
          const shapedPre = rowsToColumnsAndCells(pre.rows, pre.columns, 2000, 'unbounded');
          preImageRows = { columns: shapedPre.columns, rows: shapedPre.rows };
        }

        const outcomes: {
          statementIndex: number;
          changes: number;
          lastInsertRowId: string | null;
          returningRows?: { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[] };
          elapsedMs: number;
        }[] = [];

        for (let i = 0; i < batch.statements.length; i++) {
          const spec = batch.statements[i]!;
          const t0 = performance.now();

          if (spec.returningSql?.sql === '__SELF_RESULT__') {
            const selfRes = runPreparedAll(spec.sql, spec.params);
            const shaped = rowsToColumnsAndCells(selfRes.rows, selfRes.columns, 501, {
              maxTextBytes: 4096,
              blobPreviewBytes: 32,
            }, 4 * 1024 * 1024);
            outcomes.push({
              statementIndex: i,
              changes: 0,
              lastInsertRowId: null,
              returningRows: { columns: shaped.columns, rows: shaped.rows },
              elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
            });
            continue;
          }

          const stmt = db.prepare(spec.sql);
          stmt.setReadBigInts?.(true);
          const runRes = stmt.run(...normalizeNodeSqliteParams(spec.params));
          const changes = typeof runRes.changes === 'bigint' ? Number(runRes.changes) : runRes.changes;

          if (spec.expectChanges !== undefined && changes !== spec.expectChanges) {
            db.exec('ROLLBACK');
            let conflictCurrentRow: DriverBatchResult['conflictCurrentRow'];
            const fetchSql = batch.preImageSelect ?? spec.returningSql;
            if (fetchSql) {
              const cur = runPreparedAll(fetchSql.sql, fetchSql.params);
              const shapedCur = rowsToColumnsAndCells(cur.rows, cur.columns, 1, {
                maxTextBytes: 4096,
                blobPreviewBytes: 32,
              }, 64 * 1024);
              conflictCurrentRow = { columns: shapedCur.columns, rows: shapedCur.rows };
            }
            return { preImageRows: null, outcomes: [], conflictIndex: i, conflictCurrentRow };
          }

          let returningRows: { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[] } | undefined;
          if (spec.returningSql) {
            const ret = runPreparedAll(spec.returningSql.sql, spec.returningSql.params);
            const shapedRet = rowsToColumnsAndCells(ret.rows, ret.columns, 500, {
              maxTextBytes: 4096,
              blobPreviewBytes: 32,
            }, 64 * 1024);
            returningRows = { columns: shapedRet.columns, rows: shapedRet.rows };
          }

          outcomes.push({
            statementIndex: i,
            changes,
            lastInsertRowId:
              runRes.lastInsertRowid !== undefined && runRes.lastInsertRowid !== null
                ? String(runRes.lastInsertRowid)
                : null,
            returningRows,
            elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
          });
        }

        db.exec('COMMIT');
        return { preImageRows, outcomes, conflictIndex: null };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Already rolled back
        }
        throw err;
      }
    },
    rawExecutor: () => rawExec,
    async backup(targetPath: string) {
      if (typeof sqlite.backup === 'function') {
        await sqlite.backup(db, targetPath);
      } else {
        const escaped = targetPath.replace(/'/g, "''");
        db.exec(`VACUUM INTO '${escaped}'`);
      }
      const st = fs.statSync(targetPath);
      return { bytes: st.size };
    },
    close() {
      db.close();
    },
  };
}

function openNodeWasmEngine(
  filePath: string,
  foreignKeysEnabled: boolean,
  queryTimeoutMs: number,
): ActiveEngine {
  const header = inspectFileHeader(filePath);
  const wasmMod = nodeRequire('node-sqlite3-wasm') as WasmModuleLike;
  const notices: SessionNotice[] = [];

  if (header.isWalHeader || header.hasWalSidecar) {
    notices.push({
      code: 'WAL_READ_ONLY',
      severity: 'warning',
      message:
        'Legacy WASM fallback cannot write WAL-mode databases. Upgrade to VS Code 1.101+ or run PRAGMA wal_checkpoint(TRUNCATE) first.',
    });
  }
  if (header.isDirReadOnly) {
    notices.push({
      code: 'READONLY_FILESYSTEM',
      severity: 'warning',
      message: 'Database directory is read-only.',
    });
  }

  const forceReadOnly = header.isWalHeader || header.hasWalSidecar || header.isDirReadOnly;
  let db: WasmDbLike;
  try {
    db = new wasmMod.Database(filePath, {
      fileMustExist: filePath !== ':memory:',
      readOnly: forceReadOnly,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (header.isWalHeader || header.hasWalSidecar) {
      throw new Error(
        `WAL-mode database cannot be opened by the legacy WASM fallback (${msg}). Upgrade to VS Code 1.101+ or checkpoint the WAL file first.`,
      );
    }
    throw err;
  }

  db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Math.floor(queryTimeoutMs))}`);
  db.exec(`PRAGMA foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);

  const runPreparedAll = (
    sql: string,
    params: readonly DriverParam[],
  ): { readonly columns: readonly string[]; readonly rows: Record<string, unknown>[] } => {
    const stmt = db.prepare(sql);
    try {
      const bindArg = params.length > 0 ? [...params] : undefined;
      const rows = stmt.all(bindArg);
      const cols = rows[0] ? Object.keys(rows[0]) : [];
      return { columns: cols, rows };
    } finally {
      stmt.finalize();
    }
  };

  const rawExec: SqliteRawExecutor = {
    all<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T[] {
      const stmt = db.prepare(sql);
      try {
        const bindArg = params.length > 0 ? [...params] : undefined;
        return stmt.all(bindArg) as T[];
      } finally {
        stmt.finalize();
      }
    },
    canSelectRowid(schema: string, table: string, alias = 'rowid'): boolean {
      let stmt: WasmStmtLike | undefined;
      try {
        stmt = db.prepare(`SELECT ${quoteSqliteIdent(alias)} FROM ${quoteSqliteIdent(schema)}.${quoteSqliteIdent(table)} LIMIT 0`);
        stmt.all();
        return true;
      } catch {
        return false;
      } finally {
        stmt?.finalize();
      }
    },
  };

  const capabilities: Capabilities = {
    writable: !forceReadOnly,
    walSupported: false,
    supportsBackup: filePath !== ':memory:' && !forceReadOnly,
    supportsFileWatch: filePath !== ':memory:',
    supportsCancel: true,
    maxRecommendedBytes: null,
    dialect: 'sqlite',
    driverId: 'node-wasm-sqlite',
  };

  return {
    engine: 'node-wasm-sqlite',
    filePath,
    capabilities,
    notices,
    foreignKeysEnabled,
    runQuery(sql, params, maxRows, inlineLimits, retainSpilloverBytes, retainSpilloverColumns, maxHashBytes) {
      const t0 = performance.now();
      const { columns, rows } = runPreparedAll(sql, params);
      const shaped = rowsToColumnsAndCells(
        rows,
        columns,
        maxRows,
        inlineLimits,
        retainSpilloverBytes,
        retainSpilloverColumns,
        maxHashBytes,
      );
      return {
        columns: shaped.columns,
        rows: shaped.rows,
        truncated: shaped.truncated,
        elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
      };
    },
    executeBatch(batch) {
      db.exec(batch.readOnly ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE');
      try {
        let preImageRows: DriverBatchResult['preImageRows'] = null;
        if (batch.preImageSelect) {
          const pre = runPreparedAll(batch.preImageSelect.sql, batch.preImageSelect.params);
          const shapedPre = rowsToColumnsAndCells(pre.rows, pre.columns, 2000, 'unbounded');
          preImageRows = { columns: shapedPre.columns, rows: shapedPre.rows };
        }

        const outcomes: {
          statementIndex: number;
          changes: number;
          lastInsertRowId: string | null;
          returningRows?: { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[] };
          elapsedMs: number;
        }[] = [];

        for (let i = 0; i < batch.statements.length; i++) {
          const spec = batch.statements[i]!;
          const t0 = performance.now();

          if (spec.returningSql?.sql === '__SELF_RESULT__') {
            const selfRes = runPreparedAll(spec.sql, spec.params);
            const shaped = rowsToColumnsAndCells(selfRes.rows, selfRes.columns, 501, {
              maxTextBytes: 4096,
              blobPreviewBytes: 32,
            }, 4 * 1024 * 1024);
            outcomes.push({
              statementIndex: i,
              changes: 0,
              lastInsertRowId: null,
              returningRows: { columns: shaped.columns, rows: shaped.rows },
              elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
            });
            continue;
          }

          const stmt = db.prepare(spec.sql);
          let runRes: { readonly changes: number; readonly lastInsertRowid: number | bigint };
          try {
            runRes = stmt.run(spec.params.length > 0 ? [...spec.params] : undefined);
          } finally {
            stmt.finalize();
          }

          if (spec.expectChanges !== undefined && runRes.changes !== spec.expectChanges) {
            db.exec('ROLLBACK');
            let conflictCurrentRow: DriverBatchResult['conflictCurrentRow'];
            const fetchSql = batch.preImageSelect ?? spec.returningSql;
            if (fetchSql) {
              const cur = runPreparedAll(fetchSql.sql, fetchSql.params);
              const shapedCur = rowsToColumnsAndCells(cur.rows, cur.columns, 1, {
                maxTextBytes: 4096,
                blobPreviewBytes: 32,
              }, 64 * 1024);
              conflictCurrentRow = { columns: shapedCur.columns, rows: shapedCur.rows };
            }
            return { preImageRows: null, outcomes: [], conflictIndex: i, conflictCurrentRow };
          }

          let returningRows: { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[] } | undefined;
          if (spec.returningSql) {
            const ret = runPreparedAll(spec.returningSql.sql, spec.returningSql.params);
            const shapedRet = rowsToColumnsAndCells(ret.rows, ret.columns, 500, {
              maxTextBytes: 4096,
              blobPreviewBytes: 32,
            }, 64 * 1024);
            returningRows = { columns: shapedRet.columns, rows: shapedRet.rows };
          }

          outcomes.push({
            statementIndex: i,
            changes: runRes.changes,
            lastInsertRowId:
              runRes.lastInsertRowid !== undefined && runRes.lastInsertRowid !== null
                ? String(runRes.lastInsertRowid)
                : null,
            returningRows,
            elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
          });
        }

        db.exec('COMMIT');
        return { preImageRows, outcomes, conflictIndex: null };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    },
    rawExecutor: () => rawExec,
    async backup(targetPath: string) {
      const escaped = targetPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      const st = fs.statSync(targetPath);
      return { bytes: st.size };
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
}

function estimateSqliteRowCount(exec: SqliteRawExecutor, ref: RelationRef): number | null {
  return estimateSqliteTableRows(exec, ref.schema ?? 'main', ref.name);
}

let active: ActiveEngine | null = null;

if (parentPort) {
  const port = parentPort;
  port.on('message', async (msg: WorkerRequestMessage) => {
    try {
      switch (msg.kind) {
        case 'open': {
          active?.close();
          active =
            msg.engine === 'node-sqlite'
              ? openNodeSqliteEngine(msg.filePath, msg.foreignKeysEnabled, msg.queryTimeoutMs)
              : openNodeWasmEngine(msg.filePath, msg.foreignKeysEnabled, msg.queryTimeoutMs);
          const openRes: WorkerOpenResponse = {
            capabilities: active.capabilities,
            notices: active.notices,
            foreignKeysEnabled: active.foreignKeysEnabled,
          };
          port.postMessage({ reqId: msg.reqId, ok: true, data: openRes });
          break;
        }
        case 'query': {
          if (!active) throw new Error('Worker database is not open');
          const data = active.runQuery(
            msg.sql,
            msg.params,
            msg.maxRows,
            msg.inlineLimits,
            msg.retainSpilloverBytes,
            msg.retainSpilloverColumns,
            msg.maxHashBytes,
          );
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'executeBatch': {
          if (!active) throw new Error('Worker database is not open');
          const data = active.executeBatch(msg.batch);
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'inspectCatalog': {
          if (!active) throw new Error('Worker database is not open');
          const data = buildSqliteCatalog(active.rawExecutor());
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'inspectTable': {
          if (!active) throw new Error('Worker database is not open');
          const data = buildSqliteTableDetail(active.rawExecutor(), msg.table);
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'estimateRowCount': {
          if (!active) throw new Error('Worker database is not open');
          const data = estimateSqliteRowCount(active.rawExecutor(), msg.table);
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'backup': {
          if (!active) throw new Error('Worker database is not open');
          const data = await active.backup(msg.targetPath);
          port.postMessage({ reqId: msg.reqId, ok: true, data });
          break;
        }
        case 'close': {
          active?.close();
          active = null;
          port.postMessage({ reqId: msg.reqId, ok: true, data: undefined });
          break;
        }
      }
    } catch (err) {
      port.postMessage({
        reqId: msg.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
