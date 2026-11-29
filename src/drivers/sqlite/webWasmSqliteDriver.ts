/**
 * Tier 3 DriverFactory for vscode.dev Web Extension Host (and test VirtualFilePort).
 * ZERO Node.js or VS Code imports.
 * Uses @sqlite.org/sqlite-wasm (oo1/capi) with Module['instantiateWasm'],
 * sqlite3_deserialize + sqlite3_js_db_export over VirtualFilePort, and
 * sqlite3_progress_handler timeouts.
 */

import sqlite3InitModule, { type Database, type Sqlite3Static, type SqlValue } from '@sqlite.org/sqlite-wasm';
import { shapeRawValueForDriver } from '../../core/internal/resultSerializer';
import {
  buildSqliteCatalog,
  buildSqliteTableDetail,
  quoteSqliteIdent,
  type SqliteRawExecutor,
} from '../../core/internal/sqliteIntrospector';
import type {
  Capabilities,
  CatalogNode,
  RelationRef,
  SessionNotice,
  SnapshotBackupInfo,
  TableDetail,
} from '../../shared/sqlTypes';
import type {
  DatabaseDriver,
  DatabaseSource,
  DriverBatchOp,
  DriverBatchResult,
  DriverCell,
  DriverFacets,
  DriverFactory,
  DriverOpenOptions,
  DriverParam,
  DriverQueryOptions,
  DriverQueryResult,
  FileDatabaseSource,
  VirtualFilePort,
} from '../../core/driverPort';
import type { BackupStoragePort } from '../../core/hostPorts';

export const WEB_RECOMMENDED_MAX_BYTES = 50 * 1024 * 1024;
const SQLITE_MAGIC_BYTES = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66,
  0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
] as const;

export interface WebWasmDriverDependencies {
  readonly virtualFs: VirtualFilePort;
  readonly loadWasmBytes: () => Promise<Uint8Array>;
}

let cachedSqlite3Promise: Promise<Sqlite3Static> | null = null;

async function getSqlite3(loadWasmBytes: () => Promise<Uint8Array>): Promise<Sqlite3Static> {
  if (!cachedSqlite3Promise) {
    cachedSqlite3Promise = (async () => {
      const wasmBytes = await loadWasmBytes();
      const initWithConfig = sqlite3InitModule as unknown as (
        moduleArg?: Record<string, unknown>,
      ) => Promise<Sqlite3Static>;

      return initWithConfig({
        instantiateWasm(
          imports: WebAssembly.Imports,
          successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
        ) {
          WebAssembly.compile(wasmBytes as BufferSource)
            .then(async (mod) => {
              const inst = await WebAssembly.instantiate(mod, imports);
              successCallback(inst, mod);
            })
            .catch((err) => {
              throw err;
            });
          return {};
        },
      });
    })().catch((err) => {
      cachedSqlite3Promise = null;
      throw err;
    });
  }
  return cachedSqlite3Promise;
}

function verifySqliteBytes(bytes: Uint8Array, label: string): { readonly isWalHeader: boolean } {
  if (bytes.byteLength === 0) {
    return { isWalHeader: false };
  }
  if (bytes.byteLength < 100) {
    throw new Error(`Invalid SQLite database (${bytes.byteLength} bytes): ${label}`);
  }
  for (let i = 0; i < SQLITE_MAGIC_BYTES.length; i++) {
    if (bytes[i] !== SQLITE_MAGIC_BYTES[i]) {
      throw new Error(`File does not have a valid SQLite 3 header: ${label}`);
    }
  }
  return { isWalHeader: bytes[18] === 2 || bytes[19] === 2 };
}

class WebWasmSqliteDriver implements DatabaseDriver {
  readonly id = 'web-wasm-sqlite' as const;
  capabilities: Capabilities;
  notices: readonly SessionNotice[];
  readonly foreignKeysEnabled: boolean;
  readonly facets: DriverFacets;

  private db: Database | null;
  private closed = false;
  private progressDeadlineMs: number | null = null;
  private activeAborted = false;

  private constructor(
    private readonly sqlite3: Sqlite3Static,
    private readonly source: DatabaseSource,
    private readonly virtualFs: VirtualFilePort,
    private readonly openOpts: { readonly foreignKeysEnabled: boolean; readonly queryTimeoutMs: number },
    db: Database,
    capabilities: Capabilities,
    notices: readonly SessionNotice[],
  ) {
    this.db = db;
    this.capabilities = capabilities;
    this.notices = notices;
    this.foreignKeysEnabled = openOpts.foreignKeysEnabled;

    if (db.pointer) {
      this.sqlite3.capi.sqlite3_progress_handler(
        db.pointer,
        10_000,
        () => {
          if (this.activeAborted) return 1;
          if (this.progressDeadlineMs !== null && performance.now() > this.progressDeadlineMs) {
            return 1;
          }
          return 0;
        },
        0,
      );
    }

    this.facets = {
      reload: {
        reload: () => this.reloadFromVirtualFs(),
      },
      rowCountEstimator: {
        estimateRowCount: async (table) => this.estimateRowCount(table),
      },
      ...(source.kind === 'sqlite-file'
        ? {
            snapshotBackup: {
              createSnapshot: (storage, fileSource) => this.createSnapshot(storage, fileSource),
            },
          }
        : {}),
    };
  }

  static async open(
    source: DatabaseSource,
    opts: DriverOpenOptions,
    deps: WebWasmDriverDependencies,
  ): Promise<WebWasmSqliteDriver> {
    const sqlite3 = await getSqlite3(deps.loadWasmBytes);
    const { db, capabilities, notices } = await openWebDbFromSource(sqlite3, source, opts.foreignKeysEnabled, deps.virtualFs);
    return new WebWasmSqliteDriver(
      sqlite3,
      source,
      deps.virtualFs,
      { foreignKeysEnabled: opts.foreignKeysEnabled, queryTimeoutMs: opts.queryTimeoutMs },
      db,
      capabilities,
      notices,
    );
  }

  private assertDb(): Database {
    if (this.closed || !this.db) {
      throw new Error('Database driver is closed');
    }
    return this.db;
  }

  private withDeadline<T>(signal: AbortSignal, timeoutMs: number | undefined, fn: () => T): T {
    if (signal.aborted) throw new Error('CANCELLED');
    this.activeAborted = false;
    this.progressDeadlineMs = performance.now() + (timeoutMs ?? this.openOpts.queryTimeoutMs);
    const onAbort = () => {
      this.activeAborted = true;
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return fn();
    } finally {
      this.progressDeadlineMs = null;
      this.activeAborted = false;
      signal.removeEventListener('abort', onAbort);
    }
  }

  private runStatementAll(
    db: Database,
    sql: string,
    params: readonly DriverParam[],
  ): { readonly columns: readonly string[]; readonly rows: readonly (readonly SqlValue[])[] } {
    const stmt = db.prepare(sql);
    try {
      if (params.length > 0) {
        stmt.bind(params as unknown as SqlValue[]);
      }
      const columns = stmt.getColumnNames([]);
      const rows: SqlValue[][] = [];
      while (stmt.step()) {
        rows.push(stmt.get([]));
      }
      return { columns, rows };
    } finally {
      stmt.finalize();
    }
  }

  private rawExecutor(): SqliteRawExecutor {
    const db = this.assertDb();
    return {
      all: <T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T[] => {
        const stmt = db.prepare(sql);
        try {
          if (params.length > 0) {
            stmt.bind(params as unknown as SqlValue[]);
          }
          const out: T[] = [];
          while (stmt.step()) {
            out.push(stmt.get({}) as T);
          }
          return out;
        } finally {
          stmt.finalize();
        }
      },
      canSelectRowid: (schema: string, table: string): boolean => {
        try {
          const stmt = db.prepare(`SELECT "rowid" FROM ${quoteSqliteIdent(schema)}.${quoteSqliteIdent(table)} LIMIT 0`);
          stmt.finalize();
          return true;
        } catch {
          return false;
        }
      },
    };
  }

  private estimateRowCount(table: RelationRef): number | null {
    const exec = this.rawExecutor();
    const schema = table.schema ?? 'main';
    try {
      const stat = exec.all<Record<string, unknown>>(
        `SELECT stat FROM ${quoteSqliteIdent(schema)}.sqlite_stat1 WHERE tbl = ? LIMIT 1`,
        [table.name],
      );
      if (stat[0] && typeof stat[0].stat === 'string') {
        const parsed = Number(stat[0].stat.split(/\s+/)[0]);
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch {
      // Ignore
    }
    try {
      const maxRow = exec.all<Record<string, unknown>>(
        `SELECT COALESCE(MAX("rowid"), 0) AS est FROM ${quoteSqliteIdent(schema)}.${quoteSqliteIdent(table.name)}`,
      );
      const val = maxRow[0]?.est;
      if (typeof val === 'bigint') return Number(val);
      if (typeof val === 'number') return val;
    } catch {
      // Ignore
    }
    return null;
  }

  private async reloadFromVirtualFs(): Promise<{
    readonly capabilities: Capabilities;
    readonly notices: readonly SessionNotice[];
  }> {
    const prev = this.db;
    this.db = null;
    prev?.close();
    const reopened = await openWebDbFromSource(
      this.sqlite3,
      this.source,
      this.openOpts.foreignKeysEnabled,
      this.virtualFs,
    );
    this.db = reopened.db;
    this.capabilities = reopened.capabilities;
    this.notices = reopened.notices;
    return { capabilities: this.capabilities, notices: this.notices };
  }

  private async createSnapshot(
    storage: BackupStoragePort,
    fileSource: FileDatabaseSource,
  ): Promise<SnapshotBackupInfo> {
    const db = this.assertDb();
    const target = await storage.allocateTarget(fileSource);
    const bytes = this.sqlite3.capi.sqlite3_js_db_export(db);
    return storage.writeBytes(target.backupUri, bytes);
  }

  async query(sql: string, params: readonly DriverParam[], opts: DriverQueryOptions): Promise<DriverQueryResult> {
    const db = this.assertDb();
    const t0 = performance.now();
    const { columns, rows } = this.withDeadline(opts.signal, opts.timeoutMs, () =>
      this.runStatementAll(db, sql, params),
    );
    const truncated = rows.length > opts.maxRows;
    const sliced = truncated ? rows.slice(0, opts.maxRows) : rows;
    return {
      columns,
      rows: sliced.map((r) =>
        r.map((val) => shapeRawValueForDriver(val, opts.inlineLimits, opts.retainSpilloverBytes ?? 0)),
      ),
      truncated,
      elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
    };
  }

  async executeBatch(
    batch: DriverBatchOp,
    opts: { readonly requestId: number; readonly signal: AbortSignal; readonly timeoutMs?: number },
  ): Promise<DriverBatchResult> {
    const db = this.assertDb();
    let committedWrites = false;

    const batchRes = this.withDeadline(opts.signal, opts.timeoutMs, (): DriverBatchResult => {
      db.exec(batch.readOnly ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE');
      try {
        let preImageRows: DriverBatchResult['preImageRows'] = null;
        if (batch.preImageSelect) {
          const pre = this.runStatementAll(db, batch.preImageSelect.sql, batch.preImageSelect.params);
          preImageRows = {
            columns: pre.columns,
            rows: pre.rows.map((r) => r.map((v) => shapeRawValueForDriver(v, 'unbounded'))),
          };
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
            const selfRes = this.runStatementAll(db, spec.sql, spec.params);
            outcomes.push({
              statementIndex: i,
              changes: 0,
              lastInsertRowId: null,
              returningRows: {
                columns: selfRes.columns,
                rows: selfRes.rows.slice(0, 501).map((r) =>
                  r.map((v) => shapeRawValueForDriver(v, { maxTextBytes: 4096, blobPreviewBytes: 32 }, 4 * 1024 * 1024)),
                ),
              },
              elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
            });
            continue;
          }

          const stmt = db.prepare(spec.sql);
          try {
            if (spec.params.length > 0) {
              stmt.bind(spec.params as unknown as SqlValue[]);
            }
            stmt.step();
          } finally {
            stmt.finalize();
          }

          const changes = db.changes();
          const lastRowId = this.sqlite3.capi.sqlite3_last_insert_rowid(db.pointer!);

          if (spec.expectChanges !== undefined && changes !== spec.expectChanges) {
            db.exec('ROLLBACK');
            let conflictCurrentRow: DriverBatchResult['conflictCurrentRow'];
            const fetchSql = batch.preImageSelect ?? spec.returningSql;
            if (fetchSql) {
              const cur = this.runStatementAll(db, fetchSql.sql, fetchSql.params);
              conflictCurrentRow = {
                columns: cur.columns,
                rows: cur.rows.slice(0, 1).map((r) =>
                  r.map((v) => shapeRawValueForDriver(v, { maxTextBytes: 4096, blobPreviewBytes: 32 })),
                ),
              };
            }
            return { preImageRows: null, outcomes: [], conflictIndex: i, conflictCurrentRow };
          }

          let returningRows: { readonly columns: readonly string[]; readonly rows: readonly (readonly DriverCell[])[] } | undefined;
          if (spec.returningSql) {
            const ret = this.runStatementAll(db, spec.returningSql.sql, spec.returningSql.params);
            returningRows = {
              columns: ret.columns,
              rows: ret.rows.slice(0, 500).map((r) =>
                r.map((v) => shapeRawValueForDriver(v, { maxTextBytes: 4096, blobPreviewBytes: 32 })),
              ),
            };
          }

          outcomes.push({
            statementIndex: i,
            changes,
            lastInsertRowId: lastRowId ? String(lastRowId) : null,
            returningRows,
            elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
          });
        }

        db.exec('COMMIT');
        committedWrites = !batch.readOnly;
        return { preImageRows, outcomes, conflictIndex: null };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    });

    if (committedWrites && this.source.kind === 'sqlite-file') {
      const exported = this.sqlite3.capi.sqlite3_js_db_export(db);
      await this.virtualFs.writeFile(this.source.uri, exported);
    }

    return batchRes;
  }

  async inspectCatalog(signal: AbortSignal): Promise<readonly CatalogNode[]> {
    return this.withDeadline(signal, undefined, () => buildSqliteCatalog(this.rawExecutor()));
  }

  async inspectTable(table: RelationRef, signal: AbortSignal): Promise<TableDetail> {
    return this.withDeadline(signal, undefined, () => buildSqliteTableDetail(this.rawExecutor(), table));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}

async function openWebDbFromSource(
  sqlite3: Sqlite3Static,
  source: DatabaseSource,
  foreignKeysEnabled: boolean,
  virtualFs: VirtualFilePort,
): Promise<{
  readonly db: Database;
  readonly capabilities: Capabilities;
  readonly notices: readonly SessionNotice[];
}> {
  const notices: SessionNotice[] = [];
  const db = new sqlite3.oo1.DB();

  let writable = source.kind === 'sqlite-memory' ? true : source.kind === 'sqlite-file' ? source.isWritableFs : false;
  if (source.kind === 'sqlite-file') {
    const fileBytes = await virtualFs.readFile(source.uri);
    const { isWalHeader } = verifySqliteBytes(fileBytes, source.label);

    if (fileBytes.byteLength > WEB_RECOMMENDED_MAX_BYTES) {
      writable = false;
      notices.push({
        code: 'WEB_SIZE_CEILING',
        severity: 'warning',
        message: 'Files over 50 MB on vscode.dev are opened read-only to protect browser memory.',
      });
    }

    if (!virtualFs.isWritableFileSystem(source.uri)) {
      writable = false;
      notices.push({
        code: 'READONLY_FILESYSTEM',
        severity: 'info',
        message: 'Virtual filesystem is read-only.',
      });
    }

    const loadBytes = new Uint8Array(fileBytes);
    if (isWalHeader) {
      writable = false;
      // Patch only the in-memory copy's format bytes 18/19 from WAL(2) to rollback(1)
      // so main-file pages remain viewable read-only while alerting the user about -wal.
      loadBytes[18] = 1;
      loadBytes[19] = 1;
      notices.push({
        code: 'WAL_READ_ONLY',
        severity: 'warning',
        message:
          'WAL-mode databases are opened read-only on vscode.dev; uncheckpointed -wal frames are not visible in browser.',
      });
    }

    if (loadBytes.byteLength > 0) {
      const ptr = sqlite3.wasm.allocFromTypedArray(loadBytes);
      const flags =
        sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE |
        (writable
          ? sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE
          : sqlite3.capi.SQLITE_DESERIALIZE_READONLY);
      const rc = sqlite3.capi.sqlite3_deserialize(
        db.pointer!,
        'main',
        ptr,
        loadBytes.byteLength,
        loadBytes.byteLength,
        flags,
      );
      db.checkRc(rc);
    }
  }

  db.exec(`PRAGMA foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);

  const capabilities: Capabilities = {
    writable,
    walSupported: false,
    supportsBackup: source.kind === 'sqlite-file' && writable,
    supportsFileWatch: source.kind === 'sqlite-file',
    supportsCancel: false,
    maxRecommendedBytes: WEB_RECOMMENDED_MAX_BYTES,
    dialect: 'sqlite',
    driverId: 'web-wasm-sqlite',
  };

  return { db, capabilities, notices };
}

export function createWebWasmSqliteDriverFactory(deps: WebWasmDriverDependencies): DriverFactory {
  return {
    id: 'web-wasm-sqlite',
    supports(source: DatabaseSource): number | null {
      if (source.kind !== 'sqlite-file' && source.kind !== 'sqlite-memory') return null;
      return 80;
    },
    open(source: DatabaseSource, opts: DriverOpenOptions): Promise<DatabaseDriver> {
      return WebWasmSqliteDriver.open(source, opts, deps);
    },
  };
}
