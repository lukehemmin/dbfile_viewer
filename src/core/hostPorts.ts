/**
 * Host Environment Ports Seam (SDK-style interfaces injected at the composition root).
 * Zero VS Code imports inside src/core/.
 */

import type { Evt, RequestId, SessionError } from '../shared/protocol';
import type { RelationRef, SnapshotBackupInfo } from '../shared/sqlTypes';
import type { DatabaseSource, DriverFactory, FileDatabaseSource } from './driverPort';

export interface Disposable {
  dispose(): void;
}

/**
 * Dedicated per-operation confirmation methods (SDK-style per tdd/mocking.md)
 * implemented via VS Code native modals in production.
 */
export interface ConfirmationPort {
  confirmUnlockEditing(info: {
    readonly displayName: string;
    readonly backupLocationLabel: string;
    readonly supportsBackup: boolean;
  }): Promise<boolean>;

  confirmLargeBackup(info: {
    readonly displayName: string;
    readonly sizeBytes: number;
  }): Promise<'backup' | 'skip' | 'cancel'>;

  confirmDangerousSql(info: {
    readonly sql: string;
    readonly reason: string;
    readonly estimatedRows?: number;
    readonly requireTypedName?: string;
  }): Promise<boolean>;

  confirmUndo(info: {
    readonly table: RelationRef;
    readonly operation: 'update' | 'insert' | 'delete';
    readonly summary: string;
  }): Promise<boolean>;
}

export interface AuditEntry {
  readonly timestamp: number;
  readonly sourceLabel: string;
  readonly operation: 'row.update' | 'row.insert' | 'row.delete' | 'sql.run' | 'edit.undo' | 'backup.create';
  readonly sql: string;
  readonly paramsPreview: readonly string[];
  readonly changes: number;
  readonly durationMs: number;
  readonly outcome: 'ok' | 'conflict' | 'error' | 'cancelled';
}

export interface AuditSink {
  record(entry: AuditEntry): void;
}

export interface BackupTarget {
  readonly backupUri: string;
  readonly fsPath?: string;
}

export type BackupLocation = 'globalStorage' | 'sibling';

export interface BackupStoragePort {
  readonly locationLabel: string;
  allocateTarget(source: FileDatabaseSource): Promise<BackupTarget>;
  writeBytes(backupUri: string, bytes: Uint8Array): Promise<SnapshotBackupInfo>;
  copyFile(sourceUri: string, backupUri: string): Promise<SnapshotBackupInfo>;
  stat(uri: string): Promise<{ readonly byteLength: number }>;
  pruneOldBackups(source: FileDatabaseSource, maxRetained: number, autoPrune: boolean): Promise<void>;
  notifyBackupCreated?(info: SnapshotBackupInfo): void;
  openBackupFolder?(source: FileDatabaseSource): Promise<void>;
}

export interface ExternalChangeEvent {
  readonly mtime: number;
  readonly size: number;
}

export interface ExternalChangeSubscription extends Disposable {
  suppressDuring<T>(fn: () => Promise<T>): Promise<T>;
}

export interface ExternalChangeSource {
  watch(
    source: DatabaseSource,
    onChange: (ev: ExternalChangeEvent) => void,
  ): ExternalChangeSubscription;
}

export interface SessionHostPorts {
  readonly confirmation: ConfirmationPort;
  readonly audit: AuditSink;
  readonly backupStorage?: BackupStoragePort;
  readonly externalChanges?: ExternalChangeSource;
}

export interface SessionConfig {
  readonly defaultWorkingMode: 'read-only' | 'editing';
  readonly foreignKeysEnabled: boolean;
  readonly pageSize: number;
  readonly maxRowsPerMessage: number;
  readonly queryTimeoutMs: number;
  readonly countMode: 'cached' | 'always' | 'never';
  readonly largeBackupConfirmBytes: number;
  readonly maxUndoEntries: number;
  readonly maxInsertBatchRows: number;
  readonly backupMaxRetained: number;
  readonly backupAutoPrune: boolean;
  readonly auditEnabled: boolean;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  defaultWorkingMode: 'read-only',
  foreignKeysEnabled: true,
  pageSize: 200,
  maxRowsPerMessage: 500,
  queryTimeoutMs: 30_000,
  countMode: 'cached',
  largeBackupConfirmBytes: 100 * 1024 * 1024,
  maxUndoEntries: 50,
  maxInsertBatchRows: 1_000,
  backupMaxRetained: 5,
  backupAutoPrune: false,
  auditEnabled: true,
};

export interface SessionDependencies {
  readonly driverFactories: readonly DriverFactory[];
  readonly ports: SessionHostPorts;
  readonly config?: Partial<SessionConfig>;
}

export type SessionResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: SessionError };

export interface RequestOptions {
  readonly requestId?: RequestId;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type SessionEvent = Evt;
