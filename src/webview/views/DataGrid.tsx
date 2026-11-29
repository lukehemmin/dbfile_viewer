import { useMemo, useRef, useState } from 'preact/hooks';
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
  buildSqlLiteralForUpdate,
  cellValueMatchesSearch,
  formatByteSize,
  formatCellDisplay,
  type InlineEditDraft,
} from '../state/store';

const ROW_HEIGHT = 24;
const OVERSCAN_ROWS = 20;
const HORIZ_COL_THRESHOLD = 30;
const APPROX_COL_WIDTH = 160;
const OVERSCAN_COLS = 5;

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
  readonly onInspectCell: (column: string, value: CellValue) => void;
  readonly onCopyText: (text: string) => void;
  readonly onGenerateUpdateSql: (sql: string) => void;
  readonly onOpenAddRow: () => void;
  readonly onSearchChange: (text: string) => void;
  readonly onCloseSearch: () => void;
  readonly onNotifyReadOnlyAttempt: () => void;
}

function isNumericCell(val: CellValue): boolean {
  return (
    typeof val === 'number' ||
    (val !== null && typeof valueTypeTag(val) === 'string' && valueTypeTag(val) === 'bigint')
  );
}

function valueTypeTag(val: CellValue): string | null {
  return val !== null && typeof val === 'object' && '$t' in val ? val.$t : null;
}

function parseDraftToCellInput(col: ColumnInfo, draft: InlineEditDraft): CellInput {
  if (draft.isNull) return null;
  const trimmed = draft.draftText.trim();
  const typeUpper = col.declaredType.toUpperCase();

  if (typeUpper.includes('INT') && /^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
    return { $t: 'bigint', v: trimmed };
  }
  if (/^-?\d+$/.test(trimmed) && draft.expected !== null && typeof draft.expected === 'object' && '$t' in draft.expected && draft.expected.$t === 'bigint') {
    return { $t: 'bigint', v: trimmed };
  }
  if (
    (typeUpper.includes('REAL') || typeUpper.includes('FLOA') || typeUpper.includes('DOUB')) &&
    trimmed !== '' &&
    Number.isFinite(Number(trimmed))
  ) {
    return Number(trimmed);
  }
  return draft.draftText;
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
    readonly colName: string;
    readonly value: CellValue;
    readonly rowKey: string | null;
    readonly rowCells: Readonly<Record<string, CellValue>>;
  } | null>(null);

  const visibleColumns = useMemo(() => {
    if (!props.page) return [];
    const hidden = new Set(props.hiddenColumns);
    return props.page.columns.filter((c) => !hidden.has(c.name));
  }, [props.page, props.hiddenColumns]);

  const rows = props.page?.rows ?? [];
  const totalHeight = rows.length * ROW_HEIGHT;
  const startRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const visibleRowCount = Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN_ROWS * 2;
  const endRow = Math.min(rows.length, startRow + visibleRowCount);

  // Horizontal virtualization only when columns exceed 30
  const useHorizVirtual = visibleColumns.length > HORIZ_COL_THRESHOLD;
  const startCol = useHorizVirtual
    ? Math.max(0, Math.floor(scrollLeft / APPROX_COL_WIDTH) - OVERSCAN_COLS)
    : 0;
  const endCol = useHorizVirtual
    ? Math.min(
        visibleColumns.length,
        startCol + Math.ceil(viewportW / APPROX_COL_WIDTH) + OVERSCAN_COLS * 2,
      )
    : visibleColumns.length;
  const renderedCols = visibleColumns.slice(startCol, endCol);

  const handleScroll = (e: Event) => {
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

  const beginInlineEdit = (rowIndex: number, col: ColumnInfo, rowKey: string, val: CellValue) => {
    if (!page.editable) return;
    if (!props.canEditSession) {
      props.onNotifyReadOnlyAttempt();
      return;
    }
    if (val !== null && typeof val === 'object' && '$t' in val && (val.$t === 'blob' || val.$t === 'text-truncated')) {
      props.onInspectCell(col.name, val);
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

  const handleGridKeyDown = (e: KeyboardEvent) => {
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
      case 'Enter': {
        const targetRow = rows[focusedCell.row];
        const targetCol = visibleColumns[focusedCell.col];
        if (targetRow && targetCol && page.editable && typeof targetRow.key === 'string') {
          e.preventDefault();
          beginInlineEdit(focusedCell.row, targetCol, targetRow.key, targetRow.cells[targetCol.name] ?? null);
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
    setFocusedCell({ row: nextRow, col: nextCol });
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

  return (
    <div
      class="grid-wrapper"
      onClick={() => {
        if (headerMenu) setHeaderMenu(null);
        if (cellMenu) setCellMenu(null);
      }}
    >
      {/* Filter chips & hidden columns bar */}
      <div class="grid-filter-bar">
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
      >
        <div class="grid-header" role="row">
          {page.editable ? (
            <div class="grid-cell grid-checkbox-col">
              <input
                type="checkbox"
                aria-label="현재 페이지 행 전체 선택"
                checked={allRowKeys.length > 0 && allRowKeys.every((k) => selectedSet.has(k))}
                onChange={() => props.onToggleSelectAll(allRowKeys)}
              />
            </div>
          ) : null}
          {useHorizVirtual && startCol > 0 ? (
            <div style={{ width: `${startCol * APPROX_COL_WIDTH}px`, flexShrink: 0 }} />
          ) : null}
          {renderedCols.map((col) => {
            const sortEntry = props.sort.find((s) => s.column === col.name);
            return (
              <div
                key={col.name}
                role="columnheader"
                class="grid-cell grid-header-cell"
                onClick={() => props.onToggleSort(col.name)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setHeaderMenu({ x: e.clientX, y: e.clientY, col: col.name });
                }}
                title={`${col.name} (${col.declaredType || 'ANY'})`}
              >
                <span class="header-name">{col.name}</span>
                {col.primaryKeyOrder ? <span class="pk-badge">PK</span> : null}
                {sortEntry ? (
                  <span class="sort-indicator">{sortEntry.dir === 'asc' ? '▲' : '▼'}</span>
                ) : null}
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
          <div class="grid-body-spacer" style={{ height: `${totalHeight}px` }}>
            <div
              class="grid-body-window"
              style={{ transform: `translateY(${startRow * ROW_HEIGHT}px)` }}
            >
              {rows.slice(startRow, endRow).map((row, localIdx) => {
                const rowIdx = startRow + localIdx;
                const rowKey: string | null = typeof row.key === 'string' ? row.key : null;
                const isSelected = rowKey !== null && selectedSet.has(rowKey);

                return (
                  <div
                    key={rowKey ?? `ro-${rowIdx}`}
                    role="row"
                    aria-rowindex={rowIdx + 1}
                    class={`grid-row ${isSelected ? 'is-selected' : ''}`}
                    style={{ height: `${ROW_HEIGHT}px` }}
                  >
                    {page.editable ? (
                      <div class="grid-cell grid-checkbox-col">
                        <input
                          type="checkbox"
                          aria-label={`행 ${rowIdx + 1} 선택`}
                          checked={isSelected}
                          disabled={rowKey === null}
                          onChange={() => rowKey && props.onToggleRowSelect(rowKey)}
                        />
                      </div>
                    ) : null}
                    {useHorizVirtual && startCol > 0 ? (
                      <div style={{ width: `${startCol * APPROX_COL_WIDTH}px`, flexShrink: 0 }} />
                    ) : null}
                    {renderedCols.map((col, colLocalIdx) => {
                      const colIdx = startCol + colLocalIdx;
                      const val = row.cells[col.name] ?? null;
                      const isFocused = focusedCell.row === rowIdx && focusedCell.col === colIdx;
                      const isEditingHere =
                        props.inlineEdit &&
                        props.inlineEdit.rowIndex === rowIdx &&
                        props.inlineEdit.colName === col.name;
                      const isSearchHit = cellValueMatchesSearch(val, props.searchText);
                      const tag = valueTypeTag(val);

                      return (
                        <div
                          key={col.name}
                          role="gridcell"
                          aria-colindex={colIdx + 1}
                          class={`grid-cell ${isFocused ? 'is-focused' : ''} ${
                            isNumericCell(val) ? 'is-numeric' : ''
                          } ${isSearchHit ? 'is-search-hit' : ''}`}
                          onClick={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                          onDblClick={() => {
                            if (rowKey) beginInlineEdit(rowIdx, col, rowKey, val);
                            else if (!props.canEditSession) props.onNotifyReadOnlyAttempt();
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setCellMenu({
                              x: e.clientX,
                              y: e.clientY,
                              rowIdx,
                              colName: col.name,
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
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    props.onCommitEdit(parseDraftToCellInput(col, props.inlineEdit!));
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    props.onCancelEdit();
                                  } else if (e.key === 'Tab') {
                                    e.preventDefault();
                                    props.onCommitEdit(parseDraftToCellInput(col, props.inlineEdit!));
                                    setFocusedCell({
                                      row: rowIdx,
                                      col: Math.min(visibleColumns.length - 1, colIdx + 1),
                                    });
                                  }
                                }}
                              />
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
                            <button
                              type="button"
                              class="cell-pill-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onInspectCell(col.name, val);
                              }}
                            >
                              BLOB · {formatByteSize(val.bytes)}
                            </button>
                          ) : tag === 'text-truncated' ? (
                            <button
                              type="button"
                              class="cell-truncated-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onInspectCell(col.name, val);
                              }}
                              title="클릭하여 전체 텍스트 보기"
                            >
                              {formatCellDisplay(val)}
                            </button>
                          ) : tag === 'nan' || tag === 'infinity' ? (
                            <span class="cell-special-num">{formatCellDisplay(val)}</span>
                          ) : (
                            <span class="cell-text">{formatCellDisplay(val)}</span>
                          )}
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
              props.onInspectCell(cellMenu.colName, cellMenu.value);
              setCellMenu(null);
            }}
          >
            전체 값 보기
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
              const colQuoted = cellMenu.colName.replace(/"/g, '""');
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
                props.onSetNullCell(cellMenu.rowKey!, cellMenu.colName, cellMenu.value);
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
