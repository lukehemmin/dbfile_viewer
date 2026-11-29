/**
 * Shared domain and transport-safe value types across Host, Core, Drivers, and Webview.
 * Contains zero Node.js or VS Code dependencies.
 */

declare const RowKeyBrand: unique symbol;
declare const CellHandleBrand: unique symbol;
declare const BlobRefBrand: unique symbol;
declare const PageCursorBrand: unique symbol;

export type RowKey = string & { readonly [RowKeyBrand]: true };
export type CellHandle = string & { readonly [CellHandleBrand]: true };
export type BlobRef = string & { readonly [BlobRefBrand]: true };
export type PageCursor = string & { readonly [PageCursorBrand]: true };

export type DialectId = 'sqlite' | 'postgres' | 'mysql';
export type DriverId = 'node-sqlite' | 'node-wasm-sqlite' | 'web-wasm-sqlite' | 'postgres' | 'mysql';
export type WorkingMode = 'read-only' | 'editing';
export type RiskClass = 'safe' | 'write' | 'dangerous' | 'blocked';
export type FilterOp =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'startsWith'
  | 'isNull'
  | 'isNotNull';

export type RowIdentityKind = 'rowid' | 'pk' | 'composite-pk' | 'unique-not-null';
export type NonEditableReason =
  | 'view'
  | 'virtual-table'
  | 'no-unique-key'
  | 'capability-unsupported';

export type ReadOnlyReason =
  | 'locked-mode'
  | 'wal-fallback'
  | 'file-too-large'
  | 'readonly-filesystem'
  | 'backup-unavailable'
  | 'capability-unsupported';

export type UndoExcludedReason =
  | 'table-has-triggers'
  | 'table-has-cascade-fk'
  | 'raw-sql'
  | 'ddl';

export type NoticeCode =
  | 'WAL_READ_ONLY'
  | 'WEB_SIZE_CEILING'
  | 'READONLY_FILESYSTEM'
  | 'BACKUP_PORT_MISSING'
  | 'WORKER_RECYCLED'
  | 'FOREIGN_KEYS_DISABLED';

export interface SessionNotice {
  readonly code: NoticeCode;
  readonly severity: 'info' | 'warning';
  readonly message: string;
}

export interface Capabilities {
  readonly writable: boolean;
  readonly walSupported: boolean;
  readonly supportsBackup: boolean;
  readonly supportsFileWatch: boolean;
  readonly supportsCancel: boolean;
  readonly maxRecommendedBytes: number | null;
  readonly dialect: DialectId;
  readonly driverId: DriverId;
}

export interface RelationRef {
  readonly catalog?: string;
  readonly schema?: string;
  readonly name: string;
}

export type CatalogGroupNode = {
  readonly kind: 'catalog' | 'schema';
  readonly name: string;
  readonly children: readonly CatalogNode[];
};

export type CatalogRelationNode = {
  readonly kind: 'table' | 'view' | 'virtual-table';
  readonly ref: RelationRef;
  readonly editable: boolean;
  readonly withoutRowId?: boolean;
  readonly readOnlyReason?: NonEditableReason;
  readonly estimatedRows: number | null;
};

export type CatalogNode = CatalogGroupNode | CatalogRelationNode;

export function isCatalogGroupNode(node: CatalogNode): node is CatalogGroupNode {
  return node.kind === 'catalog' || node.kind === 'schema';
}

export interface ColumnInfo {
  readonly name: string;
  readonly declaredType: string;
  readonly nullable: boolean;
  readonly primaryKeyOrder: number | null;
  readonly defaultExpr: string | null;
}

export interface ForeignKeyInfo {
  readonly column: string;
  readonly refTable: string;
  readonly refColumn: string;
  readonly onDelete: string;
}

export interface IndexInfo {
  readonly name: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
}

export type TableEditability =
  | {
      readonly editable: true;
      readonly identityKind: RowIdentityKind;
      readonly keyColumns: readonly string[];
      readonly withoutRowId: boolean;
    }
  | {
      readonly editable: false;
      readonly reason: NonEditableReason;
    };

export type UndoEligibility =
  | { readonly undoable: true }
  | { readonly undoable: false; readonly reason: 'table-has-triggers' | 'table-has-cascade-fk' };

export interface TableDetail {
  readonly ref: RelationRef;
  readonly kind: 'table' | 'view' | 'virtual-table';
  readonly columns: readonly ColumnInfo[];
  readonly foreignKeys: readonly ForeignKeyInfo[];
  readonly indexes: readonly IndexInfo[];
  readonly triggers: readonly string[];
  readonly editability: TableEditability;
  readonly undoEligibility: UndoEligibility;
  readonly estimatedRows: number | null;
  /** Read-only hidden row-address alias (`rowid`/`_rowid_`/`oid`/`ctid`) when relation is non-editable; never confers editability. */
  readonly rowAddressColumn?: string;
}

/** JSON-safe input value accepted by SessionEditor writes and filters. */
export type CellInput =
  | null
  | number
  | string
  | { readonly $t: 'bigint'; readonly v: string }
  | { readonly $t: 'nan' }
  | { readonly $t: 'infinity'; readonly sign: 1 | -1 }
  | { readonly $t: 'blob'; readonly base64: string };

/** JSON-safe transported Cell Value sent across Extension Host <-> Webview. */
export type CellValue =
  | null
  | number
  | string
  | { readonly $t: 'bigint'; readonly v: string }
  | { readonly $t: 'nan' }
  | { readonly $t: 'infinity'; readonly sign: 1 | -1 }
  | {
      readonly $t: 'text-truncated';
      readonly preview: string;
      readonly totalBytes: number;
      readonly handle: CellHandle;
    }
  | {
      readonly $t: 'blob';
      readonly bytes: number;
      readonly previewHex: string;
      readonly ref: BlobRef;
    };

export type ExpectedCell = CellInput | CellValue;

export interface CellPatch {
  readonly column: string;
  readonly expected: ExpectedCell;
  readonly next: CellInput;
}

export interface SortSpec {
  readonly column: string;
  readonly dir: 'asc' | 'desc';
}

export interface FilterSpec {
  readonly column: string;
  readonly op: FilterOp;
  readonly value?: CellInput;
}

export interface PageQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: PageCursor;
  readonly orderBy?: readonly SortSpec[];
  readonly filters?: readonly FilterSpec[];
}

export interface PageCursorInfo {
  readonly limit: number;
  readonly offset: number;
  readonly strategy: 'offset' | 'keyset';
  readonly hasMore: boolean;
  readonly nextCursor: PageCursor | null;
  readonly prevCursor: PageCursor | null;
}

export interface EditableRow {
  readonly key: RowKey;
  readonly cells: Readonly<Record<string, CellValue>>;
}

export interface ReadOnlyRow {
  readonly key?: never;
  readonly cells: Readonly<Record<string, CellValue>>;
}

export type TablePage =
  | {
      readonly editable: true;
      readonly table: RelationRef;
      readonly identityKind: RowIdentityKind;
      readonly withoutRowId: boolean;
      readonly columns: readonly ColumnInfo[];
      readonly rows: readonly EditableRow[];
      readonly pagination: PageCursorInfo;
    }
  | {
      readonly editable: false;
      readonly nonEditableReason: NonEditableReason;
      readonly table: RelationRef;
      readonly columns: readonly ColumnInfo[];
      readonly rows: readonly ReadOnlyRow[];
      readonly pagination: PageCursorInfo;
    };

export interface RowCount {
  readonly value: number;
  readonly exact: boolean;
  readonly cached: boolean;
}

export interface SnapshotBackupInfo {
  readonly uri: string;
  readonly createdAt: number;
  readonly byteLength: number;
}

export type SnapshotBackupState =
  | { readonly status: 'unsupported' }
  | { readonly status: 'pending' }
  | { readonly status: 'skipped' }
  | ({ readonly status: 'created' } & SnapshotBackupInfo);

export interface UndoSummary {
  readonly depth: number;
  readonly maxDepth: number;
  readonly topLabel?: string;
}

export interface SessionSnapshot {
  readonly label: string;
  readonly workingMode: WorkingMode;
  readonly readOnlyReason?: ReadOnlyReason;
  readonly capabilities: Capabilities;
  readonly foreignKeysEnabled: boolean;
  readonly backup: SnapshotBackupState;
  readonly undo: UndoSummary;
  readonly warnings: readonly SessionNotice[];
}

export interface QueryRowsResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly CellValue[])[];
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export type StatementOutcome =
  | ({ readonly kind: 'rows'; readonly statementIndex: number } & QueryRowsResult)
  | {
      readonly kind: 'mutation';
      readonly statementIndex: number;
      readonly changes: number;
      readonly elapsedMs: number;
    };

export interface SqlScriptResult {
  readonly statements: readonly StatementOutcome[];
  readonly backupCreated?: SnapshotBackupInfo;
  readonly undoCleared: boolean;
}

export interface RowMutationResult {
  readonly row: EditableRow;
  readonly undoable: boolean;
  readonly undoExcludedReason?: 'table-has-triggers' | 'table-has-cascade-fk';
  readonly undo: UndoSummary;
  readonly backupCreated?: SnapshotBackupInfo;
}

export interface BatchInsertResult {
  readonly inserted: readonly EditableRow[];
  readonly undoable: boolean;
  readonly undoExcludedReason?: 'table-has-triggers' | 'table-has-cascade-fk';
  readonly undo: UndoSummary;
  readonly backupCreated?: SnapshotBackupInfo;
}

export interface RowDeleteResult {
  readonly deletedKeys: readonly RowKey[];
  readonly deletedCount: number;
  readonly undoable: boolean;
  readonly undoExcludedReason?: 'table-has-triggers' | 'table-has-cascade-fk';
  readonly undo: UndoSummary;
  readonly backupCreated?: SnapshotBackupInfo;
}

export interface UndoResult {
  readonly table: RelationRef;
  readonly operation: 'update' | 'insert' | 'delete';
  readonly affectedRows: number;
  readonly undo: UndoSummary;
}

export interface ExportResult {
  readonly format: 'csv' | 'json';
  readonly rowsExported: number;
  readonly savedUri?: string;
}
