/**
 * Shared Node worker_threads supervisor for NodeSqliteDriver and NodeWasmSqliteDriver.
 * Handles FIFO worker RPC, cancellation via worker.terminate() + clean respawn
 * (re-applying PRAGMA foreign_keys = ON), SnapshotBackupFacet, and ReloadFacet.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  Capabilities,
  CatalogNode,
  DriverId,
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
  DriverFacets,
  DriverOpenOptions,
  DriverParam,
  DriverQueryOptions,
  DriverQueryResult,
  FileDatabaseSource,
} from '../../core/driverPort';
import type { BackupStoragePort } from '../../core/hostPorts';
import type {
  WorkerEngineKind,
  WorkerOpenResponse,
  WorkerRequestPayload,
  WorkerResponseMessage,
  WorkerResultMap,
} from './sqliteWorkerProtocol';

interface PendingCall {
  readonly reqId: number;
  readonly clientRequestId?: number;
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly abortCleanup?: () => void;
}

export function resolveSqliteFilePath(source: DatabaseSource): string {
  if (source.kind === 'sqlite-memory') return ':memory:';
  if (source.kind !== 'sqlite-file') {
    throw new Error(`Unsupported source kind for SQLite worker: ${source.kind}`);
  }
  if (source.fsPath) return source.fsPath;
  if (source.uri.startsWith('file://')) {
    return fileURLToPath(source.uri);
  }
  throw new Error('Local filesystem path is unavailable for this URI.');
}

export class NodeWorkerSqliteDriver implements DatabaseDriver {
  readonly id: DriverId;
  capabilities: Capabilities;
  notices: readonly SessionNotice[];
  readonly foreignKeysEnabled: boolean;
  readonly facets: DriverFacets;

  private worker: Worker | null = null;
  private nextReqId = 1;
  private pending: PendingCall | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly terminatingWorkers = new Set<Promise<number>>();

  private constructor(
    private readonly engine: WorkerEngineKind,
    private readonly filePath: string,
    private readonly workerScriptPath: string,
    private readonly openOpts: { readonly foreignKeysEnabled: boolean; readonly queryTimeoutMs: number },
    initial: WorkerOpenResponse,
    worker: Worker,
  ) {
    this.id = engine;
    this.capabilities = initial.capabilities;
    this.notices = initial.notices;
    this.foreignKeysEnabled = initial.foreignKeysEnabled;
    this.worker = worker;
    this.attachWorkerHandlers(worker);

    this.facets = {
      cancellation: {
        cancel: (requestId) => this.cancelByRequestId(requestId),
      },
      reload: {
        reload: () => this.reloadWorker(),
      },
      rowCountEstimator: {
        estimateRowCount: (table, signal) => this.call('estimateRowCount', { kind: 'estimateRowCount', table }, signal),
      },
      ...(filePath !== ':memory:'
        ? {
            snapshotBackup: {
              createSnapshot: (storage, source, signal) =>
                this.createSnapshotBackup(storage, source, signal),
            },
          }
        : {}),
    };
  }

  static async open(
    engine: WorkerEngineKind,
    source: DatabaseSource,
    opts: DriverOpenOptions,
    workerScriptPath?: string,
  ): Promise<NodeWorkerSqliteDriver> {
    const scriptPath = workerScriptPath ?? path.join(__dirname, 'sqliteWorker.js');
    const filePath = resolveSqliteFilePath(source);
    const worker = new Worker(scriptPath);
    try {
      const initial = await sendOneOffOpen(worker, {
        kind: 'open',
        engine,
        filePath,
        foreignKeysEnabled: opts.foreignKeysEnabled,
        queryTimeoutMs: opts.queryTimeoutMs,
      }, opts.signal);

      return new NodeWorkerSqliteDriver(
        engine,
        filePath,
        scriptPath,
        { foreignKeysEnabled: opts.foreignKeysEnabled, queryTimeoutMs: opts.queryTimeoutMs },
        initial,
        worker,
      );
    } catch (err) {
      await worker.terminate().catch(() => 0);
      throw err;
    }
  }

  private attachWorkerHandlers(worker: Worker): void {
    worker.on('message', (msg: WorkerResponseMessage) => {
      const current = this.pending;
      if (!current || current.reqId !== msg.reqId) return;
      this.pending = null;
      current.abortCleanup?.();
      if (msg.ok) {
        current.resolve(msg.data);
      } else {
        current.reject(new Error(msg.error));
      }
    });

    worker.on('error', (err) => {
      const current = this.pending;
      if (current) {
        this.pending = null;
        current.abortCleanup?.();
        current.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      const current = this.pending;
      if (current) {
        this.pending = null;
        current.abortCleanup?.();
        current.reject(new Error(`CANCELLED:SQLite worker exited (code ${code})`));
      }
    });
  }

  private trackTermination(w: Worker): Promise<number> {
    const term = w.terminate().catch(() => 0);
    this.terminatingWorkers.add(term);
    void term.finally(() => {
      this.terminatingWorkers.delete(term);
    });
    return term;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.closed) throw new Error('Driver is closed');
    if (this.worker) return this.worker;

    const fresh = new Worker(this.workerScriptPath);
    try {
      const openRes = await sendOneOffOpen(fresh, {
        kind: 'open',
        engine: this.engine,
        filePath: this.filePath,
        foreignKeysEnabled: this.openOpts.foreignKeysEnabled,
        queryTimeoutMs: this.openOpts.queryTimeoutMs,
      });
      if (this.closed) {
        await this.trackTermination(fresh);
        throw new Error('Driver is closed');
      }
      this.capabilities = openRes.capabilities;
      this.notices = openRes.notices;
      this.worker = fresh;
      this.attachWorkerHandlers(fresh);
      return fresh;
    } catch (err) {
      if (this.worker !== fresh) {
        await this.trackTermination(fresh);
      }
      throw err;
    }
  }

  private call<K extends WorkerRequestPayload['kind']>(
    _kind: K,
    payload: Extract<WorkerRequestPayload, { readonly kind: K }>,
    signal?: AbortSignal,
    clientRequestId?: number,
  ): Promise<WorkerResultMap[K]> {
    const task = this.queue.then(async () => {
      if (this.closed) throw new Error('Driver is closed');
      if (signal?.aborted) throw new Error('CANCELLED');

      const worker = await this.ensureWorker();
      const reqId = this.nextReqId++;

      return new Promise<WorkerResultMap[K]>((resolve, reject) => {
        const onAbort = () => {
          void this.terminateActiveWorker();
        };
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        this.pending = {
          reqId,
          clientRequestId,
          resolve: (val) => resolve(val as WorkerResultMap[K]),
          reject,
          abortCleanup: () => {
            if (signal) signal.removeEventListener('abort', onAbort);
          },
        };
        worker.postMessage({ ...payload, reqId });
      });
    });

    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async terminateActiveWorker(opts?: { readonly awaitExit?: boolean }): Promise<boolean> {
    const w = this.worker;
    if (!w) return false;
    this.worker = null;
    const current = this.pending;
    this.pending = null;
    if (current) {
      current.abortCleanup?.();
      current.reject(new Error('CANCELLED:Query interrupted via worker termination'));
    }
    const term = this.trackTermination(w);
    if (opts?.awaitExit) {
      await term;
    }
    return true;
  }

  private async cancelByRequestId(requestId: number): Promise<{ readonly cancelled: boolean; readonly restarted: boolean }> {
    if (this.closed) return { cancelled: false, restarted: false };
    if (this.pending && this.pending.clientRequestId === requestId) {
      const terminated = await this.terminateActiveWorker();
      if (terminated && !this.closed) {
        await this.ensureWorker();
        return { cancelled: true, restarted: true };
      }
      return { cancelled: terminated, restarted: false };
    }
    return { cancelled: false, restarted: false };
  }

  private async reloadWorker(): Promise<{ readonly capabilities: Capabilities; readonly notices: readonly SessionNotice[] }> {
    await this.terminateActiveWorker({ awaitExit: true });
    await this.ensureWorker();
    return { capabilities: this.capabilities, notices: this.notices };
  }

  private async createSnapshotBackup(
    storage: BackupStoragePort,
    source: FileDatabaseSource,
    signal: AbortSignal,
  ): Promise<SnapshotBackupInfo> {
    const target = await storage.allocateTarget(source);
    if (target.fsPath) {
      const res = await this.call('backup', { kind: 'backup', targetPath: target.fsPath }, signal);
      return {
        uri: target.backupUri,
        createdAt: Date.now(),
        byteLength: res.bytes,
      };
    }
    return storage.copyFile(source.uri, target.backupUri);
  }

  query(sql: string, params: readonly DriverParam[], opts: DriverQueryOptions): Promise<DriverQueryResult> {
    return this.call(
      'query',
      {
        kind: 'query',
        sql,
        params,
        maxRows: opts.maxRows,
        inlineLimits: opts.inlineLimits,
        retainSpilloverBytes: opts.retainSpilloverBytes,
        retainSpilloverColumns: opts.retainSpilloverColumns,
        maxHashBytes: opts.maxHashBytes,
      },
      opts.signal,
      opts.requestId,
    );
  }

  executeBatch(
    batch: DriverBatchOp,
    opts: { readonly requestId: number; readonly signal: AbortSignal },
  ): Promise<DriverBatchResult> {
    return this.call('executeBatch', { kind: 'executeBatch', batch }, opts.signal, opts.requestId);
  }

  inspectCatalog(signal: AbortSignal): Promise<readonly CatalogNode[]> {
    return this.call('inspectCatalog', { kind: 'inspectCatalog' }, signal);
  }

  inspectTable(table: RelationRef, signal: AbortSignal): Promise<TableDetail> {
    return this.call('inspectTable', { kind: 'inspectTable', table }, signal);
  }

  async close(): Promise<void> {
    if (this.closed) {
      await Promise.allSettled([...this.terminatingWorkers]);
      return;
    }
    this.closed = true;
    if (this.pending !== null) {
      void this.terminateActiveWorker();
    } else {
      const w = this.worker;
      if (w) {
        try {
          await Promise.race([
            new Promise<void>((resolve) => {
              const reqId = this.nextReqId++;
              const onMsg = (msg: WorkerResponseMessage) => {
                if (msg.reqId === reqId) {
                  w.off('message', onMsg);
                  resolve();
                }
              };
              w.on('message', onMsg);
              w.postMessage({ kind: 'close', reqId });
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 2000)),
          ]);
        } finally {
          this.worker = null;
          await this.trackTermination(w);
        }
      }
    }
    await Promise.allSettled([...this.terminatingWorkers]);
  }
}

function sendOneOffOpen(
  worker: Worker,
  payload: Extract<WorkerRequestPayload, { readonly kind: 'open' }>,
  signal?: AbortSignal,
): Promise<WorkerOpenResponse> {
  return new Promise<WorkerOpenResponse>((resolve, reject) => {
    const reqId = 0;
    const cleanup = () => {
      worker.off('message', onMsg);
      worker.off('error', onErr);
      worker.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
    };
    const onMsg = (msg: WorkerResponseMessage) => {
      if (msg.reqId !== reqId) return;
      cleanup();
      if (msg.ok) resolve(msg.data as WorkerOpenResponse);
      else reject(new Error(msg.error));
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number) => {
      cleanup();
      reject(new Error(`SQLite worker exited during open (code ${code})`));
    };
    const onAbort = () => {
      cleanup();
      void worker.terminate();
      reject(new Error('CANCELLED'));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', onMsg);
    worker.on('error', onErr);
    worker.on('exit', onExit);
    worker.postMessage({ ...payload, reqId });
  });
}
