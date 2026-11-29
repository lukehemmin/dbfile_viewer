/**
 * Converts between raw DriverCell/DriverParam values and JSON-safe CellValue/CellInput.
 * Manages v2 CellReference payload encoding and fingerprint extraction without storing lazy caches here.
 */

import type {
  CellHandle,
  CellInput,
  CellValue,
  ColumnInfo,
  ExpectedCell,
  RowKey,
  BlobRef,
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

export interface CellFingerprint {
  readonly kind: 'text' | 'blob';
  readonly totalBytes: number;
  readonly headBase64: string;
  readonly tailBase64?: string;
  readonly sha256: string | null;
}

export interface KeyBackedRefPayload {
  readonly v: 2;
  readonly src: 'key';
  readonly kind: 'text' | 'blob';
  readonly schema: string;
  readonly table: string;
  readonly rowKey: RowKey;
  readonly column: string;
  readonly totalBytes: number;
  readonly sha256: string | null;
  readonly headBase64: string;
  readonly tailBase64?: string;
}

export interface QueryRefCoords {
  readonly sourceId: string;
  readonly rowOffset: number;
  readonly colIndex: number;
}

export interface QueryBackedRefPayload {
  readonly v: 2;
  readonly src: 'query';
  readonly origin: 'table-view' | 'sql-query';
  readonly kind: 'text' | 'blob';
  readonly cacheId?: string;
  readonly queryRef?: QueryRefCoords;
  readonly totalBytes: number;
  readonly sha256: string | null;
  readonly headBase64: string;
  readonly tailBase64?: string;
}

export type DecodedCellRef = KeyBackedRefPayload | QueryBackedRefPayload;

export function encodeRefPayload(payload: DecodedCellRef): string {
  return utf8ToBase64Url(JSON.stringify(payload));
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isValidBase64(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  try {
    base64ToBytes(val);
    return true;
  } catch {
    return false;
  }
}

export function decodeRefPayload(token: string): DecodedCellRef | null {
  try {
    const parsed = JSON.parse(base64UrlToUtf8(token)) as Record<string, unknown> | null;
    if (typeof parsed !== 'object' || parsed === null || parsed.v !== 2) {
      return null;
    }
    if (parsed.kind !== 'text' && parsed.kind !== 'blob') return null;
    if (
      typeof parsed.totalBytes !== 'number' ||
      !Number.isSafeInteger(parsed.totalBytes) ||
      parsed.totalBytes < 0
    ) {
      return null;
    }
    if (
      parsed.sha256 !== null &&
      !(typeof parsed.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(parsed.sha256))
    ) {
      return null;
    }
    if (!isValidBase64(parsed.headBase64)) return null;
    if (parsed.tailBase64 !== undefined && !isValidBase64(parsed.tailBase64)) return null;

    if (parsed.src === 'key') {
      if (
        !isNonEmptyString(parsed.schema) ||
        !isNonEmptyString(parsed.table) ||
        !isNonEmptyString(parsed.rowKey) ||
        !isNonEmptyString(parsed.column)
      ) {
        return null;
      }
      return parsed as unknown as KeyBackedRefPayload;
    }

    if (parsed.src === 'query') {
      if (parsed.origin !== 'table-view' && parsed.origin !== 'sql-query') return null;
      if (parsed.cacheId !== undefined && !isNonEmptyString(parsed.cacheId)) return null;
      if (parsed.queryRef !== undefined) {
        if (typeof parsed.queryRef !== 'object' || parsed.queryRef === null) return null;
        const qr = parsed.queryRef as Record<string, unknown>;
        if (
          !isNonEmptyString(qr.sourceId) ||
          typeof qr.rowOffset !== 'number' ||
          !Number.isSafeInteger(qr.rowOffset) ||
          qr.rowOffset < 0 ||
          typeof qr.colIndex !== 'number' ||
          !Number.isSafeInteger(qr.colIndex) ||
          qr.colIndex < 0
        ) {
          return null;
        }
      }
      return parsed as unknown as QueryBackedRefPayload;
    }

    return null;
  } catch {
    return null;
  }
}

export function extractCellFingerprint(token: string): CellFingerprint | null {
  const decoded = decodeRefPayload(token);
  if (!decoded) return null;
  return {
    kind: decoded.kind,
    totalBytes: decoded.totalBytes,
    headBase64: decoded.headBase64,
    tailBase64: decoded.tailBase64,
    sha256: decoded.sha256,
  };
}

/**
 * Clips raw JS/SQLite values inside workers or browser WASM before IPC crossing.
 */
export function shapeRawValueForDriver(
  raw: unknown,
  inlineLimits: InlineLimits | 'unbounded',
  retainSpilloverBytes = 0,
  maxHashBytes = 4 * 1024 * 1024,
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
    const headByteLen = utf8Encode(clipped.preview).byteLength;
    const tailLen = rawBytes.byteLength > headByteLen ? Math.min(32, rawBytes.byteLength - headByteLen) : 0;
    const tailBase64 =
      tailLen > 0 ? bytesToBase64(rawBytes.subarray(rawBytes.byteLength - tailLen)) : undefined;
    return {
      $k: 'text-truncated',
      preview: clipped.preview,
      totalBytes: clipped.totalBytes,
      contentHash: rawBytes.byteLength <= maxHashBytes ? sha256Hex(rawBytes) : null,
      tailBase64,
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
        contentHash: bytes.byteLength <= maxHashBytes ? sha256Hex(bytes) : null,
        spilledBody: bytes,
      };
    }
    const previewSlice = bytes.subarray(0, inlineLimits.blobPreviewBytes);
    const previewHex = bytesToHex(previewSlice);
    const tailLen =
      bytes.byteLength > previewSlice.byteLength
        ? Math.min(32, bytes.byteLength - previewSlice.byteLength)
        : 0;
    const tailBase64 =
      tailLen > 0 ? bytesToBase64(bytes.subarray(bytes.byteLength - tailLen)) : undefined;
    return {
      $k: 'blob',
      bytes: bytes.byteLength,
      previewHex,
      contentHash: bytes.byteLength <= maxHashBytes ? sha256Hex(bytes) : null,
      tailBase64,
      spilledBody: bytes.byteLength <= retainSpilloverBytes ? new Uint8Array(bytes) : undefined,
    };
  }

  return String(raw);
}

/** Converts scalar DriverCell values without lazy cache registration. */
export function driverScalarToCellValue(
  cell: Exclude<DriverCell, { readonly $k: 'text-truncated' } | { readonly $k: 'blob' }>,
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
  return { $t: 'infinity', sign: cell.sign };
}

/** Converts unbounded/export DriverCell rows into display/export CellValues without minting lazy handles. */
export function serializeExportCell(cell: DriverCell): CellValue {
  if (cell !== null && typeof cell === 'object' && (cell.$k === 'text-truncated' || cell.$k === 'blob')) {
    if (cell.$k === 'text-truncated') {
      return {
        $t: 'text-truncated',
        preview: cell.spilledBody ?? cell.preview,
        totalBytes: cell.totalBytes,
        handle: '' as CellHandle,
      };
    }
    return {
      $t: 'blob',
      bytes: cell.bytes,
      previewHex: cell.previewHex,
      ref: '' as BlobRef,
    };
  }
  return driverScalarToCellValue(cell);
}

export function resolveColumnSpilloverLimit(
  colName: string,
  retainSpilloverBytes = 0,
  retainSpilloverColumns?: readonly string[],
): number {
  if (retainSpilloverBytes <= 0) return 0;
  if (retainSpilloverColumns === undefined) return retainSpilloverBytes;
  return retainSpilloverColumns.includes(colName) ? retainSpilloverBytes : 0;
}

export function hexToBytes(hex: string): Uint8Array {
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
  if (expected === null || typeof expected !== 'object' || !('$t' in expected)) {
    return false;
  }
  if (expected.$t === 'text-truncated') {
    return 'handle' in expected && typeof expected.handle === 'string';
  }
  if (expected.$t === 'blob') {
    return 'ref' in expected && typeof expected.ref === 'string';
  }
  return false;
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
