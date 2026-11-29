/**
 * RowIdentity priority determination and opaque table-bound RowKey codec.
 * Supports rowid, single INTEGER PRIMARY KEY, WITHOUT ROWID composite PK, and UNIQUE NOT NULL.
 */

import type {
  CellInput,
  CellPatch,
  ColumnInfo,
  IndexInfo,
  RelationRef,
  RowIdentityKind,
  RowKey,
  TableEditability,
} from '../../shared/sqlTypes';
import type { DriverCell, DriverParam } from '../driverPort';
import {
  base64ToBytes,
  base64UrlToUtf8,
  bytesToBase64,
  utf8ToBase64Url,
} from './portableEncoding';

export type KeyScalar =
  | { readonly t: 'n'; readonly v: number }
  | { readonly t: 'b'; readonly v: string }
  | { readonly t: 's'; readonly v: string }
  | { readonly t: 'u'; readonly v: string }; // base64 Uint8Array

export interface DecodedRowKey {
  readonly schema: string;
  readonly table: string;
  readonly kind: RowIdentityKind;
  readonly columns: readonly string[];
  readonly values: readonly KeyScalar[];
}

export function relationKey(ref: RelationRef): string {
  return `${ref.catalog ?? ''}\u0000${ref.schema ?? 'main'}\u0000${ref.name}`;
}

export function normalizeSchemaName(ref: RelationRef, defaultSchema = 'main'): string {
  return ref.schema ?? defaultSchema;
}

/**
 * Determines table editability priority:
 * 1. Normal table with accessible rowid (unless single INTEGER PRIMARY KEY alias is preferred)
 * 2. Single INTEGER PRIMARY KEY
 * 3. WITHOUT ROWID or composite PK
 * 4. UNIQUE NOT NULL single or composite index
 * 5. Otherwise non-editable
 */
export function resolveTableEditability(params: {
  readonly kind: 'table' | 'view' | 'virtual-table';
  readonly hasRowid: boolean;
  readonly withoutRowId: boolean;
  readonly columns: readonly ColumnInfo[];
  readonly indexes: readonly IndexInfo[];
}): TableEditability {
  if (params.kind === 'view') {
    return { editable: false, reason: 'view' };
  }
  if (params.kind === 'virtual-table') {
    return { editable: false, reason: 'virtual-table' };
  }

  const pkCols = params.columns
    .filter((c): c is ColumnInfo & { readonly primaryKeyOrder: number } => c.primaryKeyOrder !== null)
    .sort((a, b) => a.primaryKeyOrder - b.primaryKeyOrder);

  const singlePk = pkCols.length === 1 ? pkCols[0] : undefined;
  if (
    singlePk &&
    !params.withoutRowId &&
    singlePk.declaredType.trim().toUpperCase() === 'INTEGER'
  ) {
    return {
      editable: true,
      identityKind: 'pk',
      keyColumns: [singlePk.name],
      withoutRowId: false,
    };
  }

  if (params.hasRowid && !params.withoutRowId) {
    return {
      editable: true,
      identityKind: 'rowid',
      keyColumns: ['rowid'],
      withoutRowId: false,
    };
  }

  if (pkCols.length === 1 && singlePk) {
    return {
      editable: true,
      identityKind: 'pk',
      keyColumns: [singlePk.name],
      withoutRowId: params.withoutRowId,
    };
  }

  if (pkCols.length > 1) {
    return {
      editable: true,
      identityKind: 'composite-pk',
      keyColumns: pkCols.map((c) => c.name),
      withoutRowId: params.withoutRowId,
    };
  }

  const colMap = new Map(params.columns.map((c) => [c.name, c]));
  for (const idx of params.indexes) {
    if (!idx.unique || idx.columns.length === 0) continue;
    const allNotNull = idx.columns.every((colName) => {
      const col = colMap.get(colName);
      return col ? !col.nullable : false;
    });
    if (allNotNull) {
      return {
        editable: true,
        identityKind: 'unique-not-null',
        keyColumns: idx.columns,
        withoutRowId: params.withoutRowId,
      };
    }
  }

  return { editable: false, reason: 'no-unique-key' };
}

/**
 * Returns the hidden row-address alias column (`'rowid'` / `'_rowid_'` / `'oid'`)
 * that must be projected as `"__dbv_rowid"` when selecting pages, or `null` when
 * declared key columns identify rows or the relation has no hidden row address.
 */
export function resolveReadAddressColumn(detail: {
  readonly editability: TableEditability;
  readonly rowAddressColumn?: string;
}): string | null {
  if (detail.editability.editable) {
    return detail.editability.identityKind === 'rowid' ? 'rowid' : null;
  }
  return detail.rowAddressColumn ?? null;
}

export function driverCellToKeyScalar(cell: DriverCell): KeyScalar | null {
  if (typeof cell === 'number' && Number.isFinite(cell)) {
    if (Number.isInteger(cell) && Number.isSafeInteger(cell)) {
      return { t: 'b', v: String(cell) };
    }
    return { t: 'n', v: cell };
  }
  if (typeof cell === 'bigint') {
    return { t: 'b', v: cell.toString() };
  }
  if (typeof cell === 'string') {
    return { t: 's', v: cell };
  }
  if (cell !== null && typeof cell === 'object') {
    if (cell.$k === 'text-truncated' && cell.spilledBody !== undefined) {
      return { t: 's', v: cell.spilledBody };
    }
    if (cell.$k === 'blob' && cell.spilledBody !== undefined) {
      return { t: 'u', v: bytesToBase64(cell.spilledBody) };
    }
  }
  return null;
}

export function keyScalarToDriverParam(scalar: KeyScalar): DriverParam {
  switch (scalar.t) {
    case 'n':
      return scalar.v;
    case 'b':
      return BigInt(scalar.v);
    case 's':
      return scalar.v;
    case 'u':
      return base64ToBytes(scalar.v);
  }
}

export function cellInputToKeyScalar(input: CellInput): KeyScalar | null {
  if (typeof input === 'number' && Number.isFinite(input)) {
    if (Number.isInteger(input) && Number.isSafeInteger(input)) {
      return { t: 'b', v: String(input) };
    }
    return { t: 'n', v: input };
  }
  if (typeof input === 'string') {
    return { t: 's', v: input };
  }
  if (input !== null && typeof input === 'object' && '$t' in input) {
    if (input.$t === 'bigint') return { t: 'b', v: input.v };
    if (input.$t === 'blob') return { t: 'u', v: input.base64 };
  }
  return null;
}

export function applyPatchesToDecodedKey(
  key: DecodedRowKey,
  patches: readonly CellPatch[],
): DecodedRowKey {
  const patchMap = new Map(patches.map((p) => [p.column, p.next]));
  const nextValues = key.values.map((oldScalar, idx) => {
    const colName = key.columns[idx];
    if (!colName || !patchMap.has(colName)) return oldScalar;
    const nextInput = patchMap.get(colName)!;
    return cellInputToKeyScalar(nextInput) ?? oldScalar;
  });
  return { ...key, values: nextValues };
}

export function encodeRowKey(payload: DecodedRowKey): RowKey {
  return utf8ToBase64Url(JSON.stringify(payload)) as RowKey;
}

export function decodeRowKey(token: string, expectedTable: RelationRef): DecodedRowKey | null {
  try {
    const raw = JSON.parse(base64UrlToUtf8(token)) as Partial<DecodedRowKey>;
    if (
      typeof raw !== 'object' ||
      raw === null ||
      typeof raw.schema !== 'string' ||
      typeof raw.table !== 'string' ||
      typeof raw.kind !== 'string' ||
      !Array.isArray(raw.columns) ||
      !Array.isArray(raw.values) ||
      raw.columns.length === 0 ||
      raw.columns.length !== raw.values.length
    ) {
      return null;
    }
    const expectedSchema = normalizeSchemaName(expectedTable);
    if (raw.table !== expectedTable.name || raw.schema !== expectedSchema) {
      return null;
    }
    return raw as DecodedRowKey;
  } catch {
    return null;
  }
}
