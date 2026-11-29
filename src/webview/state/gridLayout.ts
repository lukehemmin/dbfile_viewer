/**
 * Pure deep module for variable column widths, smart initial sizing,
 * density presets, individual row resize, and O(log N) prefix-sum virtual windows.
 */

import type { CellValue, ColumnInfo, EditableRow, ReadOnlyRow } from '../../shared/sqlTypes';
import { formatCellDisplay } from './store';

export type GridRow = EditableRow | ReadOnlyRow;

export type RowDensityMode = 'compact' | 'normal' | 'wrap';

export interface PersistedTableLayout {
  readonly colWidths: Readonly<Record<string, number>>;
  readonly rowDensity: RowDensityMode;
  readonly baseRowHeight: number;
}

export interface GridLayoutState {
  readonly colWidths: Readonly<Record<string, number>>;
  readonly rowDensity: RowDensityMode;
  readonly baseRowHeight: number;
  readonly rowHeights: Readonly<Record<string, number>>;
  readonly smartSeeded: boolean;
}

export interface GridLayoutMetrics {
  readonly totalHeight: number;
  readonly rowTopOffsets: Int32Array;
  readonly resolvedRowHeights: Int32Array;
  readonly totalWidth: number;
  readonly colLeftOffsets: Int32Array;
  readonly resolvedColWidths: Int32Array;
}

export interface VirtualWindow extends GridLayoutMetrics {
  readonly startRow: number;
  readonly endRow: number;
  readonly startCol: number;
  readonly endCol: number;
}

export const DEFAULT_COL_WIDTH = 160;
export const MIN_COL_WIDTH = 64;
export const MAX_COL_WIDTH = 640;
export const MIN_AUTOFIT_WIDTH = 72;
export const MAX_AUTOFIT_WIDTH = 480;
export const MAX_SMART_SEED_WIDTH = 320;
export const MIN_ROW_HEIGHT = 24;
export const MAX_ROW_HEIGHT = 320;
export const COMPACT_ROW_HEIGHT = 24;
export const NORMAL_ROW_HEIGHT = 36;
export const MAX_WRAP_ROW_HEIGHT = 112;
export const MAX_WRAP_LINES = 4;
export const HORIZ_VIRTUAL_COL_THRESHOLD = 30;
export const OVERSCAN_ROWS = 20;
export const OVERSCAN_COLS = 5;

const WIDE_CHAR_RE = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uFF01-\uFF60\uFFE0-\uFFE6]/;
const NARROW_TYPE_RE = /(INT|BOOL|BIT|SMALLINT|TINYINT|BIGINT|SERIAL|REAL|FLOAT|DOUBLE|NUMERIC)/i;

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/** Counts display units weighting CJK/fullwidth characters at 2x ASCII width. */
export function estimateDisplayColumns(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  }
  return units;
}

function defaultHeightForDensity(mode: RowDensityMode): number {
  return mode === 'normal' ? NORMAL_ROW_HEIGHT : COMPACT_ROW_HEIGHT;
}

export function createGridLayout(saved?: PersistedTableLayout): GridLayoutState {
  if (!saved) {
    return {
      colWidths: {},
      rowDensity: 'compact',
      baseRowHeight: COMPACT_ROW_HEIGHT,
      rowHeights: {},
      smartSeeded: false,
    };
  }
  return {
    colWidths: { ...saved.colWidths },
    rowDensity: saved.rowDensity,
    baseRowHeight: clamp(saved.baseRowHeight, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT),
    rowHeights: {},
    smartSeeded: Object.keys(saved.colWidths).length > 0,
  };
}

function computeSmartColumnWidth(col: ColumnInfo, sampleRows: readonly GridRow[]): number {
  const headerUnits = estimateDisplayColumns(col.name) + (col.primaryKeyOrder ? 4 : 0);
  let maxCellUnits = 0;
  const sampleCount = Math.min(sampleRows.length, 50);

  for (let i = 0; i < sampleCount; i++) {
    const val = sampleRows[i]?.cells[col.name] ?? null;
    const rawDisplay = formatCellDisplay(val);
    const firstLine = rawDisplay.split(/\r\n|\r|\n/, 1)[0] ?? '';
    const clipped = firstLine.slice(0, 120);
    const u = estimateDisplayColumns(clipped);
    if (u > maxCellUnits) maxCellUnits = u;
  }

  const headerPx = headerUnits * 8 + 32;
  const contentPx = maxCellUnits * 7.5 + 26;
  const isNarrowType = NARROW_TYPE_RE.test(col.declaredType);

  if (isNarrowType && maxCellUnits <= 14) {
    return clamp(Math.max(headerPx, contentPx), MIN_AUTOFIT_WIDTH, 110);
  }
  return clamp(Math.max(headerPx, contentPx, DEFAULT_COL_WIDTH), MIN_AUTOFIT_WIDTH, MAX_SMART_SEED_WIDTH);
}

export function seedSmartColumnWidths(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  sampleRows: readonly GridRow[],
): GridLayoutState {
  const nextWidths: Record<string, number> = { ...state.colWidths };
  for (const col of columns) {
    if (nextWidths[col.name] === undefined) {
      nextWidths[col.name] = computeSmartColumnWidth(col, sampleRows);
    }
  }
  return {
    ...state,
    colWidths: nextWidths,
    smartSeeded: true,
  };
}

export function resizeColumn(
  state: GridLayoutState,
  colName: string,
  widthPx: number,
): GridLayoutState {
  return {
    ...state,
    colWidths: {
      ...state.colWidths,
      [colName]: clamp(widthPx, MIN_COL_WIDTH, MAX_COL_WIDTH),
    },
  };
}

function measureAutoFitWidth(col: ColumnInfo, rows: readonly GridRow[]): number {
  let maxUnits = estimateDisplayColumns(col.name) + (col.primaryKeyOrder ? 4 : 0);
  const limit = Math.min(rows.length, 200);
  for (let i = 0; i < limit; i++) {
    const val = rows[i]?.cells[col.name] ?? null;
    const firstLine = formatCellDisplay(val).split(/\r\n|\r|\n/, 1)[0] ?? '';
    const u = estimateDisplayColumns(firstLine.slice(0, 160));
    if (u > maxUnits) maxUnits = u;
  }
  return clamp(maxUnits * 7.5 + 30, MIN_AUTOFIT_WIDTH, MAX_AUTOFIT_WIDTH);
}

export function autoFitColumn(
  state: GridLayoutState,
  col: ColumnInfo,
  rows: readonly GridRow[],
): GridLayoutState {
  return {
    ...state,
    colWidths: {
      ...state.colWidths,
      [col.name]: measureAutoFitWidth(col, rows),
    },
  };
}

export function autoFitAllColumns(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
): GridLayoutState {
  const nextWidths: Record<string, number> = { ...state.colWidths };
  for (const col of columns) {
    nextWidths[col.name] = measureAutoFitWidth(col, rows);
  }
  return {
    ...state,
    colWidths: nextWidths,
    smartSeeded: true,
  };
}

export function resetColumnWidths(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  sampleRows: readonly GridRow[],
): GridLayoutState {
  return seedSmartColumnWidths(
    {
      ...state,
      colWidths: {},
      smartSeeded: false,
    },
    columns,
    sampleRows,
  );
}

export function setRowDensity(state: GridLayoutState, mode: RowDensityMode): GridLayoutState {
  return {
    ...state,
    rowDensity: mode,
    baseRowHeight: defaultHeightForDensity(mode),
  };
}

export function setBaseRowHeight(state: GridLayoutState, heightPx: number): GridLayoutState {
  return {
    ...state,
    baseRowHeight: clamp(heightPx, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT),
  };
}

export function resizeRow(
  state: GridLayoutState,
  rowKey: string,
  heightPx: number,
): GridLayoutState {
  return {
    ...state,
    rowHeights: {
      ...state.rowHeights,
      [rowKey]: clamp(heightPx, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT),
    },
  };
}

export function resetRowHeight(state: GridLayoutState, rowKey: string): GridLayoutState {
  if (state.rowHeights[rowKey] === undefined) return state;
  const next = { ...state.rowHeights };
  delete next[rowKey];
  return {
    ...state,
    rowHeights: next,
  };
}

function estimateWrappedRowHeight(
  row: GridRow,
  columns: readonly ColumnInfo[],
  colWidths: Int32Array,
  baseHeight: number,
): number {
  let maxLines = 1;
  for (let c = 0; c < columns.length; c++) {
    const col = columns[c]!;
    const val = row.cells[col.name] ?? null;
    if (val === null) continue;
    const text = formatCellDisplay(val);
    const widthPx = colWidths[c] ?? DEFAULT_COL_WIDTH;
    const charsPerLine = Math.max(8, Math.floor((widthPx - 20) / 7.5));
    const segments = text.slice(0, 400).split(/\r\n|\r|\n/);
    let linesForCell = 0;
    for (const seg of segments) {
      const units = Math.max(1, estimateDisplayColumns(seg));
      linesForCell += Math.ceil(units / charsPerLine);
      if (linesForCell >= MAX_WRAP_LINES) break;
    }
    if (linesForCell > maxLines) {
      maxLines = Math.min(MAX_WRAP_LINES, linesForCell);
    }
    if (maxLines >= MAX_WRAP_LINES) break;
  }
  if (maxLines <= 1) return Math.max(MIN_ROW_HEIGHT, baseHeight);
  return Math.min(MAX_WRAP_ROW_HEIGHT, Math.max(baseHeight, maxLines * 18 + 8));
}

/** Finds index i in [0, count - 1] containing coordinate pos via binary search. */
function findStartIndex(offsets: Int32Array, count: number, pos: number): number {
  if (count <= 0) return 0;
  if (pos <= 0) return 0;
  const total = offsets[count] ?? 0;
  if (pos >= total) return Math.max(0, count - 1);

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] ?? 0) <= pos) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/** Finds exclusive end index j in [1, count] covering up to endPos. */
function findEndIndex(offsets: Int32Array, count: number, endPos: number): number {
  if (count <= 0) return 0;
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((offsets[mid] ?? 0) < endPos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return Math.max(1, Math.min(count, lo));
}

export function rowLayoutKey(row: GridRow, rowIndex: number): string {
  return typeof row.key === 'string' ? row.key : `idx:${rowIndex}`;
}

export function isCellTextTruncated(value: CellValue, colWidthPx: number): boolean {
  if (value !== null && typeof value === 'object' && '$t' in value) {
    return value.$t === 'text-truncated';
  }
  if (typeof value !== 'string') return false;
  if (/[\r\n]/.test(value)) return true;
  return estimateDisplayColumns(value) * 7.5 + 24 > colWidthPx;
}

export function precomputeGridMetrics(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
): GridLayoutMetrics {
  const colCount = columns.length;
  const resolvedColWidths = new Int32Array(colCount);
  const colLeftOffsets = new Int32Array(colCount + 1);
  colLeftOffsets[0] = 0;
  for (let c = 0; c < colCount; c++) {
    const w = clamp(state.colWidths[columns[c]!.name] ?? DEFAULT_COL_WIDTH, MIN_COL_WIDTH, MAX_COL_WIDTH);
    resolvedColWidths[c] = w;
    colLeftOffsets[c + 1] = colLeftOffsets[c]! + w;
  }
  const totalWidth = colLeftOffsets[colCount] ?? 0;

  const rowCount = rows.length;
  const resolvedRowHeights = new Int32Array(rowCount);
  const rowTopOffsets = new Int32Array(rowCount + 1);
  rowTopOffsets[0] = 0;

  for (let r = 0; r < rowCount; r++) {
    const row = rows[r]!;
    const rKey = rowLayoutKey(row, r);
    const customHeight = state.rowHeights[rKey];
    const h =
      customHeight !== undefined
        ? clamp(customHeight, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT)
        : state.rowDensity === 'wrap'
          ? estimateWrappedRowHeight(row, columns, resolvedColWidths, state.baseRowHeight)
          : state.baseRowHeight;
    resolvedRowHeights[r] = h;
    rowTopOffsets[r + 1] = rowTopOffsets[r]! + h;
  }
  const totalHeight = rowTopOffsets[rowCount] ?? 0;

  return {
    totalHeight,
    rowTopOffsets,
    resolvedRowHeights,
    totalWidth,
    colLeftOffsets,
    resolvedColWidths,
  };
}

export function sliceVirtualWindow(
  metrics: GridLayoutMetrics,
  colCount: number,
  rowCount: number,
  viewport: {
    readonly scrollTop: number;
    readonly scrollLeft: number;
    readonly width: number;
    readonly height: number;
  },
): VirtualWindow {
  let startCol = 0;
  let endCol = colCount;
  if (colCount > HORIZ_VIRTUAL_COL_THRESHOLD) {
    const visStartCol = findStartIndex(metrics.colLeftOffsets, colCount, viewport.scrollLeft);
    const visEndCol = findEndIndex(metrics.colLeftOffsets, colCount, viewport.scrollLeft + Math.max(1, viewport.width));
    startCol = Math.max(0, visStartCol - OVERSCAN_COLS);
    endCol = Math.min(colCount, visEndCol + OVERSCAN_COLS);
  }

  let startRow = 0;
  let endRow = rowCount;
  if (rowCount > 0) {
    const visStartRow = findStartIndex(metrics.rowTopOffsets, rowCount, viewport.scrollTop);
    const visEndRow = findEndIndex(metrics.rowTopOffsets, rowCount, viewport.scrollTop + Math.max(1, viewport.height));
    startRow = Math.max(0, visStartRow - OVERSCAN_ROWS);
    endRow = Math.min(rowCount, visEndRow + OVERSCAN_ROWS);
  }

  return {
    ...metrics,
    startRow,
    endRow,
    startCol,
    endCol,
  };
}

export function computeVirtualWindow(
  state: GridLayoutState,
  columns: readonly ColumnInfo[],
  rows: readonly GridRow[],
  viewport: {
    readonly scrollTop: number;
    readonly scrollLeft: number;
    readonly width: number;
    readonly height: number;
  },
): VirtualWindow {
  const metrics = precomputeGridMetrics(state, columns, rows);
  return sliceVirtualWindow(metrics, columns.length, rows.length, viewport);
}

export function serializeGridLayout(state: GridLayoutState): PersistedTableLayout {
  return {
    colWidths: { ...state.colWidths },
    rowDensity: state.rowDensity,
    baseRowHeight: state.baseRowHeight,
  };
}

export function restoreGridLayout(raw: unknown): GridLayoutState {
  if (!raw || typeof raw !== 'object') return createGridLayout();
  const rec = raw as Record<string, unknown>;
  const density: RowDensityMode =
    rec.rowDensity === 'compact' || rec.rowDensity === 'normal' || rec.rowDensity === 'wrap'
      ? rec.rowDensity
      : 'compact';
  const baseRowHeight =
    typeof rec.baseRowHeight === 'number' && Number.isFinite(rec.baseRowHeight)
      ? clamp(rec.baseRowHeight, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT)
      : defaultHeightForDensity(density);

  const sanitizedWidths: Record<string, number> = {};
  if (rec.colWidths && typeof rec.colWidths === 'object') {
    for (const [k, v] of Object.entries(rec.colWidths as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        sanitizedWidths[k] = clamp(v, MIN_COL_WIDTH, MAX_COL_WIDTH);
      }
    }
  }

  return createGridLayout({
    colWidths: sanitizedWidths,
    rowDensity: density,
    baseRowHeight,
  });
}
