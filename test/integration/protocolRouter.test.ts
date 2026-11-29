import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabaseSession } from '../../src/core/session';
import { createNodeSqliteDriverFactory } from '../../src/drivers/sqlite/nodeSqliteDriver';
import { routeProtocolMessage, type HostActionDelegate } from '../../src/host/protocolRouter';
import type { RelationRef, TablePage } from '../../src/shared/sqlTypes';
import {
  createBasicDb,
  createTestPorts,
  createTypesDb,
  fileSourceFromPath,
  withTempDir,
} from '../fixtures/build';

const WORKER_PATH = path.resolve(process.cwd(), 'out/node/sqliteWorker.js');

describe('ProtocolRouter seam', () => {
  it('returns INVALID_REQUEST on malformed envelopes and unknown types without throwing', async () => {
    await withTempDir(async (dir) => {
      const dbPath = createBasicDb(dir);
      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const malformed = await routeProtocolMessage(session, 'not-an-object');
      expect(malformed).toMatchObject({ id: -1, ok: false, error: { code: 'INVALID_REQUEST' } });

      const unknown = await routeProtocolMessage(session, { id: 99, type: 'unknown.cmd' });
      expect(unknown).toMatchObject({ id: 99, ok: false, error: { code: 'INVALID_REQUEST' } });

      await session.close();
    });
  });

  it('routes read, lazy cell/blob, editing, sql, undo, export, cancel, and backup folder requests', async () => {
    await withTempDir(async (dir) => {
      const { filePath, blobBytes, longText } = createTypesDb(dir);
      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(filePath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const exportedFiles: { format: string; bytes: Uint8Array }[] = [];
      let backupFolderOpened = false;
      const delegate: HostActionDelegate = {
        async saveExportedFile(format, defaultBaseName, bytes) {
          exportedFiles.push({ format, bytes });
          return `file://${dir}/${defaultBaseName}.${format}`;
        },
        async openBackupFolder() {
          backupFolderOpened = true;
        },
      };

      const table: RelationRef = { schema: 'main', name: 'typed_rows' };

      const schemaRes = await routeProtocolMessage(session, { id: 1, type: 'schema.list' }, delegate);
      expect(schemaRes.ok).toBe(true);

      const detailRes = await routeProtocolMessage(session, { id: 2, type: 'schema.detail', table }, delegate);
      expect(detailRes.ok).toBe(true);

      const pageRes = await routeProtocolMessage(
        session,
        { id: 3, type: 'table.page', table, limit: 10 },
        delegate,
      );
      expect(pageRes.ok).toBe(true);
      if (!pageRes.ok) return;
      const page = pageRes.data as TablePage;
      const row0 = page.rows[0]!;

      // Lazy 4KB+ text fetch
      const textVal = row0.cells.text_col;
      expect(textVal && typeof textVal === 'object' && '$t' in textVal && textVal.$t === 'text-truncated').toBe(true);
      if (textVal && typeof textVal === 'object' && '$t' in textVal && textVal.$t === 'text-truncated') {
        const fullRes = await routeProtocolMessage(session, { id: 4, type: 'cell.get', handle: textVal.handle });
        expect(fullRes.ok).toBe(true);
        if (fullRes.ok) {
          expect((fullRes.data as { text: string }).text).toBe(longText);
        }
      }

      // Lazy BLOB fetch
      const blobVal = row0.cells.blob_col;
      expect(blobVal && typeof blobVal === 'object' && '$t' in blobVal && blobVal.$t === 'blob').toBe(true);
      if (blobVal && typeof blobVal === 'object' && '$t' in blobVal && blobVal.$t === 'blob') {
        const blobRes = await routeProtocolMessage(session, { id: 5, type: 'blob.get', ref: blobVal.ref });
        expect(blobRes.ok).toBe(true);
        if (blobRes.ok) {
          const b64 = (blobRes.data as { bytesBase64: string }).bytesBase64;
          const got = Buffer.from(b64, 'base64');
          expect(got.byteLength).toBe(blobBytes.byteLength);
          expect(got.subarray(0, 16)).toEqual(Buffer.from(blobBytes.subarray(0, 16)));
        }

        const badOffsetRes = await routeProtocolMessage(session, {
          id: 501,
          type: 'blob.get',
          ref: blobVal.ref,
          offset: 1.5,
        });
        expect(badOffsetRes).toMatchObject({ id: 501, ok: false, error: { code: 'INVALID_REQUEST' } });

        const badLengthRes = await routeProtocolMessage(session, {
          id: 502,
          type: 'blob.get',
          ref: blobVal.ref,
          offset: 0,
          length: -1,
        });
        expect(badLengthRes).toMatchObject({ id: 502, ok: false, error: { code: 'INVALID_REQUEST' } });
      }

      // Blocked write while read-only
      const lockedUpd = await routeProtocolMessage(session, {
        id: 6,
        type: 'row.update',
        table,
        key: 'ignored',
        patches: [{ column: 'n_col', expected: null, next: 'x' }],
      });
      expect(lockedUpd).toMatchObject({ id: 6, ok: false, error: { code: 'READ_ONLY' } });

      // Read-only SQL runs safely; mutating SQL is rejected
      const roSql = await routeProtocolMessage(session, {
        id: 7,
        type: 'sql.run',
        sql: 'SELECT COUNT(*) AS c FROM typed_rows',
      });
      expect(roSql.ok).toBe(true);
      const roDml = await routeProtocolMessage(session, {
        id: 8,
        type: 'sql.run',
        sql: 'DELETE FROM typed_rows WHERE id = 2',
      });
      expect(roDml).toMatchObject({ id: 8, ok: false, error: { code: 'READ_ONLY' } });

      // Unlock editing -> insert -> update -> delete -> undo
      const unlockRes = await routeProtocolMessage(session, { id: 9, type: 'mode.set', mode: 'editing' });
      expect(unlockRes.ok).toBe(true);

      // Re-fetch page so RowKeys are populated in editable mode
      const edPageRes = await routeProtocolMessage(session, { id: 10, type: 'table.page', table, limit: 10 });
      expect(edPageRes.ok).toBe(true);
      const edPage = (edPageRes as { ok: true; data: TablePage }).data;
      expect(edPage.editable).toBe(true);
      if (!edPage.editable) return;
      const row1Key = edPage.rows[1]!.key;

      const updRes = await routeProtocolMessage(session, {
        id: 11,
        type: 'row.update',
        table,
        key: row1Key,
        patches: [{ column: 'text_col', expected: 'short', next: 'edited' }],
      });
      expect(updRes.ok).toBe(true);

      const insRes = await routeProtocolMessage(session, {
        id: 12,
        type: 'row.insert',
        table,
        rows: [{ id: 3, n_col: 'inserted' }],
      });
      expect(insRes.ok).toBe(true);

      const delRes = await routeProtocolMessage(session, {
        id: 13,
        type: 'row.delete',
        table,
        keys: [{ key: row1Key }],
      });
      expect(delRes.ok).toBe(true);

      const undoRes = await routeProtocolMessage(session, { id: 14, type: 'edit.undo' });
      expect(undoRes.ok).toBe(true);

      const countRes = await routeProtocolMessage(session, { id: 15, type: 'table.count', table, forceExact: true });
      expect(countRes).toMatchObject({ id: 15, ok: true, data: { value: 3, exact: true } });

      // Export & open backup folder
      const expRes = await routeProtocolMessage(session, { id: 16, type: 'export.data', format: 'csv', table }, delegate);
      expect(expRes.ok).toBe(true);
      expect(exportedFiles).toHaveLength(1);

      const folderRes = await routeProtocolMessage(session, { id: 17, type: 'backup.openFolder' }, delegate);
      expect(folderRes.ok).toBe(true);
      expect(backupFolderOpened).toBe(true);

      // Cancel non-existent id settles cleanly
      const cancelRes = await routeProtocolMessage(session, { id: 18, type: 'request.cancel', targetId: 999 });
      expect(cancelRes).toEqual({ id: 18, ok: true, data: { cancelled: false } });

      await session.close();
      // Subsequent requests after close return SESSION_CLOSED
      const closedRes = await routeProtocolMessage(session, { id: 19, type: 'schema.list' });
      expect(closedRes).toMatchObject({ id: 19, ok: false, error: { code: 'SESSION_CLOSED' } });
      expect(fs.existsSync(filePath)).toBe(true);
    });
  });
});
