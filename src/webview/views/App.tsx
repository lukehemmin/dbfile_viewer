import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SessionError } from '../../shared/protocol';
import type {
  BatchInsertResult,
  CatalogNode,
  CellInput,
  CellValue,
  ExportResult,
  FilterSpec,
  RelationRef,
  RowCount,
  RowDeleteResult,
  RowKey,
  RowMutationResult,
  SessionSnapshot,
  SqlScriptResult,
  TableDetail,
  TablePage,
  UndoResult,
} from '../../shared/sqlTypes';
import { WebviewMessageBus } from '../messageBus';
import {
  collectCatalogTables,
  type DrawerInspection,
  type EditorTab,
  hasPendingUnsentWork,
  type InlineEditDraft,
  type PersistedWebviewState,
  type QueryTabState,
  tabIdForTable,
  type TableTabState,
} from '../state/store';
import { AddRowDialog } from './AddRowDialog';
import { CellDrawer } from './CellDrawer';
import { DataGrid } from './DataGrid';
import { QueryEditor } from './QueryEditor';
import { SchemaTree } from './SchemaTree';

function base64ToBlobBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHexDump(bytes: Uint8Array): string {
  const lines: string[] = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const chunk = bytes.subarray(off, off + 16);
    const hex = Array.from(chunk, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(chunk, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`);
  }
  return lines.join('\n');
}

export function App() {
  const busRef = useRef<WebviewMessageBus | null>(null);
  if (!busRef.current) busRef.current = new WebviewMessageBus();
  const bus = busRef.current;

  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [initError, setInitError] = useState<{ sourceLabel: string; error: SessionError } | null>(null);
  const [catalog, setCatalog] = useState<readonly CatalogNode[]>([]);
  const [tableDetails, setTableDetails] = useState<Record<string, TableDetail>>({});
  const [tableFilter, setTableFilter] = useState('');
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(250);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [inlineEdit, setInlineEdit] = useState<InlineEditDraft | null>(null);
  const [drawer, setDrawer] = useState<DrawerInspection | null>(null);
  const [addRowOpen, setAddRowOpen] = useState(false);
  const [queryHistory, setQueryHistory] = useState<string[]>([]);
  const [externalChange, setExternalChange] = useState<{ mtime: number; size: number } | null>(null);
  const [toast, setToast] = useState<{ level: 'info' | 'warn' | 'error'; message: string } | null>(null);
  const [liveMsg, setLiveMsg] = useState('');
  const queryCounterRef = useRef(1);

  const showToast = (level: 'info' | 'warn' | 'error', message: string) => {
    setToast({ level, message });
    setLiveMsg(message);
  };

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  const loadCatalog = async (forceRefresh = false) => {
    const res = await bus.request<readonly CatalogNode[]>({ type: 'schema.list', forceRefresh });
    if (res.ok) {
      setCatalog(res.data);
      const tables = collectCatalogTables(res.data);
      if (tables.length > 0 && tabs.length === 0) {
        void openTableTab(tables[0]!);
      }
    } else {
      showToast('error', res.error.message);
    }
  };

  const loadTableDetail = async (table: RelationRef) => {
    const key = `${table.schema ?? 'main'}.${table.name}`;
    const res = await bus.request<TableDetail>({ type: 'schema.detail', table });
    if (res.ok) {
      setTableDetails((prev) => ({ ...prev, [key]: res.data }));
    }
  };

  const fetchTableData = async (tab: TableTabState) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tab.id && t.kind === 'table' ? { ...t, loading: true, error: null } : t)),
    );

    const [pageRes, countRes] = await Promise.all([
      bus.request<TablePage>({
        type: 'table.page',
        table: tab.table,
        limit: tab.pageSize,
        offset: tab.offset,
        cursor: tab.currentCursor ?? undefined,
        orderBy: tab.sort.length > 0 ? tab.sort : undefined,
        filters: tab.filters.length > 0 ? tab.filters : undefined,
      }),
      bus.request<RowCount>({
        type: 'table.count',
        table: tab.table,
        filters: tab.filters.length > 0 ? tab.filters : undefined,
      }),
    ]);

    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tab.id || t.kind !== 'table') return t;
        if (!pageRes.ok) {
          return { ...t, loading: false, error: pageRes.error };
        }
        setLiveMsg(`${pageRes.data.rows.length}행 로드됨`);
        return {
          ...t,
          loading: false,
          error: null,
          page: pageRes.data,
          rowCount: countRes.ok ? countRes.data : t.rowCount,
        };
      }),
    );
  };

  const openTableTab = async (table: RelationRef) => {
    const id = tabIdForTable(table);
    const existing = tabs.find((t): t is TableTabState => t.id === id && t.kind === 'table');
    if (existing) {
      setActiveTabId(id);
      if (!existing.page) void fetchTableData(existing);
      return;
    }

    const newTab: TableTabState = {
      kind: 'table',
      id,
      title: table.name,
      table,
      page: null,
      rowCount: null,
      loading: true,
      error: null,
      sort: [],
      filters: [],
      pageSize: 200,
      offset: 0,
      cursorStack: [],
      currentCursor: null,
      selectedKeys: [],
      hiddenColumns: [],
      searchText: '',
      searchOpen: false,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(id);
    void loadTableDetail(table);
    await fetchTableData(newTab);
  };

  const openQueryTab = (initialSql = '') => {
    const num = queryCounterRef.current++;
    const id = `query:${Date.now()}-${num}`;
    const newTab: QueryTabState = {
      kind: 'query',
      id,
      title: `쿼리 ${num}`,
      sql: initialSql,
      executedSql: '',
      running: false,
      runningRequestId: null,
      result: null,
      error: null,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(id);
  };

  useEffect(() => {
    const persisted = bus.getPersistedState<PersistedWebviewState>();
    if (persisted) {
      setSidebarWidth(persisted.sidebarWidth || 250);
      setSidebarCollapsed(Boolean(persisted.sidebarCollapsed));
      setQueryHistory([...(persisted.queryHistory ?? [])]);
    }

    const unsubInit = bus.onInit((msg) => {
      if (msg.kind === 'init-error') {
        setInitError({ sourceLabel: msg.sourceLabel, error: msg.error });
        return;
      }
      setInitError(null);
      setSnapshot(msg.snapshot);
      void loadCatalog(false);
    });

    const unsubEvent = bus.onEvent((evt) => {
      switch (evt.type) {
        case 'session.state':
          setSnapshot(evt.state);
          break;
        case 'file.changedExternally':
          setExternalChange({ mtime: evt.mtime, size: evt.size });
          break;
        case 'table.countReady':
          setTabs((prev) =>
            prev.map((t) =>
              t.kind === 'table' && t.table.name === evt.table.name
                ? { ...t, rowCount: { value: evt.count, exact: evt.exact, cached: false } }
                : t,
            ),
          );
          break;
        case 'backup.created':
          showToast('info', `Snapshot Backup 생성됨`);
          break;
        case 'log':
          if (evt.level === 'error' || evt.level === 'warn') {
            showToast(evt.level, evt.message);
          }
          break;
      }
    });

    bus.signalReady();

    return () => {
      unsubInit();
      unsubEvent();
    };
  }, []);

  // Persist tab/query/sidebar state without retainContextWhenHidden
  useEffect(() => {
    const persisted: PersistedWebviewState = {
      activeTabId,
      sidebarWidth,
      sidebarCollapsed,
      queryTabs: tabs
        .filter((t): t is QueryTabState => t.kind === 'query')
        .map((t) => ({ id: t.id, title: t.title, sql: t.sql })),
      openTables: tabs
        .filter((t): t is TableTabState => t.kind === 'table')
        .map((t) => t.table),
      queryHistory,
    };
    bus.setPersistedState(persisted);
  }, [activeTabId, sidebarWidth, sidebarCollapsed, tabs, queryHistory]);

  const updateTableTabAndReload = (tabId: string, updater: (t: TableTabState) => TableTabState) => {
    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId || t.kind !== 'table') return t;
        const next = updater(t);
        void fetchTableData(next);
        return next;
      }),
    );
  };

  const toggleWorkingMode = async () => {
    if (!snapshot) return;
    const nextMode = snapshot.workingMode === 'read-only' ? 'editing' : 'read-only';
    const res = await bus.request<SessionSnapshot>({ type: 'mode.set', mode: nextMode });
    if (res.ok) {
      setSnapshot(res.data);
      if (activeTab?.kind === 'table') {
        void fetchTableData(activeTab);
      }
    } else if (res.error.code !== 'CANCELLED') {
      showToast('warn', res.error.message);
    }
  };

  const handleCommitInlineEdit = async (nextInput: CellInput) => {
    if (!inlineEdit) return;
    const tab = tabs.find((t): t is TableTabState => t.id === inlineEdit.tabId && t.kind === 'table');
    if (!tab) return;

    const res = await bus.request<RowMutationResult>({
      type: 'row.update',
      table: tab.table,
      key: inlineEdit.rowKey,
      patches: [{ column: inlineEdit.colName, expected: inlineEdit.expected, next: nextInput }],
    });

    setInlineEdit(null);
    if (res.ok) {
      setLiveMsg('1개 셀 저장됨');
      if (!res.data.undoable) {
        showToast('info', `저장 완료 (이 테이블은 ${res.data.undoExcludedReason} 사유로 Undo 대상에서 제외됩니다)`);
      }
      void fetchTableData(tab);
    } else if (res.error.code === 'CONFLICT') {
      showToast('warn', '다른 곳에서 수정되어 최신 값을 불러왔습니다.');
      void fetchTableData(tab);
    } else {
      showToast('error', res.error.message);
    }
  };

  const handleSetNullCell = async (tab: TableTabState, rowKey: string, colName: string, expected: CellValue) => {
    const res = await bus.request<RowMutationResult>({
      type: 'row.update',
      table: tab.table,
      key: rowKey,
      patches: [{ column: colName, expected, next: null }],
    });
    if (res.ok) {
      setLiveMsg('셀을 NULL로 저장했습니다.');
      void fetchTableData(tab);
    } else {
      showToast('error', res.error.message);
    }
  };

  const handleBatchDelete = async (tab: TableTabState) => {
    if (tab.selectedKeys.length === 0) return;
    const res = await bus.request<RowDeleteResult>({
      type: 'row.delete',
      table: tab.table,
      keys: tab.selectedKeys.map((key) => ({ key })),
    });
    if (res.ok) {
      showToast('info', `${res.data.deletedCount}개 행을 삭제했습니다.`);
      updateTableTabAndReload(tab.id, (t) => ({ ...t, selectedKeys: [] }));
    } else if (res.error.code !== 'CANCELLED') {
      showToast('error', res.error.message);
    }
  };

  const handleInsertRow = async (tab: TableTabState, values: Readonly<Record<string, CellInput>>) => {
    const res = await bus.request<BatchInsertResult>({
      type: 'row.insert',
      table: tab.table,
      rows: [values],
    });
    if (res.ok) {
      setAddRowOpen(false);
      showToast('info', '새 행을 추가했습니다.');
      void fetchTableData(tab);
    } else {
      showToast('error', res.error.message);
    }
  };

  const handleUndo = async () => {
    const res = await bus.request<UndoResult>({ type: 'edit.undo' });
    if (res.ok) {
      showToast('info', `되돌리기 완료 (${res.data.table.name}, ${res.data.affectedRows}행)`);
      if (activeTab?.kind === 'table') void fetchTableData(activeTab);
    } else if (res.error.code !== 'CANCELLED') {
      showToast('warn', res.error.message);
    }
  };

  const handleRunSql = async (tabId: string, sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) return;
    const reqId = bus.allocateRequestId();

    setQueryHistory((prev) => [trimmed, ...prev.filter((q) => q !== trimmed)].slice(0, 50));
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && t.kind === 'query'
          ? { ...t, sql: sqlText, executedSql: sqlText, running: true, runningRequestId: reqId, error: null }
          : t,
      ),
    );

    const res = await bus.request<SqlScriptResult>({ type: 'sql.run', sql: trimmed }, { id: reqId });

    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId || t.kind !== 'query') return t;
        if (!res.ok) return { ...t, running: false, runningRequestId: null, error: res.error };
        return { ...t, running: false, runningRequestId: null, result: res.data, error: null };
      }),
    );

    if (res.ok) {
      void loadCatalog(res.data.undoCleared);
    }
  };

  const handleInspectCell = async (column: string, value: CellValue) => {
    const tag = value !== null && typeof value === 'object' && '$t' in value ? value.$t : null;
    if (tag === 'text-truncated' && typeof value === 'object' && value && '$t' in value && value.$t === 'text-truncated') {
      setDrawer({ column, value, loading: true, totalBytes: value.totalBytes });
      const res = await bus.request<{ readonly text: string; readonly totalBytes: number }>({
        type: 'cell.get',
        handle: value.handle,
      });
      setDrawer(
        res.ok
          ? { column, value, loading: false, fullText: res.data.text, totalBytes: res.data.totalBytes }
          : { column, value, loading: false, error: res.error.message },
      );
      return;
    }

    if (tag === 'blob' && typeof value === 'object' && value && '$t' in value && value.$t === 'blob') {
      setDrawer({ column, value, loading: true, totalBytes: value.bytes });
      const res = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
        type: 'blob.get',
        ref: value.ref,
      });
      if (res.ok) {
        const bytes = base64ToBlobBytes(res.data.bytesBase64);
        setDrawer({
          column,
          value,
          loading: false,
          totalBytes: res.data.totalBytes,
          base64Bytes: res.data.bytesBase64,
          hexDump: bytesToHexDump(bytes),
        });
      } else {
        setDrawer({ column, value, loading: false, error: res.error.message });
      }
      return;
    }

    setDrawer({ column, value, loading: false });
  };

  const handleExport = async (format: 'csv' | 'json') => {
    if (!activeTab) return;
    const res =
      activeTab.kind === 'table'
        ? await bus.request<ExportResult>({
            type: 'export.data',
            format,
            table: activeTab.table,
            filters: activeTab.filters,
            orderBy: activeTab.sort,
          })
        : await bus.request<ExportResult>({
            type: 'export.data',
            format,
            sql: activeTab.executedSql || activeTab.sql,
          });
    if (res.ok) {
      showToast('info', `${res.data.rowsExported}행을 ${format.toUpperCase()}로 내보냈습니다.`);
    } else if (res.error.code !== 'CANCELLED') {
      showToast('error', res.error.message);
    }
  };

  // Global keyboard shortcuts inside webview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawer) setDrawer(null);
        else if (addRowOpen) setAddRowOpen(false);
      } else if (e.key === 'F5') {
        e.preventDefault();
        void loadCatalog(true);
        if (activeTab?.kind === 'table') void fetchTableData(activeTab);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && activeTab?.kind === 'table') {
        e.preventDefault();
        setTabs((prev) =>
          prev.map((t) => (t.id === activeTab.id && t.kind === 'table' ? { ...t, searchOpen: true } : t)),
        );
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !inlineEdit) {
        if ((e.target as HTMLElement | null)?.closest('.cm-editor')) return;
        e.preventDefault();
        void handleUndo();
      } else if (e.altKey && e.key === 'ArrowRight' && activeTab?.kind === 'table' && activeTab.page?.pagination.hasMore) {
        e.preventDefault();
        const nextOffset = activeTab.offset + activeTab.pageSize;
        const nextCur = activeTab.page.pagination.nextCursor;
        updateTableTabAndReload(activeTab.id, (t) => ({
          ...t,
          offset: nextOffset,
          cursorStack: [...t.cursorStack, t.currentCursor],
          currentCursor: nextCur,
        }));
      } else if (e.altKey && e.key === 'ArrowLeft' && activeTab?.kind === 'table' && activeTab.offset > 0) {
        e.preventDefault();
        const prevCursor = activeTab.cursorStack[activeTab.cursorStack.length - 1] ?? null;
        updateTableTabAndReload(activeTab.id, (t) => ({
          ...t,
          offset: Math.max(0, t.offset - t.pageSize),
          cursorStack: t.cursorStack.slice(0, -1),
          currentCursor: prevCursor,
        }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, drawer, addRowOpen, inlineEdit]);

  if (initError) {
    return (
      <div class="error-screen" role="alert">
        <h2>데이터베이스를 열 수 없습니다</h2>
        <p class="error-source">대상: {initError.sourceLabel}</p>
        <p class="error-detail">{initError.error.message}</p>
        <div class="error-actions">
          <button type="button" class="btn-primary" onClick={() => void loadCatalog(true)}>
            다시 시도
          </button>
        </div>
      </div>
    );
  }

  const isEditing = snapshot?.workingMode === 'editing';
  const pendingDrafts = hasPendingUnsentWork(tabs, inlineEdit);

  return (
    <div class={`app-shell ${isEditing ? 'is-editing-mode' : ''}`}>
      {/* Top Toolbar */}
      <header class="top-toolbar">
        <div class="toolbar-left">
          <button
            type="button"
            class="btn-secondary btn-small"
            onClick={() => setSidebarCollapsed((c) => !c)}
            title="사이드바 토글"
          >
            ☰
          </button>
          <span class="db-title">{snapshot?.label ?? '불러오는 중…'}</span>
          <span class="fk-badge" title="SQLite 외래키 제약 상태">
            FK: {snapshot?.foreignKeysEnabled ? 'ON' : 'OFF'}
          </span>
          {snapshot?.warnings.map((w) => (
            <span class="warning-pill" key={w.code} title={w.message}>
              ⚠ {w.code}
            </span>
          ))}
        </div>

        <div class="toolbar-right">
          <span class={`mode-badge ${isEditing ? 'mode-editing' : 'mode-readonly'}`}>
            {isEditing ? '○ Editing' : '● Read-only'}
          </span>
          {snapshot?.capabilities.writable ? (
            <button type="button" class="btn-secondary btn-small" onClick={toggleWorkingMode}>
              {isEditing ? '🔒 읽기 전용으로 잠그기' : '🔓 편집 잠금 해제'}
            </button>
          ) : null}
          {isEditing && snapshot ? (
            <button
              type="button"
              class="btn-secondary btn-small"
              disabled={snapshot.undo.depth === 0}
              onClick={handleUndo}
              title={snapshot.undo.topLabel ?? '되돌릴 변경 없음'}
            >
              ↩ Undo ({snapshot.undo.depth})
            </button>
          ) : null}
          {snapshot?.backup.status === 'created' ? (
            <button
              type="button"
              class="btn-secondary btn-small"
              onClick={() => void bus.request({ type: 'backup.openFolder' })}
            >
              백업 폴더 열기
            </button>
          ) : null}
        </div>
      </header>

      {/* External Change Banner */}
      {externalChange ? (
        <div class={`external-banner ${pendingDrafts ? 'is-warn' : ''}`} role="status">
          <span>
            {pendingDrafts
              ? '외부에서 파일이 변경되었습니다. 지금 새로고침하면 작성 중인 셀/SQL 입력이 사라집니다.'
              : '외부에서 데이터베이스 파일이 변경되었습니다.'}
          </span>
          <div class="banner-actions">
            <button
              type="button"
              class="btn-primary btn-small"
              onClick={() => {
                setExternalChange(null);
                setInlineEdit(null);
                void loadCatalog(true);
                if (activeTab?.kind === 'table') void fetchTableData(activeTab);
              }}
            >
              새로고침
            </button>
            <button type="button" class="btn-small" onClick={() => setExternalChange(null)}>
              무시
            </button>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div class={`toast-banner toast-${toast.level}`} role="status">
          <span>{toast.message}</span>
          <button type="button" class="btn-small" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      ) : null}

      {/* Main Split Body */}
      <div class="workspace-body">
        {!sidebarCollapsed ? (
          <div class="sidebar-pane" style={{ width: `${sidebarWidth}px` }}>
            <SchemaTree
              catalog={catalog}
              details={tableDetails}
              activeTableKey={activeTab?.kind === 'table' ? `${activeTab.table.schema ?? 'main'}.${activeTab.table.name}` : null}
              filterText={tableFilter}
              onFilterChange={setTableFilter}
              onOpenTable={(tbl) => void openTableTab(tbl)}
              onExpandTable={(tbl) => void loadTableDetail(tbl)}
              onSortColumn={(tbl, col) => {
                void openTableTab(tbl).then(() => {
                  const id = tabIdForTable(tbl);
                  updateTableTabAndReload(id, (t) => ({
                    ...t,
                    offset: 0,
                    currentCursor: null,
                    cursorStack: [],
                    sort: [{ column: col, dir: 'asc' }],
                  }));
                });
              }}
              onFilterColumn={(tbl, col) => {
                void openTableTab(tbl).then(() => {
                  const id = tabIdForTable(tbl);
                  updateTableTabAndReload(id, (t) => ({
                    ...t,
                    offset: 0,
                    currentCursor: null,
                    cursorStack: [],
                    filters: [...t.filters, { column: col, op: 'isNotNull' }],
                  }));
                });
              }}
              onCopyText={(txt) => {
                void navigator.clipboard?.writeText(txt);
                showToast('info', '클립보드에 복사했습니다.');
              }}
            />
          </div>
        ) : null}

        <main class="main-pane">
          {/* Tab Strip */}
          <div class="tab-strip" role="tablist">
            {tabs.map((t) => (
              <div
                key={t.id}
                role="tab"
                aria-selected={t.id === activeTabId}
                class={`editor-tab ${t.id === activeTabId ? 'is-active' : ''}`}
                onClick={() => setActiveTabId(t.id)}
              >
                <span>{t.title}</span>
                <button
                  type="button"
                  class="tab-close"
                  aria-label={`${t.title} 탭 닫기`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const remaining = tabs.filter((x) => x.id !== t.id);
                    setTabs(remaining);
                    if (activeTabId === t.id) setActiveTabId(remaining[0]?.id ?? null);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              class="btn-secondary btn-small new-query-btn"
              onClick={() => openQueryTab('')}
            >
              + SQL 쿼리
            </button>
          </div>

          {/* Active Tab Content */}
          <div class="tab-content">
            {activeTab?.kind === 'table' ? (
              <DataGrid
                tabId={activeTab.id}
                page={activeTab.page}
                loading={activeTab.loading}
                errorMessage={activeTab.error?.message ?? null}
                canEditSession={isEditing}
                sort={activeTab.sort}
                filters={activeTab.filters}
                hiddenColumns={activeTab.hiddenColumns}
                selectedKeys={activeTab.selectedKeys}
                searchText={activeTab.searchText}
                searchOpen={activeTab.searchOpen}
                inlineEdit={inlineEdit}
                onToggleSort={(col) =>
                  updateTableTabAndReload(activeTab.id, (t) => {
                    const cur = t.sort.find((s) => s.column === col);
                    const nextSort = !cur
                      ? [{ column: col, dir: 'asc' as const }]
                      : cur.dir === 'asc'
                        ? [{ column: col, dir: 'desc' as const }]
                        : [];
                    return { ...t, offset: 0, currentCursor: null, cursorStack: [], sort: nextSort };
                  })
                }
                onClearSort={() =>
                  updateTableTabAndReload(activeTab.id, (t) => ({
                    ...t,
                    offset: 0,
                    currentCursor: null,
                    cursorStack: [],
                    sort: [],
                  }))
                }
                onAddFilter={(filter: FilterSpec) =>
                  updateTableTabAndReload(activeTab.id, (t) => ({
                    ...t,
                    offset: 0,
                    currentCursor: null,
                    cursorStack: [],
                    filters: [...t.filters, filter],
                  }))
                }
                onRemoveFilter={(idx) =>
                  updateTableTabAndReload(activeTab.id, (t) => ({
                    ...t,
                    offset: 0,
                    currentCursor: null,
                    cursorStack: [],
                    filters: t.filters.filter((_, i) => i !== idx),
                  }))
                }
                onToggleHideColumn={(col) =>
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id && t.kind === 'table'
                        ? { ...t, hiddenColumns: [...t.hiddenColumns, col] }
                        : t,
                    ),
                  )
                }
                onShowAllColumns={() =>
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id && t.kind === 'table' ? { ...t, hiddenColumns: [] } : t,
                    ),
                  )
                }
                onToggleRowSelect={(rowKey) =>
                  setTabs((prev) =>
                    prev.map((t) => {
                      if (t.id !== activeTab.id || t.kind !== 'table') return t;
                      const exists = t.selectedKeys.includes(rowKey);
                      return {
                        ...t,
                        selectedKeys: exists
                          ? t.selectedKeys.filter((k) => k !== rowKey)
                          : [...t.selectedKeys, rowKey],
                      };
                    }),
                  )
                }
                onToggleSelectAll={(allKeys) =>
                  setTabs((prev) =>
                    prev.map((t) => {
                      if (t.id !== activeTab.id || t.kind !== 'table') return t;
                      const allSelected = allKeys.length > 0 && allKeys.every((k) => t.selectedKeys.includes(k));
                      return { ...t, selectedKeys: allSelected ? [] : [...allKeys] };
                    }),
                  )
                }
                onStartEdit={(draft) => setInlineEdit(draft)}
                onChangeDraft={(draftText, isNull) =>
                  setInlineEdit((prev) => (prev ? { ...prev, draftText, isNull } : null))
                }
                onCommitEdit={(nextInput) => void handleCommitInlineEdit(nextInput)}
                onCancelEdit={() => setInlineEdit(null)}
                onSetNullCell={(rowKey, colName, expected) =>
                  void handleSetNullCell(activeTab, rowKey, colName, expected)
                }
                onInspectCell={(col, val) => void handleInspectCell(col, val)}
                onCopyText={(txt) => {
                  void navigator.clipboard?.writeText(txt);
                  showToast('info', '클립보드에 복사했습니다.');
                }}
                onGenerateUpdateSql={(sql) => openQueryTab(sql)}
                onOpenAddRow={() => setAddRowOpen(true)}
                onSearchChange={(searchText) =>
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id && t.kind === 'table' ? { ...t, searchText } : t,
                    ),
                  )
                }
                onCloseSearch={() =>
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id && t.kind === 'table'
                        ? { ...t, searchOpen: false, searchText: '' }
                        : t,
                    ),
                  )
                }
                onNotifyReadOnlyAttempt={() =>
                  showToast('info', '읽기 전용 모드입니다. 상단 "편집 잠금 해제"를 클릭하세요.')
                }
              />
            ) : activeTab?.kind === 'query' ? (
              <QueryEditor
                tab={activeTab}
                catalog={catalog}
                tableDetails={tableDetails}
                history={queryHistory}
                onSqlChange={(sql) =>
                  setTabs((prev) =>
                    prev.map((t) => (t.id === activeTab.id && t.kind === 'query' ? { ...t, sql } : t)),
                  )
                }
                onRunSql={(sql) => void handleRunSql(activeTab.id, sql)}
                onCancelRun={(reqId) => void bus.cancel(reqId)}
                onExportSql={(fmt) => void handleExport(fmt)}
                onInspectCell={(col, val) => void handleInspectCell(col, val)}
              />
            ) : (
              <div class="grid-empty-state">
                좌측 테이블을 선택하거나 상단 <strong>+ SQL 쿼리</strong>를 눌러 시작하세요.
              </div>
            )}
          </div>

          {/* Bottom Status & Pagination Bar */}
          {activeTab?.kind === 'table' ? (
            <footer class="bottom-bar">
              <div class="pagination-controls">
                <button
                  type="button"
                  class="btn-secondary btn-small"
                  disabled={activeTab.offset === 0}
                  onClick={() => {
                    const prevCursor = activeTab.cursorStack[activeTab.cursorStack.length - 1] ?? null;
                    updateTableTabAndReload(activeTab.id, (t) => ({
                      ...t,
                      offset: Math.max(0, t.offset - t.pageSize),
                      cursorStack: t.cursorStack.slice(0, -1),
                      currentCursor: prevCursor,
                    }));
                  }}
                >
                  ◀
                </button>
                <span class="page-label">
                  오프셋 {activeTab.offset + 1} –{' '}
                  {activeTab.offset + (activeTab.page?.rows.length ?? 0)}
                </span>
                <button
                  type="button"
                  class="btn-secondary btn-small"
                  disabled={!activeTab.page?.pagination.hasMore}
                  onClick={() => {
                    const nextCur = activeTab.page?.pagination.nextCursor ?? null;
                    updateTableTabAndReload(activeTab.id, (t) => ({
                      ...t,
                      offset: t.offset + t.pageSize,
                      cursorStack: [...t.cursorStack, t.currentCursor],
                      currentCursor: nextCur,
                    }));
                  }}
                >
                  ▶
                </button>
                <select
                  class="input-control input-small"
                  aria-label="페이지 크기"
                  value={activeTab.pageSize}
                  onChange={(e) => {
                    const nextSize = Number((e.target as HTMLSelectElement).value);
                    updateTableTabAndReload(activeTab.id, (t) => ({
                      ...t,
                      pageSize: nextSize,
                      offset: 0,
                      currentCursor: null,
                      cursorStack: [],
                    }));
                  }}
                >
                  <option value={50}>50행</option>
                  <option value={100}>100행</option>
                  <option value={200}>200행</option>
                  <option value={500}>500행</option>
                </select>
                {activeTab.rowCount ? (
                  <span class="row-count-label">
                    총 {activeTab.rowCount.exact ? '' : '~'}
                    {activeTab.rowCount.value.toLocaleString()}행
                  </span>
                ) : null}
              </div>

              <div class="bottom-actions">
                <button type="button" class="btn-secondary btn-small" onClick={() => void handleExport('csv')}>
                  CSV 내보내기
                </button>
                <button type="button" class="btn-secondary btn-small" onClick={() => void handleExport('json')}>
                  JSON 내보내기
                </button>
                {isEditing && activeTab.page?.editable ? (
                  <>
                    <button type="button" class="btn-primary btn-small" onClick={() => setAddRowOpen(true)}>
                      + 행
                    </button>
                    {activeTab.selectedKeys.length > 0 ? (
                      <button
                        type="button"
                        class="btn-danger btn-small"
                        onClick={() => void handleBatchDelete(activeTab)}
                      >
                        선택 삭제 ({activeTab.selectedKeys.length})
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </footer>
          ) : null}
        </main>

        {drawer ? (
          <CellDrawer
            inspection={drawer}
            onClose={() => setDrawer(null)}
            onCopy={(txt) => {
              void navigator.clipboard?.writeText(txt);
              showToast('info', '클립보드에 복사했습니다.');
            }}
            onDownloadBlob={() => {
              if (!drawer.base64Bytes) return;
              const bytes = base64ToBlobBytes(drawer.base64Bytes);
              const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `${drawer.column}.bin`;
              a.click();
              URL.revokeObjectURL(url);
            }}
          />
        ) : null}
      </div>

      {addRowOpen && activeTab?.kind === 'table' && activeTab.page?.editable ? (
        <AddRowDialog
          tableName={activeTab.table.name}
          columns={activeTab.page.columns}
          onClose={() => setAddRowOpen(false)}
          onSubmit={(vals) => void handleInsertRow(activeTab, vals)}
        />
      ) : null}

      <div class="sr-only" aria-live="polite">
        {liveMsg}
      </div>
    </div>
  );
}
