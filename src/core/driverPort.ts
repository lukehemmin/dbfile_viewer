/**
 * Internal Engine Seam: DatabaseDriver, composable DriverFacets, and declarative executeBatch.
 * Zero Node.js or VS Code dependencies so Desktop, Remote, and vscode.dev adapters share this seam.
 */

import type {
  Capabilities,
  CatalogNode,
  DriverId,
  RelationRef,
  SessionNotice,
  SnapshotBackupInfo,
  TableDetail,
} from '../shared/sqlTypes';
import type { BackupStoragePort } from './hostPorts';

export type FileDatabaseSource = {
  readonly kind: 'sqlite-file';
  readonly uri: string;
  readonly label: string;
  readonly fsPath?: string;
  readonly sizeBytes?: number;
  readonly isWritableFs: boolean;
};

export type MemoryDatabaseSource = {
  readonly kind: 'sqlite-memory';
  readonly label: string;
};

export type ServerDatabaseSource = {
  readonly kind: 'server';
  readonly dialect: 'postgres' | 'mysql';
  readonly connectionId: string;
  readonly label: string;
  readonly database: string;
  readonly readOnlyProfile?: boolean;
};

export type DatabaseSource = FileDatabaseSource | MemoryDatabaseSource | ServerDatabaseSource;

export type DriverParam = null | number | bigint | string | Uint8Array;

export interface InlineLimits {
  readonly maxTextBytes: number;
  readonly blobPreviewBytes: number;
}

/** Driver-level shaped cell (clips huge TEXT/BLOB inside worker before IPC). */
export type DriverCell =
  | null
  | number
  | bigint
  | string
  | { readonly $k: 'nan' }
  | { readonly $k: 'infinity'; readonly sign: 1 | -1 }
  | {
      readonly $k: 'text-truncated';
      readonly preview: string;
      readonly totalBytes: number;
      readonly contentHash: string | null;
      readonly tailBase64?: string;
      readonly spilledBody?: string;
    }
  | {
      readonly $k: 'blob';
      readonly bytes: number;
      readonly previewHex: string;
      readonly contentHash: string | null;
      readonly tailBase64?: string;
      readonly spilledBody?: Uint8Array;
    };

export interface DriverQueryOptions {
  readonly requestId: number;
  readonly signal: AbortSignal;
  readonly maxRows: number;
  readonly inlineLimits: InlineLimits | 'unbounded';
  readonly retainSpilloverBytes?: number;
  /** Optional column-name allowlist restricting `retainSpilloverBytes` (empty array retains 0 columns). */
  readonly retainSpilloverColumns?: readonly string[];
  /** Maximum cell byte length to compute full SHA-256 hash on initial scan (`undefined` defaults to 4 MiB). */
  readonly maxHashBytes?: number;
  /** Hint for read-only re-materialization queries. */
  readonly readOnly?: boolean;
  readonly timeoutMs?: number;
}

export interface DriverQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly DriverCell[])[];
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export interface DriverStatementSpec {
  readonly sql: string;
  readonly params: readonly DriverParam[];
  readonly expectChanges?: number;
  readonly returningSql?: {
    readonly sql: string;
    readonly params: readonly DriverParam[];
  };
}

export interface DriverBatchOp {
  readonly readOnly: boolean;
  readonly preImageSelect?: {
    readonly sql: string;
    readonly params: readonly DriverParam[];
  };
  readonly statements: readonly DriverStatementSpec[];
}

export interface DriverBatchResult {
  readonly preImageRows: {
    readonly columns: readonly string[];
    readonly rows: readonly (readonly DriverCell[])[];
  } | null;
  readonly outcomes: readonly {
    readonly statementIndex: number;
    readonly changes: number;
    readonly lastInsertRowId: string | null;
    readonly returningRows?: {
      readonly columns: readonly string[];
      readonly rows: readonly (readonly DriverCell[])[];
    };
    readonly elapsedMs: number;
  }[];
  readonly conflictIndex: number | null;
  readonly conflictCurrentRow?: {
    readonly columns: readonly string[];
    readonly rows: readonly (readonly DriverCell[])[];
  };
}

export interface SnapshotBackupFacet {
  createSnapshot(
    storage: BackupStoragePort,
    source: FileDatabaseSource,
    signal: AbortSignal,
  ): Promise<SnapshotBackupInfo>;
}

export interface CancellationFacet {
  cancel(requestId: number): Promise<{ readonly cancelled: boolean; readonly restarted: boolean }>;
}

export interface ReloadFacet {
  reload(): Promise<{
    readonly capabilities: Capabilities;
    readonly notices: readonly SessionNotice[];
  }>;
}

export interface RowCountEstimatorFacet {
  estimateRowCount(table: RelationRef, signal: AbortSignal): Promise<number | null>;
}

export interface DriverFacets {
  readonly snapshotBackup?: SnapshotBackupFacet;
  readonly cancellation?: CancellationFacet;
  readonly reload?: ReloadFacet;
  readonly rowCountEstimator?: RowCountEstimatorFacet;
}

export interface DatabaseDriver {
  readonly id: DriverId;
  readonly capabilities: Capabilities;
  readonly notices: readonly SessionNotice[];
  readonly foreignKeysEnabled: boolean;
  readonly facets: DriverFacets;

  query(sql: string, params: readonly DriverParam[], opts: DriverQueryOptions): Promise<DriverQueryResult>;
  executeBatch(
    batch: DriverBatchOp,
    opts: { readonly requestId: number; readonly signal: AbortSignal; readonly timeoutMs?: number },
  ): Promise<DriverBatchResult>;
  inspectCatalog(signal: AbortSignal): Promise<readonly CatalogNode[]>;
  inspectTable(table: RelationRef, signal: AbortSignal): Promise<TableDetail>;
  close(): Promise<void>;
}

export interface DriverOpenOptions {
  readonly foreignKeysEnabled: boolean;
  readonly queryTimeoutMs: number;
  readonly signal: AbortSignal;
}

export interface DriverFactory {
  readonly id: DriverId;
  /** Positive priority if compatible with current runtime & source; null otherwise. */
  supports(source: DatabaseSource): number | null;
  open(source: DatabaseSource, opts: DriverOpenOptions): Promise<DatabaseDriver>;
}

/** Private port injected into WebWasmSqliteDriver (vscode.workspace.fs in prod). */
export interface VirtualFilePort {
  readFile(uri: string): Promise<Uint8Array>;
  writeFile(uri: string, bytes: Uint8Array): Promise<void>;
  stat(uri: string): Promise<{ readonly size: number; readonly mtime: number }>;
  isWritableFileSystem(uri: string): boolean;
}
