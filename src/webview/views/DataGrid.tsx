import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  CellInput,
  CellValue,
  ColumnInfo,
  FilterOp,
  FilterSpec,
  SortSpec,
  TablePage,
} from '../../shared/sqlTypes';
import {
  countTextLines,
  detectBlobSignature,
  parseCellDraftToInput,
  resolveEditSurface,
} from '../state/cellValueFormat';
import {
  autoFitAllColumns,
  autoFitColumn,
  createGridLayout,
  type GridLayoutState,
  HORIZ_VIRTUAL_COL_THRESHOLD,
  isCellTextTruncated,
  precomputeGridMetrics,
  resetColumnWidths,
  resetRowHeight,
  resizeColumn,
  resizeRow,
  type RowDensityMode,
  rowLayoutKey,
  seedSmartColumnWidths,
  setBaseRowHeight,
  setRowDensity,
  sliceVirtualWindow,
} from '../state/gridLayout';
import {
  buildSqlLiteralForUpdate,
  cellValueMatchesSearch,
  formatByteSize,
  formatCellDisplay,
  type InlineEditDraft,
} from '../state/store';

const GUTTER_WIDTH = 38;
const HOVER_PREVIEW_DELAY_MS = 300;
const HOVER_PREVIEW_MAX_CHARS = 1000;
const HOVER_PREVIEW_MAX_LINES = 10;

const FILTER_OP_LABELS: Readonly<Record<FilterOp, string>> = {
  eq: '=',
  neq: '≠',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  contains: 'contains',
  startsWith: 'starts with',
  isNull: 'is null',
  isNotNull: 'is not null',
};

export interface InspectorOpenRequest {
  readonly rowIndex: number;
  readonly rowKey: string | null;
  readonly col: ColumnInfo;
  readonly value: CellValue;
  readonly startEditing?: boolean;
  readonly initialDraftText?: string;
}

export interface CellFocusNotification {
  readonly rowIndex: number;
  readonly rowKey: string | null;
  readonly col: ColumnInfo;
  readonly value: CellValue;
}

interface DataGridProps {
  readonly tabId: string;
  readonly page: TablePage | null;
  readonly loading: boolean;
  readonly errorMessage: string | null;
  readonly canEditSession: boolean;
  readonly sort: readonly SortSpec[];
  readonly filters: readonly FilterSpec[];
  readonly hiddenColumns: readonly string[];
  readonly selectedKeys: readonly string[];
  readonly searchText: string;
  readonly searchOpen: boolean;
  readonly inlineEdit: InlineEditDraft | null;
  readonly layout?: GridLayoutState;
  readonly onLayoutChange?: (next: GridLayoutState) => void;
  readonly inspectorOpen?: boolean;
  readonly inspectedCellKey?: string | null;
  readonly onToggleInspector?: () => void;
  readonly onToggleSort: (column: string) => void;
  readonly onClearSort: () => void;
  readonly onAddFilter: (filter: FilterSpec) => void;
  readonly onRemoveFilter: (index: number) => void;
  readonly onToggleHideColumn: (column: string) => void;
  readonly onShowAllColumns: () => void;
  readonly onToggleRowSelect: (rowKey: string) => void;
  readonly onToggleSelectAll: (allKeys: readonly string[]) => void;
  readonly onStartEdit: (draft: InlineEditDraft) => void;
  readonly onChangeDraft: (nextText: string, asNull: boolean) => void;
  readonly onCommitEdit: (nextInput: CellInput) => void;
  readonly onCancelEdit: () => void;
  readonly onSetNullCell: (rowKey: string, colName: string, expected: CellValue) => void;
  readonly onInspectCell?: (column: string, value: CellValue) => void;
  readonly onOpenCellInspector?: (req: InspectorOpenRequest) => void;
  readonly onFocusCellChange?: (req: CellFocusNotification) => void;
  readonly onCopyText: (text: string) => void;
  readonly onGenerateUpdateSql: (sql: string) => void;
  readonly onOpenAddRow: () => void;
  readonly onSearchChange: (text: string) => void;
  readonly onCloseSearch: () => void;
  readonly onNotifyReadOnlyAttempt: () => void;
}

function valueTypeTag(val: CellValue): string | null {
  return val !== null && typeof val === 'object' && '$t' in val ? val.$t : null;
}

function isNumericCell(val: CellValue): boolean {
  return (
    typeof val === 'number' ||
    (val !== null && valueTypeTag(val) === 'bigint')
  );
}

function buildHoverPreviewText(val: CellValue): string {
  const raw =
    val !== null && typeof val === 'object' && '$t' in val && val.$t === 'text-truncated'
      ? `${val.preview}\n… (총 ${formatByteSize(val.totalBytes)} — 클릭하여 인스펙터에서 전문 보기)`
      : formatCellDisplay(val);
  const lines = raw.split(/\r\n|\r|\n/);
  const clippedLines = lines.slice(0, HOVER_PREVIEW_MAX_LINES).join('\n');
  const sliced = clippedLines.slice(0, HOVER_PREVIEW_MAX_CHARS);
  if (lines.length > HOVER_PREVIEW_MAX_LINES || clippedLines.length > HOVER_PREVIEW_MAX_CHARS) {
    return `${sliced}…`;
  }
  return sliced;
}

export function DataGrid(props: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportH, setViewportH] = useState(480);
  const [viewportW, setViewportW] = useState(900);
  const [focusedCell, setFocusedCell] = useState<{ readonly row: number; readonly col: number }>({
    row: 0,
    col: 0,
  });

  const [internalLayout, setInternalLayout] = useState<GridLayoutState>(
    () => props.layout ?? createGridLayout(),
  );
  const layout = props.layout && props.onLayoutChange ? props.layout : internalLayout;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const updateLayout = (next: GridLayoutState) => {
    layoutRef.current = next;
    if (props.onLayoutChange) {
      props.onLayoutChange(next);
    }
    if (!(props.layout && props.onLayoutChange)) {
      setInternalLayout(next);
    }
  };

  const [filterOpen, setFilterOpen] = useState(false);
  const [filterCol, setFilterCol] = useState('');
  const [filterOp, setFilterOp] = useState<FilterOp>('contains');
  const [filterVal, setFilterVal] = useState('');

  const [headerMenu, setHeaderMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly col: string;
  } | null>(null);

  const [cellMenu, setCellMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly rowIdx: number;
    readonly col: ColumnInfo;
    readonly value: CellValue;
    readonly rowKey: string | null;
    readonly rowCells: Readonly<Record<string, CellValue>>;
  } | null>(null);

  const [hoverPreview, setHoverPreview] = useState<{
    readonly x: number;
    readonly y: number;
    readonly text: string;
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const suppressSortClickUntilRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const clearHoverPreview = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverPreview(null);
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // Seed smart column widths on initial page load unless already seeded/restored
  useEffect(() => {
    if (props.page && !layout.smartSeeded) {
      updateLayout(seedSmartColumnWidths(layout, props.page.columns, props.page.rows));
    }
  }, [props.tabId, props.page?.table.name, props.page?.columns, props.page?.rows, layout.smartSeeded]);

  const visibleColumns = useMemo(() => {
    if (!props.page) return [];
    const hidden = new Set(props.hiddenColumns);
    return props.page.columns.filter((c) => !hidden.has(c.name));
  }, [props.page, props.hiddenColumns]);

  const rows = props.page?.rows ?? [];

  const gridMetrics = useMemo(
    () => precomputeGridMetrics(layout, visibleColumns, rows),
    [layout, visibleColumns, rows],
  );

  const win = useMemo(
    () =>
      sliceVirtualWindow(gridMetrics, visibleColumns.length, rows.length, {
        scrollTop,
        scrollLeft,
        width: viewportW,
        height: viewportH,
      }),
    [gridMetrics, visibleColumns.length, rows.length, scrollTop, scrollLeft, viewportW, viewportH],
  );

  const useHorizVirtual = visibleColumns.length > HORIZ_VIRTUAL_COL_THRESHOLD;
  const renderedCols = visibleColumns.slice(win.startCol, win.endCol);
  const totalGridWidth = GUTTER_WIDTH + win.totalWidth;

  const handleScroll = (e: Event) => {
    clearHoverPreview();
    const el = e.currentTarget as HTMLDivElement;
    setScrollTop(el.scrollTop);
    setScrollLeft(el.scrollLeft);
    setViewportH(el.clientHeight || 480);
    setViewportW(el.clientWidth || 900);
  };

  if (props.errorMessage) {
    return (
      <div class="grid-empty-state" role="alert">
        <p class="error-text">{props.errorMessage}</p>
      </div>
    );
  }

  if (props.loading && !props.page) {
    return (
      <div class="grid-skeleton" aria-busy="true" aria-label="데이터 불러오는 중">
        {Array.from({ length: 5 }).map((_, idx) => (
          <div class="skeleton-row" key={idx} />
        ))}
      </div>
    );
  }

  if (!props.page) {
    return <div class="grid-empty-state">좌측 트리에서 테이블을 선택하세요.</div>;
  }

  const page = props.page;
  const tableEditable = page.editable && props.canEditSession;
  const allRowKeys = page.editable ? page.rows.map((r) => r.key) : [];
  const selectedSet = new Set(props.selectedKeys);

  const openInspectorForCell = (req: InspectorOpenRequest) => {
    clearHoverPreview();
    if (props.onOpenCellInspector) {
      props.onOpenCellInspector(req);
    } else {
      props.onInspectCell?.(req.col.name, req.value);
    }
  };

  const moveFocus = (nextRow: number, nextCol: number) => {
    setFocusedCell({ row: nextRow, col: nextCol });
    const targetRow = rows[nextRow];
    const targetCol = visibleColumns[nextCol];
    if (targetRow && targetCol && props.onFocusCellChange) {
      props.onFocusCellChange({
        rowIndex: nextRow,
        rowKey: typeof targetRow.key === 'string' ? targetRow.key : null,
        col: targetCol,
        value: targetRow.cells[targetCol.name] ?? null,
      });
    }
  };

  const beginEditAtCell = (
    rowIndex: number,
    col: ColumnInfo,
    colIdx: number,
    rowKey: string | null,
    val: CellValue,
    forceInspector = false,
  ) => {
    const colWidthPx = win.resolvedColWidths[colIdx] ?? 160;
    const truncatedInGrid = isCellTextTruncated(val, colWidthPx);
    const decision = resolveEditSurface(val, { truncatedInGrid });

    if (!page.editable) {
      if (forceInspector || decision.target === 'inspector') {
        openInspectorForCell({ rowIndex, rowKey: null, col, value: val, startEditing: false });
      }
      return;
    }

    if (!props.canEditSession) {
      props.onNotifyReadOnlyAttempt();
      return;
    }

    if (rowKey === null) return;

    if (forceInspector || decision.target === 'inspector') {
      openInspectorForCell({ rowIndex, rowKey, col, value: val, startEditing: true });
      return;
    }

    props.onStartEdit({
      tabId: props.tabId,
      rowIndex,
      colName: col.name,
      rowKey,
      expected: val,
      draftText: val === null ? '' : formatCellDisplay(val),
      isNull: val === null,
    });
  };

  const attachDragListeners = (onMove: (ev: MouseEvent) => void, onDone?: () => void) => {
    dragCleanupRef.current?.();
    const onUp = () => {
      cleanup();
      onDone?.();
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const startColumnResize = (e: MouseEvent, colName: string, initialWidth: number) => {
    e.preventDefault();
    e.stopPropagation();
    clearHoverPreview();
    const startX = e.clientX;
    let dragged = false;

    attachDragListeners(
      (ev: MouseEvent) => {
        if (Math.abs(ev.clientX - startX) >= 2) dragged = true;
        updateLayout(resizeColumn(layoutRef.current, colName, initialWidth + (ev.clientX - startX)));
      },
      () => {
        if (dragged) {
          suppressSortClickUntilRef.current = Date.now() + 250;
        }
      },
    );
  };

  const startRowResize = (e: MouseEvent, rKey: string, initialHeight: number) => {
    e.preventDefault();
    e.stopPropagation();
    clearHoverPreview();
    const startY = e.clientY;
    const applyGlobal = e.shiftKey;

    attachDragListeners((ev: MouseEvent) => {
      const nextHeight = initialHeight + (ev.clientY - startY);
      if (applyGlobal) {
        updateLayout(setBaseRowHeight(layoutRef.current, nextHeight));
      } else {
        updateLayout(resizeRow(layoutRef.current, rKey, nextHeight));
      }
    });
  };

  const handleGridKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      clearHoverPreview();
      return;
    }
    if (props.inlineEdit) return;
    const maxRow = Math.max(0, rows.length - 1);
    const maxCol = Math.max(0, visibleColumns.length - 1);
    let nextRow = focusedCell.row;
    let nextCol = focusedCell.col;

    switch (e.key) {
      case 'ArrowDown':
        nextRow = Math.min(maxRow, focusedCell.row + 1);
        break;
      case 'ArrowUp':
        nextRow = Math.max(0, focusedCell.row - 1);
        break;
      case 'ArrowRight':
      case 'Tab':
        nextCol = Math.min(maxCol, focusedCell.col + 1);
        break;
      case 'ArrowLeft':
        nextCol = Math.max(0, focusedCell.col - 1);
        break;
      case 'Home':
        nextCol = 0;
        break;
      case 'End':
        nextCol = maxCol;
        break;
      case ' ': {
        const r = rows[focusedCell.row];
        const c = visibleColumns[focusedCell.col];
        if (r && c) {
          e.preventDefault();
          const rowKey = typeof r.key === 'string' ? r.key : null;
          const cellKey = `${props.tabId}|${rowKey ?? focusedCell.row}|${c.name}`;
          if (props.inspectorOpen && props.inspectedCellKey === cellKey && props.onToggleInspector) {
            props.onToggleInspector();
          } else {
            openInspectorForCell({
              rowIndex: focusedCell.row,
              rowKey,
              col: c,
              value: r.cells[c.name] ?? null,
              startEditing: false,
            });
          }
        }
        return;
      }
      case 'Enter': {
        const targetRow = rows[focusedCell.row];
        const targetCol = visibleColumns[focusedCell.col];
        if (targetRow && targetCol && page.editable) {
          e.preventDefault();
          beginEditAtCell(
            focusedCell.row,
            targetCol,
            focusedCell.col,
            typeof targetRow.key === 'string' ? targetRow.key : null,
            targetRow.cells[targetCol.name] ?? null,
            e.shiftKey,
          );
          return;
        }
        if (targetRow && targetCol && e.shiftKey) {
          e.preventDefault();
          openInspectorForCell({
            rowIndex: focusedCell.row,
            rowKey: null,
            col: targetCol,
            value: targetRow.cells[targetCol.name] ?? null,
            startEditing: false,
          });
          return;
        }
        nextRow = Math.min(maxRow, focusedCell.row + 1);
        break;
      }
      case 'C':
      case 'c':
        if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
          const r = rows[focusedCell.row];
          const c = visibleColumns[focusedCell.col];
          if (r && c) {
            e.preventDefault();
            props.onCopyText(formatCellDisplay(r.cells[c.name] ?? null));
          }
        }
        return;
      default:
        return;
    }

    e.preventDefault();
    moveFocus(nextRow, nextCol);
  };

  const submitNewFilter = (e: Event) => {
    e.preventDefault();
    const targetCol = filterCol || visibleColumns[0]?.name || '';
    if (!targetCol) return;
    if (filterOp === 'isNull' || filterOp === 'isNotNull') {
      props.onAddFilter({ column: targetCol, op: filterOp });
    } else {
      props.onAddFilter({ column: targetCol, op: filterOp, value: filterVal });
    }
    setFilterVal('');
    setFilterOpen(false);
  };

  const scheduleCellHoverPreview = (e: MouseEvent, val: CellValue, truncated: boolean) => {
    clearHoverPreview();
    if (!truncated) return;
    const x = e.clientX;
    const y = e.clientY;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverPreview({ x, y, text: buildHoverPreviewText(val) });
    }, HOVER_PREVIEW_DELAY_MS);
  };

  const densityOptions: readonly { readonly mode: RowDensityMode; readonly label: string }[] = [
    { mode: 'compact', label: 'Compact' },
    { mode: 'normal', label: 'Normal' },
    { mode: 'wrap', label: 'Wrap' },
  ];

  return (
    <div
      class="grid-wrapper"
      onClick={() => {
        if (headerMenu) setHeaderMenu(null);
        if (cellMenu) setCellMenu(null);
      }}
      onMouseDown={() => clearHoverPreview()}
    >
      {/* Filter chips, hidden columns, row density & inspector controls */}
      <div class="grid-filter-bar">
        <div class="filter-bar-left">
          {props.filters.map((f, idx) => (
            <span class="filter-chip" key={`${f.column}-${f.op}-${idx}`}>
              <span>
                {f.column} {FILTER_OP_LABELS[f.op]}{' '}
                {f.op !== 'isNull' && f.op !== 'isNotNull' ? `"${String(f.value ?? '')}"` : ''}
              </span>
              <button
                type="button"
                class="chip-close"
                aria-label="필터 제거"
                onClick={() => props.onRemoveFilter(idx)}
              >
                ×
              </button>
            </span>
          ))}
          <button
            type="button"
            class="btn-secondary btn-small"
            onClick={() => {
              setFilterCol(visibleColumns[0]?.name ?? '');
              setFilterOpen((prev) => !prev);
            }}
          >
            + 필터
          </button>
          {props.hiddenColumns.length > 0 ? (
            <button type="button" class="btn-secondary btn-small" onClick={props.onShowAllColumns}>
              숨긴 컬럼 모두 표시 ({props.hiddenColumns.length})
            </button>
          ) : null}
          {props.searchOpen ? (
            <div class="inline-search-box">
              <input
                type="search"
                class="input-control input-small"
                placeholder="현재 페이지 검색…"
                value={props.searchText}
                onInput={(e) => props.onSearchChange((e.target as HTMLInputElement).value)}
                autoFocus
              />
              <button type="button" class="btn-small" onClick={props.onCloseSearch}>
                닫기
              </button>
            </div>
          ) : null}
        </div>

        <div class="filter-bar-right">
          <div class="density-group" role="group" aria-label="행 보기 밀도">
            {densityOptions.map((opt) => (
              <button
                key={opt.mode}
                type="button"
                class={`btn-small density-btn ${layout.rowDensity === opt.mode ? 'is-toggled' : ''}`}
                aria-pressed={layout.rowDensity === opt.mode}
                onClick={() => updateLayout(setRowDensity(layout, opt.mode))}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            class="btn-secondary btn-small"
            title="모든 열 너비 자동 맞춤"
            onClick={() => updateLayout(autoFitAllColumns(layout, visibleColumns, rows))}
          >
            자동 맞춤
          </button>
          {props.onToggleInspector ? (
            <button
              type="button"
              class={`btn-secondary btn-small ${props.inspectorOpen ? 'is-toggled' : ''}`}
              aria-pressed={Boolean(props.inspectorOpen)}
              title="셀 인스펙터 열기/닫기 (Alt+I)"
              onClick={props.onToggleInspector}
            >
              인스펙터
            </button>
          ) : null}
        </div>
      </div>

      {filterOpen ? (
        <form class="filter-popover" onSubmit={submitNewFilter}>
          <select
            class="input-control"
            value={filterCol || visibleColumns[0]?.name || ''}
            onChange={(e) => setFilterCol((e.target as HTMLSelectElement).value)}
          >
            {page.columns.map((c) => (
              <option value={c.name} key={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            class="input-control"
            value={filterOp}
            onChange={(e) => setFilterOp((e.target as HTMLSelectElement).value as FilterOp)}
          >
            {(Object.keys(FILTER_OP_LABELS) as FilterOp[]).map((op) => (
              <option value={op} key={op}>
                {FILTER_OP_LABELS[op]}
              </option>
            ))}
          </select>
          {filterOp !== 'isNull' && filterOp !== 'isNotNull' ? (
            <input
              type="text"
              class="input-control"
              placeholder="값…"
              value={filterVal}
              onInput={(e) => setFilterVal((e.target as HTMLInputElement).value)}
            />
          ) : null}
          <button type="submit" class="btn-primary btn-small">
            적용 (AND)
          </button>
        </form>
      ) : null}

      {/* Virtualized Data Grid */}
      <div
        ref={scrollRef}
        class="grid-scroll-container"
        role="grid"
        aria-rowcount={rows.length}
        aria-colcount={visibleColumns.length}
        tabIndex={0}
        onScroll={handleScroll}
        onKeyDown={handleGridKeyDown}
        onMouseLeave={clearHoverPreview}
      >
        <div
          class="grid-header"
          role="row"
          style={{ minWidth: `${totalGridWidth}px` }}
        >
          <div class="grid-cell grid-gutter-col">
            {page.editable ? (
              <input
                type="checkbox"
                aria-label="현재 페이지 행 전체 선택"
                checked={allRowKeys.length > 0 && allRowKeys.every((k) => selectedSet.has(k))}
                onChange={() => props.onToggleSelectAll(allRowKeys)}
              />
            ) : (
              <span class="gutter-row-num">#</span>
            )}
          </div>
          {useHorizVirtual && win.startCol > 0 ? (
            <div style={{ width: `${win.colLeftOffsets[win.startCol]}px`, flexShrink: 0 }} />
          ) : null}
          {renderedCols.map((col, colLocalIdx) => {
            const colIdx = win.startCol + colLocalIdx;
            const colWidth = win.resolvedColWidths[colIdx] ?? 160;
            const sortEntry = props.sort.find((s) => s.column === col.name);
            return (
              <div
                key={col.name}
                role="columnheader"
                class="grid-cell grid-header-cell"
                style={{ width: `${colWidth}px` }}
                onClick={() => {
                  if (Date.now() < suppressSortClickUntilRef.current) return;
                  props.onToggleSort(col.name);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setHeaderMenu({ x: e.clientX, y: e.clientY, col: col.name });
                }}
                title={`${col.name} (${col.declaredType || 'ANY'}) — 경계 드래그: 너비 조절 / 더블클릭: 자동 맞춤`}
              >
                <span class="header-name">{col.name}</span>
                {col.primaryKeyOrder ? <span class="pk-badge">PK</span> : null}
                {sortEntry ? (
                  <span class="sort-indicator">{sortEntry.dir === 'asc' ? '▲' : '▼'}</span>
                ) : null}
                <div
                  class="col-resize-handle"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`${col.name} 열 너비 조절`}
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => startColumnResize(e, col.name, colWidth)}
                  onDblClick={(e) => {
                    e.stopPropagation();
                    updateLayout(autoFitColumn(layoutRef.current, col, rows));
                  }}
                />
              </div>
            );
          })}
        </div>

        {rows.length === 0 ? (
          <div class="grid-empty-state">
            <p>행이 없습니다.</p>
            {tableEditable ? (
              <button type="button" class="btn-primary" onClick={props.onOpenAddRow}>
                + 행 추가
              </button>
            ) : null}
          </div>
        ) : (
          <div
            class="grid-body-spacer"
            style={{ height: `${win.totalHeight}px`, minWidth: `${totalGridWidth}px` }}
          >
            <div
              class="grid-body-window"
              style={{ transform: `translateY(${win.rowTopOffsets[win.startRow] ?? 0}px)` }}
            >
              {rows.slice(win.startRow, win.endRow).map((row, localIdx) => {
                const rowIdx = win.startRow + localIdx;
                const rowKey: string | null = typeof row.key === 'string' ? row.key : null;
                const rLayoutKey = rowLayoutKey(row, rowIdx);
                const resolvedHeight = win.resolvedRowHeights[rowIdx] ?? 24;
                const isSelected = rowKey !== null && selectedSet.has(rowKey);
                const isWrappedRow = layout.rowDensity === 'wrap' || resolvedHeight >= 32;

                return (
                  <div
                    key={rowKey ?? `ro-${rowIdx}`}
                    role="row"
                    aria-rowindex={rowIdx + 1}
                    class={`grid-row ${isSelected ? 'is-selected' : ''} ${isWrappedRow ? 'is-wrapped' : ''}`}
                    style={{ height: `${resolvedHeight}px` }}
                  >
                    <div class="grid-cell grid-gutter-col">
                      {page.editable ? (
                        <input
                          type="checkbox"
                          aria-label={`행 ${rowIdx + 1} 선택`}
                          checked={isSelected}
                          disabled={rowKey === null}
                          onChange={() => rowKey && props.onToggleRowSelect(rowKey)}
                        />
                      ) : (
                        <span class="gutter-row-num">{rowIdx + 1}</span>
                      )}
                      <div
                        class="row-resize-handle"
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={`행 ${rowIdx + 1} 높이 조절`}
                        title="드래그: 이 행 높이 조절 / Shift+드래그: 전체 기본 높이 / 더블클릭: 초기화"
                        onClick={(e) => e.stopPropagation()}
                        onMouseDown={(e) => startRowResize(e, rLayoutKey, resolvedHeight)}
                        onDblClick={(e) => {
                          e.stopPropagation();
                          updateLayout(resetRowHeight(layoutRef.current, rLayoutKey));
                        }}
                      />
                    </div>
                    {useHorizVirtual && win.startCol > 0 ? (
                      <div style={{ width: `${win.colLeftOffsets[win.startCol]}px`, flexShrink: 0 }} />
                    ) : null}
                    {renderedCols.map((col, colLocalIdx) => {
                      const colIdx = win.startCol + colLocalIdx;
                      const colWidth = win.resolvedColWidths[colIdx] ?? 160;
                      const val = row.cells[col.name] ?? null;
                      const isFocused = focusedCell.row === rowIdx && focusedCell.col === colIdx;
                      const isEditingHere =
                        props.inlineEdit &&
                        props.inlineEdit.rowIndex === rowIdx &&
                        props.inlineEdit.colName === col.name;
                      const isSearchHit = cellValueMatchesSearch(val, props.searchText);
                      const tag = valueTypeTag(val);
                      const lineCount = typeof val === 'string' ? countTextLines(val) : 1;
                      const displayStr = val === null ? '' : formatCellDisplay(val);
                      const isVisuallyTruncated = isCellTextTruncated(val, colWidth);

                      return (
                        <div
                          key={col.name}
                          role="gridcell"
                          aria-colindex={colIdx + 1}
                          class={`grid-cell ${isFocused ? 'is-focused' : ''} ${
                            isNumericCell(val) ? 'is-numeric' : ''
                          } ${isSearchHit ? 'is-search-hit' : ''}`}
                          style={{ width: `${colWidth}px` }}
                          onClick={() => moveFocus(rowIdx, colIdx)}
                          onMouseEnter={(e) => {
                            if (!isEditingHere) scheduleCellHoverPreview(e, val, isVisuallyTruncated);
                          }}
                          onMouseLeave={clearHoverPreview}
                          onDblClick={() => beginEditAtCell(rowIdx, col, colIdx, rowKey, val, false)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            clearHoverPreview();
                            setCellMenu({
                              x: e.clientX,
                              y: e.clientY,
                              rowIdx,
                              col,
                              value: val,
                              rowKey,
                              rowCells: row.cells,
                            });
                          }}
                        >
                          {isEditingHere && props.inlineEdit ? (
                            <div class="inline-editor-box" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="text"
                                class="inline-editor-input"
                                value={props.inlineEdit.isNull ? '' : props.inlineEdit.draftText}
                                placeholder={props.inlineEdit.isNull ? 'NULL' : ''}
                                autoFocus
                                onInput={(e) =>
                                  props.onChangeDraft((e.target as HTMLInputElement).value, false)
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && e.shiftKey) {
                                    e.preventDefault();
                                    const draftCarry = props.inlineEdit!.draftText;
                                    props.onCancelEdit();
                                    openInspectorForCell({
                                      rowIndex: rowIdx,
                                      rowKey,
                                      col,
                                      value: val,
                                      startEditing: true,
                                      initialDraftText: draftCarry,
                                    });
                                  } else if (e.key === 'Enter') {
                                    e.preventDefault();
                                    props.onCommitEdit(
                                      parseCellDraftToInput(
                                        col,
                                        props.inlineEdit!.draftText,
                                        props.inlineEdit!.expected,
                                        props.inlineEdit!.isNull,
                                      ),
                                    );
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    props.onCancelEdit();
                                  } else if (e.key === 'Tab') {
                                    e.preventDefault();
                                    props.onCommitEdit(
                                      parseCellDraftToInput(
                                        col,
                                        props.inlineEdit!.draftText,
                                        props.inlineEdit!.expected,
                                        props.inlineEdit!.isNull,
                                      ),
                                    );
                                    moveFocus(rowIdx, Math.min(visibleColumns.length - 1, colIdx + 1));
                                  }
                                }}
                              />
                              <button
                                type="button"
                                class="null-toggle-btn"
                                title="인스펙터에서 멀티라인 편집 (Shift+Enter)"
                                aria-label="인스펙터에서 편집"
                                onClick={() => {
                                  const draftCarry = props.inlineEdit!.draftText;
                                  props.onCancelEdit();
                                  openInspectorForCell({
                                    rowIndex: rowIdx,
                                    rowKey,
                                    col,
                                    value: val,
                                    startEditing: true,
                                    initialDraftText: draftCarry,
                                  });
                                }}
                              >
                                ⤢
                              </button>
                              <button
                                type="button"
                                class={`null-toggle-btn ${props.inlineEdit.isNull ? 'is-active' : ''}`}
                                title="NULL 토글"
                                onClick={() =>
                                  props.onChangeDraft(props.inlineEdit!.draftText, !props.inlineEdit!.isNull)
                                }
                              >
                                ∅
                              </button>
                            </div>
                          ) : val === null ? (
                            <span class="cell-null">NULL</span>
                          ) : tag === 'blob' && typeof val === 'object' && val !== null && '$t' in val && val.$t === 'blob' ? (
                            (() => {
                              const sig = detectBlobSignature(val.previewHex);
                              const pillLabel = sig.isPreviewableImage
                                ? `BLOB (${sig.label}) · ${formatByteSize(val.bytes)}`
                                : `BLOB · ${formatByteSize(val.bytes)}`;
                              return (
                                <button
                                  type="button"
                                  class="cell-pill-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openInspectorForCell({ rowIndex: rowIdx, rowKey, col, value: val });
                                  }}
                                >
                                  {pillLabel}
                                </button>
                              );
                            })()
                          ) : tag === 'text-truncated' ? (
                            <button
                              type="button"
                              class="cell-truncated-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                openInspectorForCell({ rowIndex: rowIdx, rowKey, col, value: val });
                              }}
                              title="클릭하여 인스펙터에서 전체 텍스트 보기/편집"
                            >
                              {formatCellDisplay(val)}
                            </button>
                          ) : tag === 'nan' || tag === 'infinity' ? (
                            <span class="cell-special-num">{formatCellDisplay(val)}</span>
                          ) : (
                            <>
                              <span class="cell-text">{displayStr}</span>
                              {lineCount > 1 ? (
                                <span class="cell-multiline-badge" title={`총 ${lineCount}줄`}>
                                  ↵ {lineCount}줄
                                </span>
                              ) : null}
                            </>
                          )}
                          {!isEditingHere ? (
                            <button
                              type="button"
                              class="cell-expand-btn"
                              aria-label="인스펙터 열기"
                              title="셀 상세 보기 / 편집 (Space)"
                              onClick={(e) => {
                                e.stopPropagation();
                                openInspectorForCell({ rowIndex: rowIdx, rowKey, col, value: val });
                              }}
                            >
                              ⤢
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {hoverPreview ? (
        <div
          class="cell-hover-preview"
          role="tooltip"
          style={{
            left: `${Math.min(Math.max(8, hoverPreview.x + 12), Math.max(8, window.innerWidth - 440))}px`,
            top: `${Math.min(Math.max(8, hoverPreview.y + 14), Math.max(8, window.innerHeight - 240))}px`,
          }}
        >
          {hoverPreview.text}
        </div>
      ) : null}

      {headerMenu ? (
        <div
          class="context-menu"
          style={{ left: `${headerMenu.x}px`, top: `${headerMenu.y}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onClearSort();
              setHeaderMenu(null);
            }}
          >
            정렬 해제
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              setFilterCol(headerMenu.col);
              setFilterOpen(true);
              setHeaderMenu(null);
            }}
          >
            필터 추가
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onToggleHideColumn(headerMenu.col);
              setHeaderMenu(null);
            }}
          >
            컬럼 숨기기
          </button>
          <div class="context-divider" />
          <button
            type="button"
            class="context-item"
            onClick={() => {
              const col = visibleColumns.find((c) => c.name === headerMenu.col);
              if (col) updateLayout(autoFitColumn(layout, col, rows));
              setHeaderMenu(null);
            }}
          >
            이 열 자동 맞춤
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              updateLayout(autoFitAllColumns(layout, visibleColumns, rows));
              setHeaderMenu(null);
            }}
          >
            모든 열 자동 맞춤
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              updateLayout(resetColumnWidths(layout, page.columns, rows));
              setHeaderMenu(null);
            }}
          >
            열 너비 초기화
          </button>
        </div>
      ) : null}

      {cellMenu ? (
        <div
          class="context-menu"
          style={{ left: `${cellMenu.x}px`, top: `${cellMenu.y}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            class="context-item"
            onClick={() => {
              openInspectorForCell({
                rowIndex: cellMenu.rowIdx,
                rowKey: cellMenu.rowKey,
                col: cellMenu.col,
                value: cellMenu.value,
                startEditing: tableEditable && cellMenu.rowKey !== null,
              });
              setCellMenu(null);
            }}
          >
            {tableEditable && cellMenu.rowKey ? '상세 보기 / 편집' : '전체 값 보기'}
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onCopyText(formatCellDisplay(cellMenu.value));
              setCellMenu(null);
            }}
          >
            셀 값 복사
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onCopyText(JSON.stringify(cellMenu.rowCells, null, 2));
              setCellMenu(null);
            }}
          >
            행 JSON 복사
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              const tableName = page.table.name.replace(/"/g, '""');
              const colQuoted = cellMenu.col.name.replace(/"/g, '""');
              const lit = buildSqlLiteralForUpdate(cellMenu.value);
              const firstCol = page.columns[0];
              const whereVal = firstCol ? buildSqlLiteralForUpdate(cellMenu.rowCells[firstCol.name] ?? null) : 'NULL';
              const wherePart = firstCol
                ? `"${firstCol.name.replace(/"/g, '""')}" = ${whereVal}`
                : '1=1';
              props.onGenerateUpdateSql(`UPDATE "${tableName}" SET "${colQuoted}" = ${lit} WHERE ${wherePart};`);
              setCellMenu(null);
            }}
          >
            UPDATE 문 생성
          </button>
          {tableEditable && cellMenu.rowKey ? (
            <button
              type="button"
              class="context-item"
              onClick={() => {
                props.onSetNullCell(cellMenu.rowKey!, cellMenu.col.name, cellMenu.value);
                setCellMenu(null);
              }}
            >
              NULL로 설정
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
