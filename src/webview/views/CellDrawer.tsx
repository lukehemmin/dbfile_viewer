import type { DrawerInspection } from '../state/store';
import { formatByteSize, formatCellDisplay } from '../state/store';

interface CellDrawerProps {
  readonly inspection: DrawerInspection;
  readonly onClose: () => void;
  readonly onCopy: (text: string) => void;
  readonly onDownloadBlob: () => void;
}

export function CellDrawer(props: CellDrawerProps) {
  const { inspection } = props;
  const val = inspection.value;
  const tag = val !== null && typeof val === 'object' && '$t' in val ? val.$t : null;

  const copyPayload = inspection.fullText ?? formatCellDisplay(val);

  return (
    <div class="cell-drawer" role="dialog" aria-label="셀 상세 보기">
      <div class="drawer-header">
        <strong>{inspection.column}</strong>
        <button type="button" class="btn-small" onClick={props.onClose} aria-label="닫기">
          ✕
        </button>
      </div>

      <div class="drawer-body">
        {inspection.loading ? (
          <div class="tree-loading">전체 데이터를 불러오는 중…</div>
        ) : inspection.error ? (
          <div class="error-text">{inspection.error}</div>
        ) : tag === 'blob' ? (
          <div>
            <p class="drawer-meta">
              이진 데이터 (BLOB): {formatByteSize(inspection.totalBytes ?? (typeof val === 'object' && val && '$t' in val && val.$t === 'blob' ? val.bytes : 0))}
            </p>
            <pre class="drawer-pre">{inspection.hexDump ?? (typeof val === 'object' && val && '$t' in val && val.$t === 'blob' ? val.previewHex : '')}</pre>
            <button type="button" class="btn-primary" onClick={props.onDownloadBlob}>
              BLOB 다운로드
            </button>
          </div>
        ) : (
          <div>
            {inspection.totalBytes !== undefined ? (
              <p class="drawer-meta">전체 길이: {formatByteSize(inspection.totalBytes)}</p>
            ) : null}
            <pre class="drawer-pre">{copyPayload}</pre>
          </div>
        )}
      </div>

      <div class="drawer-footer">
        <button type="button" class="btn-secondary" onClick={() => props.onCopy(copyPayload)}>
          값 복사
        </button>
      </div>
    </div>
  );
}
