import { describe, expect, it } from 'vitest';
import type { ColumnInfo } from '../../src/shared/sqlTypes';
import {
  autoFitAllColumns,
  autoFitColumn,
  computeVirtualWindow,
  createGridLayout,
  estimateDisplayColumns,
  type GridRow,
  isCellTextTruncated,
  precomputeGridMetrics,
  resetColumnWidths,
  resizeColumn,
  resizeRow,
  resetRowHeight,
  restoreGridLayout,
  seedSmartColumnWidths,
  serializeGridLayout,
  setBaseRowHeight,
  setRowDensity,
  sliceVirtualWindow,
} from '../../src/webview/state/gridLayout';

const SAMPLE_COLS: readonly ColumnInfo[] = [
  { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKeyOrder: 1, defaultExpr: null },
  { name: 'uuid', declaredType: 'TEXT', nullable: false, primaryKeyOrder: null, defaultExpr: null },
  { name: 'title', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
];

const SAMPLE_ROWS: readonly GridRow[] = [
  {
    key: 'r1' as never,
    cells: {
      id: 1,
      uuid: '44866b76-3e8e-4b53-a0bd-1234567890ab',
      title: 'Plannotator 시도 및 남은 작업 정리 보고서',
    },
  },
  {
    key: 'r2' as never,
    cells: {
      id: 2,
      uuid: 'short',
      title: '첫번째 줄\n두번째 줄\n세번째 줄\n네번째 줄\n다섯번째 줄',
    },
  },
];

describe('GridLayoutModel seam (Seam 5a)', () => {
  it('seeds smart default widths: narrow INTEGER PK and wide CJK/UUID TEXT columns', () => {
    const initial = createGridLayout();
    const seeded = seedSmartColumnWidths(initial, SAMPLE_COLS, SAMPLE_ROWS);

    expect(seeded.smartSeeded).toBe(true);
    expect(seeded.colWidths.id).toBeLessThanOrEqual(110);
    expect(seeded.colWidths.id).toBeGreaterThanOrEqual(72);
    expect(seeded.colWidths.uuid).toBeGreaterThanOrEqual(200);
    expect(seeded.colWidths.uuid).toBeLessThanOrEqual(320);
    expect(seeded.colWidths.title).toBeGreaterThanOrEqual(200);
  });

  it('clamps column drag widths to [64, 640] and auto-fits CJK text wider than ASCII', () => {
    expect(estimateDisplayColumns('abc')).toBe(3);
    expect(estimateDisplayColumns('가나다')).toBe(6);

    let layout = createGridLayout();
    layout = resizeColumn(layout, 'id', 10);
    expect(layout.colWidths.id).toBe(64);
    layout = resizeColumn(layout, 'id', 2000);
    expect(layout.colWidths.id).toBe(640);

    layout = autoFitColumn(layout, SAMPLE_COLS[2]!, SAMPLE_ROWS);
    expect(layout.colWidths.title).toBeGreaterThanOrEqual(220);
    expect(layout.colWidths.title).toBeLessThanOrEqual(480);

    const allFit = autoFitAllColumns(createGridLayout(), SAMPLE_COLS, SAMPLE_ROWS);
    expect(allFit.colWidths.id).toBeLessThan(allFit.colWidths.uuid!);

    const reset = resetColumnWidths(resizeColumn(allFit, 'id', 500), SAMPLE_COLS, SAMPLE_ROWS);
    expect(reset.colWidths.id).toBeLessThanOrEqual(110);
  });

  it('handles row density presets, individual row resize overrides, and reset', () => {
    let layout = seedSmartColumnWidths(createGridLayout(), SAMPLE_COLS, SAMPLE_ROWS);
    expect(layout.rowDensity).toBe('compact');
    expect(layout.baseRowHeight).toBe(24);

    layout = setRowDensity(layout, 'normal');
    expect(layout.baseRowHeight).toBe(36);

    layout = setRowDensity(layout, 'wrap');
    const wrapWin = computeVirtualWindow(layout, SAMPLE_COLS, SAMPLE_ROWS, {
      scrollTop: 0,
      scrollLeft: 0,
      width: 900,
      height: 400,
    });
    expect(wrapWin.resolvedRowHeights[0]).toBeGreaterThanOrEqual(24);
    expect(wrapWin.resolvedRowHeights[1]).toBeGreaterThan(24);
    expect(wrapWin.resolvedRowHeights[1]).toBeLessThanOrEqual(112);

    layout = resizeRow(layout, 'r1', 150);
    expect(layout.rowHeights.r1).toBe(150);
    layout = resizeRow(layout, 'r2', 999);
    expect(layout.rowHeights.r2).toBe(320);

    layout = resetRowHeight(layout, 'r2');
    expect(layout.rowHeights.r2).toBeUndefined();

    layout = setBaseRowHeight(layout, 48);
    expect(layout.baseRowHeight).toBe(48);
  });

  it('computes accurate prefix-sum offsets and binary search virtual window for variable rows and >30 columns', () => {
    const manyCols: ColumnInfo[] = Array.from({ length: 40 }, (_, i) => ({
      name: `c${i}`,
      declaredType: 'TEXT',
      nullable: true,
      primaryKeyOrder: i === 0 ? 1 : null,
      defaultExpr: null,
    }));
    const manyRows: GridRow[] = Array.from({ length: 120 }, (_, i) => ({
      key: `k${i}` as never,
      cells: Object.fromEntries(manyCols.map((c) => [c.name, `${c.name}_${i}`])),
    }));

    let layout = createGridLayout();
    for (let i = 0; i < 40; i++) {
      layout = resizeColumn(layout, `c${i}`, i % 2 === 0 ? 100 : 200);
    }
    layout = resizeRow(layout, 'k0', 100);
    layout = resizeRow(layout, 'k50', 200);

    const win = computeVirtualWindow(layout, manyCols, manyRows, {
      scrollTop: 1500,
      scrollLeft: 1800,
      width: 600,
      height: 300,
    });

    expect(win.rowTopOffsets).toBeInstanceOf(Int32Array);
    expect(win.rowTopOffsets).toHaveLength(121);
    expect(win.rowTopOffsets[0]).toBe(0);
    expect(win.rowTopOffsets[1]).toBe(100);
    expect(win.totalHeight).toBe(win.rowTopOffsets[120]);
    expect(win.startRow).toBeGreaterThan(0);
    expect(win.endRow).toBeLessThanOrEqual(120);

    expect(win.colLeftOffsets).toBeInstanceOf(Int32Array);
    expect(win.colLeftOffsets).toHaveLength(41);
    expect(win.colLeftOffsets[2]).toBe(300);
    expect(win.totalWidth).toBe(win.colLeftOffsets[40]);
    expect(win.startCol).toBeGreaterThan(0);
    expect(win.endCol).toBeLessThanOrEqual(40);

    const metrics = precomputeGridMetrics(layout, manyCols, manyRows);
    const wTop = sliceVirtualWindow(metrics, manyCols.length, manyRows.length, {
      scrollTop: 0,
      scrollLeft: 0,
      width: 600,
      height: 300,
    });
    const wMid = sliceVirtualWindow(metrics, manyCols.length, manyRows.length, {
      scrollTop: 1500,
      scrollLeft: 1800,
      width: 600,
      height: 300,
    });
    expect(wTop.rowTopOffsets).toBe(metrics.rowTopOffsets);
    expect(wMid.rowTopOffsets).toBe(metrics.rowTopOffsets);
    expect(wMid.startRow).toBe(win.startRow);
    expect(wMid.endRow).toBe(win.endRow);
  });

  it('computes isCellTextTruncated consistently across value kinds and column widths', () => {
    expect(isCellTextTruncated(null, 100)).toBe(false);
    expect(isCellTextTruncated('short', 120)).toBe(false);
    expect(isCellTextTruncated('a\nb', 400)).toBe(true);
    expect(isCellTextTruncated('x'.repeat(30), 80)).toBe(true);
    expect(
      isCellTextTruncated({ $t: 'text-truncated', preview: 'hi', totalBytes: 5000, handle: 'h1' as never }, 400),
    ).toBe(true);
    expect(
      isCellTextTruncated({ $t: 'blob', bytes: 1024, previewHex: '00', ref: 'r1' as never }, 80),
    ).toBe(false);
  });

  it('serializes and safely restores persisted layout while rejecting invalid input', () => {
    let layout = setRowDensity(resizeColumn(createGridLayout(), 'title', 310), 'normal');
    const serialized = serializeGridLayout(layout);
    const restored = restoreGridLayout(serialized);
    expect(restored.colWidths.title).toBe(310);
    expect(restored.rowDensity).toBe('normal');
    expect(restored.baseRowHeight).toBe(36);

    const malformed = restoreGridLayout({ colWidths: { bad: 'nope', tiny: 5 }, rowDensity: 'unknown', baseRowHeight: 9999 });
    expect(malformed.rowDensity).toBe('compact');
    expect(malformed.baseRowHeight).toBe(320);
    expect(malformed.colWidths.tiny).toBe(64);
    expect(malformed.colWidths.bad).toBeUndefined();
  });
});
