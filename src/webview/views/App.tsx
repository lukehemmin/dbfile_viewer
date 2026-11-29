import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SessionError } from '../../shared/protocol';
import type {
  BatchInsertResult,
  CatalogNode,
  CellInput,
  CellValue,
  ColumnInfo,
  ExportResult,
  FilterSpec,
  RelationRef,
  RowCount,
  RowDeleteResult,
  RowMutationResult,
  SessionSnapshot,
  SqlScriptResult,
  TableDetail,
  TablePage,
  UndoResult,
} from '../../shared/sqlTypes';
import { WebviewMessageBus } from '../messageBus';
import {
  BLOB_PREVIEW_CHUNK_BYTES,
  detectBlobSignature,
  formatHexDump,
  IMAGE_AUTO_PREVIEW_MAX_BYTES,
} from '../state/cellValueFormat';
import {
  createGridLayout,
  type GridLayoutState,
  restoreGridLayout,
  serializeGridLayout,
  type PersistedTableLayout,
} from '../state/gridLayout';
import {
  type CellInspectionTarget,
  collectCatalogTables,
  type EditorTab,
  hasPendingUnsentWork,
  type InlineEditDraft,
  type InspectorDock,
  type PersistedWebviewState,
  type QueryTabState,
  tabIdForTable,
  type TableTabState,
} from '../state/store';
import { AddRowDialog } from './AddRowDialog';
import { CellInspector } from './CellInspector';
import { DataGrid, type CellFocusNotification } from './DataGrid';
import { QueryEditor } from './QueryEditor';
import { SchemaTree } from './SchemaTree';

interface OpenInspectorArgs {
  readonly tabId: string;
  readonly table?: RelationRef;
  readonly tableEditable: boolean;
  readonly rowIndex: number;
  readonly rowKey: string | null;
  readonly col: ColumnInfo;
  readonly value: CellValue;
  readonly startEditing?: boolean;
  readonly initialDraftText?: string;
}

function base64ToBlobBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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
  const [inspectorTarget, setInspectorTarget] = useState<CellInspectionTarget | null>(null);
  const [inspectorDock, setInspectorDock] = useState<InspectorDock>('right');
  const [inspectorRightSize, setInspectorRightSize] = useState(360);
  const [inspectorBottomSize, setInspectorBottomSize] = useState(240);
  const [inspectorLiveFollow, setInspectorLiveFollow] = useState(true);
  const [inspectorDirty, setInspectorDirty] = useState(false);
  const [inspectorSaving, setInspectorSaving] = useState(false);
  const [pendingSwitchReq, setPendingSwitchReq] = useState<OpenInspectorArgs | null>(null);
  const [tableLayouts, setTableLayouts] = useState<Record<string, GridLayoutState>>({});
  const [addRowOpen, setAddRowOpen] = useState(false);
  const [queryHistory, setQueryHistory] = useState<string[]>([]);
  const [externalChange, setExternalChange] = useState<{ mtime: number; size: number } | null>(null);
  const [toast, setToast] = useState<{ level: 'info' | 'warn' | 'error'; message: string } | null>(null);
  const [liveMsg, setLiveMsg] = useState('');
  const queryCounterRef = useRef(1);
  const inspectorCellSeqRef = useRef(0);
  const blobChunkSeqRef = useRef(0);
  const blobImageSeqRef = useRef(0);
  const sidebarDragCleanupRef = useRef<(() => void) | null>(null);
  const lastFocusedRef = useRef<(CellFocusNotification & { readonly tabId: string; readonly table: RelationRef; readonly tableEditable: boolean }) | null>(null);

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
      if (persisted.inspectorDock === 'right' || persisted.inspectorDock === 'bottom') {
        setInspectorDock(persisted.inspectorDock);
      }
      if (typeof persisted.inspectorSize === 'number' && Number.isFinite(persisted.inspectorSize)) {
        if (persisted.inspectorDock === 'bottom') {
          setInspectorBottomSize(Math.max(160, Math.min(440, persisted.inspectorSize)));
        } else {
          setInspectorRightSize(Math.max(280, Math.min(680, persisted.inspectorSize)));
        }
      }
      if (typeof persisted.inspectorLiveFollow === 'boolean') {
        setInspectorLiveFollow(persisted.inspectorLiveFollow);
      }
      if (persisted.tableLayouts && typeof persisted.tableLayouts === 'object') {
        const restored: Record<string, GridLayoutState> = {};
        for (const [k, rawLayout] of Object.entries(persisted.tableLayouts)) {
          restored[k] = restoreGridLayout(rawLayout);
        }
        setTableLayouts(restored);
      }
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

  // Keep open inspector editability synchronized with Working Mode changes
  useEffect(() => {
    setInspectorTarget((prev) => {
      if (!prev || !prev.table) return prev;
      const tab = tabs.find((t): t is TableTabState => t.id === prev.tabId && t.kind === 'table');
      const tableEditable = Boolean(tab?.page?.editable && prev.rowKey !== null);
      const nextEditable = Boolean(snapshot?.workingMode === 'editing' && tableEditable);
      const nextUnlock = Boolean(snapshot?.capabilities.writable && snapshot?.workingMode !== 'editing' && tableEditable);
      if (prev.editable === nextEditable && prev.canUnlockEditing === nextUnlock) return prev;
      return { ...prev, editable: nextEditable, canUnlockEditing: nextUnlock };
    });
  }, [snapshot?.workingMode, snapshot?.capabilities.writable, tabs]);

  // Persist tab/query/sidebar/layout state without retainContextWhenHidden
  useEffect(() => {
    const serializedLayouts: Record<string, PersistedTableLayout> = {};
    for (const [k, layout] of Object.entries(tableLayouts)) {
      serializedLayouts[k] = serializeGridLayout(layout);
    }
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
      inspectorDock,
      inspectorSize: inspectorDock === 'right' ? inspectorRightSize : inspectorBottomSize,
      inspectorLiveFollow,
      tableLayouts: serializedLayouts,
    };
    bus.setPersistedState(persisted);
  }, [
    activeTabId,
    sidebarWidth,
    sidebarCollapsed,
    tabs,
    queryHistory,
    inspectorDock,
    inspectorRightSize,
    inspectorBottomSize,
    inspectorLiveFollow,
    tableLayouts,
  ]);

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

  const loadInspectorTarget = async (args: OpenInspectorArgs) => {
    const cellSeq = ++inspectorCellSeqRef.current;
    const chunkSeq = ++blobChunkSeqRef.current;
    const imageSeq = ++blobImageSeqRef.current;
    setPendingSwitchReq(null);
    const editable = Boolean(snapshot?.workingMode === 'editing' && args.tableEditable && args.rowKey !== null);
    const canUnlockEditing = Boolean(
      snapshot?.capabilities.writable && snapshot?.workingMode !== 'editing' && args.tableEditable && args.rowKey !== null,
    );
    const baseTarget: CellInspectionTarget = {
      tabId: args.tabId,
      table: args.table,
      rowKey: args.rowKey,
      rowIndex: args.rowIndex,
      column: args.col.name,
      columnInfo: args.col,
      value: args.value,
      editable,
      canUnlockEditing,
      loading: false,
      initialDraftText: args.initialDraftText,
      startInEditMode: args.startEditing,
    };

    const val = args.value;
    const tag = val !== null && typeof val === 'object' && '$t' in val ? val.$t : null;

    if (tag === 'text-truncated' && typeof val === 'object' && val && '$t' in val && val.$t === 'text-truncated') {
      setInspectorTarget({ ...baseTarget, loading: true, totalBytes: val.totalBytes });
      const res = await bus.request<{ readonly text: string; readonly totalBytes: number }>({
        type: 'cell.get',
        handle: val.handle,
      });
      if (cellSeq !== inspectorCellSeqRef.current) return;
      setInspectorTarget(
        res.ok
          ? { ...baseTarget, loading: false, fullText: res.data.text, totalBytes: res.data.totalBytes }
          : { ...baseTarget, loading: false, error: res.error.message },
      );
      return;
    }

    if (tag === 'blob' && typeof val === 'object' && val && '$t' in val && val.$t === 'blob') {
      const sig = detectBlobSignature(val.previewHex);
      const shouldAutoImage = sig.isPreviewableImage && val.bytes <= IMAGE_AUTO_PREVIEW_MAX_BYTES;
      const needsManualImage = sig.isPreviewableImage && val.bytes > IMAGE_AUTO_PREVIEW_MAX_BYTES;

      setInspectorTarget({
        ...baseTarget,
        loading: true,
        totalBytes: val.bytes,
        blobSignature: sig,
        blobChunkOffset: 0,
        imageLoading: shouldAutoImage,
        imageNeedsManualLoad: needsManualImage,
      });

      const res = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
        type: 'blob.get',
        ref: val.ref,
        offset: 0,
        length: BLOB_PREVIEW_CHUNK_BYTES,
      });
      if (cellSeq !== inspectorCellSeqRef.current || chunkSeq !== blobChunkSeqRef.current) return;
      if (!res.ok) {
        setInspectorTarget({
          ...baseTarget,
          loading: false,
          blobSignature: sig,
          error: res.error.message,
        });
        return;
      }

      const bytes = base64ToBlobBytes(res.data.bytesBase64);
      const utf8Preview = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const smallComplete = bytes.byteLength >= res.data.totalBytes;

      setInspectorTarget({
        ...baseTarget,
        loading: false,
        totalBytes: res.data.totalBytes,
        hexDump: formatHexDump(bytes, 0),
        utf8Preview,
        blobSignature: sig,
        blobChunkOffset: res.data.offset,
        blobChunkLength: bytes.byteLength,
        blobChunkLoading: false,
        base64Bytes: smallComplete ? res.data.bytesBase64 : undefined,
        imageDataUrl:
          shouldAutoImage && smallComplete ? `data:${sig.mimeType};base64,${res.data.bytesBase64}` : undefined,
        imageLoading: shouldAutoImage && !smallComplete,
        imageNeedsManualLoad: needsManualImage,
      });

      if (shouldAutoImage && !smallComplete) {
        const imgRes = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
          type: 'blob.get',
          ref: val.ref,
        });
        if (cellSeq !== inspectorCellSeqRef.current || imageSeq !== blobImageSeqRef.current) return;
        setInspectorTarget((prev) =>
          prev
            ? imgRes.ok
              ? {
                  ...prev,
                  base64Bytes: imgRes.data.bytesBase64,
                  imageDataUrl: `data:${sig.mimeType};base64,${imgRes.data.bytesBase64}`,
                  imageLoading: false,
                }
              : {
                  ...prev,
                  imageLoading: false,
                }
            : prev,
        );
      }
      return;
    }

    setInspectorTarget(baseTarget);
  };

  const openInspectorArgs = (args: OpenInspectorArgs) => {
    if (
      inspectorTarget &&
      inspectorTarget.tabId === args.tabId &&
      inspectorTarget.column === args.col.name &&
      (inspectorTarget.rowKey ?? inspectorTarget.rowIndex) === (args.rowKey ?? args.rowIndex)
    ) {
      if ((args.startEditing && !inspectorTarget.startInEditMode) || args.initialDraftText !== undefined) {
        setInspectorTarget((prev) =>
          prev
            ? {
                ...prev,
                startInEditMode: args.startEditing ?? prev.startInEditMode,
                initialDraftText: args.initialDraftText ?? prev.initialDraftText,
              }
            : prev,
        );
      }
      return;
    }
    if (inspectorTarget !== null && inspectorDirty) {
      setPendingSwitchReq(args);
      return;
    }
    void loadInspectorTarget(args);
  };

  const handleToggleInspector = () => {
    if (inspectorTarget) {
      setInspectorTarget(null);
      setPendingSwitchReq(null);
      setInspectorDirty(false);
      return;
    }
    if (activeTab?.kind !== 'table' || !activeTab.page) return;
    const focused =
      lastFocusedRef.current && lastFocusedRef.current.tabId === activeTab.id
        ? lastFocusedRef.current
        : null;
    if (focused) {
      openInspectorArgs({
        tabId: activeTab.id,
        table: activeTab.table,
        tableEditable: Boolean(activeTab.page.editable),
        rowIndex: focused.rowIndex,
        rowKey: focused.rowKey,
        col: focused.col,
        value: focused.value,
      });
      return;
    }
    const row0 = activeTab.page.rows[0];
    const col0 = activeTab.page.columns[0];
    if (row0 && col0) {
      openInspectorArgs({
        tabId: activeTab.id,
        table: activeTab.table,
        tableEditable: Boolean(activeTab.page.editable),
        rowIndex: 0,
        rowKey: typeof row0.key === 'string' ? row0.key : null,
        col: col0,
        value: row0.cells[col0.name] ?? null,
      });
    }
  };

  const handleCommitInspectorEdit = async (nextInput: CellInput, overrideExpected?: CellValue) => {
    const targetSnap = inspectorTarget;
    if (!targetSnap || !targetSnap.table || !targetSnap.rowKey) return;
    const targetTable = targetSnap.table;
    const targetRowKey = targetSnap.rowKey;
    const expected = overrideExpected !== undefined ? overrideExpected : targetSnap.value;
    const tab = tabs.find((t): t is TableTabState => t.id === targetSnap.tabId && t.kind === 'table');

    setInspectorSaving(true);
    const res = await bus.request<RowMutationResult>({
      type: 'row.update',
      table: targetTable,
      key: targetRowKey,
      patches: [{ column: targetSnap.column, expected, next: nextInput }],
    });
    setInspectorSaving(false);

    if (res.ok) {
      setInspectorDirty(false);
      setLiveMsg('1개 셀 저장됨');
      if (!res.data.undoable) {
        showToast('info', `저장 완료 (이 테이블은 ${res.data.undoExcludedReason} 사유로 Undo 대상에서 제외됩니다)`);
      }
      if (tab) void fetchTableData(tab);

      if (pendingSwitchReq) {
        const queued = pendingSwitchReq;
        setPendingSwitchReq(null);
        void loadInspectorTarget(queued);
      } else {
        const updatedValue = res.data.row.cells[targetSnap.column] ?? (nextInput as CellValue);
        setInspectorTarget((prev) =>
          prev
            ? {
                ...prev,
                value: updatedValue,
                fullText: typeof nextInput === 'string' ? nextInput : undefined,
                totalBytes: undefined,
                initialDraftText: undefined,
                conflictValue: undefined,
                conflictMessage: undefined,
                error: undefined,
              }
            : prev,
        );
      }
    } else if (res.error.code === 'CONFLICT') {
      const latestVal = res.error.detail?.currentRow?.cells[targetSnap.column];
      setPendingSwitchReq(null);
      if (tab) void fetchTableData(tab);
      setInspectorTarget((prev) =>
        prev
          ? {
              ...prev,
              conflictValue: latestVal,
              conflictMessage: '다른 곳에서 값이 수정되어 충돌이 발생했습니다.',
            }
          : prev,
      );
      showToast('warn', '다른 곳에서 수정되어 최신 값을 확인해주세요.');
    } else if (res.error.code !== 'CANCELLED') {
      showToast('error', res.error.message);
    }
  };

  const handleConfirmInspectorSwitch = (action: 'discard' | 'cancel') => {
    if (action === 'cancel') {
      setPendingSwitchReq(null);
      return;
    }
    if (action === 'discard' && pendingSwitchReq) {
      const queued = pendingSwitchReq;
      setPendingSwitchReq(null);
      setInspectorDirty(false);
      void loadInspectorTarget(queued);
    }
  };

  const handleResolveInspectorConflict = async () => {
    if (!inspectorTarget) return;
    const latestVal = inspectorTarget.conflictValue ?? null;
    setInspectorDirty(false);
    await loadInspectorTarget({
      tabId: inspectorTarget.tabId,
      table: inspectorTarget.table,
      tableEditable: inspectorTarget.editable || inspectorTarget.canUnlockEditing,
      rowIndex: inspectorTarget.rowIndex,
      rowKey: inspectorTarget.rowKey,
      col: inspectorTarget.columnInfo ?? {
        name: inspectorTarget.column,
        declaredType: 'TEXT',
        nullable: true,
        primaryKeyOrder: null,
        defaultExpr: null,
      },
      value: latestVal,
      startEditing: false,
    });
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
        if ((e.target as HTMLElement | null)?.closest('.cm-editor')) return;
        if (inspectorTarget && !inspectorDirty) {
          setInspectorTarget(null);
          setPendingSwitchReq(null);
        } else if (addRowOpen) {
          setAddRowOpen(false);
        }
      } else if (e.altKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        handleToggleInspector();
      } else if (e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarCollapsed((c) => !c);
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
        if ((e.target as HTMLElement | null)?.closest('.cm-editor, input, textarea, [contenteditable="true"]')) {
          return;
        }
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
  }, [activeTab, inspectorTarget, inspectorDirty, addRowOpen, inlineEdit]);

  useEffect(() => {
    return () => {
      sidebarDragCleanupRef.current?.();
      sidebarDragCleanupRef.current = null;
    };
  }, []);

  const startSidebarResize = (e: MouseEvent) => {
    e.preventDefault();
    sidebarDragCleanupRef.current?.();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.max(180, Math.min(480, Math.round(startW + (ev.clientX - startX)))));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (sidebarDragCleanupRef.current === cleanup) {
        sidebarDragCleanupRef.current = null;
      }
    };
    const onUp = () => cleanup();
    sidebarDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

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
  const pendingDrafts = hasPendingUnsentWork(tabs, inlineEdit, inspectorDirty);

  const handleLoadBlobChunk = async (nextOffset: number) => {
    const snap = inspectorTarget;
    if (!snap) return;
    const val = snap.value;
    if (!val || typeof val !== 'object' || !('$t' in val) || val.$t !== 'blob') return;

    const cellSeq = inspectorCellSeqRef.current;
    const chunkSeq = ++blobChunkSeqRef.current;
    setInspectorTarget((prev) => (prev ? { ...prev, blobChunkLoading: true } : prev));
    const res = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
      type: 'blob.get',
      ref: val.ref,
      offset: Math.max(0, nextOffset),
      length: BLOB_PREVIEW_CHUNK_BYTES,
    });
    if (cellSeq !== inspectorCellSeqRef.current || chunkSeq !== blobChunkSeqRef.current) return;
    if (res.ok) {
      const bytes = base64ToBlobBytes(res.data.bytesBase64);
      const utf8Preview = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      setInspectorTarget((prev) =>
        prev
          ? {
              ...prev,
              totalBytes: res.data.totalBytes,
              hexDump: formatHexDump(bytes, res.data.offset),
              utf8Preview,
              blobChunkOffset: res.data.offset,
              blobChunkLength: bytes.byteLength,
              blobChunkLoading: false,
            }
          : prev,
      );
    } else {
      setInspectorTarget((prev) => (prev ? { ...prev, blobChunkLoading: false } : prev));
      showToast('error', res.error.message);
    }
  };

  const handleLoadBlobImage = async () => {
    const snap = inspectorTarget;
    if (!snap) return;
    const val = snap.value;
    if (!val || typeof val !== 'object' || !('$t' in val) || val.$t !== 'blob') return;
    const sig = snap.blobSignature ?? detectBlobSignature(val.previewHex);
    const cellSeq = inspectorCellSeqRef.current;
    const imageSeq = ++blobImageSeqRef.current;

    setInspectorTarget((prev) => (prev ? { ...prev, imageLoading: true } : prev));
    const res = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
      type: 'blob.get',
      ref: val.ref,
    });
    if (cellSeq !== inspectorCellSeqRef.current || imageSeq !== blobImageSeqRef.current) return;
    if (res.ok) {
      setInspectorTarget((prev) =>
        prev
          ? {
              ...prev,
              base64Bytes: res.data.bytesBase64,
              imageDataUrl: `data:${sig.mimeType};base64,${res.data.bytesBase64}`,
              imageLoading: false,
              imageNeedsManualLoad: false,
            }
          : prev,
      );
    } else {
      setInspectorTarget((prev) => (prev ? { ...prev, imageLoading: false } : prev));
      showToast('error', res.error.message);
    }
  };

  const handleDownloadInspectorBlob = async () => {
    const snap = inspectorTarget;
    if (!snap) return;
    const val = snap.value;
    if (!val || typeof val !== 'object' || !('$t' in val) || val.$t !== 'blob') return;

    const cellSeq = inspectorCellSeqRef.current;
    let base64 = snap.base64Bytes;
    if (base64 === undefined) {
      setInspectorTarget((prev) => (prev ? { ...prev, blobDownloading: true } : prev));
      const res = await bus.request<{ readonly bytesBase64: string; readonly totalBytes: number; readonly offset: number }>({
        type: 'blob.get',
        ref: val.ref,
      });
      if (cellSeq === inspectorCellSeqRef.current) {
        setInspectorTarget((prev) =>
          prev
            ? {
                ...prev,
                blobDownloading: false,
                base64Bytes: res.ok ? res.data.bytesBase64 : prev.base64Bytes,
              }
            : prev,
        );
      }
      if (!res.ok) {
        showToast('error', res.error.message);
        return;
      }
      base64 = res.data.bytesBase64;
    }

    const bytes = base64ToBlobBytes(base64);
    const mime = snap.blobSignature?.mimeType ?? 'application/octet-stream';
    const ext = snap.blobSignature?.extension ?? 'bin';
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${snap.column}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderInspector = () =>
    inspectorTarget ? (
      <CellInspector
        target={inspectorTarget}
        dock={inspectorDock}
        sizePx={inspectorDock === 'right' ? inspectorRightSize : inspectorBottomSize}
        liveFollow={inspectorLiveFollow}
        pendingSwitchNotice={pendingSwitchReq !== null}
        saving={inspectorSaving}
        onClose={() => {
          setInspectorTarget(null);
          setPendingSwitchReq(null);
          setInspectorDirty(false);
        }}
        onToggleDock={() => setInspectorDock((d) => (d === 'right' ? 'bottom' : 'right'))}
        onToggleLiveFollow={() => setInspectorLiveFollow((f) => !f)}
        onResize={(nextSize) => {
          if (inspectorDock === 'right') setInspectorRightSize(nextSize);
          else setInspectorBottomSize(nextSize);
        }}
        onDirtyChange={setInspectorDirty}
        onCommit={(nextInput, overrideExpected) =>
          void handleCommitInspectorEdit(nextInput, overrideExpected)
        }
        onUnlockEditing={() => void toggleWorkingMode()}
        onCopy={(txt) => {
          void navigator.clipboard?.writeText(txt);
          showToast('info', '클립보드에 복사했습니다.');
        }}
        onDownloadBlob={() => void handleDownloadInspectorBlob()}
        onLoadBlobChunk={(offset) => void handleLoadBlobChunk(offset)}
        onLoadBlobImage={() => void handleLoadBlobImage()}
        onConfirmSwitch={handleConfirmInspectorSwitch}
        onResolveConflict={() => void handleResolveInspectorConflict()}
      />
    ) : null;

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
                setInspectorTarget(null);
                setInspectorDirty(false);
                setPendingSwitchReq(null);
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
          <>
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
          <div
            class="pane-splitter pane-splitter-vertical"
            role="separator"
            aria-orientation="vertical"
            aria-label="사이드바 너비 조절"
            title="드래그하여 사이드바 너비 조절 (Alt+B: 접기)"
            onMouseDown={startSidebarResize}
          />
        </>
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
                key={activeTab.id}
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
                layout={tableLayouts[activeTab.id] ?? createGridLayout()}
                onLayoutChange={(nextLayout) =>
                  setTableLayouts((prev) => ({ ...prev, [activeTab.id]: nextLayout }))
                }
                inspectorOpen={inspectorTarget !== null}
                inspectedCellKey={
                  inspectorTarget
                    ? `${inspectorTarget.tabId}|${inspectorTarget.rowKey ?? inspectorTarget.rowIndex}|${inspectorTarget.column}`
                    : null
                }
                onToggleInspector={handleToggleInspector}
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
                onOpenCellInspector={(req) =>
                  openInspectorArgs({
                    tabId: activeTab.id,
                    table: activeTab.table,
                    tableEditable: Boolean(activeTab.page?.editable),
                    rowIndex: req.rowIndex,
                    rowKey: req.rowKey,
                    col: req.col,
                    value: req.value,
                    startEditing: req.startEditing,
                    initialDraftText: req.initialDraftText,
                  })
                }
                onFocusCellChange={(focus) => {
                  lastFocusedRef.current = {
                    ...focus,
                    tabId: activeTab.id,
                    table: activeTab.table,
                    tableEditable: Boolean(activeTab.page?.editable),
                  };
                  if (inspectorTarget && inspectorLiveFollow) {
                    openInspectorArgs({
                      tabId: activeTab.id,
                      table: activeTab.table,
                      tableEditable: Boolean(activeTab.page?.editable),
                      rowIndex: focus.rowIndex,
                      rowKey: focus.rowKey,
                      col: focus.col,
                      value: focus.value,
                      startEditing: false,
                    });
                  }
                }}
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
                onInspectCell={(colName, val, rowIdx) =>
                  openInspectorArgs({
                    tabId: activeTab.id,
                    tableEditable: false,
                    rowIndex: rowIdx,
                    rowKey: null,
                    col: {
                      name: colName,
                      declaredType: 'ANY',
                      nullable: true,
                      primaryKeyOrder: null,
                      defaultExpr: null,
                    },
                    value: val,
                  })
                }
              />
            ) : (
              <div class="grid-empty-state">
                좌측 테이블을 선택하거나 상단 <strong>+ SQL 쿼리</strong>를 눌러 시작하세요.
              </div>
            )}
          </div>

          {inspectorDock === 'bottom' ? renderInspector() : null}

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

        {inspectorDock === 'right' ? renderInspector() : null}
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
