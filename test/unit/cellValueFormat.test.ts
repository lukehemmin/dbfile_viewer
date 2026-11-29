import { describe, expect, it } from 'vitest';
import type { ColumnInfo } from '../../src/shared/sqlTypes';
import {
  analyzeCellText,
  countTextLines,
  detectBlobSignature,
  formatHexDump,
  parseCellDraftToInput,
  resolveEditSurface,
  tryMinifyJson,
  tryPrettyJson,
} from '../../src/webview/state/cellValueFormat';

describe('cellValueFormat & resolveEditSurface seam (Seam 5b)', () => {
  it('routes multiline, long strings, truncated cells, JSON, and BLOB to CellInspector instead of single-line input', () => {
    expect(resolveEditSurface('hello\nworld')).toEqual({ target: 'inspector', reason: 'multiline' });
    expect(resolveEditSurface('first\rsecond')).toEqual({ target: 'inspector', reason: 'multiline' });
    expect(resolveEditSurface('a'.repeat(81))).toEqual({ target: 'inspector', reason: 'long-text' });
    expect(resolveEditSurface('clipped text', { truncatedInGrid: true })).toEqual({
      target: 'inspector',
      reason: 'long-text',
    });
    expect(
      resolveEditSurface({ $t: 'text-truncated', preview: 'abc', totalBytes: 5000, handle: 'h1' as never }),
    ).toEqual({ target: 'inspector', reason: 'truncated-ref' });
    expect(
      resolveEditSurface({ $t: 'blob', bytes: 10, previewHex: 'aa', ref: 'b1' as never }),
    ).toEqual({ target: 'inspector', reason: 'blob' });
    expect(resolveEditSurface('{"a":1,"b":[2,3]}')).toEqual({ target: 'inspector', reason: 'json' });
    expect(resolveEditSurface('["x","y"]')).toEqual({ target: 'inspector', reason: 'json' });

    // Short scalar scalars keep inline <input>
    expect(resolveEditSurface('simple name')).toEqual({ target: 'inline-input', reason: 'scalar' });
    expect(resolveEditSurface(42)).toEqual({ target: 'inline-input', reason: 'scalar' });
    expect(resolveEditSurface({ $t: 'bigint', v: '9007199254740999' })).toEqual({
      target: 'inline-input',
      reason: 'scalar',
    });
    expect(resolveEditSurface(null)).toEqual({ target: 'inline-input', reason: 'scalar' });
  });

  it('computes accurate line counts, UTF-8 byte lengths, and JSON diagnostics', () => {
    expect(countTextLines('')).toBe(1);
    expect(countTextLines('a\nb\r\nc')).toBe(3);

    const koAnalysis = analyzeCellText('한글\n둘');
    expect(koAnalysis.lineCount).toBe(2);
    expect(koAnalysis.charCount).toBe(4);
    expect(koAnalysis.utf8Bytes).toBe(10); // 2*3 + 1 + 1*3
    expect(koAnalysis.isMultiline).toBe(true);
    expect(koAnalysis.isJson).toBe(false);

    const jsonOk = analyzeCellText('{"ok": true, "n": 1}');
    expect(jsonOk.isJson).toBe(true);
    expect(jsonOk.jsonValid).toBe(true);

    const jsonBad = analyzeCellText('{broken');
    expect(jsonBad.isJson).toBe(true);
    expect(jsonBad.jsonValid).toBe(false);
    expect(typeof jsonBad.jsonError).toBe('string');

    const pretty = tryPrettyJson('{"a":1,"b":2}');
    expect(pretty.ok).toBe(true);
    if (pretty.ok) {
      expect(pretty.formatted).toContain('\n  "a": 1');
    }
    const minified = tryMinifyJson('{\n  "a": 1,\n  "b": 2\n}');
    expect(minified).toEqual({ ok: true, minified: '{"a":1,"b":2}' });
    expect(tryPrettyJson('{invalid').ok).toBe(false);
  });

  it('preserves exact whitespace and newlines when parsing multiline TEXT drafts', () => {
    const textCol: ColumnInfo = {
      name: 'notes',
      declaredType: 'TEXT',
      nullable: true,
      primaryKeyOrder: null,
      defaultExpr: null,
    };
    const intCol: ColumnInfo = {
      name: 'id',
      declaredType: 'INTEGER',
      nullable: false,
      primaryKeyOrder: 1,
      defaultExpr: null,
    };

    const multiline = '  first line\nsecond line  \n';
    expect(parseCellDraftToInput(textCol, multiline, 'old', false)).toBe(multiline);
    expect(parseCellDraftToInput(textCol, 'ignored', 'old', true)).toBeNull();
    expect(parseCellDraftToInput(intCol, '42', 1, false)).toBe(42);
    expect(parseCellDraftToInput(intCol, '9007199254740999', { $t: 'bigint', v: '1' }, false)).toEqual({
      $t: 'bigint',
      v: '9007199254740999',
    });
  });

  it('detects raster image & common binary BLOB signatures and formats offset-aware hex dumps', () => {
    expect(detectBlobSignature('89504e470d0a1a0a0000000d')).toEqual({
      kind: 'png',
      label: 'PNG',
      mimeType: 'image/png',
      extension: 'png',
      isPreviewableImage: true,
    });
    expect(detectBlobSignature('FFD8FFE00010')).toMatchObject({
      kind: 'jpeg',
      label: 'JPEG',
      mimeType: 'image/jpeg',
      extension: 'jpg',
      isPreviewableImage: true,
    });
    expect(detectBlobSignature('474946383961')).toMatchObject({ kind: 'gif', isPreviewableImage: true });
    expect(detectBlobSignature('524946460000000057454250')).toMatchObject({ kind: 'webp', isPreviewableImage: true });
    expect(detectBlobSignature('424d1000')).toMatchObject({ kind: 'bmp', isPreviewableImage: true });
    expect(detectBlobSignature('000001000100')).toMatchObject({ kind: 'ico', isPreviewableImage: true });

    expect(detectBlobSignature('255044462d312e')).toMatchObject({ kind: 'pdf', extension: 'pdf', isPreviewableImage: false });
    expect(detectBlobSignature('1f8b0800')).toMatchObject({ kind: 'gzip', extension: 'gz', isPreviewableImage: false });
    expect(detectBlobSignature('504b0304')).toMatchObject({ kind: 'zip', extension: 'zip', isPreviewableImage: false });
    expect(detectBlobSignature('53514c69746520666f726d6174203300')).toMatchObject({
      kind: 'sqlite',
      extension: 'db',
      isPreviewableImage: false,
    });
    expect(detectBlobSignature('deadbeef')).toEqual({
      kind: 'binary',
      label: 'Binary',
      mimeType: 'application/octet-stream',
      extension: 'bin',
      isPreviewableImage: false,
    });

    const hex = formatHexDump(new Uint8Array([0x41, 0x42]), 4096);
    expect(hex).toContain('00001000  41 42');
    expect(hex.trimEnd().endsWith('AB')).toBe(true);
  });
});
