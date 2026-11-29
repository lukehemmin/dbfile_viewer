/**
 * Typed Worker RPC protocol between nodeWorkerDriverBase and sqliteWorker.
 */

import type {
  Capabilities,
  CatalogNode,
  RelationRef,
  SessionNotice,
  TableDetail,
} from '../../shared/sqlTypes';
import type {
  DriverBatchOp,
  DriverBatchResult,
  DriverParam,
  DriverQueryOptions,
  DriverQueryResult,
} from '../../core/driverPort';

export type WorkerEngineKind = 'node-sqlite' | 'node-wasm-sqlite';

export type WorkerRequestPayload =
  | {
      readonly kind: 'open';
      readonly engine: WorkerEngineKind;
      readonly filePath: string; // ':memory:' or filesystem path
      readonly foreignKeysEnabled: boolean;
      readonly queryTimeoutMs: number;
    }
  | {
      readonly kind: 'query';
      readonly sql: string;
      readonly params: readonly DriverParam[];
      readonly maxRows: number;
      readonly inlineLimits: DriverQueryOptions['inlineLimits'];
      readonly retainSpilloverBytes?: number;
      readonly retainSpilloverColumns?: readonly string[];
      readonly maxHashBytes?: number;
    }
  | {
      readonly kind: 'executeBatch';
      readonly batch: DriverBatchOp;
    }
  | { readonly kind: 'inspectCatalog' }
  | { readonly kind: 'inspectTable'; readonly table: RelationRef }
  | { readonly kind: 'estimateRowCount'; readonly table: RelationRef }
  | { readonly kind: 'backup'; readonly targetPath: string }
  | { readonly kind: 'close' };

export type WorkerRequestMessage = WorkerRequestPayload & {
  readonly reqId: number;
};

export interface WorkerOpenResponse {
  readonly capabilities: Capabilities;
  readonly notices: readonly SessionNotice[];
  readonly foreignKeysEnabled: boolean;
}

export type WorkerResponseMessage =
  | { readonly reqId: number; readonly ok: true; readonly data: unknown }
  | { readonly reqId: number; readonly ok: false; readonly error: string; readonly code?: string };

export type WorkerResultMap = {
  open: WorkerOpenResponse;
  query: DriverQueryResult;
  executeBatch: DriverBatchResult;
  inspectCatalog: readonly CatalogNode[];
  inspectTable: TableDetail;
  estimateRowCount: number | null;
  backup: { readonly bytes: number };
  close: void;
};
