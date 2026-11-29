// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogNode, TableDetail, TablePage } from '../../src/shared/sqlTypes';
import { createGridLayout, resizeRow, rowLayoutKey } from '../../src/webview/state/gridLayout';
import { hasPendingUnsentWork, type CellInspectionTarget } from '../../src/webview/state/store';
import { CellInspector } from '../../src/webview/views/CellInspector';
import { DataGrid } from '../../src/webview/views/DataGrid';
import { SchemaTree } from '../../src/webview/views/SchemaTree';

let container: HTMLElement | null = null;

afterEach(() => {
  if (container) {
    render(null, container);
    container.remove();
    container = null;
  }
});

function mount(vnode: preact.ComponentChild): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    render(vnode, container!);
  });
  return container;
}

describe('Webview Preact Views seam', () => {
  it('DataGrid renders ARIA grid, special cell types, sorting, AND filters, and inline edit', () => {
    const page: TablePage = {
      editable: true,
      table: { schema: 'main', name: 'users' },
      identityKind: 'pk',
      withoutRowId: false,
      columns: [
        { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKeyOrder: 1, defaultExpr: null },
        { name: 'name', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
        { name: 'big', declaredType: 'INTEGER', nullable: true, primaryKeyOrder: null, defaultExpr: null },
        { name: 'raw', declaredType: 'BLOB', nullable: true, primaryKeyOrder: null, defaultExpr: null },
      ],
      rows: [
        {
          key: 'k1' as never,
          cells: {
            id: 1,
            name: null,
            big: { $t: 'bigint', v: '9007199254740999' },
            raw: { $t: 'blob', bytes: 128, previewHex: 'deadbeef', ref: 'b1' as never },
          },
        },
      ],
      pagination: {
        limit: 200,
        offset: 0,
        strategy: 'offset',
        hasMore: false,
        nextCursor: null,
        prevCursor: null,
      },
    };

    const onToggleSort = vi.fn();
    const onAddFilter = vi.fn();
    const onNotifyReadOnlyAttempt = vi.fn();
    const onStartEdit = vi.fn();
    const onCommitEdit = vi.fn();
    const onCancelEdit = vi.fn();

    const root = mount(
      <DataGrid
        tabId="t1"
        page={page}
        loading={false}
        errorMessage={null}
        canEditSession={false}
        sort={[]}
        filters={[]}
        hiddenColumns={[]}
        selectedKeys={[]}
        searchText=""
        searchOpen={false}
        inlineEdit={null}
        onToggleSort={onToggleSort}
        onClearSort={vi.fn()}
        onAddFilter={onAddFilter}
        onRemoveFilter={vi.fn()}
        onToggleHideColumn={vi.fn()}
        onShowAllColumns={vi.fn()}
        onToggleRowSelect={vi.fn()}
        onToggleSelectAll={vi.fn()}
        onStartEdit={onStartEdit}
        onChangeDraft={vi.fn()}
        onCommitEdit={onCommitEdit}
        onCancelEdit={onCancelEdit}
        onSetNullCell={vi.fn()}
        onInspectCell={vi.fn()}
        onCopyText={vi.fn()}
        onGenerateUpdateSql={vi.fn()}
        onOpenAddRow={vi.fn()}
        onSearchChange={vi.fn()}
        onCloseSearch={vi.fn()}
        onNotifyReadOnlyAttempt={onNotifyReadOnlyAttempt}
      />,
    );

    expect(root.querySelector('[role="grid"]')).not.toBeNull();
    expect(root.textContent).toContain('NULL');
    expect(root.textContent).toContain('9007199254740999');
    expect(root.textContent).toContain('BLOB · 128 B');

    // Header click triggers sort
    const headers = root.querySelectorAll('[role="columnheader"]');
    act(() => {
      headers[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onToggleSort).toHaveBeenCalledWith('name');

    // Double click in read-only mode notifies read-only prompt instead of opening edit
    const cells = root.querySelectorAll('[role="gridcell"]');
    act(() => {
      cells[1]?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onNotifyReadOnlyAttempt).toHaveBeenCalledTimes(1);

    // Filter popover submits AND filter
    const addFilterBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 필터'),
    )!;
    act(() => {
      addFilterBtn.click();
    });
    const filterInput = root.querySelector('.filter-popover input[type="text"]') as HTMLInputElement;
    act(() => {
      filterInput.value = 'alice';
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = root.querySelector('form.filter-popover') as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onAddFilter).toHaveBeenCalledWith({ column: 'id', op: 'contains', value: 'alice' });

    // Inline editor commits on Enter and cancels on Esc
    act(() => {
      render(
        <DataGrid
          tabId="t1"
          page={page}
          loading={false}
          errorMessage={null}
          canEditSession={true}
          sort={[]}
          filters={[]}
          hiddenColumns={[]}
          selectedKeys={[]}
          searchText=""
          searchOpen={false}
          inlineEdit={{
            tabId: 't1',
            rowIndex: 0,
            colName: 'name',
            rowKey: 'k1',
            expected: null,
            draftText: '홍길동',
            isNull: false,
          }}
          onToggleSort={onToggleSort}
          onClearSort={vi.fn()}
          onAddFilter={onAddFilter}
          onRemoveFilter={vi.fn()}
          onToggleHideColumn={vi.fn()}
          onShowAllColumns={vi.fn()}
          onToggleRowSelect={vi.fn()}
          onToggleSelectAll={vi.fn()}
          onStartEdit={onStartEdit}
          onChangeDraft={vi.fn()}
          onCommitEdit={onCommitEdit}
          onCancelEdit={onCancelEdit}
          onSetNullCell={vi.fn()}
          onInspectCell={vi.fn()}
          onCopyText={vi.fn()}
          onGenerateUpdateSql={vi.fn()}
          onOpenAddRow={vi.fn()}
          onSearchChange={vi.fn()}
          onCloseSearch={vi.fn()}
          onNotifyReadOnlyAttempt={onNotifyReadOnlyAttempt}
        />,
        root,
      );
    });

    const editorInput = root.querySelector('.inline-editor-input') as HTMLInputElement;
    expect(editorInput).not.toBeNull();
    act(() => {
      editorInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      editorInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCommitEdit).toHaveBeenCalledWith('홍길동');
    expect(onCancelEdit).toHaveBeenCalledTimes(1);
  });

  it('SchemaTree filters tables, shows WITHOUT ROWID and read-only badges, and lazy-expands details', () => {
    const catalog: CatalogNode[] = [
      {
        kind: 'schema',
        name: 'main',
        children: [
          {
            kind: 'table',
            ref: { schema: 'main', name: 'kv_store' },
            editable: true,
            withoutRowId: true,
            estimatedRows: 2,
          },
          {
            kind: 'view',
            ref: { schema: 'main', name: 'v_summary' },
            editable: false,
            readOnlyReason: 'view',
            estimatedRows: null,
          },
        ],
      },
    ];
    const details: Record<string, TableDetail> = {
      'main.kv_store': {
        ref: { schema: 'main', name: 'kv_store' },
        kind: 'table',
        columns: [
          { name: 'ns', declaredType: 'TEXT', nullable: false, primaryKeyOrder: 1, defaultExpr: null },
        ],
        foreignKeys: [],
        indexes: [],
        triggers: ['tr_kv'],
        editability: { editable: true, identityKind: 'composite-pk', keyColumns: ['ns'], withoutRowId: true },
        undoEligibility: { undoable: false, reason: 'table-has-triggers' },
        estimatedRows: 2,
      },
    };

    const onExpandTable = vi.fn();
    const onOpenTable = vi.fn();

    const root = mount(
      <SchemaTree
        catalog={catalog}
        details={details}
        activeTableKey="main.kv_store"
        filterText=""
        onFilterChange={vi.fn()}
        onOpenTable={onOpenTable}
        onExpandTable={onExpandTable}
        onSortColumn={vi.fn()}
        onFilterColumn={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    expect(root.textContent).toContain('kv_store');
    expect(root.textContent).toContain('v_summary');
    expect(root.textContent).toContain('🔑');
    expect(root.textContent).toContain('🔒');

    // Expand kv_store shows lazy details & trigger notice
    const expandBtn = root.querySelector('button[aria-label="kv_store 펼치기"]') as HTMLButtonElement;
    act(() => {
      expandBtn.click();
    });
    expect(root.textContent).toContain('트리거: tr_kv');

    // Expand v_summary triggers onExpandTable since not cached
    const expandView = root.querySelector('button[aria-label="v_summary 펼치기"]') as HTMLButtonElement;
    act(() => {
      expandView.click();
    });
    expect(onExpandTable).toHaveBeenCalledWith({ schema: 'main', name: 'v_summary' });

    // Filtered view hides non-matching tables
    act(() => {
      render(
        <SchemaTree
          catalog={catalog}
          details={details}
          activeTableKey={null}
          filterText="v_sum"
          onFilterChange={vi.fn()}
          onOpenTable={onOpenTable}
          onExpandTable={onExpandTable}
          onSortColumn={vi.fn()}
          onFilterColumn={vi.fn()}
          onCopyText={vi.fn()}
        />,
        root,
      );
    });
    expect(root.textContent).toContain('v_summary');
    expect(root.textContent).not.toContain('kv_store');
  });

  it('DataGrid routes multiline double-click to CellInspector and supports col/row resize, auto-fit, and Wrap density', () => {
    const page: TablePage = {
      editable: true,
      table: { schema: 'main', name: 'notes' },
      identityKind: 'pk',
      withoutRowId: false,
      columns: [
        { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKeyOrder: 1, defaultExpr: null },
        { name: 'title', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
        { name: 'body', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
      ],
      rows: [
        {
          key: 'n1' as never,
          cells: {
            id: 1,
            title: 'short',
            body: 'line 1\nline 2\nline 3\nline 4\nline 5',
          },
        },
      ],
      pagination: {
        limit: 200,
        offset: 0,
        strategy: 'offset',
        hasMore: false,
        nextCursor: null,
        prevCursor: null,
      },
    };

    const onToggleSort = vi.fn();
    const onStartEdit = vi.fn();
    const onOpenCellInspector = vi.fn();

    const root = mount(
      <DataGrid
        tabId="t-notes"
        page={page}
        loading={false}
        errorMessage={null}
        canEditSession={true}
        sort={[]}
        filters={[]}
        hiddenColumns={[]}
        selectedKeys={[]}
        searchText=""
        searchOpen={false}
        inlineEdit={null}
        layout={createGridLayout()}
        onToggleSort={onToggleSort}
        onClearSort={vi.fn()}
        onAddFilter={vi.fn()}
        onRemoveFilter={vi.fn()}
        onToggleHideColumn={vi.fn()}
        onShowAllColumns={vi.fn()}
        onToggleRowSelect={vi.fn()}
        onToggleSelectAll={vi.fn()}
        onStartEdit={onStartEdit}
        onChangeDraft={vi.fn()}
        onCommitEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onSetNullCell={vi.fn()}
        onInspectCell={vi.fn()}
        onOpenCellInspector={onOpenCellInspector}
        onCopyText={vi.fn()}
        onGenerateUpdateSql={vi.fn()}
        onOpenAddRow={vi.fn()}
        onSearchChange={vi.fn()}
        onCloseSearch={vi.fn()}
        onNotifyReadOnlyAttempt={vi.fn()}
      />,
    );

    // Double-clicking multiline cell opens CellInspector preserving \n instead of inline <input>
    const cells = root.querySelectorAll('[role="gridcell"]');
    act(() => {
      cells[2]?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onStartEdit).not.toHaveBeenCalled();
    expect(root.querySelector('.inline-editor-input')).toBeNull();
    expect(onOpenCellInspector).toHaveBeenCalledWith(
      expect.objectContaining({
        rowIndex: 0,
        rowKey: 'n1',
        startEditing: true,
        value: 'line 1\nline 2\nline 3\nline 4\nline 5',
      }),
    );

    // Double-clicking short scalar opens inline <input>
    act(() => {
      cells[1]?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onStartEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        colName: 'title',
        draftText: 'short',
      }),
    );

    // Dragging column resize handle updates width without firing sort on header click
    const headers = root.querySelectorAll('[role="columnheader"]');
    const titleHeader = headers[1] as HTMLElement;
    const widthBefore = parseInt(titleHeader.style.width, 10);
    const colHandle = titleHeader.querySelector('.col-resize-handle') as HTMLElement;
    act(() => {
      colHandle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 100 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 250 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 250 }));
      titleHeader.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const widthAfterDrag = parseInt((root.querySelectorAll('[role="columnheader"]')[1] as HTMLElement).style.width, 10);
    expect(widthAfterDrag).toBe(widthBefore + 150);
    expect(onToggleSort).not.toHaveBeenCalled();

    // Double-clicking col-resize handle auto-fits column width
    act(() => {
      (root.querySelectorAll('[role="columnheader"]')[1]!.querySelector('.col-resize-handle') as HTMLElement).dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true }),
      );
    });
    const widthAfterAutoFit = parseInt((root.querySelectorAll('[role="columnheader"]')[1] as HTMLElement).style.width, 10);
    expect(widthAfterAutoFit).toBeLessThan(widthAfterDrag);

    // Switching density to Wrap wraps row and expands height above 24px
    const wrapBtn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === 'Wrap')!;
    act(() => {
      wrapBtn.click();
    });
    const dataRow = root.querySelector('.grid-body-window [role="row"]') as HTMLElement;
    expect(dataRow.classList.contains('is-wrapped')).toBe(true);
    expect(parseInt(dataRow.style.height, 10)).toBeGreaterThan(24);

    // Dragging row resize handle adjusts row height cleanly
    const heightBeforeDrag = parseInt(dataRow.style.height, 10);
    const rowHandle = root.querySelector('.row-resize-handle') as HTMLElement;
    act(() => {
      rowHandle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 10 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 90 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientY: 90 }));
    });
    const heightAfterDrag = parseInt((root.querySelector('.grid-body-window [role="row"]') as HTMLElement).style.height, 10);
    expect(heightAfterDrag).toBe(heightBeforeDrag + 80);
  });

  it('CellInspector enforces >4KB loading gate, NULL toggle, JSON Pretty, dirty switch guard, and hasPendingUnsentWork', () => {
    expect(hasPendingUnsentWork([], null, true)).toBe(true);
    expect(hasPendingUnsentWork([], null, false)).toBe(false);

    const onCommit = vi.fn();
    const onDirtyChange = vi.fn();
    const onConfirmSwitch = vi.fn();

    const loadingTarget: CellInspectionTarget = {
      tabId: 't1',
      table: { schema: 'main', name: 'docs' },
      rowKey: 'k1',
      rowIndex: 0,
      column: 'payload',
      columnInfo: { name: 'payload', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
      value: { $t: 'text-truncated', preview: 'head', totalBytes: 6000, handle: 'h1' as never },
      editable: true,
      canUnlockEditing: false,
      loading: true,
    };

    const root = mount(
      <CellInspector
        target={loadingTarget}
        dock="right"
        sizePx={360}
        liveFollow={true}
        pendingSwitchNotice={false}
        saving={false}
        onClose={vi.fn()}
        onToggleDock={vi.fn()}
        onToggleLiveFollow={vi.fn()}
        onResize={vi.fn()}
        onDirtyChange={onDirtyChange}
        onCommit={onCommit}
        onUnlockEditing={vi.fn()}
        onCopy={vi.fn()}
        onDownloadBlob={vi.fn()}
        onConfirmSwitch={onConfirmSwitch}
        onResolveConflict={vi.fn()}
      />,
    );

    const saveDisabledWhileLoading = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('저장 (Ctrl+Enter)'),
    ) as HTMLButtonElement;
    const nullBtnWhileLoading = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('NULL'),
    ) as HTMLButtonElement;
    expect(saveDisabledWhileLoading.disabled).toBe(true);
    expect(nullBtnWhileLoading.disabled).toBe(true);

    // Finish loading with multiline JSON payload
    const loadedTarget: CellInspectionTarget = {
      ...loadingTarget,
      loading: false,
      fullText: '{"a":1,"b":"line1\\nline2"}',
    };
    act(() => {
      render(
        <CellInspector
          target={loadedTarget}
          dock="right"
          sizePx={360}
          liveFollow={true}
          pendingSwitchNotice={false}
          saving={false}
          onClose={vi.fn()}
          onToggleDock={vi.fn()}
          onToggleLiveFollow={vi.fn()}
          onResize={vi.fn()}
          onDirtyChange={onDirtyChange}
          onCommit={onCommit}
          onUnlockEditing={vi.fn()}
          onCopy={vi.fn()}
          onDownloadBlob={vi.fn()}
          onConfirmSwitch={onConfirmSwitch}
          onResolveConflict={vi.fn()}
        />,
        root,
      );
    });

    // Toggling NULL must stay active even after CodeMirror syncs empty doc
    const nullBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('NULL'),
    ) as HTMLButtonElement;
    act(() => {
      nullBtn.click();
    });
    expect(nullBtn.classList.contains('is-active')).toBe(true);
    expect(root.textContent).not.toContain('26자');
    expect(root.textContent).not.toContain('26 B');
    const saveBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('저장 (Ctrl+Enter)'),
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    act(() => {
      saveBtn.click();
    });
    expect(onCommit).toHaveBeenLastCalledWith(null, undefined);

    // Reset NULL and use Pretty 포맷 -> saves multiline indented JSON preserving newlines
    act(() => {
      nullBtn.click();
    });
    const prettyFormatBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent === 'Pretty 포맷',
    ) as HTMLButtonElement;
    act(() => {
      prettyFormatBtn.click();
    });
    act(() => {
      saveBtn.click();
    });
    expect(onCommit).toHaveBeenLastCalledWith('{\n  "a": 1,\n  "b": "line1\\nline2"\n}', undefined);

    // Read-only JSON Pretty toggle + dirty switch notice banner
    const readOnlyJsonTarget: CellInspectionTarget = {
      ...loadedTarget,
      editable: false,
      canUnlockEditing: true,
      value: '{"k":123}',
      fullText: undefined,
    };
    act(() => {
      render(
        <CellInspector
          target={readOnlyJsonTarget}
          dock="bottom"
          sizePx={240}
          liveFollow={true}
          pendingSwitchNotice={true}
          saving={false}
          onClose={vi.fn()}
          onToggleDock={vi.fn()}
          onToggleLiveFollow={vi.fn()}
          onResize={vi.fn()}
          onDirtyChange={onDirtyChange}
          onCommit={onCommit}
          onUnlockEditing={vi.fn()}
          onCopy={vi.fn()}
          onDownloadBlob={vi.fn()}
          onConfirmSwitch={onConfirmSwitch}
          onResolveConflict={vi.fn()}
        />,
        root,
      );
    });

    const prettyToggle = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent === 'Pretty JSON',
    ) as HTMLButtonElement;
    act(() => {
      prettyToggle.click();
    });
    expect(root.querySelector('.inspector-readonly-pre')?.textContent).toContain('\n  "k": 123');

    const discardBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent === '버리고 이동',
    ) as HTMLButtonElement;
    const cancelSwitchBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent === '계속 편집',
    ) as HTMLButtonElement;
    act(() => {
      discardBtn.click();
      cancelSwitchBtn.click();
    });
    expect(onConfirmSwitch).toHaveBeenCalledWith('discard');
    expect(onConfirmSwitch).toHaveBeenCalledWith('cancel');
  });

  it('CellInspector pages 4KB BLOB chunks safely and supports auto/opt-in raster image preview', () => {
    const onLoadBlobChunk = vi.fn();
    const onLoadBlobImage = vi.fn();

    const binaryBlobTarget: CellInspectionTarget = {
      tabId: 't1',
      rowKey: 'k1',
      rowIndex: 0,
      column: 'embedding',
      value: { $t: 'blob', bytes: 1_572_864, previewHex: 'deadbeef00010203', ref: 'r1' as never },
      editable: false,
      canUnlockEditing: false,
      loading: false,
      totalBytes: 1_572_864,
      blobSignature: {
        kind: 'binary',
        label: 'Binary',
        mimeType: 'application/octet-stream',
        extension: 'bin',
        isPreviewableImage: false,
      },
      blobChunkOffset: 0,
      blobChunkLength: 4096,
      hexDump: '00000000  de ad be ef                                      ....',
      utf8Preview: '....',
    };

    const root = mount(
      <CellInspector
        target={binaryBlobTarget}
        dock="right"
        sizePx={360}
        liveFollow={true}
        pendingSwitchNotice={false}
        saving={false}
        onClose={vi.fn()}
        onToggleDock={vi.fn()}
        onToggleLiveFollow={vi.fn()}
        onResize={vi.fn()}
        onDirtyChange={vi.fn()}
        onCommit={vi.fn()}
        onUnlockEditing={vi.fn()}
        onCopy={vi.fn()}
        onDownloadBlob={vi.fn()}
        onLoadBlobChunk={onLoadBlobChunk}
        onLoadBlobImage={onLoadBlobImage}
        onConfirmSwitch={vi.fn()}
        onResolveConflict={vi.fn()}
      />,
    );

    expect(root.textContent).toContain('0x00000000 – 0x00000FFF');
    const prevBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('이전 4KB'),
    ) as HTMLButtonElement;
    const nextBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('다음 4KB'),
    ) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    act(() => {
      nextBtn.click();
    });
    expect(onLoadBlobChunk).toHaveBeenCalledWith(4096);

    // Small PNG defaults to Image tab and renders <img>
    const pngTarget: CellInspectionTarget = {
      ...binaryBlobTarget,
      column: 'avatar',
      rowKey: 'k2',
      value: { $t: 'blob', bytes: 256, previewHex: '89504e470d0a1a0a', ref: 'r2' as never },
      totalBytes: 256,
      blobSignature: {
        kind: 'png',
        label: 'PNG',
        mimeType: 'image/png',
        extension: 'png',
        isPreviewableImage: true,
      },
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      imageLoading: false,
    };
    act(() => {
      render(
        <CellInspector
          target={pngTarget}
          dock="right"
          sizePx={360}
          liveFollow={true}
          pendingSwitchNotice={false}
          saving={false}
          onClose={vi.fn()}
          onToggleDock={vi.fn()}
          onToggleLiveFollow={vi.fn()}
          onResize={vi.fn()}
          onDirtyChange={vi.fn()}
          onCommit={vi.fn()}
          onUnlockEditing={vi.fn()}
          onCopy={vi.fn()}
          onDownloadBlob={vi.fn()}
          onLoadBlobChunk={onLoadBlobChunk}
          onLoadBlobImage={onLoadBlobImage}
          onConfirmSwitch={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
        root,
      );
    });

    const img = root.querySelector('img.inspector-image-preview') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toContain('data:image/png;base64,iVBORw0KGgo=');

    // >5 MB PNG prompts opt-in load button before fetching full bytes
    const hugePngTarget: CellInspectionTarget = {
      ...pngTarget,
      rowKey: 'k3',
      value: { $t: 'blob', bytes: 6 * 1024 * 1024, previewHex: '89504e470d0a1a0a', ref: 'r3' as never },
      totalBytes: 6 * 1024 * 1024,
      imageDataUrl: undefined,
      imageNeedsManualLoad: true,
    };
    act(() => {
      render(
        <CellInspector
          target={hugePngTarget}
          dock="right"
          sizePx={360}
          liveFollow={true}
          pendingSwitchNotice={false}
          saving={false}
          onClose={vi.fn()}
          onToggleDock={vi.fn()}
          onToggleLiveFollow={vi.fn()}
          onResize={vi.fn()}
          onDirtyChange={vi.fn()}
          onCommit={vi.fn()}
          onUnlockEditing={vi.fn()}
          onCopy={vi.fn()}
          onDownloadBlob={vi.fn()}
          onLoadBlobChunk={onLoadBlobChunk}
          onLoadBlobImage={onLoadBlobImage}
          onConfirmSwitch={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
        root,
      );
    });

    const loadImgBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent === '이미지 미리보기 불러오기',
    ) as HTMLButtonElement;
    expect(loadImgBtn).not.toBeNull();
    act(() => {
      loadImgBtn.click();
    });
    expect(onLoadBlobImage).toHaveBeenCalledTimes(1);
  });

  it('DataGrid wraps rows >= 32px, renders hover expand buttons, toggles Space on inspected cell, and displays NULL meta cleanly', () => {
    const page: TablePage = {
      editable: true,
      table: { schema: 'main', name: 'notes' },
      identityKind: 'pk',
      withoutRowId: false,
      columns: [
        { name: 'id', declaredType: 'INTEGER', nullable: false, primaryKeyOrder: 1, defaultExpr: null },
        { name: 'title', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
      ],
      rows: [
        {
          key: 'k1' as never,
          cells: { id: 1, title: 'short' },
        },
      ],
      pagination: {
        limit: 200,
        offset: 0,
        strategy: 'offset',
        hasMore: false,
        nextCursor: null,
        prevCursor: null,
      },
    };

    const onOpenCellInspector = vi.fn();
    const onToggleInspector = vi.fn();
    const layout32 = resizeRow(createGridLayout(), rowLayoutKey(page.rows[0]!, 0), 32);

    const root = mount(
      <DataGrid
        tabId="t-wrap32"
        page={page}
        loading={false}
        errorMessage={null}
        canEditSession={true}
        sort={[]}
        filters={[]}
        hiddenColumns={[]}
        selectedKeys={[]}
        searchText=""
        searchOpen={false}
        inlineEdit={null}
        layout={layout32}
        inspectorOpen={true}
        inspectedCellKey="t-wrap32|k1|title"
        onToggleSort={vi.fn()}
        onClearSort={vi.fn()}
        onAddFilter={vi.fn()}
        onRemoveFilter={vi.fn()}
        onToggleHideColumn={vi.fn()}
        onShowAllColumns={vi.fn()}
        onToggleRowSelect={vi.fn()}
        onToggleSelectAll={vi.fn()}
        onStartEdit={vi.fn()}
        onChangeDraft={vi.fn()}
        onCommitEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onSetNullCell={vi.fn()}
        onOpenCellInspector={onOpenCellInspector}
        onToggleInspector={onToggleInspector}
        onCopyText={vi.fn()}
        onGenerateUpdateSql={vi.fn()}
        onOpenAddRow={vi.fn()}
        onSearchChange={vi.fn()}
        onCloseSearch={vi.fn()}
        onNotifyReadOnlyAttempt={vi.fn()}
      />,
    );

    const dataRow = root.querySelector('.grid-body-window [role="row"]') as HTMLElement;
    expect(dataRow.classList.contains('is-wrapped')).toBe(true);

    const cells = root.querySelectorAll('[role="gridcell"]');
    expect(cells[1]?.querySelector('.cell-expand-btn')).not.toBeNull();

    act(() => {
      cells[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      cells[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(onToggleInspector).toHaveBeenCalledTimes(1);

    const nullTarget: CellInspectionTarget = {
      tabId: 't-wrap32',
      table: { schema: 'main', name: 'notes' },
      rowKey: 'k1',
      rowIndex: 0,
      column: 'title',
      columnInfo: { name: 'title', declaredType: 'TEXT', nullable: true, primaryKeyOrder: null, defaultExpr: null },
      value: null,
      editable: false,
      canUnlockEditing: true,
      loading: false,
    };
    act(() => {
      render(
        <CellInspector
          target={nullTarget}
          dock="right"
          sizePx={360}
          liveFollow={true}
          pendingSwitchNotice={false}
          saving={false}
          onClose={vi.fn()}
          onToggleDock={vi.fn()}
          onToggleLiveFollow={vi.fn()}
          onResize={vi.fn()}
          onDirtyChange={vi.fn()}
          onCommit={vi.fn()}
          onUnlockEditing={vi.fn()}
          onCopy={vi.fn()}
          onDownloadBlob={vi.fn()}
          onConfirmSwitch={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
        root,
      );
    });
    expect(root.textContent).toContain('NULL');
    expect(root.textContent).not.toContain('4자');
  });
});
