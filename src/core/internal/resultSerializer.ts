/**
 * Converts between raw DriverCell/DriverParam values and JSON-safe CellValue/CellInput.
 * Manages durable table-backed CellHandle/BlobRef tokens and a bounded spillover LRU cache.
 */

import type {
  BlobRef,
  CellHandle,
  CellInput,
  CellValue,
  ColumnInfo,
  ExpectedCell,
  RelationRef,
  RowKey,
} from '../../shared/sqlTypes';
import type { DriverCell, DriverParam, InlineLimits } from '../driverPort';
import {
  base64ToBytes,
  base64UrlToUtf8,
  bytesToBase64,
  bytesToHex,
  sha256Hex,
  truncateUtf8,
  utf8Encode,
  utf8ToBase64Url,
} from './portableEncoding';

export const DEFAULT_INLINE_LIMITS: InlineLimits = {
  maxTextBytes: 4096,
  blobPreviewBytes: 32,
};

interface TableBackedRefPayload {
  readonly v: 1;
  readonly src: 'table';
  readonly kind: 'text' | 'blob';
  readonly schema: string;
  readonly table: string;
  readonly rowKey: RowKey;
  readonly column: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly headBase64: string;
}

interface CacheBackedRefPayload {
  readonly v: 1;
  readonly src: 'cache';
  readonly kind: 'text' | 'blob';
  readonly cacheId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly headBase64: string;
}

export type DecodedCellRef = TableBackedRefPayload | CacheBackedRefPayload;

interface CacheEntry {
  readonly kind: 'text' | 'blob';
  readonly byteLength: number;
  readonly text?: string;
  readonly bytes?: Uint8Array;
}

/** Bounded LRU store for ad-hoc query large TEXT and BLOB values (max 8 MB). */
export class LazyHandleStore {
  private readonly maxTotalBytes: number;
  private currentBytes = 0;
  private seq = 0;
  private readonly entries = new Map<string, CacheEntry>();

  constructor(maxTotalBytes = 8 * 1024 * 1024) {
    this.maxTotalBytes = maxTotalBytes;
  }

  putText(text: string, byteLength: number): string {
    const id = `c${++this.seq}`;
    this.insert(id, { kind: 'text', byteLength, text });
    return id;
  }

  putBlob(bytes: Uint8Array): string {
    const id = `c${++this.seq}`;
    this.insert(id, { kind: 'blob', byteLength: bytes.byteLength, bytes });
    return id;
  }

  get(id: string): CacheEntry | undefined {
    const found = this.entries.get(id);
    if (!found) return undefined;
    // Refresh LRU order
    this.entries.delete(id);
    this.entries.set(id, found);
    return found;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }

  private insert(id: string, entry: CacheEntry): void {
    if (entry.byteLength > this.maxTotalBytes) {
      return; // Too large to cache safely; will return HANDLE_EXPIRED if evicted/uncached
    }
    while (this.currentBytes + entry.byteLength > this.maxTotalBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.currentBytes -= oldest.byteLength;
    }
    this.entries.set(id, entry);
    this.currentBytes += entry.byteLength;
  }
}

export function encodeRefPayload(payload: DecodedCellRef): string {
  return utf8ToBase64Url(JSON.stringify(payload));
}

export function decodeRefPayload(token: string): DecodedCellRef | null {
  try {
    const parsed = JSON.parse(base64UrlToUtf8(token)) as Partial<DecodedCellRef>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.v !== 1 ||
      (parsed.src !== 'table' && parsed.src !== 'cache') ||
      (parsed.kind !== 'text' && parsed.kind !== 'blob') ||
      typeof parsed.totalBytes !== 'number' ||
      typeof parsed.sha256 !== 'string' ||
      typeof parsed.headBase64 !== 'string'
    ) {
      return null;
    }
    return parsed as DecodedCellRef;
  } catch {
    return null;
  }
}

/**
 * Clips raw JS/SQLite values inside workers or browser WASM before IPC crossing.
 */
export function shapeRawValueForDriver(
  raw: unknown,
  inlineLimits: InlineLimits | 'unbounded',
  retainSpilloverBytes = 0,
): DriverCell {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'bigint') {
    return raw;
  }

  if (typeof raw === 'number') {
    if (Number.isNaN(raw)) return { $k: 'nan' };
    if (raw === Infinity) return { $k: 'infinity', sign: 1 };
    if (raw === -Infinity) return { $k: 'infinity', sign: -1 };
    return raw;
  }

  if (typeof raw === 'string') {
    if (inlineLimits === 'unbounded') return raw;
    const clipped = truncateUtf8(raw, inlineLimits.maxTextBytes);
    if (!clipped.truncated) return raw;
    const rawBytes = utf8Encode(raw);
    return {
      $k: 'text-truncated',
      preview: clipped.preview,
      totalBytes: clipped.totalBytes,
      contentHash: sha256Hex(rawBytes),
      spilledBody: rawBytes.byteLength <= retainSpilloverBytes ? raw : undefined,
    };
  }

  if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) {
    const bytes = raw instanceof Uint8Array
      ? raw
      : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (inlineLimits === 'unbounded') {
      return {
        $k: 'blob',
        bytes: bytes.byteLength,
        previewHex: bytesToHex(bytes.subarray(0, 32)),
        contentHash: sha256Hex(bytes),
        spilledBody: bytes,
      };
    }
    const previewHex = bytesToHex(bytes.subarray(0, inlineLimits.blobPreviewBytes));
    return {
      $k: 'blob',
      bytes: bytes.byteLength,
      previewHex,
      contentHash: sha256Hex(bytes),
      spilledBody: bytes.byteLength <= retainSpilloverBytes ? new Uint8Array(bytes) : undefined,
    };
  }

  return String(raw);
}

/** Converts a DriverCell into a transport-safe CellValue with handles bound to RowKey or LRU cache. */
export function serializeDriverCell(
  cell: DriverCell,
  context:
    | {
        readonly src: 'table';
        readonly table: RelationRef;
        readonly rowKey: RowKey | null;
        readonly column: string;
        readonly cache: LazyHandleStore;
      }
    | {
        readonly src: 'query';
        readonly cache: LazyHandleStore;
      },
): CellValue {
  if (cell === null) return null;

  if (typeof cell === 'number') {
    if (Number.isNaN(cell)) return { $t: 'nan' };
    if (cell === Infinity) return { $t: 'infinity', sign: 1 };
    if (cell === -Infinity) return { $t: 'infinity', sign: -1 };
    return cell;
  }

  if (typeof cell === 'bigint') {
    if (cell >= BigInt(Number.MIN_SAFE_INTEGER) && cell <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(cell);
    }
    return { $t: 'bigint', v: cell.toString() };
  }

  if (typeof cell === 'string') return cell;

  if (cell.$k === 'nan') return { $t: 'nan' };
  if (cell.$k === 'infinity') return { $t: 'infinity', sign: cell.sign };

  if (cell.$k === 'text-truncated') {
    const headBase64 = bytesToBase64(utf8Encode(cell.preview).subarray(0, 256));
    let token: string;
    if (context.src === 'table' && context.rowKey) {
      token = encodeRefPayload({
        v: 1,
        src: 'table',
        kind: 'text',
        schema: context.table.schema ?? 'main',
        table: context.table.name,
        rowKey: context.rowKey,
        column: context.column,
        totalBytes: cell.totalBytes,
        sha256: cell.contentHash,
        headBase64,
      });
    } else {
      const cacheId =
        cell.spilledBody !== undefined
          ? context.cache.putText(cell.spilledBody, cell.totalBytes)
          : 'evicted';
      token = encodeRefPayload({
        v: 1,
        src: 'cache',
        kind: 'text',
        cacheId,
        totalBytes: cell.totalBytes,
        sha256: cell.contentHash,
        headBase64,
      });
    }
    return {
      $t: 'text-truncated',
      preview: cell.preview,
      totalBytes: cell.totalBytes,
      handle: token as CellHandle,
    };
  }

  // Blob cell
  const headBytes = cell.spilledBody
    ? cell.spilledBody.subarray(0, 256)
    : hexToBytes(cell.previewHex);
  const headBase64 = bytesToBase64(headBytes);
  let token: string;
  if (context.src === 'table' && context.rowKey) {
    token = encodeRefPayload({
      v: 1,
      src: 'table',
      kind: 'blob',
      schema: context.table.schema ?? 'main',
      table: context.table.name,
      rowKey: context.rowKey,
      column: context.column,
      totalBytes: cell.bytes,
      sha256: cell.contentHash,
      headBase64,
    });
  } else {
    const cacheId = cell.spilledBody
      ? context.cache.putBlob(cell.spilledBody)
      : 'evicted';
    token = encodeRefPayload({
      v: 1,
      src: 'cache',
      kind: 'blob',
      cacheId,
      totalBytes: cell.bytes,
      sha256: cell.contentHash,
      headBase64,
    });
  }

  return {
    $t: 'blob',
    bytes: cell.bytes,
    previewHex: cell.previewHex,
    ref: token as BlobRef,
  };
}

function hexToBytes(hex: string): Uint8Array {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function columnPrefersReal(column?: ColumnInfo): boolean {
  if (!column) return false;
  const upper = column.declaredType.toUpperCase();
  return upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB');
}

/**
 * Converts user/protocol CellInput into DriverParam.
 * Explicitly binds safe integers as BigInt when targeting integer/untyped columns
 * so node:sqlite does not fall back to sqlite3_bind_double (REAL).
 */
export function cellInputToDriverParam(
  input: CellInput,
  column?: ColumnInfo,
): DriverParam {
  if (input === null) return null;
  if (typeof input === 'string') return input;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || Number.isNaN(input)) return input;
    if (Number.isInteger(input) && Number.isSafeInteger(input) && !columnPrefersReal(column)) {
      return BigInt(input);
    }
    return input;
  }
  switch (input.$t) {
    case 'bigint':
      return BigInt(input.v);
    case 'nan':
      return Number.NaN;
    case 'infinity':
      return input.sign === 1 ? Infinity : -Infinity;
    case 'blob':
      return base64ToBytes(input.base64);
  }
}

export function isTruncatedRefExpected(
  expected: ExpectedCell,
): expected is
  | { readonly $t: 'text-truncated'; readonly preview: string; readonly totalBytes: number; readonly handle: CellHandle }
  | { readonly $t: 'blob'; readonly bytes: number; readonly previewHex: string; readonly ref: BlobRef } {
  return (
    expected !== null &&
    typeof expected === 'object' &&
    '$t' in expected &&
    (expected.$t === 'text-truncated' || expected.$t === 'blob')
  );
}

/** Converts a DriverCell back into a CellInput (used for lossless Undo inverse values). */
export function driverCellToCellInput(cell: DriverCell): CellInput {
  if (cell === null) return null;
  if (typeof cell === 'bigint') return { $t: 'bigint', v: cell.toString() };
  if (typeof cell === 'number') {
    if (Number.isNaN(cell)) return { $t: 'nan' };
    if (cell === Infinity) return { $t: 'infinity', sign: 1 };
    if (cell === -Infinity) return { $t: 'infinity', sign: -1 };
    return cell;
  }
  if (typeof cell === 'string') return cell;
  if (cell.$k === 'nan') return { $t: 'nan' };
  if (cell.$k === 'infinity') return { $t: 'infinity', sign: cell.sign };
  if (cell.$k === 'text-truncated') {
    if (cell.spilledBody !== undefined) return cell.spilledBody;
    return cell.preview;
  }
  return { $t: 'blob', base64: bytesToBase64(cell.spilledBody ?? new Uint8Array()) };
}

export function sanitizeParamForAudit(param: DriverParam): string {
  if (param === null) return 'NULL';
  if (typeof param === 'bigint') return param.toString();
  if (typeof param === 'number') return String(param);
  if (typeof param === 'string') {
    const json = JSON.stringify(param);
    return json.length > 200 ? `${json.slice(0, 197)}..."` : json;
  }
  return `<BLOB ${param.byteLength} bytes>`;
}
