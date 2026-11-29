/**
 * Transport protocol between VS Code Extension Host and Webview.
 * Both sides import only from src/shared/* to keep the Host <-> Webview seam explicit.
 */

import type {
  CellInput,
  CellPatch,
  CellValue,
  ExpectedCell,
  FilterSpec,
  PageCursor,
  RelationRef,
  SessionSnapshot,
  SnapshotBackupInfo,
  SortSpec,
  WorkingMode,
} from './sqlTypes';

export type RequestId = number;

export type Req =
  | { readonly id: RequestId; readonly type: 'schema.list'; readonly forceRefresh?: boolean }
  | { readonly id: RequestId; readonly type: 'schema.detail'; readonly table: RelationRef }
  | {
      readonly id: RequestId;
      readonly type: 'table.page';
      readonly table: RelationRef;
      readonly limit: number;
      readonly offset?: number;
      readonly cursor?: PageCursor;
      readonly orderBy?: readonly SortSpec[];
      readonly filters?: readonly FilterSpec[];
    }
  | {
      readonly id: RequestId;
      readonly type: 'table.count';
      readonly table: RelationRef;
      readonly filters?: readonly FilterSpec[];
      readonly forceExact?: boolean;
    }
  | { readonly id: RequestId; readonly type: 'cell.get'; readonly handle: string }
  | {
      readonly id: RequestId;
      readonly type: 'blob.get';
      readonly ref: string;
      readonly offset?: number;
      readonly length?: number;
    }
  | {
      readonly id: RequestId;
      readonly type: 'row.update';
      readonly table: RelationRef;
      readonly key: string;
      readonly patches: readonly [CellPatch, ...CellPatch[]];
    }
  | {
      readonly id: RequestId;
      readonly type: 'row.insert';
      readonly table: RelationRef;
      readonly rows: readonly Readonly<Record<string, CellInput>>[];
    }
  | {
      readonly id: RequestId;
      readonly type: 'row.delete';
      readonly table: RelationRef;
      readonly keys: readonly {
        readonly key: string;
        readonly expected?: Readonly<Record<string, ExpectedCell>>;
      }[];
    }
  | {
      readonly id: RequestId;
      readonly type: 'sql.run';
      readonly sql: string;
      readonly maxRows?: number;
    }
  | { readonly id: RequestId; readonly type: 'request.cancel'; readonly targetId: RequestId }
  | { readonly id: RequestId; readonly type: 'mode.set'; readonly mode: WorkingMode }
  | { readonly id: RequestId; readonly type: 'edit.undo' }
  | {
      readonly id: RequestId;
      readonly type: 'export.data';
      readonly format: 'csv' | 'json';
      readonly table?: RelationRef;
      readonly sql?: string;
      readonly filters?: readonly FilterSpec[];
      readonly orderBy?: readonly SortSpec[];
    }
  | { readonly id: RequestId; readonly type: 'backup.openFolder' };

export type Evt =
  | { readonly type: 'session.state'; readonly state: SessionSnapshot }
  | {
      readonly type: 'table.countReady';
      readonly table: RelationRef;
      readonly filterHash: string;
      readonly count: number;
      readonly exact: boolean;
    }
  | { readonly type: 'file.changedExternally'; readonly mtime: number; readonly size: number }
  | { readonly type: 'sql.progress'; readonly targetId: RequestId; readonly rowsSoFar: number }
  | { readonly type: 'backup.created'; readonly backup: SnapshotBackupInfo }
  | { readonly type: 'log'; readonly level: 'info' | 'warn' | 'error'; readonly message: string };

export type ErrCode =
  | 'READ_ONLY'
  | 'NOT_EDITABLE'
  | 'CONFLICT'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'BACKUP_FAILED'
  | 'SQL_ERROR'
  | 'TABLE_NOT_FOUND'
  | 'HANDLE_EXPIRED'
  | 'INVALID_REQUEST'
  | 'IO_ERROR'
  | 'UNDO_UNAVAILABLE'
  | 'SESSION_CLOSED'
  | 'UNSUPPORTED';

export interface SessionError {
  readonly code: ErrCode;
  readonly message: string;
  readonly detail?: {
    readonly currentRow?: {
      readonly key: string;
      readonly cells: Readonly<Record<string, CellValue>>;
    } | null;
    readonly rule?: string;
    readonly statementIndex?: number;
    readonly busy?: boolean;
    readonly cause?: string;
  };
}

export type Res<T = unknown> =
  | { readonly id: RequestId; readonly ok: true; readonly data: T }
  | { readonly id: RequestId; readonly ok: false; readonly error: SessionError };

export type HostToWebviewMessage =
  | { readonly kind: 'init'; readonly snapshot: SessionSnapshot }
  | { readonly kind: 'init-error'; readonly sourceLabel: string; readonly error: SessionError }
  | { readonly kind: 'event'; readonly event: Evt }
  | ({ readonly kind: 'res' } & Res);
