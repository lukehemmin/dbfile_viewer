/**
 * Internal coordination helpers hidden behind DatabaseSession:
 * - Serial FIFO write queue + self-write external-change suppression
 * - First-write Snapshot Backup gate (<=100MB auto, >100MB 3-way modal)
 * - Bounded 50-entry Undo stack (excluding triggers, ON DELETE CASCADE, raw SQL, DDL)
 * - AuditSink formatter (200-char param truncation)
 * - Schema, row-count, and 2s first-page TTL CacheCoordinator
 * - InFlightRegistry for request cancellation and timeout enforcement
 */

import type { RequestId, SessionError } from '../../shared/protocol';
import type {
  CatalogNode,
  CellInput,
  RelationRef,
  RowCount,
  SnapshotBackupInfo,
  SnapshotBackupState,
  TableDetail,
  TablePage,
  UndoSummary,
} from '../../shared/sqlTypes';
import type {
  DatabaseDriver,
  DriverBatchOp,
  DriverParam,
  FileDatabaseSource,
} from '../driverPort';
import type {
  AuditEntry,
  ExternalChangeSubscription,
  SessionConfig,
  SessionHostPorts,
} from '../hostPorts';
import { sanitizeParamForAudit } from './resultSerializer';
import { relationKey } from './rowIdentity';

export interface UndoEntry {
  readonly id: string;
  readonly table: RelationRef;
  readonly operation: 'update' | 'insert' | 'delete';
  readonly label: string;
  readonly batch: DriverBatchOp;
  readonly auditSql: string;
  readonly auditParams: readonly DriverParam[];
}

export class UndoStack {
  private readonly items: UndoEntry[] = [];
  private seq = 0;

  constructor(private readonly maxEntries: number) {}

  nextId(): string {
    return `undo-${++this.seq}`;
  }

  push(entry: UndoEntry): void {
    this.items.push(entry);
    while (this.items.length > this.maxEntries) {
      this.items.shift();
    }
  }

  peek(): UndoEntry | undefined {
    return this.items[this.items.length - 1];
  }

  pop(): UndoEntry | undefined {
    return this.items.pop();
  }

  clear(): boolean {
    const hadItems = this.items.length > 0;
    this.items.length = 0;
    return hadItems;
  }

  summary(): UndoSummary {
    const top = this.peek();
    return {
      depth: this.items.length,
      maxDepth: this.maxEntries,
      topLabel: top?.label,
    };
  }
}

export class CacheCoordinator {
  private catalog: readonly CatalogNode[] | null = null;
  private readonly tableDetails = new Map<string, TableDetail>();
  private readonly counts = new Map<string, RowCount>();
  private readonly firstPages = new Map<string, { readonly expiresAt: number; readonly page: TablePage }>();

  getCatalog(): readonly CatalogNode[] | null {
    return this.catalog;
  }

  setCatalog(nodes: readonly CatalogNode[]): void {
    this.catalog = nodes;
  }

  getTableDetail(ref: RelationRef): TableDetail | undefined {
    return this.tableDetails.get(relationKey(ref));
  }

  setTableDetail(detail: TableDetail): void {
    this.tableDetails.set(relationKey(detail.ref), detail);
  }

  getCount(key: string): RowCount | undefined {
    return this.counts.get(key);
  }

  setCount(key: string, count: RowCount): void {
    this.counts.set(key, count);
  }

  getFirstPage(cacheKey: string): TablePage | undefined {
    const hit = this.firstPages.get(cacheKey);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
      this.firstPages.delete(cacheKey);
      return undefined;
    }
    return hit.page;
  }

  setFirstPage(cacheKey: string, page: TablePage, ttlMs = 2_000): void {
    this.firstPages.set(cacheKey, { expiresAt: Date.now() + ttlMs, page });
  }

  invalidateTableMutations(ref?: RelationRef): void {
    this.firstPages.clear();
    if (!ref) {
      this.counts.clear();
      return;
    }
    const prefix = `${relationKey(ref)}|`;
    for (const key of this.counts.keys()) {
      if (key.startsWith(prefix)) this.counts.delete(key);
    }
  }

  invalidateAll(): void {
    this.catalog = null;
    this.tableDetails.clear();
    this.counts.clear();
    this.firstPages.clear();
  }
}

export class InFlightRegistry {
  private readonly controllers = new Map<RequestId, AbortController>();
  private nextInternalId = -1;

  register(requestId: RequestId | undefined, externalSignal?: AbortSignal): {
    readonly id: RequestId;
    readonly controller: AbortController;
    cleanup(): void;
  } {
    const id = requestId ?? this.nextInternalId--;
    const controller = new AbortController();
    this.controllers.set(id, controller);

    const onExternalAbort = () => controller.abort('external-signal');
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort('external-signal');
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    return {
      id,
      controller,
      cleanup: () => {
        this.controllers.delete(id);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      },
    };
  }

  abort(targetId: RequestId, reason = 'user-cancelled'): boolean {
    const ctrl = this.controllers.get(targetId);
    if (!ctrl) return false;
    ctrl.abort(reason);
    return true;
  }

  abortAll(): void {
    for (const ctrl of this.controllers.values()) {
      ctrl.abort('session-closed');
    }
    this.controllers.clear();
  }
}

export class WriteQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export class BackupCoordinator {
  private state: SnapshotBackupState;

  constructor(
    private readonly driver: DatabaseDriver,
    private readonly fileSource: FileDatabaseSource | null,
    private readonly ports: SessionHostPorts,
    private readonly config: SessionConfig,
  ) {
    const supported = Boolean(
      fileSource && driver.facets.snapshotBackup && ports.backupStorage && driver.capabilities.supportsBackup,
    );
    this.state = supported ? { status: 'pending' } : { status: 'unsupported' };
  }

  getState(): SnapshotBackupState {
    return this.state;
  }

  /**
   * Ensures a Snapshot Backup exists before the first write in a session.
   * Returns null if satisfied/unsupported/skipped, or a SessionError if aborted/failed.
   */
  async ensureBeforeFirstWrite(
    signal: AbortSignal,
    onBackupCreated: (info: SnapshotBackupInfo) => void,
  ): Promise<{ readonly error?: SessionError; readonly created?: SnapshotBackupInfo }> {
    if (this.state.status !== 'pending') {
      return {};
    }

    const facet = this.driver.facets.snapshotBackup;
    const storage = this.ports.backupStorage;
    if (!facet || !storage || !this.fileSource) {
      this.state = { status: 'unsupported' };
      return {};
    }

    const sizeBytes = this.fileSource.sizeBytes ?? 0;
    if (sizeBytes > this.config.largeBackupConfirmBytes) {
      const choice = await this.ports.confirmation.confirmLargeBackup({
        displayName: this.fileSource.label,
        sizeBytes,
      });
      if (choice === 'cancel') {
        return {
          error: {
            code: 'CANCELLED',
            message: 'Snapshot Backup confirmation was cancelled; write aborted.',
          },
        };
      }
      if (choice === 'skip') {
        this.state = { status: 'skipped' };
        return {};
      }
    }

    try {
      const created = await facet.createSnapshot(storage, this.fileSource, signal);
      await storage.pruneOldBackups(
        this.fileSource,
        this.config.backupMaxRetained,
        this.config.backupAutoPrune,
      );
      this.state = { status: 'created', ...created };
      storage.notifyBackupCreated?.(created);
      onBackupCreated(created);
      return { created };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        error: {
          code: 'BACKUP_FAILED',
          message: `Snapshot Backup failed before write: ${msg}`,
          detail: { cause: msg },
        },
      };
    }
  }
}

export async function runWithWatchSuppression<T>(
  watchSub: ExternalChangeSubscription | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!watchSub) return fn();
  return watchSub.suppressDuring(fn);
}

export function emitAudit(
  ports: SessionHostPorts,
  config: SessionConfig,
  sourceLabel: string,
  operation: AuditEntry['operation'],
  sql: string,
  params: readonly DriverParam[],
  changes: number,
  startedAtMs: number,
  outcome: AuditEntry['outcome'],
): void {
  if (!config.auditEnabled) return;
  ports.audit.record({
    timestamp: Date.now(),
    sourceLabel,
    operation,
    sql,
    paramsPreview: params.map(sanitizeParamForAudit),
    changes,
    durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
    outcome,
  });
}

export function formatInverseRowValues(
  columns: readonly string[],
  cells: readonly unknown[],
): Record<string, CellInput> {
  const record: Record<string, CellInput> = {};
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (!col || col === '__dbv_rowid') continue;
    record[col] = cells[i] as CellInput;
  }
  return record;
}
