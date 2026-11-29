/**
 * Internal Deep Module consolidating all lazy CellValue materialization (Cell Reference resolution):
 * Tier 0: Hot RAM LRU + aligned slice-window cache
 * Tier 1: O(log N) single-column Key / Row-Address lookup
 * Tier 2: Safe positional-CTE SQL replay with fail-closed fingerprint verification
 */

import type { RequestId, SessionError } from '../../shared/protocol';
import type {
  BlobRef,
  CellHandle,
  CellValue,
  RelationRef,
  RowKey,
  TableDetail,
} from '../../shared/sqlTypes';
import type { DriverCell, DriverParam, DriverQueryResult } from '../driverPort';
import type { SessionResult } from '../hostPorts';
import {
  compileSelectBlobSliceByKey,
  compileSelectBlobSliceFromQuery,
  compileSelectCellByKey,
  compileSelectCellFromQuery,
  type SqlDialectSpec,
  type TailSliceSpec,
} from './dialectSqlBuilder';
import {
  base64ToBytes,
  bytesToBase64,
  sha256Hex,
  utf8Encode,
} from './portableEncoding';
import {
  type CellFingerprint,
  decodeRefPayload,
  type DecodedCellRef,
  driverScalarToCellValue,
  encodeRefPayload,
  hexToBytes,
} from './resultSerializer';
import { decodeRowKey, type DecodedRowKey, encodeRowKey } from './rowIdentity';
import type { ClassifiedStatement } from './sqlGuard';

export type SpilloverMode =
  | 'page-simple-key'
  | 'page-complex-key'
  | 'page-keyless'
  | 'query-wrappable'
  | 'query-ephemeral';

export interface LazyCellMemoryBudget {
  readonly profile: 'desktop' | 'web-50mb';
  readonly maxLruBytes: number;
  readonly maxQuerySources: number;
  readonly keySpilloverBytes: number;
  readonly wrappableSpilloverBytes: number;
  readonly ephemeralSpilloverBytes: number;
  readonly sliceWindowBytes: number;
  readonly maxFullHashBytes: number;
  readonly maxFullMaterializeBytes: number;
}

export function resolveMemoryBudget(maxRecommendedBytes: number | null): LazyCellMemoryBudget {
  if (maxRecommendedBytes !== null) {
    return {
      profile: 'web-50mb',
      maxLruBytes: 2 * 1024 * 1024,
      maxQuerySources: 32,
      keySpilloverBytes: 64 * 1024,
      wrappableSpilloverBytes: 128 * 1024,
      ephemeralSpilloverBytes: 1024 * 1024,
      sliceWindowBytes: 64 * 1024,
      maxFullHashBytes: 2 * 1024 * 1024,
      maxFullMaterializeBytes: 16 * 1024 * 1024,
    };
  }
  return {
    profile: 'desktop',
    maxLruBytes: 8 * 1024 * 1024,
    maxQuerySources: 64,
    keySpilloverBytes: 64 * 1024,
    wrappableSpilloverBytes: 256 * 1024,
    ephemeralSpilloverBytes: 4 * 1024 * 1024,
    sliceWindowBytes: 256 * 1024,
    maxFullHashBytes: 4 * 1024 * 1024,
    maxFullMaterializeBytes: 64 * 1024 * 1024,
  };
}

export type ResultSetRegistration =
  | {
      readonly kind: 'table-page';
      readonly table: RelationRef;
      readonly sql: string;
      readonly params: readonly DriverParam[];
      readonly columns: readonly string[];
    }
  | {
      readonly kind: 'ad-hoc-query';
      readonly statement: ClassifiedStatement;
      readonly columns: readonly string[];
      readonly origin?: 'table-view' | 'sql-query';
    };

export interface CellBindLocation {
  readonly rowOffset: number;
  readonly colIndex: number;
  readonly column: string;
  readonly table?: RelationRef;
  /** Mutable RowKey or read-only RowAddress DecodedRowKey; null when row is keyless. */
  readonly lookupKey: DecodedRowKey | null;
}

export interface ResultSetBinder {
  serializeCell(cell: DriverCell, loc: CellBindLocation): CellValue;
  usedQueryRef(): boolean;
}

export interface CellResolveOptions {
  readonly requestId?: RequestId;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface CellQueryExecutor {
  query(
    sql: string,
    params: readonly DriverParam[],
    opts: CellResolveOptions & {
      readonly maxRows: number;
      readonly maxHashBytes?: number;
      readonly readOnly: true;
    },
  ): Promise<SessionResult<DriverQueryResult>>;

  getTableDetail(
    table: RelationRef,
    opts?: CellResolveOptions,
  ): Promise<SessionResult<TableDetail>>;
}

interface CacheEntry {
  readonly kind: 'text' | 'blob';
  readonly byteLength: number;
  readonly text?: string;
  readonly bytes?: Uint8Array;
  readonly totalBlobBytes?: number;
  readonly sourceId?: string;
}

interface QuerySourceEntry {
  readonly id: string;
  readonly origin: 'table-view' | 'sql-query';
  readonly sql: string;
  readonly params: readonly DriverParam[];
  readonly columnCount: number;
}

const WRAPPABLE_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES']);
const TABLE_EXPIRED_MSG = 'Cell data changed or expired; refresh table view.';
const QUERY_EXPIRED_MSG = 'Query result cell handle expired or value changed; re-run query.';

function expiredError(origin: 'table-view' | 'sql-query'): SessionResult<never> {
  return {
    ok: false,
    error: {
      code: 'HANDLE_EXPIRED',
      message: origin === 'table-view' ? TABLE_EXPIRED_MSG : QUERY_EXPIRED_MSG,
    },
  };
}

function invalidError(message: string): SessionResult<never> {
  return { ok: false, error: { code: 'INVALID_REQUEST', message } };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function estimateParamsBytes(params: readonly DriverParam[]): number {
  let total = 0;
  for (const p of params) {
    if (p instanceof Uint8Array) total += p.byteLength;
    else if (typeof p === 'string') total += p.length * 2;
    else total += 16;
  }
  return total;
}

function colVal(res: DriverQueryResult, name: string): DriverCell | undefined {
  const idx = res.columns.indexOf(name);
  if (idx < 0) return undefined;
  return res.rows[0]?.[idx];
}

function readLengthNumber(cell: DriverCell | undefined): number {
  if (typeof cell === 'bigint') return Number(cell);
  if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
  return -1;
}

function extractDriverBlobBytes(cell: DriverCell | undefined): Uint8Array | null {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === 'object' && '$k' in cell && cell.$k === 'blob') {
    if (cell.spilledBody) return cell.spilledBody;
    if (cell.bytes === 0) return new Uint8Array(0);
  }
  return null;
}

function buildTailSpec(fp: CellFingerprint): TailSliceSpec | undefined {
  if (!fp.tailBase64) return undefined;
  const tailLen = base64ToBytes(fp.tailBase64).byteLength;
  if (tailLen <= 0 || fp.totalBytes <= tailLen) return undefined;
  return {
    start1Based: fp.totalBytes - tailLen + 1,
    len: tailLen,
  };
}

export class LazyCellResolver {
  readonly budgets: LazyCellMemoryBudget;

  private currentLruBytes = 0;
  private cacheSeq = 0;
  private sourceSeq = 0;
  private readonly lruEntries = new Map<string, CacheEntry>();
  private readonly querySources = new Map<string, QuerySourceEntry>();

  constructor(
    private readonly dialect: SqlDialectSpec,
    private readonly executor: CellQueryExecutor,
    maxRecommendedBytes: number | null,
  ) {
    this.budgets = resolveMemoryBudget(maxRecommendedBytes);
  }

  spilloverPolicy(mode: SpilloverMode): {
    readonly retainSpilloverBytes: number;
    readonly maxHashBytes: number;
  } {
    switch (mode) {
      case 'page-simple-key':
      case 'page-keyless':
        return { retainSpilloverBytes: 0, maxHashBytes: this.budgets.maxFullHashBytes };
      case 'page-complex-key':
        return {
          retainSpilloverBytes: this.budgets.keySpilloverBytes,
          maxHashBytes: this.budgets.maxFullHashBytes,
        };
      case 'query-wrappable':
        return {
          retainSpilloverBytes: this.budgets.wrappableSpilloverBytes,
          maxHashBytes: this.budgets.maxFullHashBytes,
        };
      case 'query-ephemeral':
        return {
          retainSpilloverBytes: this.budgets.ephemeralSpilloverBytes,
          maxHashBytes: this.budgets.maxFullHashBytes,
        };
    }
  }

  isStatementWrappable(stmt: ClassifiedStatement): boolean {
    return stmt.riskClass === 'safe' && WRAPPABLE_KEYWORDS.has(stmt.leadingKeyword);
  }

  clear(): void {
    this.lruEntries.clear();
    this.querySources.clear();
    this.currentLruBytes = 0;
  }

  registerResultSet(reg: ResultSetRegistration): ResultSetBinder {
    const origin: 'table-view' | 'sql-query' =
      reg.kind === 'table-page' ? 'table-view' : (reg.origin ?? 'sql-query');

    const sql = reg.kind === 'table-page' ? reg.sql : reg.statement.sql;
    const params = reg.kind === 'table-page' ? reg.params : [];
    const columnCount = reg.columns.length;
    const paramsOk = estimateParamsBytes(params) <= 64 * 1024;
    const reexecutable =
      paramsOk &&
      columnCount > 0 &&
      (reg.kind === 'table-page' || this.isStatementWrappable(reg.statement));

    let allocatedSourceId: string | null = null;
    let emittedQueryRef = false;

    const ensureSourceId = (): string | undefined => {
      if (!reexecutable) return undefined;
      emittedQueryRef = true;
      if (allocatedSourceId !== null) return allocatedSourceId;
      allocatedSourceId = `q${++this.sourceSeq}`;
      this.insertQuerySource({
        id: allocatedSourceId,
        origin,
        sql,
        params,
        columnCount,
      });
      return allocatedSourceId;
    };

    const serializeCell = (cell: DriverCell, loc: CellBindLocation): CellValue => {
      if (
        cell === null ||
        typeof cell !== 'object' ||
        !('$k' in cell) ||
        (cell.$k !== 'text-truncated' && cell.$k !== 'blob')
      ) {
        return driverScalarToCellValue(cell);
      }

      if (cell.$k === 'text-truncated') {
        const headBase64 = bytesToBase64(utf8Encode(cell.preview).subarray(0, 256));
        if (loc.lookupKey && loc.table) {
          const rowKey = encodeRowKey(loc.lookupKey);
          const token = encodeRefPayload({
            v: 2,
            src: 'key',
            kind: 'text',
            schema: loc.lookupKey.schema,
            table: loc.lookupKey.table,
            rowKey,
            column: loc.column,
            totalBytes: cell.totalBytes,
            sha256: cell.contentHash,
            headBase64,
            tailBase64: cell.tailBase64,
          });
          return {
            $t: 'text-truncated',
            preview: cell.preview,
            totalBytes: cell.totalBytes,
            handle: token as CellHandle,
          };
        }

        const cacheId =
          cell.spilledBody !== undefined
            ? this.putLru(`c${++this.cacheSeq}`, {
                kind: 'text',
                byteLength: cell.totalBytes,
                text: cell.spilledBody,
              })
            : undefined;
        const sourceId = ensureSourceId();
        const token = encodeRefPayload({
          v: 2,
          src: 'query',
          origin,
          kind: 'text',
          cacheId,
          queryRef:
            sourceId !== undefined
              ? { sourceId, rowOffset: loc.rowOffset, colIndex: loc.colIndex }
              : undefined,
          totalBytes: cell.totalBytes,
          sha256: cell.contentHash,
          headBase64,
          tailBase64: cell.tailBase64,
        });
        return {
          $t: 'text-truncated',
          preview: cell.preview,
          totalBytes: cell.totalBytes,
          handle: token as CellHandle,
        };
      }

      // Blob cell — keep headBase64 aligned with worker's previewSlice length (blobPreviewBytes)
      // so tailBase64 never overlaps or disagrees with headBytes.
      const headBytes = hexToBytes(cell.previewHex);
      const headBase64 = bytesToBase64(headBytes);
      if (loc.lookupKey && loc.table) {
        const rowKey = encodeRowKey(loc.lookupKey);
        const token = encodeRefPayload({
          v: 2,
          src: 'key',
          kind: 'blob',
          schema: loc.lookupKey.schema,
          table: loc.lookupKey.table,
          rowKey,
          column: loc.column,
          totalBytes: cell.bytes,
          sha256: cell.contentHash,
          headBase64,
          tailBase64: cell.tailBase64,
        });
        return {
          $t: 'blob',
          bytes: cell.bytes,
          previewHex: cell.previewHex,
          ref: token as BlobRef,
        };
      }

      const cacheId =
        cell.spilledBody !== undefined
          ? this.putLru(`c${++this.cacheSeq}`, {
              kind: 'blob',
              byteLength: cell.spilledBody.byteLength,
              bytes: cell.spilledBody,
              totalBlobBytes: cell.bytes,
            })
          : undefined;
      const sourceId = ensureSourceId();
      const token = encodeRefPayload({
        v: 2,
        src: 'query',
        origin,
        kind: 'blob',
        cacheId,
        queryRef:
          sourceId !== undefined
            ? { sourceId, rowOffset: loc.rowOffset, colIndex: loc.colIndex }
            : undefined,
        totalBytes: cell.bytes,
        sha256: cell.contentHash,
        headBase64,
        tailBase64: cell.tailBase64,
      });
      return {
        $t: 'blob',
        bytes: cell.bytes,
        previewHex: cell.previewHex,
        ref: token as BlobRef,
      };
    };

    return {
      serializeCell,
      usedQueryRef: () => emittedQueryRef,
    };
  }

  async resolveText(
    handle: CellHandle | string,
    opts?: CellResolveOptions,
  ): Promise<SessionResult<{ readonly text: string; readonly totalBytes: number }>> {
    const decoded = decodeRefPayload(handle);
    if (!decoded || decoded.kind !== 'text') {
      return invalidError('Invalid cell handle.');
    }

    const origin: 'table-view' | 'sql-query' =
      decoded.src === 'key' ? 'table-view' : decoded.origin;

    // Tier 0: Hot RAM LRU
    if (decoded.src === 'query' && decoded.cacheId) {
      const hit = this.getLru(decoded.cacheId);
      if (hit && hit.kind === 'text' && hit.text !== undefined) {
        return { ok: true, data: { text: hit.text, totalBytes: hit.byteLength } };
      }
    }

    if (decoded.totalBytes > this.budgets.maxFullMaterializeBytes) {
      return invalidError(
        `Cell text (${decoded.totalBytes} bytes) exceeds full read ceiling (${this.budgets.maxFullMaterializeBytes} bytes).`,
      );
    }

    let compiledSql: string;
    let compiledParams: readonly DriverParam[];

    if (decoded.src === 'key') {
      const ref: RelationRef = { schema: decoded.schema, name: decoded.table };
      const detailRes = await this.executor.getTableDetail(ref, opts);
      if (!detailRes.ok) return detailRes;
      const rowKey = decodeRowKey(decoded.rowKey, ref);
      if (!rowKey) return invalidError('Invalid RowKey in CellHandle');
      const compiled = compileSelectCellByKey(this.dialect, detailRes.data, rowKey, decoded.column);
      compiledSql = compiled.sql;
      compiledParams = compiled.params;
    } else {
      if (!decoded.queryRef) return expiredError(origin);
      const source = this.getQuerySource(decoded.queryRef.sourceId);
      if (!source) return expiredError(origin);
      const compiled = compileSelectCellFromQuery(
        this.dialect,
        source,
        decoded.queryRef.rowOffset,
        decoded.queryRef.colIndex,
      );
      compiledSql = compiled.sql;
      compiledParams = compiled.params;
    }

    const qRes = await this.executor.query(compiledSql, compiledParams, {
      ...opts,
      maxRows: 1,
      maxHashBytes: decoded.sha256 !== null ? this.budgets.maxFullHashBytes : 0,
      readOnly: true,
    });
    if (!qRes.ok) return qRes;
    if (qRes.data.rows.length === 0) return expiredError(origin);

    const typeCell = colVal(qRes.data, '__dbv_type');
    if (typeCell !== undefined && typeCell !== 'text') {
      return expiredError(origin);
    }
    const valCell = colVal(qRes.data, '__dbv_val');
    if (typeof valCell !== 'string') {
      return expiredError(origin);
    }

    const textBytes = utf8Encode(valCell);
    if (textBytes.byteLength !== decoded.totalBytes) {
      return expiredError(origin);
    }
    const expectedHead = base64ToBytes(decoded.headBase64);
    if (
      textBytes.byteLength < expectedHead.byteLength ||
      !bytesEqual(textBytes.subarray(0, expectedHead.byteLength), expectedHead)
    ) {
      return expiredError(origin);
    }
    if (decoded.tailBase64) {
      const expectedTail = base64ToBytes(decoded.tailBase64);
      if (
        textBytes.byteLength < expectedTail.byteLength ||
        !bytesEqual(textBytes.subarray(textBytes.byteLength - expectedTail.byteLength), expectedTail)
      ) {
        return expiredError(origin);
      }
    }
    if (decoded.sha256 !== null && sha256Hex(textBytes) !== decoded.sha256) {
      return expiredError(origin);
    }

    return { ok: true, data: { text: valCell, totalBytes: textBytes.byteLength } };
  }

  async resolveBlob(
    ref: BlobRef | string,
    opts?: CellResolveOptions & { readonly offset?: number; readonly length?: number },
  ): Promise<SessionResult<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>> {
    const decoded = decodeRefPayload(ref);
    if (!decoded || decoded.kind !== 'blob') {
      return invalidError('Invalid blob reference.');
    }
    if (
      (opts?.offset !== undefined && (!Number.isSafeInteger(opts.offset) || opts.offset < 0)) ||
      (opts?.length !== undefined && (!Number.isSafeInteger(opts.length) || opts.length < 0))
    ) {
      return invalidError('Invalid blob offset or length.');
    }

    const sliceOffset = opts?.offset ?? 0;
    const sliceLen = opts?.length;
    const origin: 'table-view' | 'sql-query' =
      decoded.src === 'key' ? 'table-view' : decoded.origin;

    // Guard unbounded downloads exceeding memory budget (chunked reads remain unrestricted)
    if (
      (sliceLen === undefined && decoded.totalBytes > this.budgets.maxFullMaterializeBytes) ||
      (sliceLen !== undefined && sliceLen > this.budgets.maxFullMaterializeBytes)
    ) {
      return invalidError(
        `BLOB (${decoded.totalBytes} bytes) exceeds full transfer ceiling (${this.budgets.maxFullMaterializeBytes} bytes); read in chunks.`,
      );
    }

    // Tier 0a: Hot full-BLOB cache for small ad-hoc cells
    if (decoded.src === 'query' && decoded.cacheId) {
      const hit = this.getLru(decoded.cacheId);
      if (hit && hit.kind === 'blob' && hit.bytes) {
        const end = sliceLen !== undefined ? sliceOffset + sliceLen : hit.bytes.byteLength;
        return {
          ok: true,
          data: {
            bytesBase64: bytesToBase64(hit.bytes.subarray(sliceOffset, end)),
            totalBytes: hit.bytes.byteLength,
            offset: sliceOffset,
          },
        };
      }
    }

    // Tier 0b: Aligned slice window cache for consecutive 4KB paging in query-backed views/queries
    let windowKey: string | null = null;
    let queryOffset = sliceOffset;
    let queryLen = sliceLen;
    if (decoded.src === 'query' && decoded.queryRef && sliceLen !== undefined && sliceLen > 0) {
      const winSize = this.budgets.sliceWindowBytes;
      const winStart = Math.floor(sliceOffset / winSize) * winSize;
      if (sliceOffset + sliceLen <= winStart + winSize) {
        windowKey = `w:${decoded.queryRef.sourceId}:${decoded.queryRef.rowOffset}:${decoded.queryRef.colIndex}:${winStart}`;
        const winHit = this.getLru(windowKey);
        if (winHit && winHit.kind === 'blob' && winHit.bytes && winHit.totalBlobBytes === decoded.totalBytes) {
          const relStart = sliceOffset - winStart;
          return {
            ok: true,
            data: {
              bytesBase64: bytesToBase64(winHit.bytes.subarray(relStart, relStart + sliceLen)),
              totalBytes: winHit.totalBlobBytes,
              offset: sliceOffset,
            },
          };
        }
        queryOffset = winStart;
        queryLen = winSize;
      }
    }

    const headBytes = base64ToBytes(decoded.headBase64);
    const tailSpec = buildTailSpec(decoded);
    const headLen = Math.max(1, headBytes.byteLength);

    let compiledSql: string;
    let compiledParams: readonly DriverParam[];
    let activeSourceId: string | undefined;

    if (decoded.src === 'key') {
      const rel: RelationRef = { schema: decoded.schema, name: decoded.table };
      const detailRes = await this.executor.getTableDetail(rel, opts);
      if (!detailRes.ok) return detailRes;
      const rowKey = decodeRowKey(decoded.rowKey, rel);
      if (!rowKey) return invalidError('Invalid RowKey in BlobRef');
      const compiled = compileSelectBlobSliceByKey(
        this.dialect,
        detailRes.data,
        rowKey,
        decoded.column,
        queryOffset,
        queryLen,
        headLen,
        tailSpec,
      );
      compiledSql = compiled.sql;
      compiledParams = compiled.params;
    } else {
      if (!decoded.queryRef) return expiredError(origin);
      const source = this.getQuerySource(decoded.queryRef.sourceId);
      if (!source) return expiredError(origin);
      activeSourceId = source.id;
      const compiled = compileSelectBlobSliceFromQuery(
        this.dialect,
        source,
        decoded.queryRef.rowOffset,
        decoded.queryRef.colIndex,
        queryOffset,
        queryLen,
        headLen,
        tailSpec,
      );
      compiledSql = compiled.sql;
      compiledParams = compiled.params;
    }

    const expectFullSha =
      queryOffset === 0 &&
      (queryLen === undefined || queryLen >= decoded.totalBytes) &&
      decoded.sha256 !== null;

    const qRes = await this.executor.query(compiledSql, compiledParams, {
      ...opts,
      maxRows: 1,
      maxHashBytes: expectFullSha ? this.budgets.maxFullHashBytes : 0,
      readOnly: true,
    });
    if (!qRes.ok) return qRes;
    if (qRes.data.rows.length === 0) return expiredError(origin);

    const typeCell = colVal(qRes.data, '__dbv_type');
    if (typeCell !== undefined && typeCell !== 'blob') {
      return expiredError(origin);
    }

    const lenCell = colVal(qRes.data, '__dbv_len');
    const totalBytes = readLengthNumber(lenCell);
    if (totalBytes !== decoded.totalBytes) {
      return expiredError(origin);
    }

    const headCell = colVal(qRes.data, '__dbv_head');
    if (decoded.totalBytes === 0) {
      // node:sqlite returns null for SUBSTR(X'', 1, 1); reject empty string/non-null text
      if (typeof headCell === 'string') return expiredError(origin);
      if (headCell !== null && headCell !== undefined) {
        const gotHead = extractDriverBlobBytes(headCell);
        if (!gotHead || gotHead.byteLength !== 0) return expiredError(origin);
      }
    } else {
      const gotHead = extractDriverBlobBytes(headCell);
      if (!gotHead || !bytesEqual(gotHead, headBytes)) {
        return expiredError(origin);
      }
    }

    if (decoded.tailBase64 && tailSpec) {
      const expectedTail = base64ToBytes(decoded.tailBase64);
      const tailCell = colVal(qRes.data, '__dbv_tail');
      const gotTail = extractDriverBlobBytes(tailCell);
      if (!gotTail || !bytesEqual(gotTail, expectedTail)) {
        return expiredError(origin);
      }
    }

    const chunkCell = colVal(qRes.data, '__dbv_chunk');
    let chunkBytes: Uint8Array;
    if (queryOffset >= totalBytes || queryLen === 0) {
      const extracted = extractDriverBlobBytes(chunkCell);
      chunkBytes = extracted ?? new Uint8Array(0);
    } else {
      const extracted = extractDriverBlobBytes(chunkCell);
      if (!extracted) return expiredError(origin);
      chunkBytes = extracted;
    }

    if (
      decoded.sha256 !== null &&
      queryOffset === 0 &&
      chunkBytes.byteLength === totalBytes
    ) {
      const workerHash =
        chunkCell && typeof chunkCell === 'object' && '$k' in chunkCell && chunkCell.$k === 'blob'
          ? chunkCell.contentHash
          : null;
      const actualHash = workerHash ?? sha256Hex(chunkBytes);
      if (actualHash !== decoded.sha256) {
        return expiredError(origin);
      }
    }

    if (windowKey !== null) {
      this.putLru(windowKey, {
        kind: 'blob',
        byteLength: chunkBytes.byteLength,
        bytes: chunkBytes,
        totalBlobBytes: totalBytes,
        sourceId: activeSourceId,
      });
      const relStart = sliceOffset - queryOffset;
      const outSlice =
        sliceLen !== undefined
          ? chunkBytes.subarray(relStart, relStart + sliceLen)
          : chunkBytes.subarray(relStart);
      return {
        ok: true,
        data: {
          bytesBase64: bytesToBase64(outSlice),
          totalBytes,
          offset: sliceOffset,
        },
      };
    }

    return {
      ok: true,
      data: {
        bytesBase64: bytesToBase64(chunkBytes),
        totalBytes,
        offset: sliceOffset,
      },
    };
  }

  private insertQuerySource(entry: QuerySourceEntry): void {
    while (this.querySources.size >= this.budgets.maxQuerySources) {
      const oldestKey = this.querySources.keys().next().value;
      if (!oldestKey) break;
      this.querySources.delete(oldestKey);
      this.deleteWindowsForSource(oldestKey);
    }
    this.querySources.set(entry.id, entry);
  }

  private getQuerySource(id: string): QuerySourceEntry | undefined {
    const found = this.querySources.get(id);
    if (!found) return undefined;
    this.querySources.delete(id);
    this.querySources.set(id, found);
    return found;
  }

  private deleteWindowsForSource(sourceId: string): void {
    for (const [k, v] of this.lruEntries.entries()) {
      if (v.sourceId === sourceId) {
        this.lruEntries.delete(k);
        this.currentLruBytes -= v.byteLength;
      }
    }
  }

  private putLru(id: string, entry: CacheEntry): string | undefined {
    if (entry.byteLength > this.budgets.maxLruBytes) {
      return undefined;
    }
    const existing = this.lruEntries.get(id);
    if (existing) {
      this.lruEntries.delete(id);
      this.currentLruBytes -= existing.byteLength;
    }
    while (this.currentLruBytes + entry.byteLength > this.budgets.maxLruBytes && this.lruEntries.size > 0) {
      const oldestKey = this.lruEntries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.lruEntries.get(oldestKey);
      this.lruEntries.delete(oldestKey);
      if (oldest) this.currentLruBytes -= oldest.byteLength;
    }
    this.lruEntries.set(id, entry);
    this.currentLruBytes += entry.byteLength;
    return id;
  }

  private getLru(id: string): CacheEntry | undefined {
    const found = this.lruEntries.get(id);
    if (!found) return undefined;
    this.lruEntries.delete(id);
    this.lruEntries.set(id, found);
    return found;
  }
}

export type { SessionError };
