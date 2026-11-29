import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openDatabaseSession } from '../../src/core/session';
import { createNodeSqliteDriverFactory } from '../../src/drivers/sqlite/nodeSqliteDriver';
import { routeProtocolMessage, type HostActionDelegate } from '../../src/host/protocolRouter';
import type { CellValue, RelationRef, SqlScriptResult, TablePage } from '../../src/shared/sqlTypes';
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
          return pathToFileURL(path.join(dir, `${defaultBaseName}.${format}`)).href;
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

  it('streams 4KB chunks from VIEWs and >4MB ad-hoc SQL results while rejecting tampered tokens', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'router_views.db');
      const db = new DatabaseSync(dbPath);
      const blob5Mb = Buffer.alloc(5 * 1024 * 1024, 0x42);
      const longText = 'Z'.repeat(5500);
      db.exec(`
        CREATE TABLE items (id INTEGER PRIMARY KEY, txt TEXT, raw BLOB);
        CREATE VIEW v_items AS SELECT txt, raw FROM items;
      `);
      db.prepare('INSERT INTO items VALUES (1, ?, ?)').run(longText, blob5Mb);
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      try {
        const viewPage = await routeProtocolMessage(session, {
          id: 100,
          type: 'table.page',
          table: { schema: 'main', name: 'v_items' },
          limit: 10,
        });
        expect(viewPage.ok).toBe(true);
        if (!viewPage.ok) return;
        const row = (viewPage.data as TablePage).rows[0]!;
        const txtCell = row.cells.txt;
        const blobCell = row.cells.raw;
        if (txtCell && typeof txtCell === 'object' && '$t' in txtCell && txtCell.$t === 'text-truncated') {
          const tRes = await routeProtocolMessage(session, { id: 101, type: 'cell.get', handle: txtCell.handle });
          expect(tRes.ok && (tRes.data as { text: string }).text === longText).toBe(true);
        }
        if (blobCell && typeof blobCell === 'object' && '$t' in blobCell && blobCell.$t === 'blob') {
          const bRes = await routeProtocolMessage(session, {
            id: 102,
            type: 'blob.get',
            ref: blobCell.ref,
            offset: 4_194_304,
            length: 4096,
          });
          expect(bRes.ok).toBe(true);
          if (bRes.ok) {
            const payload = bRes.data as { bytesBase64: string; totalBytes: number };
            expect(payload.totalBytes).toBe(blob5Mb.byteLength);
            expect(Buffer.from(payload.bytesBase64, 'base64').byteLength).toBe(4096);
          }
        }

        const sqlRes = await routeProtocolMessage(session, {
          id: 103,
          type: 'sql.run',
          sql: 'SELECT id, raw FROM items',
        });
        expect(sqlRes.ok).toBe(true);
        if (sqlRes.ok) {
          const scriptRes = sqlRes.data as SqlScriptResult;
          const stmt0 = scriptRes.statements[0];
          const cell = stmt0?.kind === 'rows' ? stmt0.rows[0]?.[1] : undefined;
          if (cell && typeof cell === 'object' && '$t' in cell && cell.$t === 'blob') {
            const bRes = await routeProtocolMessage(session, {
              id: 104,
              type: 'blob.get',
              ref: cell.ref,
              offset: 4096,
              length: 4096,
            });
            expect(bRes.ok).toBe(true);
          }
        }

        const tampered = await routeProtocolMessage(session, {
          id: 105,
          type: 'blob.get',
          ref: 'not-a-valid-token' as never,
          offset: 0,
          length: 64,
        });
        expect(tampered).toMatchObject({ id: 105, ok: false, error: { code: 'INVALID_REQUEST' } });
      } finally {
        await session.close();
      }
    });
  });
});
