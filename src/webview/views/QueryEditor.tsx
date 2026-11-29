import { defaultKeymap, history as cmHistory, historyKeymap } from '@codemirror/commands';
import { SQLite, sql as sqlLang } from '@codemirror/lang-sql';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { isCatalogGroupNode, type CatalogNode, type CellValue, type TableDetail } from '../../shared/sqlTypes';
import { formatByteSize, formatCellDisplay, type QueryTabState } from '../state/store';

interface QueryEditorProps {
  readonly tab: QueryTabState;
  readonly catalog: readonly CatalogNode[];
  readonly tableDetails: Readonly<Record<string, TableDetail>>;
  readonly history: readonly string[];
  readonly onSqlChange: (sql: string) => void;
  readonly onRunSql: (sql: string) => void;
  readonly onCancelRun: (reqId: number) => void;
  readonly onExportSql: (format: 'csv' | 'json') => void;
  readonly onInspectCell: (column: string, value: CellValue, rowIndex: number) => void;
}

const vsCodeHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--vscode-symbolIcon-keywordForeground, var(--vscode-editor-foreground))', fontWeight: 'bold' },
  { tag: tags.string, color: 'var(--vscode-debugTokenExpression-string, var(--vscode-editor-foreground))' },
  { tag: tags.number, color: 'var(--vscode-debugTokenExpression-number, var(--vscode-editor-foreground))' },
  { tag: tags.comment, color: 'var(--vscode-descriptionForeground)', fontStyle: 'italic' },
]);

const vsCodeEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--vscode-editor-background)',
    color: 'var(--vscode-editor-foreground)',
    fontFamily: 'var(--vscode-editor-font-family)',
    fontSize: '13px',
    height: '160px',
    border: '1px solid var(--vscode-panel-border)',
  },
  '.cm-content': {
    caretColor: 'var(--vscode-editorCursor-foreground, var(--vscode-editor-foreground))',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--vscode-editorGutter-background, var(--vscode-editor-background))',
    color: 'var(--vscode-editorLineNumber-foreground, var(--vscode-descriptionForeground))',
    borderRight: '1px solid var(--vscode-panel-border)',
  },
  '&.cm-focused': {
    outline: '1px solid var(--vscode-focusBorder)',
  },
});

export function QueryEditor(props: QueryEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latestRunRef = useRef(props.onRunSql);
  const latestChangeRef = useRef(props.onSqlChange);
  latestRunRef.current = props.onRunSql;
  latestChangeRef.current = props.onSqlChange;

  const schemaMap = useMemo(() => {
    const map: Record<string, string[]> = {};
    const visit = (nodes: readonly CatalogNode[]) => {
      for (const node of nodes) {
        if (isCatalogGroupNode(node)) {
          visit(node.children);
        } else {
          const key = `${node.ref.schema ?? 'main'}.${node.ref.name}`;
          const detail = props.tableDetails[key];
          map[node.ref.name] = detail ? detail.columns.map((c) => c.name) : [];
        }
      }
    };
    visit(props.catalog);
    return map;
  }, [props.catalog, props.tableDetails]);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const state = EditorState.create({
      doc: props.tab.sql,
      extensions: [
        cmHistory(),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: (view) => {
              latestRunRef.current(view.state.doc.toString());
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        sqlLang({ dialect: SQLite, schema: schemaMap }),
        syntaxHighlighting(vsCodeHighlightStyle),
        vsCodeEditorTheme,
        placeholder('SQL 입력… (Ctrl+Enter로 실행)'),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            latestChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [props.tab.id, schemaMap]);

  // Keep doc in sync when SQL is injected externally (e.g. history select or Generate UPDATE)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== props.tab.sql) {
      view.dispatch({ changes: { from: 0, to: cur.length, insert: props.tab.sql } });
    }
  }, [props.tab.sql]);

  return (
    <div class="query-tab-container">
      <div class="query-toolbar">
        {props.tab.running && props.tab.runningRequestId !== null ? (
          <button
            type="button"
            class="btn-danger"
            onClick={() => props.onCancelRun(props.tab.runningRequestId!)}
          >
            ■ 취소
          </button>
        ) : (
          <button
            type="button"
            class="btn-primary"
            onClick={() => props.onRunSql(props.tab.sql)}
          >
            ▶ 실행 (Ctrl+Enter)
          </button>
        )}

        <select
          class="input-control history-select"
          aria-label="쿼리 히스토리"
          value=""
          onChange={(e) => {
            const picked = (e.target as HTMLSelectElement).value;
            if (picked) props.onSqlChange(picked);
          }}
        >
          <option value="">최근 쿼리 히스토리 ({props.history.length})</option>
          {props.history.map((h, idx) => (
            <option key={idx} value={h}>
              {h.replace(/\s+/g, ' ').slice(0, 80)}
            </option>
          ))}
        </select>

        {props.tab.result?.statements.some((s) => s.kind === 'rows') ? (
          <div class="query-export-group">
            <button type="button" class="btn-secondary btn-small" onClick={() => props.onExportSql('csv')}>
              CSV 내보내기
            </button>
            <button type="button" class="btn-secondary btn-small" onClick={() => props.onExportSql('json')}>
              JSON 내보내기
            </button>
          </div>
        ) : null}
      </div>

      <div ref={hostRef} class="codemirror-host" />

      <div class="query-results-pane">
        {props.tab.error ? (
          <div class="query-error-card" role="alert">
            <strong>[{props.tab.error.code}]</strong> {props.tab.error.message}
          </div>
        ) : !props.tab.result ? (
          <div class="grid-empty-state">SQL을 입력하고 실행하면 결과가 여기에 표시됩니다.</div>
        ) : (
          props.tab.result.statements.map((stmt) =>
            stmt.kind === 'mutation' ? (
              <div class="query-summary-card" key={stmt.statementIndex}>
                쿼리가 성공했습니다 (영향 행 {stmt.changes}, {stmt.elapsedMs}ms)
                {props.tab.result?.undoCleared ? ' · DDL 실행으로 Undo 스택이 초기화되었습니다.' : ''}
              </div>
            ) : stmt.rows.length === 0 ? (
              <div class="query-summary-card" key={stmt.statementIndex}>
                조회 결과가 0행입니다 ({stmt.elapsedMs}ms).
              </div>
            ) : (
              <div class="query-result-table-wrap" key={stmt.statementIndex}>
                <div class="query-result-meta">
                  {stmt.rows.length}행 반환 ({stmt.elapsedMs}ms)
                  {stmt.truncated ? ' · 메시지 상한으로 일부만 표시됨' : ''}
                </div>
                <div class="grid-scroll-container">
                  <table class="simple-result-table">
                    <thead>
                      <tr>
                        {stmt.columns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {stmt.rows.map((r, rIdx) => (
                        <tr key={rIdx}>
                          {r.map((val, cIdx) => {
                            const colName = stmt.columns[cIdx] ?? `col_${cIdx}`;
                            return (
                              <td
                                key={cIdx}
                                onClick={() => props.onInspectCell(colName, val, rIdx)}
                                title={formatCellDisplay(val)}
                              >
                                {val === null ? (
                                  <span class="cell-null">NULL</span>
                                ) : typeof val === 'object' && '$t' in val && val.$t === 'blob' ? (
                                  <span class="cell-pill-btn">BLOB · {formatByteSize(val.bytes)}</span>
                                ) : (
                                  formatCellDisplay(val)
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}
