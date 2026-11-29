/**
 * Webview state model and helper formatting utilities.
 */

import type { SessionError } from '../../shared/protocol';
import {
  isCatalogGroupNode,
  type CatalogNode,
  type CellValue,
  type ColumnInfo,
  type FilterSpec,
  type PageCursor,
  type RelationRef,
  type RowCount,
  type SessionSnapshot,
  type SortSpec,
  type SqlScriptResult,
  type TablePage,
} from '../../shared/sqlTypes';
import type { BlobSignatureInfo } from './cellValueFormat';
import type { PersistedTableLayout } from './gridLayout';

export interface TableTabState {
  readonly kind: 'table';
  readonly id: string;
  readonly title: string;
  readonly table: RelationRef;
  readonly page: TablePage | null;
  readonly rowCount: RowCount | null;
  readonly loading: boolean;
  readonly error: SessionError | null;
  readonly sort: readonly SortSpec[];
  readonly filters: readonly FilterSpec[];
  readonly pageSize: number;
  readonly offset: number;
  readonly cursorStack: readonly (PageCursor | null)[];
  readonly currentCursor: PageCursor | null;
  readonly selectedKeys: readonly string[];
  readonly hiddenColumns: readonly string[];
  readonly searchText: string;
  readonly searchOpen: boolean;
}

export interface QueryTabState {
  readonly kind: 'query';
  readonly id: string;
  readonly title: string;
  readonly sql: string;
  readonly executedSql: string;
  readonly running: boolean;
  readonly runningRequestId: number | null;
  readonly result: SqlScriptResult | null;
  readonly error: SessionError | null;
}

export type EditorTab = TableTabState | QueryTabState;

export interface InlineEditDraft {
  readonly tabId: string;
  readonly rowIndex: number;
  readonly colName: string;
  readonly rowKey: string;
  readonly expected: CellValue;
  readonly draftText: string;
  readonly isNull: boolean;
}

export type InspectorDock = 'right' | 'bottom';

export interface CellInspectionTarget {
  readonly tabId: string;
  readonly table?: RelationRef;
  readonly rowKey: string | null;
  readonly rowIndex: number;
  readonly column: string;
  readonly columnInfo?: ColumnInfo;
  readonly value: CellValue;
  readonly editable: boolean;
  readonly canUnlockEditing: boolean;
  readonly loading: boolean;
  readonly fullText?: string;
  readonly initialDraftText?: string;
  readonly hexDump?: string;
  readonly utf8Preview?: string;
  readonly base64Bytes?: string;
  readonly totalBytes?: number;
  readonly blobSignature?: BlobSignatureInfo;
  readonly blobChunkOffset?: number;
  readonly blobChunkLength?: number;
  readonly blobChunkLoading?: boolean;
  readonly imageDataUrl?: string;
  readonly imageLoading?: boolean;
  readonly imageNeedsManualLoad?: boolean;
  readonly blobDownloading?: boolean;
  readonly error?: string;
  readonly conflictValue?: CellValue;
  readonly conflictMessage?: string;
  readonly startInEditMode?: boolean;
}

export interface PersistedWebviewState {
  readonly activeTabId: string | null;
  readonly sidebarWidth: number;
  readonly sidebarCollapsed: boolean;
  readonly queryTabs: readonly { readonly id: string; readonly title: string; readonly sql: string }[];
  readonly openTables: readonly { readonly schema?: string; readonly name: string }[];
  readonly queryHistory: readonly string[];
  readonly inspectorDock?: InspectorDock;
  readonly inspectorSize?: number;
  readonly inspectorLiveFollow?: boolean;
  readonly tableLayouts?: Readonly<Record<string, PersistedTableLayout>>;
}

export function tabIdForTable(ref: RelationRef): string {
  return `tbl:${ref.schema ?? 'main'}.${ref.name}`;
}

export function formatCellDisplay(value: CellValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  switch (value.$t) {
    case 'bigint':
      return value.v;
    case 'nan':
      return 'NaN';
    case 'infinity':
      return value.sign === 1 ? '∞' : '-∞';
    case 'text-truncated':
      return `${value.preview} … (${formatByteSize(value.totalBytes)})`;
    case 'blob':
      return `BLOB · ${formatByteSize(value.bytes)}`;
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function cellValueMatchesSearch(value: CellValue, query: string): boolean {
  if (!query) return false;
  return formatCellDisplay(value).toLowerCase().includes(query.toLowerCase());
}

export function buildSqlLiteralForUpdate(value: CellValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (value.$t === 'bigint') return value.v;
  if (value.$t === 'nan') return 'NULL';
  if (value.$t === 'infinity') return value.sign === 1 ? '1e999' : '-1e999';
  if (value.$t === 'text-truncated') return `'${value.preview.replace(/'/g, "''")}'`;
  return `X'${value.previewHex}'`;
}

export function collectCatalogTables(nodes: readonly CatalogNode[]): readonly RelationRef[] {
  const refs: RelationRef[] = [];
  for (const node of nodes) {
    if (isCatalogGroupNode(node)) {
      refs.push(...collectCatalogTables(node.children));
    } else {
      refs.push(node.ref);
    }
  }
  return refs;
}

export function hasPendingUnsentWork(
  tabs: readonly EditorTab[],
  inlineEdit: InlineEditDraft | null,
  inspectorDirty = false,
): boolean {
  if (inlineEdit !== null || inspectorDirty) return true;
  return tabs.some(
    (t) => t.kind === 'query' && t.sql.trim().length > 0 && t.sql !== t.executedSql,
  );
}

export type AppSnapshotProps = {
  readonly snapshot: SessionSnapshot | null;
};
