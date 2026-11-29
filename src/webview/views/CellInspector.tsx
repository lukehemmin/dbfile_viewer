import { defaultKeymap, history as cmHistory, historyKeymap } from '@codemirror/commands';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, placeholder } from '@codemirror/view';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CellInput, CellValue, ColumnInfo } from '../../shared/sqlTypes';
import {
  analyzeCellText,
  BLOB_PREVIEW_CHUNK_BYTES,
  parseCellDraftToInput,
  tryMinifyJson,
  tryPrettyJson,
} from '../state/cellValueFormat';
import {
  type CellInspectionTarget,
  formatByteSize,
  formatCellDisplay,
  type InspectorDock,
} from '../state/store';

export interface CellInspectorProps {
  readonly target: CellInspectionTarget;
  readonly dock: InspectorDock;
  readonly sizePx: number;
  readonly liveFollow: boolean;
  readonly pendingSwitchNotice: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onToggleDock: () => void;
  readonly onToggleLiveFollow: () => void;
  readonly onResize: (nextSizePx: number) => void;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onCommit: (nextInput: CellInput, overrideExpected?: CellValue) => void;
  readonly onUnlockEditing: () => void;
  readonly onCopy: (text: string) => void;
  readonly onDownloadBlob: () => void;
  readonly onLoadBlobChunk?: (offset: number) => void;
  readonly onLoadBlobImage?: () => void;
  readonly onConfirmSwitch: (action: 'discard' | 'cancel') => void;
  readonly onResolveConflict: () => void;
}

const inspectorCmTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--vscode-input-background, var(--vscode-editor-background))',
    color: 'var(--vscode-input-foreground, var(--vscode-editor-foreground))',
    fontFamily: 'var(--vscode-editor-font-family)',
    fontSize: '12px',
    height: '100%',
    minHeight: '140px',
    border: '1px solid var(--vscode-input-border, var(--vscode-panel-border))',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--vscode-editor-font-family)',
  },
  '.cm-content': {
    caretColor: 'var(--vscode-editorCursor-foreground, var(--vscode-editor-foreground))',
    padding: '6px 0',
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

function resolveBaselineText(target: CellInspectionTarget): string {
  if (target.value === null) return '';
  if (target.fullText !== undefined) return target.fullText;
  if (typeof target.value === 'string') return target.value;
  return formatCellDisplay(target.value);
}

export function CellInspector(props: CellInspectorProps) {
  const { target } = props;
  const val = target.value;
  const tag = val !== null && typeof val === 'object' && '$t' in val ? val.$t : null;
  const isBlob = tag === 'blob';
  const canEditCell = target.editable && !isBlob;

  const sourceText = useMemo(() => resolveBaselineText(target), [target]);
  const initialNull = target.initialDraftText !== undefined ? false : val === null;
  const initialDraft = target.initialDraftText !== undefined ? target.initialDraftText : sourceText;

  const [draftText, setDraftText] = useState(initialDraft);
  const [draftIsNull, setDraftIsNull] = useState(initialNull);
  const [wordWrap, setWordWrap] = useState(true);
  const [jsonPrettyView, setJsonPrettyView] = useState(false);
  const [blobViewMode, setBlobViewMode] = useState<'image' | 'hex' | 'utf8'>(
    target.blobSignature?.isPreviewableImage ? 'image' : 'hex',
  );
  const [imageDims, setImageDims] = useState<{ readonly w: number; readonly h: number } | null>(null);
  const [cmUnavailable, setCmUnavailable] = useState(false);

  const cellKey = `${target.tabId}|${target.rowKey ?? target.rowIndex}|${target.column}`;
  const lastCellKeyRef = useRef<string>(cellKey);
  const lastLoadedRef = useRef<string | undefined>(target.fullText);
  const lastValueRef = useRef<CellValue>(target.value);
  const lastInitialDraftRef = useRef<string | undefined>(target.initialDraftText);
  const suppressCmUpdateRef = useRef(false);

  useEffect(() => {
    const keyChanged = lastCellKeyRef.current !== cellKey;
    const loadedChanged = lastLoadedRef.current !== target.fullText;
    const valueChanged = lastValueRef.current !== target.value;
    const initialDraftChanged =
      target.initialDraftText !== undefined && lastInitialDraftRef.current !== target.initialDraftText;

    if (keyChanged || loadedChanged || valueChanged || initialDraftChanged) {
      lastCellKeyRef.current = cellKey;
      lastLoadedRef.current = target.fullText;
      lastValueRef.current = target.value;
      lastInitialDraftRef.current = target.initialDraftText;
      const nextBase = resolveBaselineText(target);
      setDraftIsNull(target.initialDraftText !== undefined ? false : target.value === null);
      setDraftText(target.initialDraftText !== undefined ? target.initialDraftText : nextBase);
      setJsonPrettyView(false);
      if (keyChanged || valueChanged) {
        setBlobViewMode(target.blobSignature?.isPreviewableImage ? 'image' : 'hex');
        setImageDims(null);
      }
    }
  }, [cellKey, target.fullText, target.initialDraftText, target.value, target.blobSignature?.isPreviewableImage]);

  const dirty = useMemo(() => {
    if (isBlob || target.loading || !canEditCell) return false;
    return draftIsNull !== (val === null) || draftText !== sourceText;
  }, [canEditCell, draftIsNull, draftText, isBlob, sourceText, target.loading, val]);

  useEffect(() => {
    props.onDirtyChange(dirty);
  }, [dirty]);

  const analysis = useMemo(() => analyzeCellText(draftIsNull ? 'NULL' : draftText), [draftIsNull, draftText]);
  const prettyReadOnly = useMemo(() => {
    if (jsonPrettyView && !canEditCell && analysis.isJson && analysis.jsonValid) {
      const p = tryPrettyJson(sourceText);
      return p.ok ? p.formatted : sourceText;
    }
    return sourceText;
  }, [analysis.isJson, analysis.jsonValid, canEditCell, jsonPrettyView, sourceText]);

  const commitDraft = (overrideExpected?: CellValue) => {
    if (!canEditCell || target.loading || props.saving) return;
    const col: ColumnInfo = target.columnInfo ?? {
      name: target.column,
      declaredType: 'TEXT',
      nullable: true,
      primaryKeyOrder: null,
      defaultExpr: null,
    };
    const nextInput = parseCellDraftToInput(col, draftText, val, draftIsNull);
    props.onCommit(nextInput, overrideExpected);
  };

  // CodeMirror 6 host setup for editing mode
  const cmHostRef = useRef<HTMLDivElement | null>(null);
  const cmViewRef = useRef<EditorView | null>(null);
  const wrapCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const editorSessionKey = `${cellKey}|${target.loading ? 'loading' : 'ready'}|${val === null ? 'null' : 'val'}|${target.fullText ?? ''}`;
  const latestCommitRef = useRef(commitDraft);
  const latestDraftSetRef = useRef((txt: string) => {
    setDraftIsNull(false);
    setDraftText(txt);
  });
  const latestCancelRef = useRef(() => {
    if (dirty) {
      setDraftIsNull(val === null);
      setDraftText(sourceText);
    } else {
      props.onClose();
    }
  });
  latestCommitRef.current = commitDraft;
  latestDraftSetRef.current = (txt: string) => {
    setDraftIsNull(false);
    setDraftText(txt);
  };
  latestCancelRef.current = () => {
    if (dirty) {
      setDraftIsNull(val === null);
      setDraftText(sourceText);
    } else {
      props.onClose();
    }
  };

  useEffect(() => {
    const container = cmHostRef.current;
    if (!canEditCell || target.loading || !container) {
      cmViewRef.current?.destroy();
      cmViewRef.current = null;
      return;
    }

    const initialDoc =
      target.initialDraftText !== undefined
        ? target.initialDraftText
        : target.value === null
          ? ''
          : resolveBaselineText(target);
    const initialNullState = target.initialDraftText !== undefined ? false : target.value === null;

    try {
      const state = EditorState.create({
        doc: initialNullState ? '' : initialDoc,
        extensions: [
          lineNumbers(),
          cmHistory(),
          wrapCompartmentRef.current.of(wordWrap ? EditorView.lineWrapping : []),
          readOnlyCompartmentRef.current.of(EditorState.readOnly.of(props.saving)),
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                latestCommitRef.current();
                return true;
              },
            },
            {
              key: 'Escape',
              run: () => {
                latestCancelRef.current();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          inspectorCmTheme,
          placeholder(initialNullState ? 'NULL (입력 시 NULL 해제)' : '셀 내용 입력… (Enter: 줄바꿈, Ctrl+Enter: 저장)'),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !suppressCmUpdateRef.current) {
              latestDraftSetRef.current(update.state.doc.toString());
            }
          }),
        ],
      });
      const view = new EditorView({ state, parent: container });
      cmViewRef.current = view;
      setCmUnavailable(false);
      if (target.startInEditMode) {
        view.focus();
      }
      return () => {
        view.destroy();
        cmViewRef.current = null;
      };
    } catch {
      setCmUnavailable(true);
      return;
    }
  }, [canEditCell, editorSessionKey, cmUnavailable]);

  useEffect(() => {
    if (target.startInEditMode && !target.loading && cmViewRef.current) {
      cmViewRef.current.focus();
    }
  }, [target.startInEditMode, target.loading, cellKey]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  // Keep CodeMirror wrap, readOnly, and external draft changes synchronized
  useEffect(() => {
    const view = cmViewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
        readOnlyCompartmentRef.current.reconfigure(EditorState.readOnly.of(target.loading || props.saving)),
      ],
    });
  }, [wordWrap, target.loading, props.saving]);

  useEffect(() => {
    const view = cmViewRef.current;
    if (!view) return;
    const expectedDoc = draftIsNull ? '' : draftText;
    const cur = view.state.doc.toString();
    if (cur !== expectedDoc) {
      suppressCmUpdateRef.current = true;
      try {
        view.dispatch({ changes: { from: 0, to: cur.length, insert: expectedDoc } });
      } finally {
        suppressCmUpdateRef.current = false;
      }
    }
  }, [draftText, draftIsNull]);

  const startInspectorResize = (e: MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startY = e.clientY;
    const initialSize = props.sizePx;
    const isRight = props.dock === 'right';

    const onMove = (ev: MouseEvent) => {
      const delta = isRight ? startX - ev.clientX : startY - ev.clientY;
      const min = isRight ? 280 : 160;
      const max = isRight ? 680 : 440;
      props.onResize(Math.max(min, Math.min(max, Math.round(initialSize + delta))));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    const onUp = () => cleanup();
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const copyPayload = isBlob
    ? blobViewMode === 'utf8'
      ? target.utf8Preview ?? ''
      : target.hexDump ?? (val && typeof val === 'object' && '$t' in val && val.$t === 'blob' ? val.previewHex : '')
    : canEditCell
      ? draftIsNull
        ? 'NULL'
        : draftText
      : val === null
        ? 'NULL'
        : prettyReadOnly;

  const dockStyle =
    props.dock === 'right' ? { width: `${props.sizePx}px` } : { height: `${props.sizePx}px` };

  return (
    <div
      class={`cell-inspector dock-${props.dock}`}
      style={dockStyle}
      role="dialog"
      aria-label="통합 셀 인스펙터"
    >
      <div
        class={`pane-splitter ${props.dock === 'right' ? 'pane-splitter-left' : 'pane-splitter-top'}`}
        onMouseDown={startInspectorResize}
        title="드래그하여 인스펙터 크기 조절"
      />

      <div class="drawer-header inspector-header">
        <div class="inspector-title-group">
          <strong>{target.column}</strong>
          {target.columnInfo?.declaredType ? (
            <span class="pk-badge">{target.columnInfo.declaredType}</span>
          ) : null}
          {!isBlob && !target.loading ? (
            <span class="inspector-meta-inline">
              {draftIsNull || (!canEditCell && val === null)
                ? 'NULL'
                : `${analysis.lineCount}줄 · ${analysis.charCount}자 · ${formatByteSize(canEditCell ? analysis.utf8Bytes : (target.totalBytes ?? analysis.utf8Bytes))}`}
            </span>
          ) : null}
        </div>
        <div class="inspector-header-actions">
          <button
            type="button"
            class={`btn-small ${props.liveFollow ? 'is-toggled' : ''}`}
            onClick={props.onToggleLiveFollow}
            title="셀 이동 시 자동 추적 (핀 토글)"
          >
            {props.liveFollow ? '추적 ON' : '핀 고정'}
          </button>
          <button
            type="button"
            class="btn-small"
            onClick={props.onToggleDock}
            title={props.dock === 'right' ? '하단 패널로 전환' : '우측 패널로 전환'}
          >
            {props.dock === 'right' ? '⬇ 하단' : '➡ 우측'}
          </button>
          <button type="button" class="btn-small" onClick={props.onClose} aria-label="인스펙터 닫기">
            ✕
          </button>
        </div>
      </div>

      {/* Formatting / JSON toolbar */}
      {!isBlob ? (
        <div class="inspector-subtoolbar">
          <button
            type="button"
            class={`btn-small ${wordWrap ? 'is-toggled' : ''}`}
            onClick={() => setWordWrap((w) => !w)}
          >
            Word Wrap
          </button>
          {analysis.isJson ? (
            <>
              <span class={`json-badge ${analysis.jsonValid ? 'is-valid' : 'is-invalid'}`}>
                {analysis.jsonValid ? 'JSON 유효' : 'JSON 오류'}
              </span>
              {canEditCell ? (
                <>
                  <button
                    type="button"
                    class="btn-small"
                    disabled={!analysis.jsonValid || draftIsNull}
                    onClick={() => {
                      const res = tryPrettyJson(draftText);
                      if (res.ok) setDraftText(res.formatted);
                    }}
                  >
                    Pretty 포맷
                  </button>
                  <button
                    type="button"
                    class="btn-small"
                    disabled={!analysis.jsonValid || draftIsNull}
                    onClick={() => {
                      const res = tryMinifyJson(draftText);
                      if (res.ok) setDraftText(res.minified);
                    }}
                  >
                    압축
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  class={`btn-small ${jsonPrettyView ? 'is-toggled' : ''}`}
                  disabled={!analysis.jsonValid}
                  onClick={() => setJsonPrettyView((p) => !p)}
                >
                  {jsonPrettyView ? 'Raw 보기' : 'Pretty JSON'}
                </button>
              )}
            </>
          ) : null}
          {dirty ? <span class="warning-pill">수정됨</span> : null}
        </div>
      ) : null}

      {/* Draft switch protection banner */}
      {props.pendingSwitchNotice ? (
        <div class="inspector-banner is-warn" role="alert">
          <span>저장하지 않은 변경이 있습니다.</span>
          <div class="banner-actions">
            <button type="button" class="btn-primary btn-small" disabled={props.saving} onClick={() => commitDraft()}>
              저장 후 이동
            </button>
            <button type="button" class="btn-secondary btn-small" onClick={() => props.onConfirmSwitch('discard')}>
              버리고 이동
            </button>
            <button type="button" class="btn-small" onClick={() => props.onConfirmSwitch('cancel')}>
              계속 편집
            </button>
          </div>
        </div>
      ) : null}

      {/* Optimistic conflict banner */}
      {target.conflictMessage ? (
        <div class="inspector-banner is-error" role="alert">
          <span>{target.conflictMessage}</span>
          <div class="banner-actions">
            <button type="button" class="btn-secondary btn-small" onClick={() => props.onResolveConflict()}>
              최신 값 불러오기
            </button>
            {target.conflictValue !== undefined ? (
              <button
                type="button"
                class="btn-primary btn-small"
                onClick={() => commitDraft(target.conflictValue)}
              >
                내 변경으로 다시 저장
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Read-only prompt when writable */}
      {target.canUnlockEditing && !target.editable && !isBlob ? (
        <div class="inspector-banner">
          <span>읽기 전용 모드입니다.</span>
          <button type="button" class="btn-secondary btn-small" onClick={props.onUnlockEditing}>
            🔓 편집 잠금 해제
          </button>
        </div>
      ) : null}

      <div class="drawer-body inspector-body">
        {target.loading ? (
          <div class="tree-loading" role="status">전체 데이터를 불러오는 중…</div>
        ) : target.error ? (
          <div class="error-text" role="alert">{target.error}</div>
        ) : isBlob ? (
          (() => {
            const totalBytes =
              target.totalBytes ?? (val && typeof val === 'object' && '$t' in val && val.$t === 'blob' ? val.bytes : 0);
            const sig = target.blobSignature;
            const chunkOffset = target.blobChunkOffset ?? 0;
            const chunkLen = target.blobChunkLength ?? 0;
            const chunkEnd = Math.max(chunkOffset, chunkOffset + Math.max(0, chunkLen - 1));
            const chunkRangeLabel =
              chunkLen > 0
                ? `0x${chunkOffset.toString(16).padStart(8, '0').toUpperCase()} – 0x${chunkEnd.toString(16).padStart(8, '0').toUpperCase()} (${formatByteSize(chunkLen)} / ${formatByteSize(totalBytes)})`
                : `0 B / ${formatByteSize(totalBytes)}`;
            const hasPrev = chunkOffset > 0;
            const hasNext = chunkLen > 0 && chunkOffset + chunkLen < totalBytes;

            return (
              <div>
                <div class="inspector-subtoolbar">
                  <span class="drawer-meta">
                    BLOB{sig ? ` · ${sig.label}` : ''} · {formatByteSize(totalBytes)}
                  </span>
                  {sig?.isPreviewableImage ? (
                    <button
                      type="button"
                      class={`btn-small ${blobViewMode === 'image' ? 'is-toggled' : ''}`}
                      onClick={() => setBlobViewMode('image')}
                    >
                      이미지
                    </button>
                  ) : null}
                  <button
                    type="button"
                    class={`btn-small ${blobViewMode === 'hex' ? 'is-toggled' : ''}`}
                    onClick={() => setBlobViewMode('hex')}
                  >
                    Hex
                  </button>
                  <button
                    type="button"
                    class={`btn-small ${blobViewMode === 'utf8' ? 'is-toggled' : ''}`}
                    onClick={() => setBlobViewMode('utf8')}
                  >
                    UTF-8
                  </button>
                </div>

                {blobViewMode === 'image' && sig?.isPreviewableImage ? (
                  <div class="inspector-image-wrap">
                    {target.imageLoading ? (
                      <div class="tree-loading" role="status">
                        이미지 미리보기 불러오는 중…
                      </div>
                    ) : target.imageNeedsManualLoad && !target.imageDataUrl ? (
                      <div class="inspector-banner">
                        <span>큰 이미지({formatByteSize(totalBytes)})는 성능을 위해 자동으로 불러오지 않았습니다.</span>
                        <button
                          type="button"
                          class="btn-primary btn-small"
                          onClick={() => props.onLoadBlobImage?.()}
                        >
                          이미지 미리보기 불러오기
                        </button>
                      </div>
                    ) : target.imageDataUrl ? (
                      <>
                        <div class="inspector-image-stage">
                          <img
                            class="inspector-image-preview"
                            src={target.imageDataUrl}
                            alt={target.column}
                            onLoad={(e) => {
                              const img = e.currentTarget as HTMLImageElement;
                              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                                setImageDims({ w: img.naturalWidth, h: img.naturalHeight });
                              }
                            }}
                          />
                        </div>
                        {imageDims ? (
                          <div class="inspector-image-meta">
                            {sig.label} · {imageDims.w} × {imageDims.h} px · {formatByteSize(totalBytes)}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div class="tree-loading">이미지를 표시할 수 없습니다. Hex 탭에서 원문을 확인하세요.</div>
                    )}
                  </div>
                ) : (
                  <>
                    <div class="blob-chunk-bar">
                      <span class="drawer-meta">{chunkRangeLabel}</span>
                      <div class="banner-actions">
                        <button
                          type="button"
                          class="btn-small"
                          disabled={Boolean(target.blobChunkLoading) || !hasPrev}
                          onClick={() => props.onLoadBlobChunk?.(0)}
                          title="처음 4KB"
                        >
                          ⏮ 처음
                        </button>
                        <button
                          type="button"
                          class="btn-small"
                          disabled={Boolean(target.blobChunkLoading) || !hasPrev}
                          onClick={() =>
                            props.onLoadBlobChunk?.(Math.max(0, chunkOffset - BLOB_PREVIEW_CHUNK_BYTES))
                          }
                        >
                          ◀ 이전 4KB
                        </button>
                        <button
                          type="button"
                          class="btn-small"
                          disabled={Boolean(target.blobChunkLoading) || !hasNext}
                          onClick={() => props.onLoadBlobChunk?.(chunkOffset + BLOB_PREVIEW_CHUNK_BYTES)}
                        >
                          다음 4KB ▶
                        </button>
                      </div>
                    </div>
                    <pre class={`drawer-pre ${wordWrap ? 'is-wrap' : 'is-nowrap'}`}>
                      {target.blobChunkLoading
                        ? '청크를 불러오는 중…'
                        : blobViewMode === 'utf8'
                          ? target.utf8Preview ?? ''
                          : target.hexDump ??
                            (val && typeof val === 'object' && '$t' in val && val.$t === 'blob'
                              ? val.previewHex
                              : '')}
                    </pre>
                  </>
                )}

                <div class="blob-download-row">
                  <button
                    type="button"
                    class="btn-primary btn-small"
                    disabled={Boolean(target.blobDownloading)}
                    onClick={props.onDownloadBlob}
                  >
                    {target.blobDownloading ? '다운로드 준비 중…' : 'BLOB 다운로드'}
                  </button>
                </div>
              </div>
            );
          })()
        ) : canEditCell ? (
          <div class="inspector-editor-wrap">
            {cmUnavailable ? (
              <textarea
                class={`inspector-textarea ${wordWrap ? 'is-wrap' : 'is-nowrap'}`}
                value={draftIsNull ? '' : draftText}
                placeholder={draftIsNull ? 'NULL (입력 시 NULL 해제)' : '셀 내용 입력…'}
                disabled={target.loading || props.saving}
                onInput={(e) => {
                  setDraftIsNull(false);
                  setDraftText((e.target as HTMLTextAreaElement).value);
                }}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    commitDraft();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    if (dirty) {
                      setDraftIsNull(val === null);
                      setDraftText(sourceText);
                    } else {
                      props.onClose();
                    }
                  }
                }}
              />
            ) : (
              <div ref={cmHostRef} class="inspector-cm-host" />
            )}
          </div>
        ) : (
          <pre class={`drawer-pre inspector-readonly-pre ${wordWrap ? 'is-wrap' : 'is-nowrap'}`}>
            {val === null ? <span class="cell-null">NULL</span> : prettyReadOnly}
          </pre>
        )}
      </div>

      <div class="drawer-footer inspector-footer">
        <div class="banner-actions">
          <button type="button" class="btn-secondary btn-small" onClick={() => props.onCopy(copyPayload)}>
            값 복사
          </button>
          {canEditCell ? (
            <button
              type="button"
              class={`null-toggle-btn ${draftIsNull ? 'is-active' : ''}`}
              disabled={target.loading || props.saving}
              onClick={() => setDraftIsNull((n) => !n)}
              title="NULL 토글"
            >
              ∅ NULL
            </button>
          ) : null}
        </div>
        {canEditCell ? (
          <div class="banner-actions">
            <button
              type="button"
              class="btn-small"
              disabled={!dirty || props.saving}
              onClick={() => {
                setDraftIsNull(val === null);
                setDraftText(sourceText);
              }}
            >
              취소
            </button>
            <button
              type="button"
              class="btn-primary btn-small"
              disabled={target.loading || props.saving || !dirty}
              onClick={() => commitDraft()}
            >
              {props.saving ? '저장 중…' : '저장 (Ctrl+Enter)'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
