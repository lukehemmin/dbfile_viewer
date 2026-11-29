/**
 * Dialect-aware parameterized SQL builder (schema-verified identifiers, filters,
 * keyset auto-switch >50k, NULL-safe optimistic concurrency, and inverse Undo SQL).
 */

import type {
  CellInput,
  CellPatch,
  ColumnInfo,
  DialectId,
  FilterSpec,
  PageCursor,
  PageQuery,
  RelationRef,
  SortSpec,
  TableDetail,
} from '../../shared/sqlTypes';
import type { DriverParam } from '../driverPort';
import { base64ToBytes, base64UrlToUtf8, utf8ToBase64Url } from './portableEncoding';
import {
  type DecodedRowKey,
  keyScalarToDriverParam,
  resolveReadAddressColumn,
} from './rowIdentity';
import {
  cellInputToDriverParam,
  extractCellFingerprint,
  isTruncatedRefExpected,
} from './resultSerializer';

export interface SqlDialectSpec {
  readonly id: DialectId;
  quoteIdent(ident: string): string;
  formatRelation(ref: RelationRef): string;
  placeholder(oneBasedIndex: number): string;
  nullSafeEquals(quotedCol: string, placeholder: string): string;
  likeCaseInsensitive(quotedCol: string, placeholder: string): string;
}

export const SqliteDialectSpec: SqlDialectSpec = {
  id: 'sqlite',
  quoteIdent(ident: string): string {
    return `"${ident.replace(/"/g, '""')}"`;
  },
  formatRelation(ref: RelationRef): string {
    const schema = ref.schema ?? 'main';
    return `${this.quoteIdent(schema)}.${this.quoteIdent(ref.name)}`;
  },
  placeholder(_oneBasedIndex: number): string {
    return '?';
  },
  nullSafeEquals(quotedCol: string, placeholder: string): string {
    return `${quotedCol} IS ${placeholder}`;
  },
  likeCaseInsensitive(quotedCol: string, placeholder: string): string {
    // SQLite LIKE is ASCII case-insensitive; LOWER() covers non-ASCII BMP characters consistently
    return `LOWER(CAST(${quotedCol} AS TEXT)) LIKE LOWER(${placeholder}) ESCAPE '\\'`;
  },
};

export function getDialectSpec(dialect: DialectId): SqlDialectSpec {
  if (dialect === 'sqlite') return SqliteDialectSpec;
  throw new Error(`Dialect "${dialect}" is reserved for v2 server drivers.`);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface CompiledSql {
  readonly sql: string;
  readonly params: readonly DriverParam[];
}

function validateColumn(detail: TableDetail, name: string): ColumnInfo {
  const found = detail.columns.find((c) => c.name === name);
  if (!found) {
    throw new Error(`INVALID_ARGUMENT:Unknown column "${name}" on "${detail.ref.name}"`);
  }
  return found;
}

export function buildWhereClause(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  filters: readonly FilterSpec[] | undefined,
  paramStart = 1,
): { readonly clause: string; readonly params: readonly DriverParam[] } {
  if (!filters || filters.length === 0) {
    return { clause: '', params: [] };
  }

  const parts: string[] = [];
  const params: DriverParam[] = [];
  let idx = paramStart;

  for (const filter of filters) {
    const col = validateColumn(detail, filter.column);
    const qCol = dialect.quoteIdent(col.name);

    switch (filter.op) {
      case 'isNull':
        parts.push(`${qCol} IS NULL`);
        break;
      case 'isNotNull':
        parts.push(`${qCol} IS NOT NULL`);
        break;
      case 'eq': {
        if (filter.value === null || filter.value === undefined) {
          parts.push(`${qCol} IS NULL`);
        } else {
          parts.push(`${qCol} = ${dialect.placeholder(idx++)}`);
          params.push(cellInputToDriverParam(filter.value, col));
        }
        break;
      }
      case 'neq': {
        if (filter.value === null || filter.value === undefined) {
          parts.push(`${qCol} IS NOT NULL`);
        } else {
          parts.push(`(${qCol} != ${dialect.placeholder(idx++)} OR ${qCol} IS NULL)`);
          params.push(cellInputToDriverParam(filter.value, col));
        }
        break;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const opSym = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[filter.op];
        if (filter.value === undefined) {
          throw new Error(`INVALID_ARGUMENT:Filter "${filter.op}" requires a value`);
        }
        parts.push(`${qCol} ${opSym} ${dialect.placeholder(idx++)}`);
        params.push(cellInputToDriverParam(filter.value, col));
        break;
      }
      case 'contains': {
        const text = filter.value === undefined || filter.value === null ? '' : String(filter.value);
        parts.push(dialect.likeCaseInsensitive(qCol, dialect.placeholder(idx++)));
        params.push(`%${escapeLikePattern(text)}%`);
        break;
      }
      case 'startsWith': {
        const text = filter.value === undefined || filter.value === null ? '' : String(filter.value);
        parts.push(dialect.likeCaseInsensitive(qCol, dialect.placeholder(idx++)));
        params.push(`${escapeLikePattern(text)}%`);
        break;
      }
    }
  }

  return {
    clause: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    params,
  };
}

interface CursorPayload {
  readonly v: 1;
  readonly offset: number;
  readonly lastKey: readonly (number | string)[];
  readonly keyTypes: readonly ('n' | 'b' | 's')[];
}

export function encodePageCursor(
  offset: number,
  keyParams: readonly DriverParam[],
): PageCursor | null {
  const lastKey: (number | string)[] = [];
  const keyTypes: ('n' | 'b' | 's')[] = [];
  for (const p of keyParams) {
    if (typeof p === 'bigint') {
      lastKey.push(p.toString());
      keyTypes.push('b');
    } else if (typeof p === 'number') {
      lastKey.push(p);
      keyTypes.push('n');
    } else if (typeof p === 'string') {
      lastKey.push(p);
      keyTypes.push('s');
    } else {
      return null; // Skip cursor encoding for composite BLOB keys
    }
  }
  return utf8ToBase64Url(JSON.stringify({ v: 1, offset, lastKey, keyTypes })) as PageCursor;
}

function decodePageCursor(cursor: PageCursor): { readonly offset: number; readonly params: readonly DriverParam[] } | null {
  try {
    const parsed = JSON.parse(base64UrlToUtf8(cursor)) as Partial<CursorPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.offset !== 'number' ||
      !Array.isArray(parsed.lastKey) ||
      !Array.isArray(parsed.keyTypes) ||
      parsed.lastKey.length !== parsed.keyTypes.length
    ) {
      return null;
    }
    const params: DriverParam[] = parsed.lastKey.map((val, i) => {
      const t = parsed.keyTypes?.[i];
      if (t === 'b') return BigInt(String(val));
      if (t === 'n') return Number(val);
      return String(val);
    });
    return { offset: parsed.offset, params };
  } catch {
    return null;
  }
}

export interface CompiledPageQuery {
  readonly sql: string;
  readonly params: readonly DriverParam[];
  readonly baseSql: string;
  readonly baseParams: readonly DriverParam[];
  readonly limit: number;
  readonly offset: number;
  readonly strategy: 'offset' | 'keyset';
  readonly keyCols: readonly string[];
  readonly seekPivotSql?: CompiledSql;
}

function buildPageSelectList(dialect: SqlDialectSpec, detail: TableDetail): string {
  const readAddrCol = resolveReadAddressColumn(detail);
  const selectCols = [
    ...(readAddrCol ? [`${dialect.quoteIdent(readAddrCol)} AS "__dbv_rowid"`] : []),
    ...detail.columns.map((c) => dialect.quoteIdent(c.name)),
  ];
  return selectCols.length > 0 ? selectCols.join(', ') : '*';
}

export function compilePageQuery(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  query: PageQuery | undefined,
  maxRowsHardCap: number,
  defaultPageSize: number,
): CompiledPageQuery {
  const requestedLimit = query?.limit ?? defaultPageSize;
  const limit = Math.max(1, Math.min(requestedLimit, maxRowsHardCap));
  const offset = Math.max(0, query?.offset ?? 0);

  const keyCols = detail.editability.editable ? detail.editability.keyColumns : [];
  const selectList = buildPageSelectList(dialect, detail);
  const relSql = dialect.formatRelation(detail.ref);

  const where = buildWhereClause(dialect, detail, query?.filters, 1);

  const orderBy = query?.orderBy;
  const hasCustomSort = Boolean(orderBy && orderBy.length > 0);
  const orderParts: string[] = [];
  if (orderBy && orderBy.length > 0) {
    for (const sort of orderBy) {
      validateColumn(detail, sort.column);
      orderParts.push(`${dialect.quoteIdent(sort.column)} ${sort.dir === 'desc' ? 'DESC' : 'ASC'}`);
    }
  } else if (keyCols.length > 0) {
    for (const k of keyCols) {
      orderParts.push(`${dialect.quoteIdent(k)} ASC`);
    }
  }
  const orderClause = orderParts.length > 0 ? `ORDER BY ${orderParts.join(', ')}` : '';
  const baseSql = `SELECT ${selectList} FROM ${relSql} ${where.clause} ${orderClause}`;
  const baseParams = where.params;

  // Keyset pagination when single/composite key exists and either cursor is provided or offset > 50,000 without custom sort
  const decodedCursor = query?.cursor ? decodePageCursor(query.cursor) : null;
  const canKeyset = !hasCustomSort && keyCols.length > 0 && keyCols.length <= 4;

  if (canKeyset && decodedCursor) {
    const keyTuple =
      keyCols.length === 1
        ? dialect.quoteIdent(keyCols[0]!)
        : `(${keyCols.map((k) => dialect.quoteIdent(k)).join(', ')})`;
    const phTuple =
      keyCols.length === 1
        ? dialect.placeholder(where.params.length + 1)
        : `(${keyCols.map((_, idx) => dialect.placeholder(where.params.length + 1 + idx)).join(', ')})`;

    const combinedWhere = where.clause
      ? `${where.clause} AND ${keyTuple} > ${phTuple}`
      : `WHERE ${keyTuple} > ${phTuple}`;

    const params = [...where.params, ...decodedCursor.params, limit + 1];
    return {
      sql: `SELECT ${selectList} FROM ${relSql} ${combinedWhere} ${orderClause} LIMIT ${dialect.placeholder(params.length)}`,
      params,
      baseSql,
      baseParams,
      limit,
      offset: decodedCursor.offset,
      strategy: 'keyset',
      keyCols,
    };
  }

  if (canKeyset && offset > 50_000) {
    // Deferred key-only pivot seek avoids materializing wide rows at large offsets
    const keySelect = keyCols.map((k) => dialect.quoteIdent(k)).join(', ');
    const pivotParams = [...where.params, 1, offset - 1];
    const seekPivotSql: CompiledSql = {
      sql: `SELECT ${keySelect} FROM ${relSql} ${where.clause} ${orderClause} LIMIT ? OFFSET ?`,
      params: pivotParams,
    };
    return {
      sql: `SELECT ${selectList} FROM ${relSql}`, // Completed by session after pivot lookup
      params: where.params,
      baseSql,
      baseParams,
      limit,
      offset,
      strategy: 'keyset',
      keyCols,
      seekPivotSql,
    };
  }

  const params = [...where.params, limit + 1, offset];
  return {
    sql: `${baseSql} LIMIT ${dialect.placeholder(where.params.length + 1)} OFFSET ${dialect.placeholder(where.params.length + 2)}`,
    params,
    baseSql,
    baseParams,
    limit,
    offset,
    strategy: 'offset',
    keyCols,
  };
}

export function buildKeysetFromPivotSql(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  filters: readonly FilterSpec[] | undefined,
  keyCols: readonly string[],
  pivotValues: readonly DriverParam[],
  limit: number,
): CompiledSql {
  const selectList = buildPageSelectList(dialect, detail);
  const where = buildWhereClause(dialect, detail, filters, 1);
  const keyTuple =
    keyCols.length === 1
      ? dialect.quoteIdent(keyCols[0]!)
      : `(${keyCols.map((k) => dialect.quoteIdent(k)).join(', ')})`;
  const phTuple =
    keyCols.length === 1
      ? '?'
      : `(${keyCols.map(() => '?').join(', ')})`;
  const combinedWhere = where.clause
    ? `${where.clause} AND ${keyTuple} > ${phTuple}`
    : `WHERE ${keyTuple} > ${phTuple}`;
  const orderClause = `ORDER BY ${keyCols.map((k) => `${dialect.quoteIdent(k)} ASC`).join(', ')}`;
  return {
    sql: `SELECT ${selectList} FROM ${dialect.formatRelation(detail.ref)} ${combinedWhere} ${orderClause} LIMIT ?`,
    params: [...where.params, ...pivotValues, limit + 1],
  };
}

export function compileCountQuery(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  filters: readonly FilterSpec[] | undefined,
): CompiledSql {
  const where = buildWhereClause(dialect, detail, filters, 1);
  return {
    sql: `SELECT COUNT(*) AS cnt FROM ${dialect.formatRelation(detail.ref)} ${where.clause}`,
    params: where.params,
  };
}

export function buildKeyPredicate(
  dialect: SqlDialectSpec,
  decodedKey: DecodedRowKey,
  detail: TableDetail,
  paramStart = 1,
): { readonly sql: string; readonly params: readonly DriverParam[] } {
  const clauses: string[] = [];
  const params: DriverParam[] = [];
  for (let i = 0; i < decodedKey.columns.length; i++) {
    const colName = decodedKey.columns[i]!;
    const scalar = decodedKey.values[i]!;
    const isTrustedRowAlias =
      colName === 'rowid' || (detail.rowAddressColumn !== undefined && colName === detail.rowAddressColumn);
    if (!isTrustedRowAlias) {
      validateColumn(detail, colName);
    }
    clauses.push(`${dialect.quoteIdent(colName)} = ${dialect.placeholder(paramStart + i)}`);
    params.push(keyScalarToDriverParam(scalar));
  }
  return { sql: clauses.join(' AND '), params };
}

export function compileSelectRowByKey(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  decodedKey: DecodedRowKey,
): CompiledSql {
  const selectList = buildPageSelectList(dialect, detail);
  const keyWhere = buildKeyPredicate(dialect, decodedKey, detail);
  return {
    sql: `SELECT ${selectList} FROM ${dialect.formatRelation(detail.ref)} WHERE ${keyWhere.sql}`,
    params: keyWhere.params,
  };
}

function validateNonNegSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`INVALID_ARGUMENT:Invalid ${label}: ${String(value)}`);
  }
  return value;
}

export interface TailSliceSpec {
  readonly start1Based: number;
  readonly len: number;
}

export interface WrappedQueryDesc {
  readonly sql: string;
  readonly params: readonly DriverParam[];
  readonly columnCount: number;
}

function sliceSqlExpr(dialect: SqlDialectSpec, colExpr: string, start1Based: number, len?: number): string {
  const s = validateNonNegSafeInt(start1Based, 'sliceStart');
  if (len !== undefined) {
    const l = validateNonNegSafeInt(len, 'sliceLen');
    if (dialect.id === 'postgres') return `SUBSTRING(${colExpr} FROM ${s} FOR ${l})`;
    if (dialect.id === 'mysql') return `SUBSTRING(${colExpr}, ${s}, ${l})`;
    return `SUBSTR(${colExpr}, ${s}, ${l})`;
  }
  if (dialect.id === 'postgres') return `SUBSTRING(${colExpr} FROM ${s})`;
  if (dialect.id === 'mysql') return `SUBSTRING(${colExpr}, ${s})`;
  return `SUBSTR(${colExpr}, ${s})`;
}

function buildCellTextProjections(dialect: SqlDialectSpec, qCol: string): string {
  if (dialect.id === 'sqlite') {
    return `${qCol} AS "__dbv_val", LENGTH(CAST(${qCol} AS BLOB)) AS "__dbv_len", typeof(${qCol}) AS "__dbv_type"`;
  }
  return `${qCol} AS "__dbv_val", OCTET_LENGTH(${qCol}) AS "__dbv_len"`;
}

function buildBlobSliceProjections(
  dialect: SqlDialectSpec,
  qCol: string,
  offset: number,
  length?: number,
  headBytesLen = 32,
  tail?: TailSliceSpec,
): string {
  const safeOffset = validateNonNegSafeInt(offset, 'offset');
  const safeLen = length !== undefined ? validateNonNegSafeInt(length, 'length') : undefined;
  const safeHead = validateNonNegSafeInt(headBytesLen, 'headBytesLen');

  const lenExpr = dialect.id === 'mysql' ? `OCTET_LENGTH(${qCol})` : `LENGTH(${qCol})`;
  const chunkExpr =
    safeLen !== undefined
      ? sliceSqlExpr(dialect, qCol, safeOffset + 1, safeLen)
      : safeOffset > 0
        ? sliceSqlExpr(dialect, qCol, safeOffset + 1)
        : qCol;
  const headExpr = sliceSqlExpr(dialect, qCol, 1, Math.max(1, safeHead));

  const parts = [
    `${chunkExpr} AS ${dialect.quoteIdent('__dbv_chunk')}`,
    `${lenExpr} AS ${dialect.quoteIdent('__dbv_len')}`,
    `${headExpr} AS ${dialect.quoteIdent('__dbv_head')}`,
  ];
  if (tail && tail.len > 0) {
    parts.push(`${sliceSqlExpr(dialect, qCol, tail.start1Based, tail.len)} AS ${dialect.quoteIdent('__dbv_tail')}`);
  }
  if (dialect.id === 'sqlite') {
    parts.push(`typeof(${qCol}) AS ${dialect.quoteIdent('__dbv_type')}`);
  }
  return parts.join(', ');
}

function wrapWithPositionalCte(
  dialect: SqlDialectSpec,
  desc: WrappedQueryDesc,
  colIndex: number,
  rowOffset: number,
  buildSelectListFn: (qCol: string) => string,
): CompiledSql {
  const colCount = validateNonNegSafeInt(desc.columnCount, 'columnCount');
  if (colCount < 1) {
    throw new Error('INVALID_ARGUMENT:Cannot wrap zero-column query result');
  }
  const safeColIdx = validateNonNegSafeInt(colIndex, 'colIndex');
  if (safeColIdx >= colCount) {
    throw new Error(`INVALID_ARGUMENT:colIndex ${safeColIdx} out of bounds (${colCount})`);
  }
  const safeOffset = validateNonNegSafeInt(rowOffset, 'rowOffset');

  const cleanSql = desc.sql.trim().replace(/;+\s*$/, '').trimEnd();
  const colList = Array.from({ length: colCount }, (_, i) => dialect.quoteIdent(`__dbv_c${i}`)).join(', ');
  const qTarget = dialect.quoteIdent(`__dbv_c${safeColIdx}`);
  const projections = buildSelectListFn(qTarget);

  return {
    sql: `WITH ${dialect.quoteIdent('__dbv_src')} (${colList}) AS (\n${cleanSql}\n)\nSELECT ${projections}\nFROM ${dialect.quoteIdent('__dbv_src')}\nLIMIT 1 OFFSET ${safeOffset}`,
    params: desc.params,
  };
}

/**
 * Selects only the target TEXT column (plus UTF-8 byte length and runtime type) by key/row address,
 * avoiding fetching unrelated large sibling BLOB columns on the same row.
 */
export function compileSelectCellByKey(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  decodedKey: DecodedRowKey,
  column: string,
): CompiledSql {
  const col = validateColumn(detail, column);
  const qCol = dialect.quoteIdent(col.name);
  const keyWhere = buildKeyPredicate(dialect, decodedKey, detail, 1);
  return {
    sql: `SELECT ${buildCellTextProjections(dialect, qCol)} FROM ${dialect.formatRelation(detail.ref)} WHERE ${keyWhere.sql}`,
    params: keyWhere.params,
  };
}

/**
 * Selects a byte-range slice of a BLOB cell (plus total length, head/tail fingerprint, and type) by key/row address.
 */
export function compileSelectBlobSliceByKey(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  decodedKey: DecodedRowKey,
  column: string,
  offset: number,
  length?: number,
  headBytesLen = 32,
  tail?: TailSliceSpec,
): CompiledSql {
  const col = validateColumn(detail, column);
  const qCol = dialect.quoteIdent(col.name);
  const keyWhere = buildKeyPredicate(dialect, decodedKey, detail, 1);
  const projections = buildBlobSliceProjections(dialect, qCol, offset, length, headBytesLen, tail);
  return {
    sql: `SELECT ${projections} FROM ${dialect.formatRelation(detail.ref)} WHERE ${keyWhere.sql}`,
    params: keyWhere.params,
  };
}

/**
 * Wraps a validated read-only query in a positional-alias CTE to re-read a single TEXT cell at rowOffset/colIndex.
 */
export function compileSelectCellFromQuery(
  dialect: SqlDialectSpec,
  desc: WrappedQueryDesc,
  rowOffset: number,
  colIndex: number,
): CompiledSql {
  return wrapWithPositionalCte(dialect, desc, colIndex, rowOffset, (qCol) =>
    buildCellTextProjections(dialect, qCol),
  );
}

/**
 * Wraps a validated read-only query in a positional-alias CTE to read a BLOB byte slice + fingerprint at rowOffset/colIndex.
 */
export function compileSelectBlobSliceFromQuery(
  dialect: SqlDialectSpec,
  desc: WrappedQueryDesc,
  rowOffset: number,
  colIndex: number,
  offset: number,
  length?: number,
  headBytesLen = 32,
  tail?: TailSliceSpec,
): CompiledSql {
  return wrapWithPositionalCte(dialect, desc, colIndex, rowOffset, (qCol) =>
    buildBlobSliceProjections(dialect, qCol, offset, length, headBytesLen, tail),
  );
}

export function compileOptimisticColumnPredicate(
  dialect: SqlDialectSpec,
  col: ColumnInfo,
  expected: CellPatch['expected'],
): { readonly clause: string; readonly params: readonly DriverParam[] } {
  const qCol = dialect.quoteIdent(col.name);

  if (isTruncatedRefExpected(expected)) {
    const token = expected.$t === 'text-truncated' ? expected.handle : expected.ref;
    const fp = extractCellFingerprint(token);
    if (!fp) {
      throw new Error('INVALID_ARGUMENT:Malformed handle or blob ref in expected value');
    }
    const headBytes = base64ToBytes(fp.headBase64);
    if (fp.kind === 'text') {
      if (fp.totalBytes === 0) {
        return {
          clause: `typeof(${qCol}) = 'text' AND LENGTH(CAST(${qCol} AS BLOB)) = 0`,
          params: [],
        };
      }
      // Atomic byte-length + prefix check inside SQLite UPDATE WHERE clause
      return {
        clause: `LENGTH(CAST(${qCol} AS BLOB)) = ? AND SUBSTR(CAST(${qCol} AS BLOB), 1, ?) IS ?`,
        params: [BigInt(fp.totalBytes), BigInt(headBytes.byteLength), headBytes],
      };
    }
    if (fp.totalBytes === 0) {
      return {
        clause: `typeof(${qCol}) = 'blob' AND LENGTH(${qCol}) = 0`,
        params: [],
      };
    }
    return {
      clause: `typeof(${qCol}) = 'blob' AND LENGTH(${qCol}) = ? AND SUBSTR(${qCol}, 1, ?) IS ?`,
      params: [BigInt(fp.totalBytes), BigInt(headBytes.byteLength), headBytes],
    };
  }

  return {
    clause: dialect.nullSafeEquals(qCol, '?'),
    params: [cellInputToDriverParam(expected, col)],
  };
}

export function compileUpdateByKey(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  decodedKey: DecodedRowKey,
  patches: readonly CellPatch[],
): CompiledSql {
  const sets: string[] = [];
  const setParams: DriverParam[] = [];
  const wherePreds: string[] = [];
  const whereParams: DriverParam[] = [];

  for (const patch of patches) {
    const col = validateColumn(detail, patch.column);
    sets.push(`${dialect.quoteIdent(col.name)} = ?`);
    setParams.push(cellInputToDriverParam(patch.next, col));

    const pred = compileOptimisticColumnPredicate(dialect, col, patch.expected);
    wherePreds.push(pred.clause);
    whereParams.push(...pred.params);
  }

  const keyWhere = buildKeyPredicate(dialect, decodedKey, detail);
  return {
    sql: `UPDATE ${dialect.formatRelation(detail.ref)} SET ${sets.join(', ')} WHERE ${keyWhere.sql} AND ${wherePreds.join(' AND ')}`,
    params: [...setParams, ...keyWhere.params, ...whereParams],
  };
}

export function compileInsertRow(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  values: Readonly<Record<string, CellInput>>,
): CompiledSql {
  const entries = Object.entries(values);
  if (entries.length === 0) {
    return {
      sql: `INSERT INTO ${dialect.formatRelation(detail.ref)} DEFAULT VALUES`,
      params: [],
    };
  }
  const cols: string[] = [];
  const placeholders: string[] = [];
  const params: DriverParam[] = [];

  for (const [colName, val] of entries) {
    const col = validateColumn(detail, colName);
    cols.push(dialect.quoteIdent(col.name));
    placeholders.push('?');
    params.push(cellInputToDriverParam(val, col));
  }

  return {
    sql: `INSERT INTO ${dialect.formatRelation(detail.ref)} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
    params,
  };
}

export function compileDeleteByKey(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  decodedKey: DecodedRowKey,
  expected?: Readonly<Record<string, CellPatch['expected']>>,
): CompiledSql {
  const keyWhere = buildKeyPredicate(dialect, decodedKey, detail);
  const extraPreds: string[] = [];
  const extraParams: DriverParam[] = [];

  if (expected) {
    for (const [colName, val] of Object.entries(expected)) {
      const col = validateColumn(detail, colName);
      const pred = compileOptimisticColumnPredicate(dialect, col, val);
      extraPreds.push(pred.clause);
      extraParams.push(...pred.params);
    }
  }

  const fullWhere = extraPreds.length > 0 ? `${keyWhere.sql} AND ${extraPreds.join(' AND ')}` : keyWhere.sql;
  return {
    sql: `DELETE FROM ${dialect.formatRelation(detail.ref)} WHERE ${fullWhere}`,
    params: [...keyWhere.params, ...extraParams],
  };
}

export function compileExportSql(
  dialect: SqlDialectSpec,
  detail: TableDetail,
  filters?: readonly FilterSpec[],
  orderBy?: readonly SortSpec[],
): CompiledSql {
  const cols = detail.columns.map((c) => dialect.quoteIdent(c.name)).join(', ');
  const where = buildWhereClause(dialect, detail, filters, 1);
  const orderParts: string[] = [];
  if (orderBy) {
    for (const s of orderBy) {
      validateColumn(detail, s.column);
      orderParts.push(`${dialect.quoteIdent(s.column)} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`);
    }
  }
  const orderClause = orderParts.length > 0 ? `ORDER BY ${orderParts.join(', ')}` : '';
  return {
    sql: `SELECT ${cols || '*'} FROM ${dialect.formatRelation(detail.ref)} ${where.clause} ${orderClause}`,
    params: where.params,
  };
}
