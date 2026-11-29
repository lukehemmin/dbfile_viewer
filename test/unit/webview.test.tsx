// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogNode, TableDetail, TablePage } from '../../src/shared/sqlTypes';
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
});
