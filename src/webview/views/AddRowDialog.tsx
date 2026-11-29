import { useState } from 'preact/hooks';
import type { CellInput, ColumnInfo } from '../../shared/sqlTypes';

interface AddRowDialogProps {
  readonly tableName: string;
  readonly columns: readonly ColumnInfo[];
  readonly onSubmit: (values: Readonly<Record<string, CellInput>>) => void;
  readonly onClose: () => void;
}

export function AddRowDialog(props: AddRowDialogProps) {
  const [fields, setFields] = useState<
    Record<string, { readonly useDefault: boolean; readonly isNull: boolean; readonly text: string; readonly blobBase64?: string }>
  >(() => {
    const init: Record<string, { useDefault: boolean; isNull: boolean; text: string }> = {};
    for (const col of props.columns) {
      init[col.name] = {
        useDefault: col.defaultExpr !== null || col.primaryKeyOrder !== null,
        isNull: col.nullable && col.defaultExpr === null && col.primaryKeyOrder === null,
        text: '',
      };
    }
    return init;
  });

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    const record: Record<string, CellInput> = {};
    for (const col of props.columns) {
      const f = fields[col.name];
      if (!f || f.useDefault) continue;
      if (f.isNull) {
        record[col.name] = null;
      } else if (f.blobBase64 !== undefined) {
        record[col.name] = { $t: 'blob', base64: f.blobBase64 };
      } else {
        const upper = col.declaredType.toUpperCase();
        const trimmed = f.text.trim();
        if (upper.includes('INT') && /^-?\d+$/.test(trimmed)) {
          const n = Number(trimmed);
          record[col.name] = Number.isSafeInteger(n) ? n : { $t: 'bigint', v: trimmed };
        } else if (
          (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) &&
          trimmed !== '' &&
          Number.isFinite(Number(trimmed))
        ) {
          record[col.name] = Number(trimmed);
        } else {
          record[col.name] = f.text;
        }
      }
    }
    props.onSubmit(record);
  };

  return (
    <div class="modal-backdrop" role="dialog" aria-label="새 행 추가">
      <form class="add-row-modal" onSubmit={handleSubmit}>
        <div class="drawer-header">
          <strong>{props.tableName} — 새 행 추가</strong>
          <button type="button" class="btn-small" onClick={props.onClose}>
            ✕
          </button>
        </div>

        <div class="add-row-fields">
          {props.columns.map((col) => {
            const f = fields[col.name] ?? { useDefault: false, isNull: false, text: '' };
            const isBlob = col.declaredType.toUpperCase().includes('BLOB');
            return (
              <div class="add-row-field" key={col.name}>
                <label class="field-label">
                  <span>{col.name}</span>
                  <span class="field-meta">
                    {col.declaredType || 'ANY'}
                    {col.primaryKeyOrder ? ' PK' : ''}
                    {col.defaultExpr ? ` (기본: ${col.defaultExpr})` : ''}
                  </span>
                </label>
                <div class="field-controls">
                  <label class="checkbox-inline">
                    <input
                      type="checkbox"
                      checked={f.useDefault}
                      onChange={(e) =>
                        setFields((prev) => ({
                          ...prev,
                          [col.name]: { ...f, useDefault: (e.target as HTMLInputElement).checked },
                        }))
                      }
                    />
                    기본값
                  </label>
                  <label class="checkbox-inline">
                    <input
                      type="checkbox"
                      checked={f.isNull}
                      disabled={f.useDefault}
                      onChange={(e) =>
                        setFields((prev) => ({
                          ...prev,
                          [col.name]: { ...f, isNull: (e.target as HTMLInputElement).checked },
                        }))
                      }
                    />
                    NULL
                  </label>
                  {isBlob ? (
                    <input
                      type="file"
                      disabled={f.useDefault || f.isNull}
                      onChange={(e) => {
                        const file = (e.target as HTMLInputElement).files?.[0];
                        if (!file) return;
                        const reader = new FileReader();
                        reader.onload = () => {
                          const arr = new Uint8Array(reader.result as ArrayBuffer);
                          let bin = '';
                          for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]!);
                          setFields((prev) => ({
                            ...prev,
                            [col.name]: { ...f, useDefault: false, isNull: false, blobBase64: btoa(bin) },
                          }));
                        };
                        reader.readAsArrayBuffer(file);
                      }}
                    />
                  ) : (
                    <input
                      type="text"
                      class="input-control"
                      disabled={f.useDefault || f.isNull}
                      placeholder={f.useDefault ? 'DB 기본값 사용' : f.isNull ? 'NULL' : ''}
                      value={f.text}
                      onInput={(e) =>
                        setFields((prev) => ({
                          ...prev,
                          [col.name]: { ...f, useDefault: false, isNull: false, text: (e.target as HTMLInputElement).value },
                        }))
                      }
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div class="drawer-footer">
          <button type="button" class="btn-secondary" onClick={props.onClose}>
            취소
          </button>
          <button type="submit" class="btn-primary">
            행 추가
          </button>
        </div>
      </form>
    </div>
  );
}
