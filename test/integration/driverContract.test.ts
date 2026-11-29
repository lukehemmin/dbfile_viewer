import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { DriverFactory } from '../../src/core/driverPort';
import { openDatabaseSession } from '../../src/core/session';
import { createNodeSqliteDriverFactory } from '../../src/drivers/sqlite/nodeSqliteDriver';
import { createNodeWasmSqliteDriverFactory } from '../../src/drivers/sqlite/nodeWasmSqliteDriver';
import { resolveSqliteFilePath } from '../../src/drivers/sqlite/nodeWorkerDriverBase';
import {
  createWebWasmSqliteDriverFactory,
  WEB_RECOMMENDED_MAX_BYTES,
} from '../../src/drivers/sqlite/webWasmSqliteDriver';
import type { RelationRef } from '../../src/shared/sqlTypes';
import {
  createCascadeTriggersDb,
  createEdgeDb,
  createTestPorts,
  createTypesDb,
  createWalDb,
  fileSourceFromPath,
  InMemoryVirtualFilePort,
  withTempDir,
} from '../fixtures/build';

const WORKER_PATH = path.resolve(process.cwd(), 'out/node/sqliteWorker.js');
const WEB_WASM_PATH = path.resolve(process.cwd(), 'out/wasm/sqlite3.wasm');

interface DriverHarness {
  readonly name: string;
  createFactory(dir: string, filePath: string, opts?: { writableFs?: boolean; overrideSize?: number }): {
    readonly factory: DriverFactory;
    readonly vfs?: InMemoryVirtualFilePort;
  };
}

const harnesses: readonly DriverHarness[] = [
  {
    name: 'NodeSqliteDriver (node:sqlite)',
    createFactory: () => ({ factory: createNodeSqliteDriverFactory(WORKER_PATH) }),
  },
  {
    name: 'NodeWasmSqliteDriver (node-sqlite3-wasm)',
    createFactory: () => ({ factory: createNodeWasmSqliteDriverFactory(WORKER_PATH) }),
  },
  {
    name: 'WebWasmSqliteDriver (@sqlite.org/sqlite-wasm)',
    createFactory: (_dir, filePath, opts) => {
      const vfs = new InMemoryVirtualFilePort(opts?.writableFs ?? true);
      vfs.seed(pathToFileURL(filePath).href, fs.readFileSync(filePath));
      const wasmBytes = fs.readFileSync(WEB_WASM_PATH);
      return {
        vfs,
        factory: createWebWasmSqliteDriverFactory({
          virtualFs: vfs,
          loadWasmBytes: async () => wasmBytes,
        }),
      };
    },
  },
];

describe.each(harnesses)('DatabaseDriver shared contract [%s]', (harness) => {
  it('enforces PRAGMA foreign_keys = ON, BigInt >2^53 round-trip, BLOB round-trip, WITHOUT ROWID edit, and SnapshotBackup', async () => {
    await withTempDir(async (dir) => {
      // 1. PRAGMA foreign_keys = ON check across all 3 drivers
      const fkPath = createCascadeTriggersDb(dir);
      const { ports: fkPorts } = createTestPorts(dir);
      const { factory: fkFactory } = harness.createFactory(dir, fkPath);
      const fkSessionRes = await openDatabaseSession(fileSourceFromPath(fkPath), {
        driverFactories: [fkFactory],
        ports: fkPorts,
      });
      expect(fkSessionRes.ok).toBe(true);
      if (!fkSessionRes.ok) return;
      const fkSession = fkSessionRes.data;
      try {
        expect(fkSession.getSnapshot().foreignKeysEnabled).toBe(true);
        const fkEditor = (await fkSession.unlockEditing()).ok ? fkSession.editor! : null!;
        // Inserting child with non-existent parent_id 999 must fail due to FK enforcement
        const fkViolation = await fkEditor.insertRows(
          { schema: 'main', name: 'children' },
          [{ id: 77, parent_id: 999, note: 'orphan' }],
        );
        expect(fkViolation.ok).toBe(false);
      } finally {
        await fkSession.close();
      }

      // 2. WITHOUT ROWID composite PK + SnapshotBackup
      const edgePath = createEdgeDb(dir);
      const { ports: edgePorts, backupStorage } = createTestPorts(dir);
      const { factory: edgeFactory, vfs: edgeVfs } = harness.createFactory(dir, edgePath);
      const edgeRes = await openDatabaseSession(fileSourceFromPath(edgePath), {
        driverFactories: [edgeFactory],
        ports: edgePorts,
      });
      expect(edgeRes.ok).toBe(true);
      if (!edgeRes.ok) return;
      const edgeSession = edgeRes.data;
      try {
        const kvRef: RelationRef = { schema: 'main', name: 'kv_store' };
        const kvPage = await edgeSession.getPage(kvRef);
        expect(kvPage.ok && kvPage.data.editable && kvPage.data.withoutRowId).toBe(true);
        if (!kvPage.ok || !kvPage.data.editable) return;

        const edgeEditor = (await edgeSession.unlockEditing()).ok ? edgeSession.editor! : null!;
        const upd = await edgeEditor.updateRow(kvRef, kvPage.data.rows[0]!.key, [
          { column: 'val', expected: 'v1', next: 'v1-edited' },
        ]);
        expect(upd.ok && upd.data.row.cells.val === 'v1-edited').toBe(true);
        expect(backupStorage.created).toHaveLength(1);
        expect(fs.existsSync(fileURLToPath(backupStorage.created[0]!.uri))).toBe(true);

        // Verify WebWasmSqliteDriver persisted updated bytes back through VirtualFilePort
        if (edgeVfs) {
          const saved = edgeVfs.getBytes(pathToFileURL(edgePath).href);
          expect(saved && saved.byteLength >= 4096).toBe(true);
        }

        // Stale expected value rolls back cleanly without modifying DB
        const conflict = await edgeEditor.updateRow(kvRef, kvPage.data.rows[0]!.key, [
          { column: 'val', expected: 'v1', next: 'should-not-stick' },
        ]);
        expect(conflict).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
      } finally {
        await edgeSession.close();
      }

      // 3. BigInt > 2^53 & 256KB BLOB round-trip
      const { filePath: typesPath, blobBytes } = createTypesDb(dir);
      const { ports: typesPorts } = createTestPorts(dir);
      const { factory: typesFactory } = harness.createFactory(dir, typesPath);
      const typesRes = await openDatabaseSession(fileSourceFromPath(typesPath), {
        driverFactories: [typesFactory],
        ports: typesPorts,
      });
      expect(typesRes.ok).toBe(true);
      if (!typesRes.ok) return;
      const typesSession = typesRes.data;
      try {
        const typesPage = await typesSession.getPage({ schema: 'main', name: 'typed_rows' });
        expect(typesPage.ok && typesPage.data.editable).toBe(true);
        if (!typesPage.ok || !typesPage.data.editable) return;

        const r0 = typesPage.data.rows[0]!;
        expect(r0.cells.big_col).toEqual({ $t: 'bigint', v: '9007199254740999' });

        const typesEditor = (await typesSession.unlockEditing()).ok ? typesSession.editor! : null!;
        const bigUpd = await typesEditor.updateRow({ schema: 'main', name: 'typed_rows' }, r0.key, [
          {
            column: 'big_col',
            expected: { $t: 'bigint', v: '9007199254740999' },
            next: { $t: 'bigint', v: '9007199254741234' },
          },
        ]);
        expect(bigUpd.ok && bigUpd.data.row.cells.big_col).toEqual({
          $t: 'bigint',
          v: '9007199254741234',
        });

        if (r0.cells.blob_col && typeof r0.cells.blob_col === 'object' && '$t' in r0.cells.blob_col && r0.cells.blob_col.$t === 'blob') {
          const fetchedBlob = await typesSession.getBlob(r0.cells.blob_col.ref);
          expect(fetchedBlob.ok).toBe(true);
          if (fetchedBlob.ok) {
            const got = Buffer.from(fetchedBlob.data.bytesBase64, 'base64');
            expect(got.byteLength).toBe(blobBytes.byteLength);
            expect(got.equals(Buffer.from(blobBytes))).toBe(true);
          }
        }
      } finally {
        await typesSession.close();
      }
    });
  });

  it('resolves Cell References cleanly on views, FTS5 virtual tables, BLOB-PK WITHOUT ROWID tables, and rowid-shadowed tables', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'cell_refs_contract.db');
      const db = new DatabaseSync(dbPath);
      const blobA = Buffer.alloc(12_000);
      for (let i = 0; i < blobA.length; i++) blobA[i] = (i * 7 + 3) & 0xff;
      const blobB = Buffer.alloc(10_000, 0x5a);
      const longText = `머리말-${'가나다라'.repeat(1300)}-꼬리말`;

      db.exec(`
        CREATE TABLE assets (id INTEGER PRIMARY KEY, name TEXT, payload BLOB, bigtext TEXT);
        CREATE VIEW v_assets AS SELECT name, payload, bigtext FROM assets;
        CREATE VIRTUAL TABLE fts_docs USING fts5(title, body);
        CREATE TABLE wor_blob_pk (pk BLOB PRIMARY KEY, payload BLOB, note TEXT) WITHOUT ROWID;
        CREATE TABLE rowid_shadow (rowid TEXT, payload BLOB, note TEXT);
        CREATE TABLE logs_nokey (rowid TEXT, _rowid_ TEXT, oid TEXT, payload BLOB, note TEXT);
      `);
      db.prepare('INSERT INTO assets VALUES (1, ?, ?, ?)').run('img', blobA, longText);
      db.prepare('INSERT INTO assets VALUES (2, ?, ?, ?)').run('empty', Buffer.alloc(0), 'short');
      db.prepare('INSERT INTO fts_docs VALUES (?, ?)').run('doc1', longText);
      db.prepare('INSERT INTO wor_blob_pk VALUES (?, ?, ?)').run(Buffer.alloc(0), blobB, longText);
      db.prepare('INSERT INTO wor_blob_pk VALUES (?, ?, ?)').run(Buffer.from([1, 2, 3, 4]), blobA, longText);
      db.prepare('INSERT INTO rowid_shadow VALUES (?, ?, ?)').run('r1', blobA, longText);
      db.prepare('INSERT INTO logs_nokey VALUES (?, ?, ?, ?, ?)').run('a', 'b', 'c', blobB, longText);
      db.close();

      const { ports } = createTestPorts(dir);
      const { factory } = harness.createFactory(dir, dbPath);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [factory],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      try {
        // 1. VIEW (non-empty + 0-byte BLOB + >4KB TEXT)
        const vPage = await session.getPage({ schema: 'main', name: 'v_assets' });
        expect(vPage.ok && !vPage.data.editable && vPage.data.nonEditableReason === 'view').toBe(true);
        if (!vPage.ok) return;
        const vBlob = vPage.data.rows[0]?.cells.payload;
        const vEmptyBlob = vPage.data.rows[1]?.cells.payload;
        const vText = vPage.data.rows[0]?.cells.bigtext;
        expect(vBlob && typeof vBlob === 'object' && '$t' in vBlob && vBlob.$t === 'blob').toBe(true);
        expect(vEmptyBlob && typeof vEmptyBlob === 'object' && '$t' in vEmptyBlob && vEmptyBlob.$t === 'blob').toBe(true);
        expect(vText && typeof vText === 'object' && '$t' in vText && vText.$t === 'text-truncated').toBe(true);
        if (vBlob && typeof vBlob === 'object' && '$t' in vBlob && vBlob.$t === 'blob') {
          const chunk = await session.getBlob(vBlob.ref, { offset: 4096, length: 64 });
          expect(chunk.ok).toBe(true);
          if (chunk.ok) {
            expect(chunk.data.totalBytes).toBe(blobA.byteLength);
            expect(Buffer.from(chunk.data.bytesBase64, 'base64')).toEqual(blobA.subarray(4096, 4160));
          }
        }
        if (vEmptyBlob && typeof vEmptyBlob === 'object' && '$t' in vEmptyBlob && vEmptyBlob.$t === 'blob') {
          const emptyRes = await session.getBlob(vEmptyBlob.ref, { offset: 0, length: 64 });
          expect(emptyRes).toEqual({ ok: true, data: { bytesBase64: '', totalBytes: 0, offset: 0 } });
        }
        if (vText && typeof vText === 'object' && '$t' in vText && vText.$t === 'text-truncated') {
          const tRes = await session.getCellText(vText.handle);
          expect(tRes.ok && tRes.data.text === longText).toBe(true);
        }

        // 2. FTS5 virtual table: read-only, getCellText works, write blocked with NOT_EDITABLE
        const ftsPage = await session.getPage({ schema: 'main', name: 'fts_docs' });
        expect(ftsPage.ok && !ftsPage.data.editable && ftsPage.data.nonEditableReason === 'virtual-table').toBe(true);
        if (!ftsPage.ok) return;
        const ftsBody = ftsPage.data.rows[0]?.cells.body;
        expect(ftsBody && typeof ftsBody === 'object' && '$t' in ftsBody && ftsBody.$t === 'text-truncated').toBe(true);
        if (ftsBody && typeof ftsBody === 'object' && '$t' in ftsBody && ftsBody.$t === 'text-truncated') {
          const tRes = await session.getCellText(ftsBody.handle);
          expect(tRes.ok && tRes.data.text === longText).toBe(true);
        }

        const ed = (await session.unlockEditing()).ok ? session.editor! : null!;
        const ftsWrite = await ed.insertRows({ schema: 'main', name: 'fts_docs' }, [{ title: 'x', body: 'y' }]);
        expect(ftsWrite).toMatchObject({ ok: false, error: { code: 'NOT_EDITABLE' } });

        // 3. WITHOUT ROWID BLOB PK (including 0-byte X'' PK + batch delete + undo)
        const worPage = await session.getPage({ schema: 'main', name: 'wor_blob_pk' });
        expect(worPage.ok && worPage.data.editable).toBe(true);
        if (!worPage.ok || !worPage.data.editable) return;
        expect(worPage.data.rows.every((r) => typeof r.key === 'string' && r.key.length > 0)).toBe(true);

        const rowZeroPk = worPage.data.rows[0]!;
        const pkZeroCell = rowZeroPk.cells.pk;
        if (pkZeroCell && typeof pkZeroCell === 'object' && '$t' in pkZeroCell && pkZeroCell.$t === 'blob') {
          const zRes = await session.getBlob(pkZeroCell.ref, { offset: 0, length: 32 });
          expect(zRes).toEqual({ ok: true, data: { bytesBase64: '', totalBytes: 0, offset: 0 } });
        }
        const row1 = worPage.data.rows[1]!;
        const worPayload = row1.cells.payload;
        if (worPayload && typeof worPayload === 'object' && '$t' in worPayload && worPayload.$t === 'blob') {
          const pRes = await session.getBlob(worPayload.ref, { offset: 100, length: 32 });
          expect(pRes.ok).toBe(true);
          if (pRes.ok) {
            expect(Buffer.from(pRes.data.bytesBase64, 'base64')).toEqual(blobA.subarray(100, 132));
          }
        }
        const worNote = row1.cells.note;
        if (worNote && typeof worNote === 'object' && '$t' in worNote && worNote.$t === 'text-truncated') {
          const nRes = await session.getCellText(worNote.handle);
          expect(nRes.ok && nRes.data.text === longText).toBe(true);
        }

        const rowZeroPayload = rowZeroPk.cells.payload ?? null;
        const worUpd = await ed.updateRow({ schema: 'main', name: 'wor_blob_pk' }, rowZeroPk.key, [
          { column: 'note', expected: worNote && typeof worNote === 'object' ? worNote : longText, next: 'updated-wor' },
          { column: 'payload', expected: rowZeroPayload, next: { $t: 'blob', base64: '' } },
        ]);
        expect(worUpd.ok && worUpd.data.row.cells.note === 'updated-wor').toBe(true);
        if (worUpd.ok) {
          expect(worUpd.data.row.cells.payload).toMatchObject({ $t: 'blob', bytes: 0, previewHex: '' });
        }

        // Batch delete exercises buildMultiKeySelect with BLOB PKs (scalar.t === 'u') + Undo
        const worDel = await ed.deleteRows({ schema: 'main', name: 'wor_blob_pk' }, [
          { key: rowZeroPk.key },
          { key: row1.key },
        ]);
        expect(worDel.ok && worDel.data.deletedCount === 2).toBe(true);
        const worUndo = await ed.undo();
        expect(worUndo.ok).toBe(true);

        // 4. rowid-shadowed (_rowid_ fallback) & triple-shadowed (CTE fallback)
        for (const tbl of ['rowid_shadow', 'logs_nokey']) {
          const pg = await session.getPage({ schema: 'main', name: tbl });
          expect(pg.ok && !pg.data.editable && pg.data.nonEditableReason === 'no-unique-key').toBe(true);
          if (!pg.ok) continue;
          const bCell = pg.data.rows[0]?.cells.payload;
          const tCell = pg.data.rows[0]?.cells.note;
          if (bCell && typeof bCell === 'object' && '$t' in bCell && bCell.$t === 'blob') {
            const bRes = await session.getBlob(bCell.ref, { offset: 0, length: 64 });
            expect(bRes.ok).toBe(true);
          }
          if (tCell && typeof tCell === 'object' && '$t' in tCell && tCell.$t === 'text-truncated') {
            const tRes = await session.getCellText(tCell.handle);
            expect(tRes.ok && tRes.data.text === longText).toBe(true);
          }
        }
      } finally {
        await session.close();
      }
    });
  });
});

describe('Driver-specific capabilities & safety', () => {
  it('NodeSqliteDriver supports WAL read/write and worker termination cancellation preserving foreign_keys=ON', async () => {
    await withTempDir(async (dir) => {
      const wal = createWalDb(dir);
      try {
        const { ports } = createTestPorts(dir);
        const opened = await openDatabaseSession(fileSourceFromPath(wal.filePath), {
          driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
          ports,
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        const session = opened.data;
        try {
          expect(session.capabilities.walSupported).toBe(true);
          expect(session.capabilities.writable).toBe(true);

          // Sees uncheckpointed -wal row!
          const page = await session.getPage({ schema: 'main', name: 'wal_items' });
          expect(page.ok && page.data.rows.length === 2).toBe(true);

          // Release external lock so we can write to WAL DB cleanly
          wal.releaseLock();

          const editor = (await session.unlockEditing()).ok ? session.editor! : null!;
          const ins = await editor.insertRows(
            { schema: 'main', name: 'wal_items' },
            [{ id: 3, val: 'from-node-sqlite' }],
          );
          expect(ins.ok).toBe(true);

          // Cancel a runaway recursive CTE query mid-flight via worker.terminate()
          const slowPromise = session.query(
            'WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 8000000) SELECT COUNT(*) FROM r',
            { requestId: 4242, timeoutMs: 15_000 },
          );
          await new Promise((r) => setTimeout(r, 50));
          const cancelled = await session.cancel(4242);
          expect(cancelled).toBe(true);
          const slowRes = await slowPromise;
          expect(slowRes).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });

          // After worker respawn, PRAGMA foreign_keys remains ON
          const fkRes = await session.query('PRAGMA foreign_keys');
          expect(fkRes.ok && fkRes.data.rows[0]?.[0] === 1).toBe(true);
        } finally {
          await session.close();
        }
      } finally {
        wal.releaseLock();
      }
    });
  }, 15_000);

  it('NodeWasmSqliteDriver flags WAL databases as non-writable or guides upgrade/checkpoint', async () => {
    await withTempDir(async (dir) => {
      // Create a WAL DB and close cleanly (header bytes 18/19 stay 2 = WAL mode)
      const walPath = path.join(dir, 'wal_closed.db');
      const db = new DatabaseSync(walPath);
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);');
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(walPath), {
        driverFactories: [createNodeWasmSqliteDriverFactory(WORKER_PATH)],
        ports,
      });

      // Either opened read-only with WAL_READ_ONLY warning OR returned explicit WAL guidance error
      if (opened.ok) {
        expect(opened.data.capabilities.writable).toBe(false);
        expect(opened.data.capabilities.walSupported).toBe(false);
        expect(opened.data.getSnapshot().warnings.some((w) => w.code === 'WAL_READ_ONLY')).toBe(true);
        await opened.data.close();
      } else {
        expect(opened.error.message).toContain('WAL');
      }
    });
  });

  it('WebWasmSqliteDriver enforces isWritableFileSystem=false, 50MB ceiling, and read-only WAL main-page inspection', async () => {
    await withTempDir(async (dir) => {
      const edgePath = createEdgeDb(dir);
      const wasmBytes = fs.readFileSync(WEB_WASM_PATH);

      // 1. Read-only virtual filesystem
      const vfsRo = new InMemoryVirtualFilePort(false);
      vfsRo.seed(pathToFileURL(edgePath).href, fs.readFileSync(edgePath));
      const { ports: portsRo } = createTestPorts(dir);
      const roRes = await openDatabaseSession(
        fileSourceFromPath(edgePath, { isWritableFs: false }),
        {
          driverFactories: [createWebWasmSqliteDriverFactory({ virtualFs: vfsRo, loadWasmBytes: async () => wasmBytes })],
          ports: portsRo,
        },
      );
      expect(roRes.ok).toBe(true);
      if (roRes.ok) {
        try {
          expect(roRes.data.capabilities.writable).toBe(false);
          expect(roRes.data.getSnapshot().readOnlyReason).toBe('readonly-filesystem');
        } finally {
          await roRes.data.close();
        }
      }

      // 2. >50MB file size ceiling on source triggers read-only protection
      const vfsBig = new InMemoryVirtualFilePort(true);
      vfsBig.seed(pathToFileURL(edgePath).href, fs.readFileSync(edgePath));
      const { ports: portsBig } = createTestPorts(dir);
      const bigRes = await openDatabaseSession(
        fileSourceFromPath(edgePath, { isWritableFs: true, sizeBytes: WEB_RECOMMENDED_MAX_BYTES + 1 }),
        {
          driverFactories: [createWebWasmSqliteDriverFactory({ virtualFs: vfsBig, loadWasmBytes: async () => wasmBytes })],
          ports: portsBig,
        },
      );
      expect(bigRes.ok).toBe(true);
      if (bigRes.ok) {
        try {
          expect(bigRes.data.capabilities.writable).toBe(false);
          expect(bigRes.data.getSnapshot().readOnlyReason).toBe('file-too-large');
        } finally {
          await bigRes.data.close();
        }
      }

      // 3. WAL-header bytes open main pages read-only with WAL_READ_ONLY warning
      const walPath = path.join(dir, 'wal_web.db');
      const wdb = new DatabaseSync(walPath);
      wdb.exec('PRAGMA journal_mode = WAL; CREATE TABLE wt (id INTEGER PRIMARY KEY); INSERT INTO wt VALUES (1);');
      wdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      wdb.close();

      const vfsWal = new InMemoryVirtualFilePort(true);
      vfsWal.seed(pathToFileURL(walPath).href, fs.readFileSync(walPath));
      const { ports: portsWal } = createTestPorts(dir);
      const walRes = await openDatabaseSession(fileSourceFromPath(walPath), {
        driverFactories: [createWebWasmSqliteDriverFactory({ virtualFs: vfsWal, loadWasmBytes: async () => wasmBytes })],
        ports: portsWal,
      });
      expect(walRes.ok).toBe(true);
      if (walRes.ok) {
        try {
          expect(walRes.data.capabilities.writable).toBe(false);
          expect(walRes.data.getSnapshot().warnings.some((w) => w.code === 'WAL_READ_ONLY')).toBe(true);
          const rows = await walRes.data.getPage({ schema: 'main', name: 'wt' });
          expect(rows.ok && rows.data.rows[0]?.cells.id === 1).toBe(true);
        } finally {
          await walRes.data.close();
        }
      }

      // 4. URI-only sqlite-file fallback uses cross-platform fileURLToPath
      expect(
        resolveSqliteFilePath({
          kind: 'sqlite-file',
          uri: pathToFileURL(edgePath).href,
          label: 'edge.db',
          isWritableFs: true,
        }),
      ).toBe(edgePath);
    });
  });
});
