/**
 * Pure formatting, JSON diagnostic, and safe edit-surface routing helpers
 * shared across DataGrid and CellInspector.
 */

import type { CellInput, CellValue, ColumnInfo } from '../../shared/sqlTypes';

export type EditSurfaceTarget = 'inline-input' | 'inspector';

export interface EditSurfaceDecision {
  readonly target: EditSurfaceTarget;
  readonly reason: 'multiline' | 'long-text' | 'truncated-ref' | 'blob' | 'json' | 'scalar';
}

export interface CellFormatAnalysis {
  readonly lineCount: number;
  readonly charCount: number;
  readonly utf8Bytes: number;
  readonly isMultiline: boolean;
  readonly isJson: boolean;
  readonly jsonValid: boolean;
  readonly jsonError?: string;
}

const LONG_TEXT_INLINE_LIMIT = 80;
const textEncoder = new TextEncoder();

export function countTextLines(text: string): number {
  if (text.length === 0) return 1;
  return text.split(/\r\n|\r|\n/).length;
}

function looksLikeJsonContainer(trimmed: string): boolean {
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/**
 * Determines whether a cell should open in the single-line inline <input> or
 * be routed safely to the multiline CellInspector editor.
 */
export function resolveEditSurface(
  value: CellValue,
  opts?: { readonly truncatedInGrid?: boolean },
): EditSurfaceDecision {
  if (value !== null && typeof value === 'object' && '$t' in value) {
    if (value.$t === 'blob') {
      return { target: 'inspector', reason: 'blob' };
    }
    if (value.$t === 'text-truncated') {
      return { target: 'inspector', reason: 'truncated-ref' };
    }
    return { target: 'inline-input', reason: 'scalar' };
  }

  if (typeof value === 'string') {
    if (/[\r\n]/.test(value)) {
      return { target: 'inspector', reason: 'multiline' };
    }
    const trimmed = value.trim();
    if (looksLikeJsonContainer(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          return { target: 'inspector', reason: 'json' };
        }
      } catch {
        // Malformed JSON still goes through long-text check below
      }
    }
    if (value.length > LONG_TEXT_INLINE_LIMIT || opts?.truncatedInGrid) {
      return { target: 'inspector', reason: 'long-text' };
    }
  }

  return { target: 'inline-input', reason: 'scalar' };
}

export function analyzeCellText(text: string): CellFormatAnalysis {
  const lineCount = countTextLines(text);
  const trimmed = text.trim();
  const isJson = looksLikeJsonContainer(trimmed);
  let jsonValid = false;
  let jsonError: string | undefined;

  if (isJson) {
    try {
      JSON.parse(trimmed);
      jsonValid = true;
    } catch (err) {
      jsonValid = false;
      jsonError = err instanceof Error ? err.message : 'Invalid JSON';
    }
  }

  return {
    lineCount,
    charCount: text.length,
    utf8Bytes: textEncoder.encode(text).byteLength,
    isMultiline: /[\r\n]/.test(text),
    isJson,
    jsonValid,
    jsonError,
  };
}

export function tryPrettyJson(
  text: string,
): { readonly ok: true; readonly formatted: string } | { readonly ok: false; readonly error: string } {
  try {
    const parsed = JSON.parse(text.trim());
    return { ok: true, formatted: JSON.stringify(parsed, null, 2) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

export function tryMinifyJson(
  text: string,
): { readonly ok: true; readonly minified: string } | { readonly ok: false; readonly error: string } {
  try {
    const parsed = JSON.parse(text.trim());
    return { ok: true, minified: JSON.stringify(parsed) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

/**
 * Converts a text draft to a typed CellInput while preserving exact newlines
 * and surrounding spaces for TEXT values.
 */
export function parseCellDraftToInput(
  col: ColumnInfo,
  draftText: string,
  expected: CellValue,
  isNull: boolean,
): CellInput {
  if (isNull) return null;
  const trimmed = draftText.trim();
  const typeUpper = col.declaredType.toUpperCase();

  if (typeUpper.includes('INT') && /^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
    return { $t: 'bigint', v: trimmed };
  }
  if (
    /^-?\d+$/.test(trimmed) &&
    expected !== null &&
    typeof expected === 'object' &&
    '$t' in expected &&
    expected.$t === 'bigint'
  ) {
    return { $t: 'bigint', v: trimmed };
  }
  if (
    (typeUpper.includes('REAL') || typeUpper.includes('FLOA') || typeUpper.includes('DOUB')) &&
    trimmed !== '' &&
    Number.isFinite(Number(trimmed))
  ) {
    return Number(trimmed);
  }
  return draftText;
}

export const BLOB_PREVIEW_CHUNK_BYTES = 4096;
export const IMAGE_AUTO_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

export interface BlobSignatureInfo {
  readonly kind:
    | 'png'
    | 'jpeg'
    | 'gif'
    | 'webp'
    | 'bmp'
    | 'ico'
    | 'pdf'
    | 'gzip'
    | 'zip'
    | 'sqlite'
    | 'binary';
  readonly label: string;
  readonly mimeType: string;
  readonly extension: string;
  readonly isPreviewableImage: boolean;
}

export function detectBlobSignature(previewHex: string): BlobSignatureInfo {
  const hex = previewHex.trim().toLowerCase();
  if (hex.startsWith('89504e470d0a1a0a')) {
    return { kind: 'png', label: 'PNG', mimeType: 'image/png', extension: 'png', isPreviewableImage: true };
  }
  if (hex.startsWith('ffd8ff')) {
    return { kind: 'jpeg', label: 'JPEG', mimeType: 'image/jpeg', extension: 'jpg', isPreviewableImage: true };
  }
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) {
    return { kind: 'gif', label: 'GIF', mimeType: 'image/gif', extension: 'gif', isPreviewableImage: true };
  }
  if (hex.length >= 24 && hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') {
    return { kind: 'webp', label: 'WebP', mimeType: 'image/webp', extension: 'webp', isPreviewableImage: true };
  }
  if (hex.startsWith('424d')) {
    return { kind: 'bmp', label: 'BMP', mimeType: 'image/bmp', extension: 'bmp', isPreviewableImage: true };
  }
  if (hex.startsWith('00000100')) {
    return { kind: 'ico', label: 'ICO', mimeType: 'image/x-icon', extension: 'ico', isPreviewableImage: true };
  }
  if (hex.startsWith('255044462d')) {
    return { kind: 'pdf', label: 'PDF', mimeType: 'application/pdf', extension: 'pdf', isPreviewableImage: false };
  }
  if (hex.startsWith('1f8b')) {
    return { kind: 'gzip', label: 'GZIP', mimeType: 'application/gzip', extension: 'gz', isPreviewableImage: false };
  }
  if (hex.startsWith('504b0304') || hex.startsWith('504b0506') || hex.startsWith('504b0708')) {
    return { kind: 'zip', label: 'ZIP', mimeType: 'application/zip', extension: 'zip', isPreviewableImage: false };
  }
  if (hex.startsWith('53514c69746520666f726d6174203300')) {
    return {
      kind: 'sqlite',
      label: 'SQLite',
      mimeType: 'application/vnd.sqlite3',
      extension: 'db',
      isPreviewableImage: false,
    };
  }
  return {
    kind: 'binary',
    label: 'Binary',
    mimeType: 'application/octet-stream',
    extension: 'bin',
    isPreviewableImage: false,
  };
}

export function formatHexDump(bytes: Uint8Array, baseOffset = 0): string {
  const lines: string[] = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const chunk = bytes.subarray(off, off + 16);
    const hex = Array.from(chunk, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(chunk, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${(baseOffset + off).toString(16).padStart(8, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`);
  }
  return lines.join('\n');
}
