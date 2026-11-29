import { useState } from 'preact/hooks';
import { isCatalogGroupNode, type CatalogNode, type RelationRef, type TableDetail } from '../../shared/sqlTypes';

interface SchemaTreeProps {
  readonly catalog: readonly CatalogNode[];
  readonly details: Readonly<Record<string, TableDetail>>;
  readonly activeTableKey: string | null;
  readonly filterText: string;
  readonly onFilterChange: (value: string) => void;
  readonly onOpenTable: (table: RelationRef) => void;
  readonly onExpandTable: (table: RelationRef) => void;
  readonly onSortColumn: (table: RelationRef, column: string) => void;
  readonly onFilterColumn: (table: RelationRef, column: string) => void;
  readonly onCopyText: (text: string) => void;
}

function relKey(ref: RelationRef): string {
  return `${ref.schema ?? 'main'}.${ref.name}`;
}

export function SchemaTree(props: SchemaTreeProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [colMenu, setColMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly table: RelationRef;
    readonly column: string;
  } | null>(null);

  const query = props.filterText.trim().toLowerCase();

  const toggleExpand = (ref: RelationRef) => {
    const key = relKey(ref);
    const next = !expanded[key];
    setExpanded((prev) => ({ ...prev, [key]: next }));
    if (next && !props.details[key]) {
      props.onExpandTable(ref);
    }
  };

  const renderNode = (node: CatalogNode) => {
    if (isCatalogGroupNode(node)) {
      const visibleChildren = node.children.filter((child) => {
        if (isCatalogGroupNode(child)) return true;
        return !query || child.ref.name.toLowerCase().includes(query);
      });
      return (
        <div class="tree-group" key={`${node.kind}:${node.name}`}>
          <div class="tree-group-header">{node.name}</div>
          {visibleChildren.map((child) => renderNode(child))}
        </div>
      );
    }

    const key = relKey(node.ref);
    const isExpanded = Boolean(expanded[key]);
    const detail = props.details[key];
    const isActive = props.activeTableKey === key;

    const readOnlyBadge = !node.editable
      ? node.readOnlyReason === 'view'
        ? '뷰는 읽기 전용입니다'
        : node.readOnlyReason === 'virtual-table'
          ? '가상 테이블은 읽기 전용입니다'
          : '고유 키가 없어 읽기 전용입니다'
      : null;

    return (
      <div class="tree-item" key={key}>
        <div class={`tree-row ${isActive ? 'is-active' : ''}`}>
          <button
            type="button"
            class="tree-expander"
            aria-expanded={isExpanded}
            aria-label={`${node.ref.name} 펼치기`}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpand(node.ref);
            }}
          >
            {isExpanded ? '▾' : '▸'}
          </button>
          <button
            type="button"
            class="tree-label-btn"
            onClick={() => props.onOpenTable(node.ref)}
            title={readOnlyBadge ?? node.ref.name}
          >
            <span class="tree-name">{node.ref.name}</span>
            <span class="tree-badges">
              {node.withoutRowId ? (
                <span class="badge-icon" title="WITHOUT ROWID (복합 PK 편집 가능)">
                  🔑
                </span>
              ) : null}
              {!node.editable ? (
                <span class="badge-icon" title={readOnlyBadge ?? '읽기 전용'}>
                  🔒
                </span>
              ) : null}
              {detail && !detail.undoEligibility.undoable ? (
                <span
                  class="badge-icon"
                  title={
                    detail.undoEligibility.reason === 'table-has-triggers'
                      ? '트리거가 있어 Undo 불가'
                      : 'ON DELETE CASCADE 외래키로 Undo 불가'
                  }
                >
                  ⚡
                </span>
              ) : null}
              {node.estimatedRows !== null ? (
                <span class="tree-count">~{node.estimatedRows.toLocaleString()}</span>
              ) : null}
            </span>
          </button>
        </div>

        {isExpanded ? (
          <div class="tree-children">
            {!detail ? (
              <div class="tree-loading">불러오는 중…</div>
            ) : (
              <>
                {detail.columns.map((col) => (
                  <div
                    key={col.name}
                    class="tree-col-row"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setColMenu({
                        x: e.clientX,
                        y: e.clientY,
                        table: node.ref,
                        column: col.name,
                      });
                    }}
                    title={`${col.name} ${col.declaredType || 'ANY'}${col.nullable ? '' : ' NOT NULL'}${col.defaultExpr ? ` DEFAULT ${col.defaultExpr}` : ''}`}
                  >
                    <span class="col-pk">{col.primaryKeyOrder ? 'PK' : '•'}</span>
                    <span class="col-name">{col.name}</span>
                    <span class="col-type">{col.declaredType || 'ANY'}</span>
                  </div>
                ))}
                {detail.indexes.length > 0 ? (
                  <div class="tree-submeta">
                    인덱스: {detail.indexes.map((idx) => idx.name).join(', ')}
                  </div>
                ) : null}
                {detail.foreignKeys.length > 0 ? (
                  <div class="tree-submeta">
                    FK: {detail.foreignKeys.map((fk) => `${fk.column}→${fk.refTable}`).join(', ')}
                  </div>
                ) : null}
                {detail.triggers.length > 0 ? (
                  <div class="tree-submeta">트리거: {detail.triggers.join(', ')}</div>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <aside
      class="schema-sidebar"
      aria-label="스키마 탐색기"
      onClick={() => {
        if (colMenu) setColMenu(null);
      }}
    >
      <div class="sidebar-search">
        <input
          type="search"
          class="input-control"
          placeholder="테이블 필터…"
          aria-label="테이블 이름으로 필터"
          value={props.filterText}
          onInput={(e) => props.onFilterChange((e.target as HTMLInputElement).value)}
        />
      </div>
      <div class="tree-scroll">
        {props.catalog.length === 0 ? (
          <div class="tree-empty">테이블이 없습니다.</div>
        ) : (
          props.catalog.map((node) => renderNode(node))
        )}
      </div>

      {colMenu ? (
        <div
          class="context-menu"
          style={{ left: `${colMenu.x}px`, top: `${colMenu.y}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onSortColumn(colMenu.table, colMenu.column);
              setColMenu(null);
            }}
          >
            이 컬럼으로 정렬
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onFilterColumn(colMenu.table, colMenu.column);
              setColMenu(null);
            }}
          >
            이 컬럼 필터 추가
          </button>
          <button
            type="button"
            class="context-item"
            onClick={() => {
              props.onCopyText(colMenu.column);
              setColMenu(null);
            }}
          >
            컬럼명 복사
          </button>
        </div>
      ) : null}
    </aside>
  );
}
