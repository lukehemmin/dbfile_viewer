/**
 * DatabaseSession & SessionEditor: the deep outer Seam facing DbEditorProvider (v1),
 * future ConnectionPanel (v2), ProtocolRouter, and Vitest integration suites.
 */

import type { Evt, RequestId, SessionError } from '../shared/protocol';
import type {
  BatchInsertResult,
  Capabilities,
  CellHandle,
  CellInput,
  CellPatch,
  CellValue,
  ColumnInfo,
  EditableRow,
  ExpectedCell,
  ExportResult,
  FilterSpec,
  PageQuery,
  QueryRowsResult,
  ReadOnlyReason,
  RelationRef,
  RowCount,
  RowDeleteResult,
  RowKey,
  RowMutationResult,
  SessionNotice,
  SessionSnapshot,
  SnapshotBackupInfo,
  SortSpec,
  SqlScriptResult,
  StatementOutcome,
  TableDetail,
  TablePage,
  UndoResult,
  WorkingMode,
  BlobRef,
  CatalogNode,
} from '../shared/sqlTypes';
import type {
  DatabaseDriver,
  DatabaseSource,
  DriverCell,
  DriverFactory,
  DriverParam,
} from './driverPort';
import {
  DEFAULT_SESSION_CONFIG,
  type ExternalChangeSubscription,
  type RequestOptions,
  type SessionConfig,
  type SessionDependencies,
  type SessionEvent,
  type SessionHostPorts,
  type SessionResult,
} from './hostPorts';
import {
  buildKeysetFromPivotSql,
  compileCountQuery,
  compileDeleteByKey,
  compileExportSql,
  compileInsertRow,
  compilePageQuery,
  compileSelectRowByKey,
  compileUpdateByKey,
  encodePageCursor,
  getDialectSpec,
  type SqlDialectSpec,
} from './internal/dialectSqlBuilder';
import {
  LazyCellResolver,
  type ResultSetBinder,
} from './internal/lazyCellResolver';
import { utf8Encode } from './internal/portableEncoding';
import {
  cellInputToDriverParam,
  DEFAULT_INLINE_LIMITS,
  driverCellToCellInput,
  serializeExportCell,
} from './internal/resultSerializer';
import {
  applyPatchesToDecodedKey,
  decodeRowKey,
  type DecodedRowKey,
  driverCellToKeyScalar,
  encodeRowKey,
  type KeyScalar,
  keyScalarToDriverParam,
  normalizeSchemaName,
  relationKey,
  resolveReadAddressColumn,
} from './internal/rowIdentity';
import { type ClassifiedStatement, guardSqlScript } from './internal/sqlGuard';
import {
  BackupCoordinator,
  CacheCoordinator,
  emitAudit,
  InFlightRegistry,
  runWithWatchSuppression,
  UndoStack,
  WriteQueue,
} from './internal/writeCoordinator';

export interface SessionEditor {
  readonly isActive: boolean;

  updateRow(
    table: RelationRef,
    key: RowKey,
    patches: readonly [CellPatch, ...CellPatch[]],
    opts?: RequestOptions,
  ): Promise<SessionResult<RowMutationResult>>;

  insertRows(
    table: RelationRef,
    rows: readonly Readonly<Record<string, CellInput>>[],
    opts?: RequestOptions,
  ): Promise<SessionResult<BatchInsertResult>>;

  deleteRows(
    table: RelationRef,
    items: readonly {
      readonly key: RowKey;
      readonly expected?: Readonly<Record<string, ExpectedCell>>;
    }[],
    opts?: RequestOptions,
  ): Promise<SessionResult<RowDeleteResult>>;

  executeSql(
    sql: string,
    opts?: RequestOptions & { readonly maxRows?: number },
  ): Promise<SessionResult<SqlScriptResult>>;

  undo(opts?: RequestOptions): Promise<SessionResult<UndoResult>>;
}

export interface DatabaseSession {
  readonly source: DatabaseSource;
  readonly capabilities: Capabilities;
  readonly editor: SessionEditor | null;

  getSnapshot(): SessionSnapshot;
  subscribe(listener: (event: SessionEvent) => void): () => void;

  listCatalog(opts?: RequestOptions & { readonly forceRefresh?: boolean }): Promise<SessionResult<readonly CatalogNode[]>>;
  getTableDetail(table: RelationRef, opts?: RequestOptions): Promise<SessionResult<TableDetail>>;
  getPage(table: RelationRef, query?: PageQuery, opts?: RequestOptions): Promise<SessionResult<TablePage>>;
  getRowCount(
    table: RelationRef,
    opts?: RequestOptions & { readonly filters?: readonly FilterSpec[]; readonly forceExact?: boolean },
  ): Promise<SessionResult<RowCount>>;
  getCellText(handle: CellHandle | string, opts?: RequestOptions): Promise<SessionResult<{ readonly text: string; readonly totalBytes: number }>>;
  getBlob(
    ref: BlobRef | string,
    opts?: RequestOptions & { readonly offset?: number; readonly length?: number },
  ): Promise<SessionResult<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>>;
  query(
    sql: string,
    opts?: RequestOptions & { readonly maxRows?: number },
  ): Promise<SessionResult<QueryRowsResult>>;

  exportData(
    req: {
      readonly format: 'csv' | 'json';
      readonly table?: RelationRef;
      readonly sql?: string;
      readonly filters?: readonly FilterSpec[];
      readonly orderBy?: readonly SortSpec[];
      readonly writeBytes: (bytes: Uint8Array) => Promise<string | undefined>;
    },
    opts?: RequestOptions,
  ): Promise<SessionResult<ExportResult>>;

  unlockEditing(opts?: RequestOptions): Promise<SessionResult<SessionEditor>>;
  lockReadOnly(): void;
  refresh(opts?: RequestOptions): Promise<SessionResult<SessionSnapshot>>;
  cancel(requestId: RequestId): Promise<boolean>;
  close(): Promise<void>;
}

function selectDriverFactory(
  source: DatabaseSource,
  factories: readonly DriverFactory[],
): DriverFactory | null {
  let best: DriverFactory | null = null;
  let bestPriority = -1;
  for (const factory of factories) {
    const p = factory.supports(source);
    if (p !== null && p > bestPriority) {
      best = factory;
      bestPriority = p;
    }
  }
  return best;
}

function normalizeDriverError(err: unknown, fallbackCode: SessionError['code'] = 'IO_ERROR'): SessionError {
  if (typeof err === 'object' && err !== null && 'code' in err && 'message' in err) {
    const maybe = err as { code?: unknown; message?: unknown };
    if (typeof maybe.message === 'string') {
      if (maybe.message.startsWith('TABLE_NOT_FOUND:')) {
        return { code: 'TABLE_NOT_FOUND', message: `Table not found: ${maybe.message.slice('TABLE_NOT_FOUND:'.length)}` };
      }
      if (maybe.message.startsWith('INVALID_ARGUMENT:')) {
        return { code: 'INVALID_REQUEST', message: maybe.message.slice('INVALID_ARGUMENT:'.length) };
      }
      if (maybe.message.includes('SQLITE_BUSY') || maybe.message.includes('database is locked')) {
        return {
          code: 'IO_ERROR',
          message: 'Database file is currently locked by another process. Please retry.',
          detail: { busy: true, cause: maybe.message },
        };
      }
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('TABLE_NOT_FOUND:')) {
    return { code: 'TABLE_NOT_FOUND', message: `Table not found: ${msg.slice('TABLE_NOT_FOUND:'.length)}` };
  }
  if (msg.startsWith('INVALID_ARGUMENT:')) {
    return { code: 'INVALID_REQUEST', message: msg.slice('INVALID_ARGUMENT:'.length) };
  }
  if (msg.includes('SQLITE_BUSY') || msg.includes('database is locked')) {
    return {
      code: 'IO_ERROR',
      message: 'Database file is currently locked by another process. Please retry.',
      detail: { busy: true, cause: msg },
    };
  }
  if (msg.includes('SQLITE_ABORT') || msg.includes('SQLITE_INTERRUPT') || msg.includes('ABORT') || msg.includes('CANCELLED')) {
    return { code: 'CANCELLED', message: 'Operation cancelled.' };
  }
  return { code: fallbackCode, message: msg };
}

function computeCapabilities(
  driver: DatabaseDriver,
  source: DatabaseSource,
  ports: SessionHostPorts,
): { readonly capabilities: Capabilities; readonly notices: readonly SessionNotice[]; readonly readOnlyReason?: ReadOnlyReason } {
  const notices = [...driver.notices];
  let writable = driver.capabilities.writable;
  let readOnlyReason: ReadOnlyReason | undefined;

  const supportsBackup = Boolean(driver.facets.snapshotBackup && ports.backupStorage && source.kind === 'sqlite-file');
  const supportsCancel = Boolean(driver.facets.cancellation);
  const supportsFileWatch = Boolean(source.kind === 'sqlite-file' && ports.externalChanges);

  if (source.kind === 'sqlite-file') {
    if (!source.isWritableFs) {
      writable = false;
      readOnlyReason = 'readonly-filesystem';
    } else if (!driver.capabilities.walSupported && notices.some((n) => n.code === 'WAL_READ_ONLY')) {
      writable = false;
      readOnlyReason = 'wal-fallback';
    } else if (
      driver.capabilities.maxRecommendedBytes !== null &&
      source.sizeBytes !== undefined &&
      source.sizeBytes > driver.capabilities.maxRecommendedBytes
    ) {
      writable = false;
      readOnlyReason = 'file-too-large';
    } else if (driver.facets.snapshotBackup && !ports.backupStorage) {
      writable = false;
      readOnlyReason = 'backup-unavailable';
      notices.push({
        code: 'BACKUP_PORT_MISSING',
        severity: 'warning',
        message: 'Backup storage is unavailable; opened in read-only mode.',
      });
    } else if (!writable) {
      readOnlyReason = 'capability-unsupported';
    }
  } else if (!writable) {
    readOnlyReason = 'capability-unsupported';
  }

  return {
    capabilities: {
      ...driver.capabilities,
      writable,
      supportsBackup,
      supportsCancel,
      supportsFileWatch,
    },
    notices,
    readOnlyReason,
  };
}

function isSimpleNumber(val: unknown): number {
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'number') return val;
  return 0;
}

function csvEscape(value: CellValue): string {
  let str: string;
  if (value === null) str = '';
  else if (typeof value === 'string') str = value;
  else if (typeof value === 'number') str = String(value);
  else if (value.$t === 'bigint') str = value.v;
  else if (value.$t === 'nan') str = 'NaN';
  else if (value.$t === 'infinity') str = value.sign === 1 ? 'Infinity' : '-Infinity';
  else if (value.$t === 'text-truncated') str = value.preview;
  else str = `<BLOB ${value.bytes} bytes>`;

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function jsonReadyValue(value: CellValue): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  if (value.$t === 'bigint') return value.v;
  if (value.$t === 'nan') return 'NaN';
  if (value.$t === 'infinity') return value.sign === 1 ? 'Infinity' : '-Infinity';
  if (value.$t === 'text-truncated') return value.preview;
  return { blobBytes: value.bytes, previewHex: value.previewHex };
}

class DatabaseSessionImpl implements DatabaseSession {
  readonly source: DatabaseSource;
  capabilities: Capabilities;

  private readonly dialect: SqlDialectSpec;
  private readonly caches = new CacheCoordinator();
  private readonly cellResolver: LazyCellResolver;
  private readonly inFlight = new InFlightRegistry();
  private readonly writeQueue = new WriteQueue();
  private readonly undoStack: UndoStack;
  private readonly backupCoordinator: BackupCoordinator;
  private readonly listeners = new Set<(evt: SessionEvent) => void>();

  private notices: readonly SessionNotice[];
  private baseReadOnlyReason: ReadOnlyReason | undefined;
  private workingMode: WorkingMode = 'read-only';
  private editEpoch = 0;
  private closed = false;
  private watchSub: ExternalChangeSubscription | null = null;
  private readonly pendingCountKeys = new Set<string>();

  constructor(
    source: DatabaseSource,
    private readonly driver: DatabaseDriver,
    private readonly ports: SessionHostPorts,
    private readonly config: SessionConfig,
  ) {
    this.source = source;
    this.dialect = getDialectSpec(driver.capabilities.dialect);
    this.undoStack = new UndoStack(config.maxUndoEntries);

    const probed = computeCapabilities(driver, source, ports);
    this.capabilities = probed.capabilities;
    this.notices = probed.notices;
    this.baseReadOnlyReason = probed.readOnlyReason;

    this.cellResolver = new LazyCellResolver(
      this.dialect,
      {
        query: (sql, params, qOpts) =>
          this.runCancellable(qOpts, (signal, requestId) =>
            this.driver.query(sql, params, {
              requestId,
              signal,
              maxRows: qOpts.maxRows,
              inlineLimits: 'unbounded',
              maxHashBytes: qOpts.maxHashBytes,
              readOnly: qOpts.readOnly,
            }),
          ),
        getTableDetail: (table, dOpts) => this.getTableDetail(table, dOpts),
      },
      this.capabilities.maxRecommendedBytes,
    );

    if (this.capabilities.writable && config.defaultWorkingMode === 'editing') {
      this.workingMode = 'editing';
      this.editEpoch = 1;
    }

    this.backupCoordinator = new BackupCoordinator(
      driver,
      source.kind === 'sqlite-file' ? source : null,
      ports,
      config,
    );

    if (this.capabilities.supportsFileWatch && ports.externalChanges) {
      this.watchSub = ports.externalChanges.watch(source, (ev) => {
        if (!this.closed) {
          this.emit({ type: 'file.changedExternally', mtime: ev.mtime, size: ev.size });
        }
      });
    }
  }

  get editor(): SessionEditor | null {
    if (this.closed || this.workingMode !== 'editing' || !this.capabilities.writable) {
      return null;
    }
    return this.createEditorHandle(this.editEpoch);
  }

  getSnapshot(): SessionSnapshot {
    const readOnlyReason =
      this.workingMode === 'read-only'
        ? this.baseReadOnlyReason ?? 'locked-mode'
        : undefined;
    return {
      label: this.source.label,
      workingMode: this.workingMode,
      readOnlyReason,
      capabilities: this.capabilities,
      foreignKeysEnabled: this.driver.foreignKeysEnabled,
      backup: this.backupCoordinator.getState(),
      undo: this.undoStack.summary(),
      warnings: this.notices,
    };
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: 'session.state', state: this.getSnapshot() });
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(evt: Evt): void {
    for (const listener of this.listeners) {
      try {
        listener(evt);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private emitState(): void {
    this.emit({ type: 'session.state', state: this.getSnapshot() });
  }

  private closedErr(): SessionResult<never> {
    return { ok: false, error: { code: 'SESSION_CLOSED', message: 'Database session is closed.' } };
  }

  private async runCancellable<T>(
    opts: RequestOptions | undefined,
    fn: (signal: AbortSignal, requestId: number) => Promise<T>,
    fallbackCode: SessionError['code'] = 'SQL_ERROR',
  ): Promise<SessionResult<T>> {
    if (this.closed) return this.closedErr();
    const reg = this.inFlight.register(opts?.requestId, opts?.signal);
    const timeoutMs = opts?.timeoutMs ?? this.config.queryTimeoutMs;
    const timer = setTimeout(() => {
      reg.controller.abort('timeout');
    }, timeoutMs);

    try {
      const data = await fn(reg.controller.signal, typeof reg.id === 'number' ? reg.id : 0);
      return { ok: true, data };
    } catch (err) {
      if (reg.controller.signal.aborted) {
        const reason = String(reg.controller.signal.reason ?? '');
        return {
          ok: false,
          error: {
            code: 'CANCELLED',
            message: reason === 'timeout' ? `Query timed out after ${timeoutMs}ms.` : 'Operation cancelled.',
          },
        };
      }
      return { ok: false, error: normalizeDriverError(err, fallbackCode) };
    } finally {
      clearTimeout(timer);
      reg.cleanup();
    }
  }

  async listCatalog(
    opts?: RequestOptions & { readonly forceRefresh?: boolean },
  ): Promise<SessionResult<readonly CatalogNode[]>> {
    if (this.closed) return this.closedErr();
    if (!opts?.forceRefresh) {
      const cached = this.caches.getCatalog();
      if (cached) return { ok: true, data: cached };
    } else {
      this.caches.invalidateAll();
    }
    return this.runCancellable(opts, async (signal) => {
      const nodes = await this.driver.inspectCatalog(signal);
      this.caches.setCatalog(nodes);
      return nodes;
    });
  }

  async getTableDetail(
    table: RelationRef,
    opts?: RequestOptions,
  ): Promise<SessionResult<TableDetail>> {
    if (this.closed) return this.closedErr();
    const normalized: RelationRef = {
      catalog: table.catalog,
      schema: normalizeSchemaName(table),
      name: table.name,
    };
    const cached = this.caches.getTableDetail(normalized);
    if (cached) return { ok: true, data: cached };

    return this.runCancellable(opts, async (signal) => {
      const detail = await this.driver.inspectTable(normalized, signal);
      this.caches.setTableDetail(detail);
      return detail;
    });
  }

  private async ensureTableDetail(table: RelationRef, signal: AbortSignal): Promise<TableDetail> {
    const normalized: RelationRef = {
      catalog: table.catalog,
      schema: normalizeSchemaName(table),
      name: table.name,
    };
    const cached = this.caches.getTableDetail(normalized);
    if (cached) return cached;
    const detail = await this.driver.inspectTable(normalized, signal);
    this.caches.setTableDetail(detail);
    return detail;
  }

  private extractRowKeys(
    detail: TableDetail,
    columns: readonly string[],
    rawRow: readonly DriverCell[],
  ): { readonly editKey: RowKey | null; readonly lookupKey: DecodedRowKey | null } {
    const schema = normalizeSchemaName(detail.ref);
    if (detail.editability.editable) {
      const keyCols = detail.editability.keyColumns;
      const scalars: KeyScalar[] = [];
      let allFound = true;
      for (const kCol of keyCols) {
        const colIdx =
          kCol === 'rowid' && detail.editability.identityKind === 'rowid'
            ? columns.indexOf('__dbv_rowid')
            : columns.indexOf(kCol);
        const cell = colIdx >= 0 ? rawRow[colIdx] : undefined;
        const scalar = cell !== undefined ? driverCellToKeyScalar(cell) : null;
        if (!scalar) {
          allFound = false;
          break;
        }
        scalars.push(scalar);
      }
      if (allFound) {
        const decoded: DecodedRowKey = {
          schema,
          table: detail.ref.name,
          kind: detail.editability.identityKind,
          columns: keyCols,
          values: scalars,
        };
        return { editKey: encodeRowKey(decoded), lookupKey: decoded };
      }
      return { editKey: null, lookupKey: null };
    }

    const readAddrCol = resolveReadAddressColumn(detail);
    if (readAddrCol) {
      const colIdx = columns.indexOf('__dbv_rowid');
      const cell = colIdx >= 0 ? rawRow[colIdx] : undefined;
      const scalar = cell !== undefined ? driverCellToKeyScalar(cell) : null;
      if (scalar) {
        const lookupKey: DecodedRowKey = {
          schema,
          table: detail.ref.name,
          kind: 'rowid',
          columns: [readAddrCol],
          values: [scalar],
        };
        return { editKey: null, lookupKey };
      }
    }
    return { editKey: null, lookupKey: null };
  }

  private serializeTableRowCells(
    detail: TableDetail,
    columns: readonly string[],
    rawRow: readonly DriverCell[],
    binder: ResultSetBinder,
    rowOffset: number,
    lookupKey: DecodedRowKey | null,
  ): Record<string, CellValue> {
    const cells: Record<string, CellValue> = {};
    for (let i = 0; i < columns.length; i++) {
      const colName = columns[i];
      if (!colName || colName === '__dbv_rowid') continue;
      const rawCell = rawRow[i] ?? null;
      cells[colName] = binder.serializeCell(rawCell, {
        rowOffset,
        colIndex: i,
        column: colName,
        table: detail.ref,
        lookupKey,
      });
    }
    return cells;
  }

  private parseSingleTableRow(
    detail: TableDetail,
    columns: readonly string[],
    rawRow: readonly DriverCell[],
    fallbackDecodedKey?: DecodedRowKey,
  ): { readonly key: RowKey | null; readonly cells: Record<string, CellValue> } {
    const { editKey, lookupKey } = this.extractRowKeys(detail, columns, rawRow);
    const binder = this.cellResolver.registerResultSet({
      kind: 'ad-hoc-query',
      statement: {
        index: 0,
        sql: '',
        riskClass: 'write',
        leadingKeyword: 'UPDATE',
        reason: 'mutation-returning',
        isDdl: false,
        isQueryLike: true,
      },
      columns,
      origin: 'table-view',
    });
    const cells = this.serializeTableRowCells(
      detail,
      columns,
      rawRow,
      binder,
      0,
      lookupKey ?? fallbackDecodedKey ?? null,
    );
    return { key: editKey, cells };
  }

  async getPage(
    table: RelationRef,
    query?: PageQuery,
    opts?: RequestOptions,
  ): Promise<SessionResult<TablePage>> {
    if (this.closed) return this.closedErr();
    if (query?.limit !== undefined && (query.limit < 1 || query.limit > this.config.maxRowsPerMessage)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: `Page limit must be between 1 and ${this.config.maxRowsPerMessage}.`,
        },
      };
    }

    const pageCacheKey =
      !query?.cursor && (query?.offset ?? 0) === 0
        ? JSON.stringify({ table, limit: query?.limit ?? this.config.pageSize, orderBy: query?.orderBy, filters: query?.filters })
        : null;
    if (pageCacheKey) {
      const hit = this.caches.getFirstPage(pageCacheKey);
      if (hit) return { ok: true, data: hit };
    }

    return this.runCancellable(opts, async (signal, requestId) => {
      const detail = await this.ensureTableDetail(table, signal);
      const compiled = compilePageQuery(
        this.dialect,
        detail,
        query,
        this.config.maxRowsPerMessage,
        this.config.pageSize,
      );

      let finalSql = compiled.sql;
      let finalParams = compiled.params;
      let strategy = compiled.strategy;

      if (compiled.seekPivotSql) {
        const pivotRes = await this.driver.query(
          compiled.seekPivotSql.sql,
          compiled.seekPivotSql.params,
          { requestId, signal, maxRows: 1, inlineLimits: 'unbounded' },
        );
        const pivotRow = pivotRes.rows[0];
        if (!pivotRow) {
          finalParams = [...compiled.params, compiled.limit + 1, compiled.offset];
          finalSql = `${compiled.sql} LIMIT ? OFFSET ?`;
          strategy = 'offset';
        } else {
          const pivotParams = pivotRow.map((cell) => {
            const scalar = driverCellToKeyScalar(cell);
            return scalar ? keyScalarToDriverParam(scalar) : null;
          });
          const rebuilt = buildKeysetFromPivotSql(
            this.dialect,
            detail,
            query?.filters,
            compiled.keyCols,
            pivotParams,
            compiled.limit,
          );
          finalSql = rebuilt.sql;
          finalParams = rebuilt.params;
        }
      }

      const editKeyCols = detail.editability.editable ? detail.editability.keyColumns : [];
      const singleIntPk =
        detail.editability.editable &&
        detail.editability.identityKind === 'pk' &&
        !detail.editability.withoutRowId;
      const isSimpleKey =
        detail.editability.editable &&
        (detail.editability.identityKind === 'rowid' || singleIntPk);
      const spillover = this.cellResolver.spilloverPolicy(
        editKeyCols.length === 0
          ? 'page-keyless'
          : isSimpleKey
            ? 'page-simple-key'
            : 'page-complex-key',
      );

      const raw = await this.driver.query(finalSql, finalParams, {
        requestId,
        signal,
        maxRows: compiled.limit + 1,
        inlineLimits: DEFAULT_INLINE_LIMITS,
        retainSpilloverBytes: spillover.retainSpilloverBytes,
        retainSpilloverColumns:
          spillover.retainSpilloverBytes > 0 ? editKeyCols : undefined,
        maxHashBytes: spillover.maxHashBytes,
        timeoutMs: this.config.queryTimeoutMs,
      });

      const hasMore = raw.rows.length > compiled.limit;
      const sliced = hasMore ? raw.rows.slice(0, compiled.limit) : raw.rows;

      let nextCursor = null;
      if (hasMore && compiled.keyCols.length > 0 && sliced.length > 0) {
        const lastRaw = sliced[sliced.length - 1]!;
        const lastKeyParams: DriverParam[] = compiled.keyCols.map((kCol) => {
          const idx =
            kCol === 'rowid' && detail.editability.editable && detail.editability.identityKind === 'rowid'
              ? raw.columns.indexOf('__dbv_rowid')
              : raw.columns.indexOf(kCol);
          const c = idx >= 0 ? lastRaw[idx] : null;
          if (typeof c === 'bigint') return c;
          if (typeof c === 'number' && Number.isInteger(c)) return BigInt(c);
          if (typeof c === 'number' || typeof c === 'string') return c;
          return null;
        });
        nextCursor = encodePageCursor(compiled.offset + sliced.length, lastKeyParams);
      }

      const pagination = {
        limit: compiled.limit,
        offset: compiled.offset,
        strategy,
        hasMore,
        nextCursor,
        prevCursor: null,
      } as const;

      const binder = this.cellResolver.registerResultSet({
        kind: 'table-page',
        table: detail.ref,
        sql: strategy === 'offset' ? compiled.baseSql : finalSql,
        params: strategy === 'offset' ? compiled.baseParams : finalParams,
        columns: raw.columns,
      });
      const baseOffset = strategy === 'offset' ? compiled.offset : 0;

      const parsedRows = sliced.map((r, rIdx) => {
        const { editKey, lookupKey } = this.extractRowKeys(detail, raw.columns, r);
        const cells = this.serializeTableRowCells(
          detail,
          raw.columns,
          r,
          binder,
          baseOffset + rIdx,
          lookupKey,
        );
        return { editKey, cells };
      });

      if (
        detail.editability.editable &&
        this.capabilities.writable &&
        parsedRows.every((r) => r.editKey !== null)
      ) {
        const rows: EditableRow[] = parsedRows.map((r) => ({
          key: r.editKey!,
          cells: r.cells,
        }));
        const page: TablePage = {
          editable: true,
          table: detail.ref,
          identityKind: detail.editability.identityKind,
          withoutRowId: detail.editability.withoutRowId,
          columns: detail.columns,
          rows,
          pagination,
        };
        if (pageCacheKey && !binder.usedQueryRef()) {
          this.caches.setFirstPage(pageCacheKey, page);
        }
        return page;
      }

      const reason = detail.editability.editable
        ? this.capabilities.writable
          ? 'no-unique-key'
          : 'capability-unsupported'
        : detail.editability.reason;
      const roRows = parsedRows.map((r) => ({ cells: r.cells }));
      const page: TablePage = {
        editable: false,
        nonEditableReason: reason,
        table: detail.ref,
        columns: detail.columns,
        rows: roRows,
        pagination,
      };
      if (pageCacheKey && !binder.usedQueryRef()) {
        this.caches.setFirstPage(pageCacheKey, page);
      }
      return page;
    });
  }

  async getRowCount(
    table: RelationRef,
    opts?: RequestOptions & { readonly filters?: readonly FilterSpec[]; readonly forceExact?: boolean },
  ): Promise<SessionResult<RowCount>> {
    if (this.closed) return this.closedErr();
    const filterHash = JSON.stringify(opts?.filters ?? []);
    const cacheKey = `${relationKey({ catalog: table.catalog, schema: normalizeSchemaName(table), name: table.name })}|${filterHash}`;

    const cached = this.caches.getCount(cacheKey);
    if (cached && !opts?.forceExact) {
      return { ok: true, data: { ...cached, cached: true } };
    }

    if (this.config.countMode === 'never' && !opts?.forceExact) {
      return this.runCancellable(opts, async (signal) => {
        const detail = await this.ensureTableDetail(table, signal);
        const est =
          (!opts?.filters || opts.filters.length === 0) && this.driver.facets.rowCountEstimator
            ? await this.driver.facets.rowCountEstimator.estimateRowCount(detail.ref, signal)
            : null;
        return { value: est ?? detail.estimatedRows ?? 0, exact: false, cached: false };
      });
    }

    return this.runCancellable(opts, async (signal, requestId) => {
      const detail = await this.ensureTableDetail(table, signal);
      const hasFilters = Boolean(opts?.filters && opts.filters.length > 0);

      if (!opts?.forceExact && !hasFilters && this.config.countMode === 'cached') {
        const est = this.driver.facets.rowCountEstimator
          ? await this.driver.facets.rowCountEstimator.estimateRowCount(detail.ref, signal)
          : detail.estimatedRows;
        if (est !== null && est > 10_000) {
          this.scheduleExactCount(detail, filterHash, cacheKey, opts?.filters);
          return { value: est, exact: false, cached: false };
        }
      }

      const compiled = compileCountQuery(this.dialect, detail, opts?.filters);
      const res = await this.driver.query(compiled.sql, compiled.params, {
        requestId,
        signal,
        maxRows: 1,
        inlineLimits: 'unbounded',
      });
      const exactVal = isSimpleNumber(res.rows[0]?.[0] ?? 0);
      const result: RowCount = { value: exactVal, exact: true, cached: false };
      this.caches.setCount(cacheKey, result);
      return result;
    });
  }

  private scheduleExactCount(
    detail: TableDetail,
    filterHash: string,
    cacheKey: string,
    filters?: readonly FilterSpec[],
  ): void {
    if (this.pendingCountKeys.has(cacheKey) || this.closed) return;
    this.pendingCountKeys.add(cacheKey);
    const ctrl = new AbortController();
    void (async () => {
      try {
        const compiled = compileCountQuery(this.dialect, detail, filters);
        const res = await this.driver.query(compiled.sql, compiled.params, {
          requestId: 0,
          signal: ctrl.signal,
          maxRows: 1,
          inlineLimits: 'unbounded',
        });
        const count = isSimpleNumber(res.rows[0]?.[0] ?? 0);
        this.caches.setCount(cacheKey, { value: count, exact: true, cached: false });
        if (!this.closed) {
          this.emit({
            type: 'table.countReady',
            table: detail.ref,
            filterHash,
            count,
            exact: true,
          });
        }
      } catch {
        // Background exact count failure is non-fatal
      } finally {
        this.pendingCountKeys.delete(cacheKey);
      }
    })();
  }

  async getCellText(
    handle: CellHandle | string,
    opts?: RequestOptions,
  ): Promise<SessionResult<{ readonly text: string; readonly totalBytes: number }>> {
    if (this.closed) return this.closedErr();
    return this.cellResolver.resolveText(handle, opts);
  }

  async getBlob(
    ref: BlobRef | string,
    opts?: RequestOptions & { readonly offset?: number; readonly length?: number },
  ): Promise<SessionResult<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>> {
    if (this.closed) return this.closedErr();
    return this.cellResolver.resolveBlob(ref, opts);
  }

  private serializeQueryOutcomeRows(
    stmt: ClassifiedStatement,
    columns: readonly string[],
    rawRows: readonly (readonly DriverCell[])[],
    maxRows: number,
  ): { readonly truncated: boolean; readonly rows: readonly (readonly CellValue[])[] } {
    const truncated = rawRows.length > maxRows;
    const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const binder = this.cellResolver.registerResultSet({
      kind: 'ad-hoc-query',
      statement: stmt,
      columns,
      origin: 'sql-query',
    });
    return {
      truncated,
      rows: sliced.map((r, rIdx) =>
        r.map((c, cIdx) =>
          binder.serializeCell(c, {
            rowOffset: rIdx,
            colIndex: cIdx,
            column: columns[cIdx] ?? '',
            lookupKey: null,
          }),
        ),
      ),
    };
  }

  async query(
    sql: string,
    opts?: RequestOptions & { readonly maxRows?: number },
  ): Promise<SessionResult<QueryRowsResult>> {
    if (this.closed) return this.closedErr();
    const report = guardSqlScript(sql, this.dialect.id);
    if (report.statements.length === 0) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'SQL statement is empty.' } };
    }
    if (report.blockedStatement) {
      return {
        ok: false,
        error: {
          code: 'BLOCKED',
          message: report.blockedStatement.reason,
          detail: {
            rule: report.blockedStatement.blockedRule,
            statementIndex: report.blockedStatement.index,
          },
        },
      };
    }
    if (report.maxRiskClass !== 'safe' || report.statements.length > 1) {
      return {
        ok: false,
        error: {
          code: 'READ_ONLY',
          message:
            report.statements.length > 1
              ? 'Read-only mode only supports single read-only queries.'
              : 'Database is in read-only mode. Unlock editing to execute write or DDL SQL.',
        },
      };
    }

    const stmt = report.statements[0]!;
    const maxRows = Math.max(1, Math.min(opts?.maxRows ?? this.config.maxRowsPerMessage, this.config.maxRowsPerMessage));
    const spillover = this.cellResolver.spilloverPolicy(
      this.cellResolver.isStatementWrappable(stmt) ? 'query-wrappable' : 'query-ephemeral',
    );

    return this.runCancellable(opts, async (signal, requestId) => {
      const res = await this.driver.query(stmt.sql, [], {
        requestId,
        signal,
        maxRows: maxRows + 1,
        inlineLimits: DEFAULT_INLINE_LIMITS,
        retainSpilloverBytes: spillover.retainSpilloverBytes,
        maxHashBytes: spillover.maxHashBytes,
        timeoutMs: this.config.queryTimeoutMs,
      });
      const serialized = this.serializeQueryOutcomeRows(stmt, res.columns, res.rows, maxRows);
      return {
        columns: res.columns,
        rows: serialized.rows,
        truncated: serialized.truncated,
        elapsedMs: res.elapsedMs,
      };
    });
  }

  async exportData(
    req: {
      readonly format: 'csv' | 'json';
      readonly table?: RelationRef;
      readonly sql?: string;
      readonly filters?: readonly FilterSpec[];
      readonly orderBy?: readonly SortSpec[];
      readonly writeBytes: (bytes: Uint8Array) => Promise<string | undefined>;
    },
    opts?: RequestOptions,
  ): Promise<SessionResult<ExportResult>> {
    if (this.closed) return this.closedErr();

    return this.runCancellable(opts, async (signal, requestId) => {
      let querySql: string;
      let queryParams: readonly DriverParam[] = [];
      let columns: readonly string[] = [];

      if (req.table) {
        const detail = await this.ensureTableDetail(req.table, signal);
        const compiled = compileExportSql(this.dialect, detail, req.filters, req.orderBy);
        querySql = compiled.sql;
        queryParams = compiled.params;
        columns = detail.columns.map((c) => c.name);
      } else if (req.sql) {
        const guard = guardSqlScript(req.sql, this.dialect.id);
        if (guard.blockedStatement || guard.maxRiskClass !== 'safe' || guard.statements.length !== 1) {
          throw new Error('INVALID_ARGUMENT:Export SQL must be a single safe query.');
        }
        querySql = guard.statements[0]!.sql;
      } else {
        throw new Error('INVALID_ARGUMENT:Either table or sql must be provided for export.');
      }

      // Stream in bounded chunks (<= 500 rows) inside read-only snapshot batches
      const chunkSize = Math.min(500, this.config.maxRowsPerMessage);
      const chunks: string[] = [];
      let totalRows = 0;
      let offset = 0;
      let resolvedColumns = columns;

      while (true) {
        const pageSql = `SELECT * FROM (${querySql}) AS "__exp" LIMIT ? OFFSET ?`;
        const res = await this.driver.query(pageSql, [...queryParams, chunkSize, offset], {
          requestId,
          signal,
          maxRows: chunkSize,
          inlineLimits: 'unbounded',
        });
        if (offset === 0 && res.columns.length > 0) {
          resolvedColumns = res.columns;
          if (req.format === 'csv') {
            chunks.push(`${resolvedColumns.map((c) => csvEscape(c)).join(',')}\n`);
          } else {
            chunks.push('[\n');
          }
        }
        if (res.rows.length === 0) break;

        for (let rIdx = 0; rIdx < res.rows.length; rIdx++) {
          const serialized = res.rows[rIdx]!.map((c) => serializeExportCell(c));
          if (req.format === 'csv') {
            chunks.push(`${serialized.map(csvEscape).join(',')}\n`);
          } else {
            const obj: Record<string, unknown> = {};
            for (let cIdx = 0; cIdx < resolvedColumns.length; cIdx++) {
              obj[resolvedColumns[cIdx]!] = jsonReadyValue(serialized[cIdx] ?? null);
            }
            const prefix = totalRows === 0 ? '  ' : ',\n  ';
            chunks.push(`${prefix}${JSON.stringify(obj)}`);
          }
          totalRows++;
        }

        if (res.rows.length < chunkSize) break;
        offset += res.rows.length;
      }

      if (chunks.length === 0) {
        chunks.push(req.format === 'csv' ? `${resolvedColumns.map((c) => csvEscape(c)).join(',')}\n` : '[\n]');
      } else if (req.format === 'json') {
        chunks.push('\n]');
      }

      const savedUri = await req.writeBytes(utf8Encode(chunks.join('')));
      return { format: req.format, rowsExported: totalRows, savedUri };
    });
  }

  async unlockEditing(opts?: RequestOptions): Promise<SessionResult<SessionEditor>> {
    if (this.closed) return this.closedErr();
    if (!this.capabilities.writable) {
      return {
        ok: false,
        error: {
          code: 'READ_ONLY',
          message: `Editing is unavailable (${this.baseReadOnlyReason ?? 'capability-unsupported'}).`,
        },
      };
    }

    if (this.workingMode === 'editing') {
      const existing = this.editor;
      if (existing) return { ok: true, data: existing };
    }

    if (opts?.signal?.aborted) {
      return { ok: false, error: { code: 'CANCELLED', message: 'Unlock cancelled.' } };
    }

    const approved = await this.ports.confirmation.confirmUnlockEditing({
      displayName: this.source.label,
      backupLocationLabel: this.ports.backupStorage?.locationLabel ?? 'None',
      supportsBackup: this.capabilities.supportsBackup,
    });
    if (!approved) {
      return {
        ok: false,
        error: { code: 'CANCELLED', message: 'User declined unlocking editing mode.' },
      };
    }

    this.workingMode = 'editing';
    this.editEpoch++;
    this.emitState();
    const editor = this.editor!;
    return { ok: true, data: editor };
  }

  lockReadOnly(): void {
    if (this.closed) return;
    if (this.workingMode === 'read-only') return;
    this.workingMode = 'read-only';
    this.editEpoch++;
    this.emitState();
  }

  async refresh(opts?: RequestOptions): Promise<SessionResult<SessionSnapshot>> {
    if (this.closed) return this.closedErr();
    return this.runCancellable(opts, async () => {
      if (this.driver.facets.reload) {
        const reloaded = await this.driver.facets.reload.reload();
        const probed = computeCapabilities(
          {
            ...this.driver,
            capabilities: reloaded.capabilities,
            notices: reloaded.notices,
          },
          this.source,
          this.ports,
        );
        this.capabilities = probed.capabilities;
        this.notices = probed.notices;
        this.baseReadOnlyReason = probed.readOnlyReason;
        if (!this.capabilities.writable && this.workingMode === 'editing') {
          this.workingMode = 'read-only';
          this.editEpoch++;
        }
      }
      this.caches.invalidateAll();
      this.cellResolver.clear();
      this.undoStack.clear();
      const snapshot = this.getSnapshot();
      this.emitState();
      return snapshot;
    });
  }

  async cancel(requestId: RequestId): Promise<boolean> {
    if (this.closed) return false;
    if (this.driver.facets.cancellation && typeof requestId === 'number') {
      const driverRes = await this.driver.facets.cancellation.cancel(requestId);
      const aborted = this.inFlight.abort(requestId, 'user-cancelled');
      if (driverRes.restarted) {
        this.caches.invalidateAll();
      }
      return aborted || driverRes.cancelled;
    }
    return this.inFlight.abort(requestId, 'user-cancelled');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.editEpoch++;
    this.inFlight.abortAll();
    this.watchSub?.dispose();
    this.watchSub = null;
    this.undoStack.clear();
    this.caches.invalidateAll();
    this.cellResolver.clear();
    await this.driver.close();
    this.listeners.clear();
  }

  private createEditorHandle(capturedEpoch: number): SessionEditor {
    const isActive = (): boolean =>
      !this.closed &&
      this.workingMode === 'editing' &&
      this.capabilities.writable &&
      this.editEpoch === capturedEpoch;

    const assertActive = (): SessionError | null => {
      if (this.closed) {
        return { code: 'SESSION_CLOSED', message: 'Database session is closed.' };
      }
      if (!isActive()) {
        return {
          code: 'READ_ONLY',
          message: 'Editing handle is locked or revoked. Unlock editing to modify data.',
        };
      }
      return null;
    };

    const self = this;

    return {
      get isActive(): boolean {
        return isActive();
      },

      async updateRow(table, key, patches, opts) {
        const gateErr = assertActive();
        if (gateErr) return { ok: false, error: gateErr };
        if (patches.length === 0) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: 'At least one CellPatch is required.' } };
        }

        return self.writeQueue.enqueue(async () => {
          const recheck = assertActive();
          if (recheck) return { ok: false, error: recheck };

          const reg = self.inFlight.register(opts?.requestId, opts?.signal);
          const startedAt = performance.now();
          let compiledSql = '';
          let compiledParams: readonly DriverParam[] = [];

          try {
            const detail = await self.ensureTableDetail(table, reg.controller.signal);
            if (!detail.editability.editable) {
              return {
                ok: false,
                error: { code: 'NOT_EDITABLE', message: `Table "${detail.ref.name}" is read-only (${detail.editability.reason}).` },
              };
            }
            const decodedKey = decodeRowKey(key, detail.ref);
            if (!decodedKey) {
              return { ok: false, error: { code: 'INVALID_REQUEST', message: 'RowKey does not match target table.' } };
            }

            const backupRes = await self.backupCoordinator.ensureBeforeFirstWrite(reg.controller.signal, (info) => {
              self.emit({ type: 'backup.created', backup: info });
            });
            if (backupRes.error) return { ok: false, error: backupRes.error };

            const selectBefore = compileSelectRowByKey(self.dialect, detail, decodedKey);
            const afterKey = applyPatchesToDecodedKey(decodedKey, patches);
            const selectAfter = compileSelectRowByKey(self.dialect, detail, afterKey);
            const compiled = compileUpdateByKey(self.dialect, detail, decodedKey, patches);
            compiledSql = compiled.sql;
            compiledParams = compiled.params;

            const batchRes = await runWithWatchSuppression(self.watchSub, () =>
              self.driver.executeBatch(
                {
                  readOnly: false,
                  preImageSelect: selectBefore,
                  statements: [
                    {
                      sql: compiled.sql,
                      params: compiled.params,
                      expectChanges: 1,
                      returningSql: selectAfter,
                    },
                  ],
                },
                {
                  requestId: typeof reg.id === 'number' ? reg.id : 0,
                  signal: reg.controller.signal,
                  timeoutMs: opts?.timeoutMs ?? self.config.queryTimeoutMs,
                },
              ),
            );

            if (batchRes.conflictIndex !== null) {
              const conflictRaw = batchRes.conflictCurrentRow;
              const latest =
                conflictRaw && conflictRaw.rows[0]
                  ? self.parseSingleTableRow(detail, conflictRaw.columns, conflictRaw.rows[0])
                  : null;
              emitAudit(self.ports, self.config, self.source.label, 'row.update', compiledSql, compiledParams, 0, startedAt, 'conflict');
              return {
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message: 'Row was modified externally before commit. Latest values were loaded.',
                  detail: {
                    currentRow: latest && latest.key ? { key: latest.key, cells: latest.cells } : null,
                  },
                },
              };
            }

            const outcome = batchRes.outcomes[0]!;
            const freshRaw = outcome.returningRows?.rows[0];
            if (!freshRaw || !outcome.returningRows) {
              throw new Error('Updated row could not be re-fetched.');
            }
            const parsedFresh = self.parseSingleTableRow(
              detail,
              outcome.returningRows.columns,
              freshRaw,
              afterKey,
            );
            const updatedRow: EditableRow = {
              key: (parsedFresh.key ?? encodeRowKey(afterKey)) as RowKey,
              cells: parsedFresh.cells,
            };

            // Build inverse Undo UPDATE if table is eligible
            if (detail.undoEligibility.undoable && batchRes.preImageRows?.rows[0]) {
              const preCols = batchRes.preImageRows.columns;
              const preRow = batchRes.preImageRows.rows[0];
              const inversePatches: CellPatch[] = [];
              for (const p of patches) {
                const colIdx = preCols.indexOf(p.column);
                const oldDriverCell = colIdx >= 0 ? preRow[colIdx] ?? null : null;
                inversePatches.push({
                  column: p.column,
                  expected: p.next,
                  next: driverCellToCellInput(oldDriverCell),
                });
              }
              const freshDecodedKey = decodeRowKey(updatedRow.key, detail.ref) ?? decodedKey;
              const inverseUpdate = compileUpdateByKey(self.dialect, detail, freshDecodedKey, inversePatches);
              self.undoStack.push({
                id: self.undoStack.nextId(),
                table: detail.ref,
                operation: 'update',
                label: `Update ${detail.ref.name}`,
                batch: {
                  readOnly: false,
                  statements: [{ sql: inverseUpdate.sql, params: inverseUpdate.params, expectChanges: 1 }],
                },
                auditSql: inverseUpdate.sql,
                auditParams: inverseUpdate.params,
              });
            }

            self.caches.invalidateTableMutations(detail.ref);
            emitAudit(self.ports, self.config, self.source.label, 'row.update', compiledSql, compiledParams, outcome.changes, startedAt, 'ok');
            self.emitState();

            return {
              ok: true,
              data: {
                row: updatedRow,
                undoable: detail.undoEligibility.undoable,
                undoExcludedReason: detail.undoEligibility.undoable ? undefined : detail.undoEligibility.reason,
                undo: self.undoStack.summary(),
                backupCreated: backupRes.created,
              },
            };
          } catch (err) {
            emitAudit(self.ports, self.config, self.source.label, 'row.update', compiledSql, compiledParams, 0, startedAt, 'error');
            return { ok: false, error: normalizeDriverError(err, 'SQL_ERROR') };
          } finally {
            reg.cleanup();
          }
        });
      },

      async insertRows(table, rows, opts) {
        const gateErr = assertActive();
        if (gateErr) return { ok: false, error: gateErr };
        if (rows.length === 0) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: 'At least one row is required for insert.' } };
        }
        if (rows.length > self.config.maxInsertBatchRows) {
          return {
            ok: false,
            error: {
              code: 'INVALID_REQUEST',
              message: `Batch insert exceeds limit of ${self.config.maxInsertBatchRows} rows.`,
            },
          };
        }

        return self.writeQueue.enqueue(async () => {
          const recheck = assertActive();
          if (recheck) return { ok: false, error: recheck };

          const reg = self.inFlight.register(opts?.requestId, opts?.signal);
          const startedAt = performance.now();
          let firstSql = '';

          try {
            const detail = await self.ensureTableDetail(table, reg.controller.signal);
            if (!detail.editability.editable) {
              return {
                ok: false,
                error: { code: 'NOT_EDITABLE', message: `Table "${detail.ref.name}" is read-only.` },
              };
            }

            const backupRes = await self.backupCoordinator.ensureBeforeFirstWrite(reg.controller.signal, (info) => {
              self.emit({ type: 'backup.created', backup: info });
            });
            if (backupRes.error) return { ok: false, error: backupRes.error };

            const statements = rows.map((rowVals) => {
              const compiled = compileInsertRow(self.dialect, detail, rowVals);
              if (!firstSql) firstSql = compiled.sql;
              const returningSelect = buildInsertReturningSelect(self.dialect, detail, rowVals);
              return {
                sql: compiled.sql,
                params: compiled.params,
                expectChanges: 1,
                returningSql: returningSelect,
              };
            });

            const batchRes = await runWithWatchSuppression(self.watchSub, () =>
              self.driver.executeBatch(
                { readOnly: false, statements },
                {
                  requestId: typeof reg.id === 'number' ? reg.id : 0,
                  signal: reg.controller.signal,
                  timeoutMs: opts?.timeoutMs ?? self.config.queryTimeoutMs,
                },
              ),
            );

            const insertedRows: EditableRow[] = [];
            const inverseDeletes: { sql: string; params: readonly DriverParam[]; expectChanges: number }[] = [];

            for (let i = 0; i < batchRes.outcomes.length; i++) {
              const out = batchRes.outcomes[i]!;
              let parsed: { key: RowKey | null; cells: Record<string, CellValue> };
              if (out.returningRows && out.returningRows.rows[0]) {
                parsed = self.parseSingleTableRow(detail, out.returningRows.columns, out.returningRows.rows[0]);
              } else if (out.lastInsertRowId !== null && detail.editability.identityKind === 'rowid') {
                const rowidKey = encodeRowKey({
                  schema: normalizeSchemaName(detail.ref),
                  table: detail.ref.name,
                  kind: 'rowid',
                  columns: ['rowid'],
                  values: [{ t: 'b', v: out.lastInsertRowId }],
                });
                parsed = { key: rowidKey, cells: {} };
              } else {
                parsed = { key: null, cells: {} };
              }
              if (parsed.key) {
                insertedRows.push({ key: parsed.key, cells: parsed.cells });
                const dk = decodeRowKey(parsed.key, detail.ref);
                if (dk) {
                  const del = compileDeleteByKey(self.dialect, detail, dk);
                  inverseDeletes.unshift({ sql: del.sql, params: del.params, expectChanges: 1 });
                }
              }
            }

            if (detail.undoEligibility.undoable && inverseDeletes.length === rows.length) {
              self.undoStack.push({
                id: self.undoStack.nextId(),
                table: detail.ref,
                operation: 'insert',
                label: `Insert ${rows.length} row(s) into ${detail.ref.name}`,
                batch: { readOnly: false, statements: inverseDeletes },
                auditSql: inverseDeletes[0]?.sql ?? '',
                auditParams: inverseDeletes[0]?.params ?? [],
              });
            }

            self.caches.invalidateTableMutations(detail.ref);
            emitAudit(self.ports, self.config, self.source.label, 'row.insert', firstSql, statements[0]?.params ?? [], rows.length, startedAt, 'ok');
            self.emitState();

            return {
              ok: true,
              data: {
                inserted: insertedRows,
                undoable: detail.undoEligibility.undoable,
                undoExcludedReason: detail.undoEligibility.undoable ? undefined : detail.undoEligibility.reason,
                undo: self.undoStack.summary(),
                backupCreated: backupRes.created,
              },
            };
          } catch (err) {
            emitAudit(self.ports, self.config, self.source.label, 'row.insert', firstSql, [], 0, startedAt, 'error');
            return { ok: false, error: normalizeDriverError(err, 'SQL_ERROR') };
          } finally {
            reg.cleanup();
          }
        });
      },

      async deleteRows(table, items, opts) {
        const gateErr = assertActive();
        if (gateErr) return { ok: false, error: gateErr };
        if (items.length === 0) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: 'At least one RowKey is required for delete.' } };
        }

        return self.writeQueue.enqueue(async () => {
          const recheck = assertActive();
          if (recheck) return { ok: false, error: recheck };

          const reg = self.inFlight.register(opts?.requestId, opts?.signal);
          const startedAt = performance.now();
          let firstSql = '';

          try {
            const detail = await self.ensureTableDetail(table, reg.controller.signal);
            if (!detail.editability.editable) {
              return {
                ok: false,
                error: { code: 'NOT_EDITABLE', message: `Table "${detail.ref.name}" is read-only.` },
              };
            }

            const decodedItems: DecodedRowKey[] = [];
            for (const item of items) {
              const dk = decodeRowKey(item.key, detail.ref);
              if (!dk) {
                return { ok: false, error: { code: 'INVALID_REQUEST', message: 'RowKey does not match target table.' } };
              }
              decodedItems.push(dk);
            }

            if (items.length > 1) {
              const confirmed = await self.ports.confirmation.confirmDangerousSql({
                sql: `DELETE FROM ${self.dialect.formatRelation(detail.ref)} (${items.length} rows)`,
                reason: `This will delete ${items.length} rows from "${detail.ref.name}".`,
                estimatedRows: items.length,
              });
              if (!confirmed) {
                return { ok: false, error: { code: 'CANCELLED', message: 'Batch delete cancelled by user.' } };
              }
            }

            const backupRes = await self.backupCoordinator.ensureBeforeFirstWrite(reg.controller.signal, (info) => {
              self.emit({ type: 'backup.created', backup: info });
            });
            if (backupRes.error) return { ok: false, error: backupRes.error };

            // Capture pre-delete rows for lossless Undo inside the same atomic batch
            const preSelectParts = decodedItems.map((dk, idx) => {
              const s = compileSelectRowByKey(self.dialect, detail, dk);
              return { s, idx };
            });
            const preImageSql = preSelectParts.length === 1
              ? preSelectParts[0]!.s
              : buildMultiKeySelect(self.dialect, detail, decodedItems);

            const statements = items.map((item, idx) => {
              const compiled = compileDeleteByKey(self.dialect, detail, decodedItems[idx]!, item.expected);
              if (!firstSql) firstSql = compiled.sql;
              return { sql: compiled.sql, params: compiled.params, expectChanges: 1 };
            });

            const batchRes = await runWithWatchSuppression(self.watchSub, () =>
              self.driver.executeBatch(
                {
                  readOnly: false,
                  preImageSelect: detail.undoEligibility.undoable ? preImageSql : undefined,
                  statements,
                },
                {
                  requestId: typeof reg.id === 'number' ? reg.id : 0,
                  signal: reg.controller.signal,
                  timeoutMs: opts?.timeoutMs ?? self.config.queryTimeoutMs,
                },
              ),
            );

            if (batchRes.conflictIndex !== null) {
              const conflictRaw = batchRes.conflictCurrentRow;
              const latest =
                conflictRaw && conflictRaw.rows[0]
                  ? self.parseSingleTableRow(detail, conflictRaw.columns, conflictRaw.rows[0])
                  : null;
              emitAudit(self.ports, self.config, self.source.label, 'row.delete', firstSql, [], 0, startedAt, 'conflict');
              return {
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message: 'Row changed or disappeared before deletion.',
                  detail: { currentRow: latest && latest.key ? { key: latest.key, cells: latest.cells } : null },
                },
              };
            }

            if (detail.undoEligibility.undoable && batchRes.preImageRows && batchRes.preImageRows.rows.length > 0) {
              const inverseInserts = batchRes.preImageRows.rows.map((preRow) => {
                const record: Record<string, CellInput> = {};
                for (let cIdx = 0; cIdx < batchRes.preImageRows!.columns.length; cIdx++) {
                  const colName = batchRes.preImageRows!.columns[cIdx]!;
                  const rawVal = preRow[cIdx] ?? null;
                  if (colName === '__dbv_rowid') {
                    // Preserve original rowid when table doesn't alias an INTEGER PK
                    if (detail.editability.editable && detail.editability.identityKind === 'rowid') {
                      record.rowid = driverCellToCellInput(rawVal);
                    }
                    continue;
                  }
                  record[colName] = driverCellToCellInput(rawVal);
                }
                const ins = compileInsertRow(self.dialect, detail, record);
                return { sql: ins.sql, params: ins.params, expectChanges: 1 };
              });

              self.undoStack.push({
                id: self.undoStack.nextId(),
                table: detail.ref,
                operation: 'delete',
                label: `Delete ${items.length} row(s) from ${detail.ref.name}`,
                batch: { readOnly: false, statements: inverseInserts },
                auditSql: inverseInserts[0]?.sql ?? '',
                auditParams: inverseInserts[0]?.params ?? [],
              });
            }

            self.caches.invalidateTableMutations(detail.ref);
            emitAudit(self.ports, self.config, self.source.label, 'row.delete', firstSql, statements[0]?.params ?? [], items.length, startedAt, 'ok');
            self.emitState();

            return {
              ok: true,
              data: {
                deletedKeys: items.map((i) => i.key as RowKey),
                deletedCount: items.length,
                undoable: detail.undoEligibility.undoable,
                undoExcludedReason: detail.undoEligibility.undoable ? undefined : detail.undoEligibility.reason,
                undo: self.undoStack.summary(),
                backupCreated: backupRes.created,
              },
            };
          } catch (err) {
            emitAudit(self.ports, self.config, self.source.label, 'row.delete', firstSql, [], 0, startedAt, 'error');
            return { ok: false, error: normalizeDriverError(err, 'SQL_ERROR') };
          } finally {
            reg.cleanup();
          }
        });
      },

      async executeSql(sql, opts) {
        const gateErr = assertActive();
        if (gateErr) return { ok: false, error: gateErr };

        const report = guardSqlScript(sql, self.dialect.id);
        if (report.statements.length === 0) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: 'SQL script is empty.' } };
        }
        if (report.blockedStatement) {
          return {
            ok: false,
            error: {
              code: 'BLOCKED',
              message: report.blockedStatement.reason,
              detail: {
                rule: report.blockedStatement.blockedRule,
                statementIndex: report.blockedStatement.index,
              },
            },
          };
        }

        const maxRows = Math.max(1, Math.min(opts?.maxRows ?? self.config.maxRowsPerMessage, self.config.maxRowsPerMessage));

        // Pure read-only SQL scripts skip write queue & backup
        if (report.maxRiskClass === 'safe') {
          return self.runCancellable(opts, async (signal, requestId) => {
            const outcomes: StatementOutcome[] = [];
            for (const stmt of report.statements) {
              const spillover = self.cellResolver.spilloverPolicy(
                self.cellResolver.isStatementWrappable(stmt) ? 'query-wrappable' : 'query-ephemeral',
              );
              const res = await self.driver.query(stmt.sql, [], {
                requestId,
                signal,
                maxRows: maxRows + 1,
                inlineLimits: DEFAULT_INLINE_LIMITS,
                retainSpilloverBytes: spillover.retainSpilloverBytes,
                maxHashBytes: spillover.maxHashBytes,
              });
              const serialized = self.serializeQueryOutcomeRows(stmt, res.columns, res.rows, maxRows);
              outcomes.push({
                kind: 'rows',
                statementIndex: stmt.index,
                columns: res.columns,
                rows: serialized.rows,
                truncated: serialized.truncated,
                elapsedMs: res.elapsedMs,
              });
            }
            return { statements: outcomes, undoCleared: false };
          });
        }

        return self.writeQueue.enqueue(async () => {
          const recheck = assertActive();
          if (recheck) return { ok: false, error: recheck };

          const reg = self.inFlight.register(opts?.requestId, opts?.signal);
          const startedAt = performance.now();

          try {
            // Check dangerous statements or >1,000 affected rows
            for (const stmt of report.statements) {
              let estimatedRows: number | undefined;
              if (stmt.checkImpactTable) {
                try {
                  const estRes = await self.driver.query(
                    `SELECT COUNT(*) AS cnt FROM ${self.dialect.quoteIdent(stmt.checkImpactTable)}`,
                    [],
                    { requestId: typeof reg.id === 'number' ? reg.id : 0, signal: reg.controller.signal, maxRows: 1, inlineLimits: 'unbounded' },
                  );
                  estimatedRows = isSimpleNumber(estRes.rows[0]?.[0] ?? 0);
                } catch {
                  estimatedRows = undefined;
                }
              }

              const needsConfirm =
                stmt.riskClass === 'dangerous' ||
                (estimatedRows !== undefined && estimatedRows > 1_000);

              if (needsConfirm) {
                const ok = await self.ports.confirmation.confirmDangerousSql({
                  sql: stmt.sql,
                  reason: stmt.reason,
                  estimatedRows,
                  requireTypedName: stmt.leadingKeyword === 'DROP' ? stmt.dropTargetName : undefined,
                });
                if (!ok) {
                  return { ok: false, error: { code: 'CANCELLED', message: 'Dangerous SQL cancelled by user.' } };
                }
              }
            }

            const backupRes = await self.backupCoordinator.ensureBeforeFirstWrite(reg.controller.signal, (info) => {
              self.emit({ type: 'backup.created', backup: info });
            });
            if (backupRes.error) return { ok: false, error: backupRes.error };

            const batchRes = await runWithWatchSuppression(self.watchSub, () =>
              self.driver.executeBatch(
                {
                  readOnly: false,
                  statements: report.statements.map((s) => ({
                    sql: s.sql,
                    params: [],
                    returningSql: s.isQueryLike ? { sql: '__SELF_RESULT__', params: [] } : undefined,
                  })),
                },
                {
                  requestId: typeof reg.id === 'number' ? reg.id : 0,
                  signal: reg.controller.signal,
                  timeoutMs: opts?.timeoutMs ?? self.config.queryTimeoutMs,
                },
              ),
            );

            const outcomes: StatementOutcome[] = batchRes.outcomes.map((out, idx) => {
              const stmt = report.statements[idx]!;
              if (out.returningRows) {
                // Statements in this branch ran alongside write/DDL mutations; do not mark replayable.
                const nonReplayStmt: ClassifiedStatement = {
                  ...stmt,
                  riskClass: 'write',
                  leadingKeyword: 'MUTATION_RESULT',
                };
                const serialized = self.serializeQueryOutcomeRows(
                  nonReplayStmt,
                  out.returningRows.columns,
                  out.returningRows.rows,
                  maxRows,
                );
                return {
                  kind: 'rows',
                  statementIndex: idx,
                  columns: out.returningRows.columns,
                  rows: serialized.rows,
                  truncated: serialized.truncated,
                  elapsedMs: out.elapsedMs,
                };
              }
              return {
                kind: 'mutation',
                statementIndex: idx,
                changes: out.changes,
                elapsedMs: out.elapsedMs,
              };
            });

            const totalChanges = batchRes.outcomes.reduce((acc, o) => acc + o.changes, 0);
            let undoCleared = false;
            if (report.hasDdl) {
              undoCleared = self.undoStack.clear();
              self.caches.invalidateAll();
              self.cellResolver.clear();
            } else {
              self.caches.invalidateTableMutations();
            }

            emitAudit(self.ports, self.config, self.source.label, 'sql.run', sql, [], totalChanges, startedAt, 'ok');
            self.emitState();

            return {
              ok: true,
              data: {
                statements: outcomes,
                backupCreated: backupRes.created,
                undoCleared,
              },
            };
          } catch (err) {
            emitAudit(self.ports, self.config, self.source.label, 'sql.run', sql, [], 0, startedAt, 'error');
            return { ok: false, error: normalizeDriverError(err, 'SQL_ERROR') };
          } finally {
            reg.cleanup();
          }
        });
      },

      async undo(opts) {
        const gateErr = assertActive();
        if (gateErr) return { ok: false, error: gateErr };

        return self.writeQueue.enqueue(async () => {
          const recheck = assertActive();
          if (recheck) return { ok: false, error: recheck };

          const top = self.undoStack.peek();
          if (!top) {
            return {
              ok: false,
              error: { code: 'UNDO_UNAVAILABLE', message: 'Nothing to undo in this session.' },
            };
          }

          const approved = await self.ports.confirmation.confirmUndo({
            table: top.table,
            operation: top.operation,
            summary: top.label,
          });
          if (!approved) {
            return { ok: false, error: { code: 'CANCELLED', message: 'Undo cancelled by user.' } };
          }

          const reg = self.inFlight.register(opts?.requestId, opts?.signal);
          const startedAt = performance.now();

          try {
            const batchRes = await runWithWatchSuppression(self.watchSub, () =>
              self.driver.executeBatch(top.batch, {
                requestId: typeof reg.id === 'number' ? reg.id : 0,
                signal: reg.controller.signal,
                timeoutMs: opts?.timeoutMs ?? self.config.queryTimeoutMs,
              }),
            );

            if (batchRes.conflictIndex !== null) {
              emitAudit(self.ports, self.config, self.source.label, 'edit.undo', top.auditSql, top.auditParams, 0, startedAt, 'conflict');
              return {
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message: 'Row changed since your edit; undo was aborted to avoid overwriting newer data.',
                },
              };
            }

            self.undoStack.pop();
            const affectedRows = batchRes.outcomes.reduce((acc, o) => acc + o.changes, 0);
            self.caches.invalidateTableMutations(top.table);
            emitAudit(self.ports, self.config, self.source.label, 'edit.undo', top.auditSql, top.auditParams, affectedRows, startedAt, 'ok');
            self.emitState();

            return {
              ok: true,
              data: {
                table: top.table,
                operation: top.operation,
                affectedRows,
                undo: self.undoStack.summary(),
              },
            };
          } catch (err) {
            emitAudit(self.ports, self.config, self.source.label, 'edit.undo', top.auditSql, top.auditParams, 0, startedAt, 'error');
            return { ok: false, error: normalizeDriverError(err, 'SQL_ERROR') };
          } finally {
            reg.cleanup();
          }
        });
      },
    };
  }
}

function buildInsertReturningSelect(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  rowVals: Readonly<Record<string, CellInput>>,
): { readonly sql: string; readonly params: readonly DriverParam[] } | undefined {
  if (!detail.editability.editable) return undefined;
  const selectCols = [
    ...(detail.editability.identityKind === 'rowid' ? [`${dialect.quoteIdent('rowid')} AS "__dbv_rowid"`] : []),
    ...detail.columns.map((c) => dialect.quoteIdent(c.name)),
  ];
  if (detail.editability.identityKind === 'rowid') {
    return {
      sql: `SELECT ${selectCols.join(', ')} FROM ${dialect.formatRelation(detail.ref)} WHERE ${dialect.quoteIdent('rowid')} = last_insert_rowid()`,
      params: [],
    };
  }
  const keyCols = detail.editability.keyColumns;
  const params: DriverParam[] = [];
  const clauses: string[] = [];
  for (const kCol of keyCols) {
    const val = rowVals[kCol];
    if (val === undefined) return undefined;
    const colInfo = detail.columns.find((c) => c.name === kCol);
    clauses.push(`${dialect.quoteIdent(kCol)} = ?`);
    params.push(cellInputToDriverParam(val, colInfo));
  }
  return {
    sql: `SELECT ${selectCols.join(', ')} FROM ${dialect.formatRelation(detail.ref)} WHERE ${clauses.join(' AND ')}`,
    params,
  };
}

function buildMultiKeySelect(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  keys: readonly DecodedRowKey[],
): { readonly sql: string; readonly params: readonly DriverParam[] } {
  const selectCols = [
    ...(detail.editability.editable && detail.editability.identityKind === 'rowid'
      ? [`${dialect.quoteIdent('rowid')} AS "__dbv_rowid"`]
      : []),
    ...detail.columns.map((c) => dialect.quoteIdent(c.name)),
  ];
  const predicates: string[] = [];
  const params: DriverParam[] = [];
  for (const dk of keys) {
    const parts: string[] = [];
    for (let i = 0; i < dk.columns.length; i++) {
      parts.push(`${dialect.quoteIdent(dk.columns[i]!)} = ?`);
      params.push(keyScalarToDriverParam(dk.values[i]!));
    }
    predicates.push(`(${parts.join(' AND ')})`);
  }
  return {
    sql: `SELECT ${selectCols.join(', ')} FROM ${dialect.formatRelation(detail.ref)} WHERE ${predicates.join(' OR ')}`,
    params,
  };
}

/**
 * Opens a DatabaseSession against a DatabaseSource using the highest-priority compatible DriverFactory.
 */
export async function openDatabaseSession(
  source: DatabaseSource,
  deps: SessionDependencies,
  opts?: RequestOptions,
): Promise<SessionResult<DatabaseSession>> {
  const config: SessionConfig = { ...DEFAULT_SESSION_CONFIG, ...deps.config };
  const factory = selectDriverFactory(source, deps.driverFactories);
  if (!factory) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: `No compatible database driver is available for source "${source.label}".`,
      },
    };
  }

  const reg = new InFlightRegistry().register(opts?.requestId, opts?.signal);
  try {
    const driver = await factory.open(source, {
      foreignKeysEnabled: config.foreignKeysEnabled,
      queryTimeoutMs: config.queryTimeoutMs,
      signal: reg.controller.signal,
    });
    const session = new DatabaseSessionImpl(source, driver, deps.ports, config);
    return { ok: true, data: session };
  } catch (err) {
    return { ok: false, error: normalizeDriverError(err, 'IO_ERROR') };
  } finally {
    reg.cleanup();
  }
}
