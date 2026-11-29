import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openDatabaseSession } from '../../src/core/session';
import { createNodeSqliteDriverFactory } from '../../src/drivers/sqlite/nodeSqliteDriver';
import type { RelationRef } from '../../src/shared/sqlTypes';
import {
  createBasicDb,
  createCascadeTriggersDb,
  createEdgeDb,
  createTestPorts,
  createTypesDb,
  fileSourceFromPath,
  withTempDir,
} from '../fixtures/build';

const WORKER_PATH = path.resolve(process.cwd(), 'out/node/sqliteWorker.js');

describe('DatabaseSession & SessionEditor seam', () => {
  it('starts in read-only mode, revokes SessionEditor cleanly on lock, and protects mtime', async () => {
    await withTempDir(async (dir) => {
      const dbPath = createBasicDb(dir);
      const mtimeBefore = fs.statSync(dbPath).mtimeMs;
      const { ports, confirmation } = createTestPorts(dir);

      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const events: string[] = [];
      session.subscribe((ev) => events.push(ev.type));
      expect(events[0]).toBe('session.state');
      expect(session.editor).toBeNull();

      // Read-only query rejects write SQL without creating a backup or touching disk
      const denied = await session.query('DELETE FROM orders');
      expect(denied).toMatchObject({ ok: false, error: { code: 'READ_ONLY' } });
      expect(fs.statSync(dbPath).mtimeMs).toBe(mtimeBefore);

      // Declined unlock keeps session locked
      confirmation.options.unlock = false;
      const declined = await session.unlockEditing();
      expect(declined).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
      expect(session.editor).toBeNull();

      // Approved unlock issues SessionEditor; lockReadOnly revokes stale handle via editEpoch
      confirmation.options.unlock = true;
      const unlocked = await session.unlockEditing();
      expect(unlocked.ok).toBe(true);
      if (!unlocked.ok) return;
      const staleHandle = unlocked.data;
      expect(staleHandle.isActive).toBe(true);

      session.lockReadOnly();
      expect(staleHandle.isActive).toBe(false);
      expect(session.editor).toBeNull();

      const afterLock = await staleHandle.insertRows(
        { schema: 'main', name: 'users' },
        [{ id: 999, name: 'Ghost' }],
      );
      expect(afterLock).toMatchObject({ ok: false, error: { code: 'READ_ONLY' } });

      await session.close();
    });
  });

  it('supports WITHOUT ROWID composite PK (including PK-column edits), UNIQUE NOT NULL, and rejects views/keyless tables', async () => {
    await withTempDir(async (dir) => {
      const dbPath = createEdgeDb(dir);
      const { ports, backupStorage } = createTestPorts(dir);

      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const kvTable: RelationRef = { schema: 'main', name: 'kv_store' };
      const codesTable: RelationRef = { schema: 'main', name: 'codes' };
      const nokeyTable: RelationRef = { schema: 'main', name: 'logs_nokey' };
      const viewRef: RelationRef = { schema: 'main', name: 'v_items' };

      // Views and keyless tables are structurally non-editable
      const nokeyDetail = await session.getTableDetail(nokeyTable);
      expect(nokeyDetail.ok && !nokeyDetail.data.editability.editable).toBe(true);
      const viewPage = await session.getPage(viewRef);
      expect(viewPage.ok && !viewPage.data.editable && viewPage.data.nonEditableReason === 'view').toBe(true);

      const unlocked = await session.unlockEditing();
      expect(unlocked.ok).toBe(true);
      if (!unlocked.ok) return;
      const editor = unlocked.data;

      // View mutation returns NOT_EDITABLE
      const viewWrite = await editor.insertRows(viewRef, [{ id: 1, title: 'nope' }]);
      expect(viewWrite).toMatchObject({ ok: false, error: { code: 'NOT_EDITABLE' } });

      // WITHOUT ROWID composite PK: edit regular value (NULL -> string) AND edit PK column itself
      const kvPage = await session.getPage(kvTable);
      expect(kvPage.ok && kvPage.data.editable && kvPage.data.withoutRowId).toBe(true);
      if (!kvPage.ok || !kvPage.data.editable) return;
      const rowWithNull = kvPage.data.rows[1]!; // ('app', 2, null)
      expect(rowWithNull.cells.val).toBeNull();

      const updNull = await editor.updateRow(kvTable, rowWithNull.key, [
        { column: 'val', expected: null, next: 'filled' },
      ]);
      expect(updNull.ok).toBe(true);
      if (!updNull.ok) return;
      expect(updNull.data.row.cells.val).toBe('filled');
      expect(backupStorage.created).toHaveLength(1);

      // Update the composite PK column `k`: 2 -> 200
      const updPk = await editor.updateRow(kvTable, updNull.data.row.key, [
        { column: 'k', expected: 2, next: 200 },
      ]);
      expect(updPk.ok).toBe(true);
      if (!updPk.ok) return;
      expect(updPk.data.row.cells.k).toBe(200);
      expect(updPk.data.row.key).not.toBe(updNull.data.row.key);

      // Undo restores PK column k back to 2
      const undonePk = await editor.undo();
      expect(undonePk.ok).toBe(true);
      const reloadedKv = await session.getPage(kvTable);
      expect(reloadedKv.ok && reloadedKv.data.rows.some((r) => r.cells.k === 2 && r.cells.val === 'filled')).toBe(true);

      // UNIQUE NOT NULL table editing works
      const codesPage = await session.getPage(codesTable);
      expect(codesPage.ok && codesPage.data.editable).toBe(true);
      if (codesPage.ok && codesPage.data.editable) {
        const updCode = await editor.updateRow(codesTable, codesPage.data.rows[0]!.key, [
          { column: 'note', expected: 'one', next: 'updated-one' },
        ]);
        expect(updCode.ok && updCode.data.row.cells.note === 'updated-one').toBe(true);
      }

      await session.close();
    });
  });

  it('handles large-backup 3-way modal (>threshold), backup failure abort, and atomic batch rollback', async () => {
    await withTempDir(async (dir) => {
      const dbPath = createBasicDb(dir);
      const usersTable: RelationRef = { schema: 'main', name: 'users' };

      // 1. User chooses 'cancel' on >threshold backup prompt -> write aborted, DB untouched
      {
        const { ports } = createTestPorts(dir, { largeBackup: 'cancel' });
        const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
          driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
          ports,
          config: { largeBackupConfirmBytes: 10 },
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        const editor = (await opened.data.unlockEditing()).ok ? opened.data.editor! : null!;
        const cancelled = await editor.insertRows(usersTable, [{ id: 500, name: 'Blocked' }]);
        expect(cancelled).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
        await opened.data.close();
      }

      // 2. Backup failure aborts write with BACKUP_FAILED and modifies zero rows
      {
        const { ports, backupStorage } = createTestPorts(dir);
        backupStorage.failNextBackup = true;
        const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
          driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
          ports,
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        const editor = (await opened.data.unlockEditing()).ok ? opened.data.editor! : null!;
        const failed = await editor.insertRows(usersTable, [{ id: 500, name: 'ShouldNotExist' }]);
        expect(failed).toMatchObject({ ok: false, error: { code: 'BACKUP_FAILED' } });
        const cnt = await opened.data.getRowCount(usersTable, { forceExact: true });
        expect(cnt).toMatchObject({ ok: true, data: { value: 120 } });
        await opened.data.close();
      }

      // 3. User chooses 'skip' on large backup, then multi-row insert violates PK on 2nd row -> atomic rollback
      {
        const { ports, backupStorage } = createTestPorts(dir, { largeBackup: 'skip' });
        const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
          driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
          ports,
          config: { largeBackupConfirmBytes: 10 },
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        const editor = (await opened.data.unlockEditing()).ok ? opened.data.editor! : null!;

        const rollbackInsert = await editor.insertRows(usersTable, [
          { id: 901, name: 'FirstShouldRollback' },
          { id: 1, name: 'DuplicatePkFailure' }, // PK 1 already exists!
        ]);
        expect(rollbackInsert.ok).toBe(false);
        expect(backupStorage.created).toHaveLength(0);
        expect(opened.data.getSnapshot().backup.status).toBe('skipped');

        const check = await opened.data.query('SELECT COUNT(*) FROM users WHERE id = 901');
        expect(check.ok && check.data.rows[0]?.[0] === 0).toBe(true);
        await opened.data.close();
      }
    });
  });

  it('enforces SqlGuard dangerous confirmations, BLOCKED rejections, trigger/CASCADE Undo exclusion, and 50-entry Undo cap', async () => {
    await withTempDir(async (dir) => {
      const dbPath = createCascadeTriggersDb(dir);
      const { ports, confirmation, audit } = createTestPorts(dir);

      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
        config: { maxUndoEntries: 50 },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;
      const editor = (await session.unlockEditing()).ok ? session.editor! : null!;

      // Trigger table: update succeeds, undoable=false, Undo stack stays empty
      const auditedRef: RelationRef = { schema: 'main', name: 'audited' };
      const auditedPage = await session.getPage(auditedRef);
      expect(auditedPage.ok && auditedPage.data.editable).toBe(true);
      if (!auditedPage.ok || !auditedPage.data.editable) return;
      const auditedKey = auditedPage.data.rows[0]!.key;

      const trigUpd = await editor.updateRow(auditedRef, auditedKey, [
        { column: 'name', expected: 'one', next: 'two' },
      ]);
      expect(trigUpd).toMatchObject({
        ok: true,
        data: { undoable: false, undoExcludedReason: 'table-has-triggers' },
      });
      expect(session.getSnapshot().undo.depth).toBe(0);

      // ON DELETE CASCADE parent table: delete succeeds, undoable=false
      const parentsRef: RelationRef = { schema: 'main', name: 'parents' };
      const parentsPage = await session.getPage(parentsRef);
      if (!parentsPage.ok || !parentsPage.data.editable) return;
      const delParent = await editor.deleteRows(parentsRef, [{ key: parentsPage.data.rows[0]!.key }]);
      expect(delParent).toMatchObject({
        ok: true,
        data: { undoable: false, undoExcludedReason: 'table-has-cascade-fk' },
      });
      expect(session.getSnapshot().undo.depth).toBe(0);

      // Create clean table & push 52 updates -> Undo stack bounded to 50
      const ddl = await editor.executeSql('CREATE TABLE plain (id INTEGER PRIMARY KEY, val INTEGER NOT NULL);');
      expect(ddl.ok).toBe(true);
      await editor.insertRows({ schema: 'main', name: 'plain' }, [{ id: 1, val: 0 }]);
      const plainPage = await session.getPage({ schema: 'main', name: 'plain' });
      if (!plainPage.ok || !plainPage.data.editable) return;
      let curKey = plainPage.data.rows[0]!.key;

      for (let step = 0; step < 51; step++) {
        const res = await editor.updateRow({ schema: 'main', name: 'plain' }, curKey, [
          { column: 'val', expected: step, next: step + 1 },
        ]);
        expect(res.ok).toBe(true);
        if (res.ok) curKey = res.data.row.key;
      }
      expect(session.getSnapshot().undo.depth).toBe(50);

      // BLOCKED multi-statement script executes nothing
      const blocked = await editor.executeSql(
        "INSERT INTO plain VALUES (2, 100); PRAGMA writable_schema = ON;",
      );
      expect(blocked).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
      const verifyUnchanged = await session.query('SELECT COUNT(*) FROM plain WHERE id = 2');
      expect(verifyUnchanged.ok && verifyUnchanged.data.rows[0]?.[0] === 0).toBe(true);

      // WHERE-less DELETE declined when dangerousSql=false
      confirmation.options.dangerousSql = false;
      const declinedDelete = await editor.executeSql('DELETE FROM plain');
      expect(declinedDelete).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });

      // DROP TABLE requires exact typed table name
      confirmation.options.dangerousSql = true;
      confirmation.options.enforceTypedName = 'wrong_name';
      const wrongDrop = await editor.executeSql('DROP TABLE plain');
      expect(wrongDrop).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });

      // Exact typed name succeeds and clears the 50-entry Undo stack
      confirmation.options.enforceTypedName = 'plain';
      const realDrop = await editor.executeSql('DROP TABLE plain');
      expect(realDrop).toMatchObject({ ok: true, data: { undoCleared: true } });
      expect(session.getSnapshot().undo.depth).toBe(0);
      expect(audit.entries.length).toBeGreaterThan(0);

      await session.close();
    });
  });

  it('supports multi-filter AND with LIKE escaping, keyset pagination, types serialization, audit redaction, and self-write suppression', async () => {
    await withTempDir(async (dir) => {
      const basicPath = createBasicDb(dir);
      const { ports, audit, externalChanges } = createTestPorts(dir);

      const opened = await openDatabaseSession(fileSourceFromPath(basicPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const usersRef: RelationRef = { schema: 'main', name: 'users' };

      // Case-insensitive contains with `%` escaped so it matches literal '100%_Match' only
      const likeEscaped = await session.getPage(usersRef, {
        filters: [{ column: 'name', op: 'contains', value: '100%_' }],
      });
      expect(likeEscaped.ok && likeEscaped.data.rows.length === 1).toBe(true);
      expect(likeEscaped.ok && likeEscaped.data.rows[0]?.cells.name).toBe('100%_Match');

      // Multi-filter AND: score >= 100 AND email isNotNull
      const multiFilter = await session.getPage(usersRef, {
        filters: [
          { column: 'score', op: 'gte', value: 100 },
          { column: 'score', op: 'lte', value: 250 },
          { column: 'email', op: 'isNotNull' },
        ],
      });
      expect(multiFilter.ok).toBe(true);
      if (multiFilter.ok) {
        expect(multiFilter.data.rows.every((r) => typeof r.cells.score === 'number' && r.cells.score >= 100 && r.cells.score <= 250 && r.cells.email !== null)).toBe(true);
      }

      // Cursor keyset pagination chain
      const p1 = await session.getPage(usersRef, { limit: 50 });
      expect(p1.ok && p1.data.pagination.hasMore && p1.data.pagination.nextCursor !== null).toBe(true);
      if (!p1.ok || !p1.data.pagination.nextCursor) return;

      const p2 = await session.getPage(usersRef, {
        limit: 50,
        cursor: p1.data.pagination.nextCursor,
      });
      expect(p2.ok && p2.data.pagination.strategy === 'keyset').toBe(true);
      expect(p2.ok && p2.data.rows[0]?.cells.id).toBe(51);

      // External change suppression on own writes vs real external notifications
      const externalEvents: number[] = [];
      session.subscribe((evt) => {
        if (evt.type === 'file.changedExternally') externalEvents.push(evt.mtime);
      });

      const editor = (await session.unlockEditing()).ok ? session.editor! : null!;
      // Parameter > 200 chars redacted in AuditSink
      const longString = 'Z'.repeat(350);
      await editor.insertRows(usersRef, [{ id: 999, name: longString }]);
      const lastAudit = audit.entries[audit.entries.length - 1]!;
      expect(lastAudit.paramsPreview.some((p) => p.length <= 201 && p.includes('...'))).toBe(true);
      expect(externalEvents).toHaveLength(0);

      // Simulate genuine external write outside suppressDuring
      externalChanges.emitChange({ mtime: Date.now(), size: 1234 });
      expect(externalEvents).toHaveLength(1);

      // JSON & CSV export
      let exportedJson = '';
      const jsonRes = await session.exportData({
        format: 'json',
        table: usersRef,
        filters: [{ column: 'id', op: 'eq', value: 1 }],
        writeBytes: async (b) => {
          exportedJson = Buffer.from(b).toString('utf8');
          return 'memory://out.json';
        },
      });
      expect(jsonRes).toMatchObject({ ok: true, data: { rowsExported: 1, format: 'json' } });
      expect(JSON.parse(exportedJson)[0].name).toBe('100%_Match');

      // Direct external DB modification triggers CONFLICT returning fresh currentRow
      const row2 = (await session.getPage(usersRef, { filters: [{ column: 'id', op: 'eq', value: 2 }] }));
      if (row2.ok && row2.data.editable) {
        const key2 = row2.data.rows[0]!.key;
        const extDb = new DatabaseSync(basicPath);
        extDb.exec("UPDATE users SET name = 'ExternallyChanged' WHERE id = 2");
        extDb.close();

        const conflict = await editor.updateRow(usersRef, key2, [
          { column: 'name', expected: 'Alice_User', next: 'MyEdit' },
        ]);
        expect(conflict).toMatchObject({
          ok: false,
          error: {
            code: 'CONFLICT',
            detail: { currentRow: { cells: { name: 'ExternallyChanged' } } },
          },
        });
      }

      await session.close();
    });

    // Separate check for NaN/Infinity/BigInt/truncated text/BLOB serialization via types.db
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

      const page = await session.getPage({ schema: 'main', name: 'typed_rows' });
      expect(page.ok).toBe(true);
      if (!page.ok) return;
      const r0 = page.data.rows[0]!;
      const r1 = page.data.rows[1]!;

      expect(r0.cells.big_col).toEqual({ $t: 'bigint', v: '9007199254740999' });
      expect(r1.cells.big_col).toEqual({ $t: 'bigint', v: '-9007199254740999' });
      expect(r0.cells.real_col).toEqual({ $t: 'infinity', sign: 1 });
      expect(r1.cells.real_col).toEqual({ $t: 'infinity', sign: -1 });
      expect(r0.cells.text_col).toMatchObject({ $t: 'text-truncated' });
      expect(r0.cells.blob_col).toMatchObject({ $t: 'blob', bytes: blobBytes.byteLength });

      if (r0.cells.text_col && typeof r0.cells.text_col === 'object' && '$t' in r0.cells.text_col && r0.cells.text_col.$t === 'text-truncated') {
        const fetched = await session.getCellText(r0.cells.text_col.handle);
        expect(fetched.ok && fetched.data.text === longText).toBe(true);
      }

      await session.close();
    });
  });

  it('covers all filter ops, DESC sorting, >50k keyset seek, ad-hoc lazy handles, ANALYZE stats, virtual tables, batch delete/undo, and refresh()', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'deep.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE big (id INTEGER PRIMARY KEY, label TEXT, n INTEGER);
        CREATE VIRTUAL TABLE fts_notes USING fts5(title, body);
        INSERT INTO fts_notes VALUES ('hello', 'world');
      `);
      db.exec('BEGIN');
      const ins = db.prepare('INSERT INTO big VALUES (?, ?, ?)');
      for (let i = 1; i <= 52_000; i++) {
        ins.run(BigInt(i), i === 1 ? 'Start_Alpha' : `row_${i}`, i % 2 === 0 ? BigInt(i) : null);
      }
      db.exec('COMMIT; ANALYZE;');
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const bigRef: RelationRef = { schema: 'main', name: 'big' };
      const ftsRef: RelationRef = { schema: 'main', name: 'fts_notes' };

      // Virtual table is read-only
      const ftsDetail = await session.getTableDetail(ftsRef);
      expect(ftsDetail.ok && !ftsDetail.data.editability.editable && ftsDetail.data.editability.reason === 'virtual-table').toBe(true);

      // List catalog picks up sqlite_stat1 estimate
      const catalog = await session.listCatalog();
      expect(catalog.ok).toBe(true);

      // Background countReady event fires for >10k table in cached mode
      let countEventCount: number | null = null;
      session.subscribe((ev) => {
        if (ev.type === 'table.countReady') countEventCount = ev.count;
      });
      const estRes = await session.getRowCount(bigRef);
      expect(estRes.ok && estRes.data.value >= 50_000).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(countEventCount).toBe(52_000);

      // Offset > 50,000 triggers deferred keyset pivot seek
      const deepPage = await session.getPage(bigRef, { limit: 10, offset: 51_990 });
      expect(deepPage.ok && deepPage.data.pagination.strategy === 'keyset').toBe(true);
      expect(deepPage.ok && deepPage.data.rows[0]?.cells.id).toBe(51_991);

      // Filter operators: startsWith, neq, gt, lt, isNull + DESC sort
      const f1 = await session.getPage(bigRef, {
        filters: [
          { column: 'label', op: 'startsWith', value: 'start_' },
          { column: 'n', op: 'isNull' },
        ],
      });
      expect(f1.ok && f1.data.rows.length === 1 && f1.data.rows[0]?.cells.id === 1).toBe(true);

      const f2 = await session.getPage(bigRef, {
        filters: [
          { column: 'id', op: 'neq', value: 1 },
          { column: 'id', op: 'gt', value: 51_997 },
          { column: 'id', op: 'lt', value: 52_001 },
        ],
        orderBy: [{ column: 'id', dir: 'desc' }],
      });
      expect(f2.ok && f2.data.rows.map((r) => r.cells.id)).toEqual([52_000, 51_999, 51_998]);

      // Ad-hoc query() lazy handle retrieval (text > 4KB + blob) & invalid handle error
      const longStr = 'Q'.repeat(6000);
      const adhoc = await session.query(
        `SELECT '${longStr}' AS t, X'CAFEBABE' AS b;`,
      );
      expect(adhoc.ok).toBe(true);
      if (adhoc.ok) {
        const tCell = adhoc.data.rows[0]?.[0];
        const bCell = adhoc.data.rows[0]?.[1];
        if (tCell && typeof tCell === 'object' && '$t' in tCell && tCell.$t === 'text-truncated') {
          const full = await session.getCellText(tCell.handle);
          expect(full.ok && full.data.text === longStr).toBe(true);
        }
        if (bCell && typeof bCell === 'object' && '$t' in bCell && bCell.$t === 'blob') {
          const blob = await session.getBlob(bCell.ref, { offset: 1, length: 2 });
          expect(blob.ok && Buffer.from(blob.data.bytesBase64, 'base64').equals(Buffer.from([0xfe, 0xba]))).toBe(true);
        }
      }
      expect(await session.getCellText('bad-token')).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });

      // Export SQL query to CSV
      let csvOut = '';
      const csvRes = await session.exportData({
        format: 'csv',
        sql: 'SELECT id, label FROM big WHERE id <= 2 ORDER BY id',
        writeBytes: async (b) => {
          csvOut = Buffer.from(b).toString('utf8');
          return 'memory://q.csv';
        },
      });
      expect(csvRes).toMatchObject({ ok: true, data: { rowsExported: 2, format: 'csv' } });
      expect(csvOut).toContain('Start_Alpha');

      // Unlock -> mixed multi-statement executeSql (INSERT + SELECT) -> batch delete 2 rows -> undo delete -> refresh()
      const editor = (await session.unlockEditing()).ok ? session.editor! : null!;
      const multiSql = await editor.executeSql(
        "INSERT INTO big VALUES (60000, 'added', 60000); SELECT id, label FROM big WHERE id = 60000;",
      );
      expect(multiSql.ok).toBe(true);
      if (multiSql.ok) {
        expect(multiSql.data.statements[0]).toMatchObject({ kind: 'mutation', changes: 1 });
        expect(multiSql.data.statements[1]).toMatchObject({ kind: 'rows' });
      }

      const targetRows = await session.getPage(bigRef, {
        filters: [{ column: 'id', op: 'gte', value: 52_000 }],
      });
      expect(targetRows.ok && targetRows.data.editable && targetRows.data.rows.length === 2).toBe(true);
      if (targetRows.ok && targetRows.data.editable) {
        const delBatch = await editor.deleteRows(
          bigRef,
          targetRows.data.rows.map((r) => ({ key: r.key })),
        );
        expect(delBatch).toMatchObject({ ok: true, data: { deletedCount: 2, undoable: true } });

        // Undo restores both deleted rows
        const undoneDel = await editor.undo();
        expect(undoneDel).toMatchObject({ ok: true, data: { operation: 'delete', affectedRows: 2 } });
      }

      const refreshed = await session.refresh();
      expect(refreshed.ok).toBe(true);

      await session.close();
    });
  });

  it('estimates exact small counts for FTS5 shadow tables and sparse rowid tables instead of MAX(rowid)', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'fts_sparse.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE VIRTUAL TABLE search_index USING fts5(title, body);
        INSERT INTO search_index (title, body) VALUES
          ('alpha', 'first note'),
          ('beta', 'second note'),
          ('gamma', 'third note'),
          ('delta', 'fourth note'),
          ('epsilon', 'fifth note');
        CREATE TABLE sparse_ids (id INTEGER PRIMARY KEY, val TEXT);
        INSERT INTO sparse_ids VALUES
          (900000000001, 'a'),
          (900000000002, 'b'),
          (900000000003, 'c');
      `);
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const cat = await session.listCatalog();
      expect(cat.ok).toBe(true);
      if (!cat.ok) return;

      const root = cat.data[0];
      expect(root && root.kind === 'schema').toBe(true);
      if (!root || root.kind !== 'schema') return;

      const ftsData = root.children.find((n) => n.kind === 'table' && n.ref.name === 'search_index_data');
      expect(ftsData && ftsData.kind === 'table').toBe(true);
      if (ftsData && ftsData.kind === 'table') {
        expect(ftsData.estimatedRows).not.toBeNull();
        expect(ftsData.estimatedRows!).toBeLessThanOrEqual(100);
      }

      const sparse = root.children.find((n) => n.kind === 'table' && n.ref.name === 'sparse_ids');
      expect(sparse && sparse.kind === 'table').toBe(true);
      if (sparse && sparse.kind === 'table') {
        expect(sparse.estimatedRows).toBe(3);
      }

      const sparseCount = await session.getRowCount({ schema: 'main', name: 'sparse_ids' });
      expect(sparseCount.ok && sparseCount.data.value === 3).toBe(true);

      const ftsCount = await session.getRowCount({ schema: 'main', name: 'search_index_data' });
      expect(ftsCount.ok && ftsCount.data.value <= 100).toBe(true);

      await session.close();
    });
  });

  it('slices table-backed BLOB rows by byte offset and length while reporting exact totalBytes', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'large_blob.db');
      const raw = new Uint8Array(65_536);
      for (let i = 0; i < raw.length; i++) raw[i] = i % 251;

      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB NOT NULL);');
      db.prepare('INSERT INTO blobs (id, payload) VALUES (?, ?)').run(1n, raw);
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const page = await session.getPage({ schema: 'main', name: 'blobs' });
      expect(page.ok).toBe(true);
      if (!page.ok) return;
      const cell = page.data.rows[0]?.cells.payload;
      expect(cell && typeof cell === 'object' && '$t' in cell && cell.$t === 'blob').toBe(true);
      if (!cell || typeof cell !== 'object' || !('$t' in cell) || cell.$t !== 'blob') return;

      const sliceRes = await session.getBlob(cell.ref, { offset: 4096, length: 16 });
      expect(sliceRes.ok).toBe(true);
      if (sliceRes.ok) {
        expect(sliceRes.data.offset).toBe(4096);
        expect(sliceRes.data.totalBytes).toBe(65_536);
        const got = Buffer.from(sliceRes.data.bytesBase64, 'base64');
        expect(got.length).toBe(16);
        for (let i = 0; i < 16; i++) {
          expect(got[i]).toBe((4096 + i) % 251);
        }
      }

      const firstChunk = await session.getBlob(cell.ref, { offset: 0, length: 4096 });
      expect(firstChunk.ok).toBe(true);
      if (firstChunk.ok) {
        expect(firstChunk.data.totalBytes).toBe(65_536);
        expect(Buffer.from(firstChunk.data.bytesBase64, 'base64').length).toBe(4096);
      }

      const tailChunk = await session.getBlob(cell.ref, { offset: 16 });
      expect(tailChunk.ok).toBe(true);
      if (tailChunk.ok) {
        const decoded = Buffer.from(tailChunk.data.bytesBase64, 'base64');
        expect(tailChunk.data.offset).toBe(16);
        expect(tailChunk.data.totalBytes).toBe(65_536);
        expect(decoded.length).toBe(65_536 - 16);
        expect(decoded[0]).toBe(16 % 251);
      }

      const badOffset = await session.getBlob(cell.ref, { offset: 1.5 });
      expect(badOffset).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });

      await session.close();
    });
  });

  it('never reports a negative row count estimate when a table uses negative INTEGER PRIMARY KEYs', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'neg_pk.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE neg_pk (id INTEGER PRIMARY KEY, label TEXT)');
      db.exec("INSERT INTO neg_pk (id, label) VALUES (-500, 'a'), (-10, 'b')");
      db.close();

      const { ports } = createTestPorts(dir);
      const opened = await openDatabaseSession(fileSourceFromPath(dbPath), {
        driverFactories: [createNodeSqliteDriverFactory(WORKER_PATH)],
        ports,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const session = opened.data;

      const countRes = await session.getRowCount({ schema: 'main', name: 'neg_pk' });
      expect(countRes.ok).toBe(true);
      if (countRes.ok) {
        expect(countRes.data.value).toBeGreaterThanOrEqual(0);
      }

      await session.close();
    });
  });

  it('handles >4KB TEXT PK edits, degrades >64KiB PK pages cleanly without null keys, and enforces integrity & context errors on views/RTREE', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'text_and_huge_pk.db');
      const db = new DatabaseSync(dbPath);
      const longPk = `PK-${'X'.repeat(5000)}`;
      const hugePk = Buffer.alloc(70_000, 0x3b);
      const smallBlob = Buffer.alloc(12_000, 0x4c);
      const longNote = 'N'.repeat(6000);

      db.exec(`
        CREATE TABLE text_pk_wor (pk TEXT PRIMARY KEY, payload BLOB) WITHOUT ROWID;
        CREATE TABLE huge_pk_wor (pk BLOB PRIMARY KEY, note TEXT) WITHOUT ROWID;
        CREATE TABLE src_docs (id INTEGER PRIMARY KEY, body TEXT, data BLOB);
        CREATE VIEW v_docs AS SELECT id, body, data FROM src_docs;
      `);
      db.prepare('INSERT INTO text_pk_wor VALUES (?, ?)').run(longPk, smallBlob);
      db.prepare('INSERT INTO huge_pk_wor VALUES (?, ?)').run(hugePk, longNote);
      db.prepare('INSERT INTO src_docs VALUES (1, ?, ?)').run(longNote, smallBlob);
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
        // 1. >4KB TEXT PK WITHOUT ROWID stays editable and resolves lazy handles
        const tPage = await session.getPage({ schema: 'main', name: 'text_pk_wor' });
        expect(tPage.ok && tPage.data.editable).toBe(true);
        if (!tPage.ok || !tPage.data.editable) return;
        const tRow = tPage.data.rows[0]!;
        expect(typeof tRow.key === 'string' && tRow.key.length > 0).toBe(true);
        if (tRow.cells.payload && typeof tRow.cells.payload === 'object' && '$t' in tRow.cells.payload && tRow.cells.payload.$t === 'blob') {
          const b = await session.getBlob(tRow.cells.payload.ref, { offset: 0, length: 64 });
          expect(b.ok && b.data.totalBytes === 12_000).toBe(true);
        }
        const ed = (await session.unlockEditing()).ok ? session.editor! : null!;
        const nextBlob = Buffer.from([9, 8, 7]);
        const upd = await ed.updateRow({ schema: 'main', name: 'text_pk_wor' }, tRow.key, [
          {
            column: 'payload',
            expected: tRow.cells.payload as { readonly $t: 'blob'; readonly bytes: number; readonly previewHex: string; readonly ref: never },
            next: { $t: 'blob', base64: nextBlob.toString('base64') },
          },
        ]);
        expect(upd.ok).toBe(true);
        const undoUpd = await ed.undo();
        expect(undoUpd.ok).toBe(true);

        // 2. >64KiB BLOB PK WITHOUT ROWID degrades page cleanly to read-only (no null RowKey leak) while inspecting works
        const hPage = await session.getPage({ schema: 'main', name: 'huge_pk_wor' });
        expect(hPage.ok && !hPage.data.editable && hPage.data.nonEditableReason === 'no-unique-key').toBe(true);
        if (!hPage.ok) return;
        const hPk = hPage.data.rows[0]?.cells.pk;
        const hNote = hPage.data.rows[0]?.cells.note;
        if (hPk && typeof hPk === 'object' && '$t' in hPk && hPk.$t === 'blob') {
          const chunk = await session.getBlob(hPk.ref, { offset: 65_536, length: 128 });
          expect(chunk.ok && chunk.data.totalBytes === 70_000).toBe(true);
        }
        if (hNote && typeof hNote === 'object' && '$t' in hNote && hNote.$t === 'text-truncated') {
          const nRes = await session.getCellText(hNote.handle);
          expect(nRes.ok && nRes.data.text === longNote).toBe(true);
        }

        // 3. View row drift/deletion returns table-context HANDLE_EXPIRED fail-closed
        const vPage = await session.getPage({ schema: 'main', name: 'v_docs' });
        expect(vPage.ok).toBe(true);
        if (!vPage.ok) return;
        const vBlob = vPage.data.rows[0]?.cells.data;
        const vText = vPage.data.rows[0]?.cells.body;

        await ed.executeSql('DELETE FROM src_docs WHERE id = 1');

        if (vBlob && typeof vBlob === 'object' && '$t' in vBlob && vBlob.$t === 'blob') {
          const expBlob = await session.getBlob(vBlob.ref, { offset: 0, length: 64 });
          expect(expBlob).toMatchObject({
            ok: false,
            error: { code: 'HANDLE_EXPIRED', message: 'Cell data changed or expired; refresh table view.' },
          });
        }
        if (vText && typeof vText === 'object' && '$t' in vText && vText.$t === 'text-truncated') {
          const expText = await session.getCellText(vText.handle);
          expect(expText).toMatchObject({
            ok: false,
            error: { code: 'HANDLE_EXPIRED', message: 'Cell data changed or expired; refresh table view.' },
          });
        }
      } finally {
        await session.close();
      }
    });
  });

  it('resolves >4MB single and >8MB cumulative ad-hoc SQL BLOBs via CTE slicing while blocking unsafe replays and drift', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'large_sql_blobs.db');
      const db = new DatabaseSync(dbPath);
      const blob5Mb = Buffer.alloc(5 * 1024 * 1024);
      for (let i = 0; i < blob5Mb.length; i++) blob5Mb[i] = (i * 13 + 7) & 0xff;
      const blob3_5MbA = Buffer.alloc(3_600_000, 0x1a);
      const blob3_5MbB = Buffer.alloc(3_600_000, 0x2b);
      const blob3_5MbC = Buffer.alloc(3_600_000, 0x3c);

      db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, b BLOB);');
      const ins = db.prepare('INSERT INTO blobs VALUES (?, ?)');
      ins.run(1, blob5Mb);
      ins.run(2, blob3_5MbA);
      ins.run(3, blob3_5MbB);
      ins.run(4, blob3_5MbC);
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
        // 1. Single >4MB BLOB + >8MB cumulative (row 1..4 = ~15.8 MB total) + slice window reuse
        const qRes = await session.query('SELECT a.id, a.b, b.b FROM blobs a JOIN blobs b ON a.id = b.id ORDER BY a.id ASC');
        expect(qRes.ok).toBe(true);
        if (!qRes.ok) return;

        // First row is 5 MB BLOB (never in 8MB LRU cache) AND also test duplicate column names a.b / b.b
        const row0Col1 = qRes.data.rows[0]?.[1];
        const row0Col2 = qRes.data.rows[0]?.[2];
        const row3Col1 = qRes.data.rows[3]?.[1];
        expect(row0Col1 && typeof row0Col1 === 'object' && '$t' in row0Col1 && row0Col1.$t === 'blob').toBe(true);
        if (row0Col1 && typeof row0Col1 === 'object' && '$t' in row0Col1 && row0Col1.$t === 'blob') {
          const c1 = await session.getBlob(row0Col1.ref, { offset: 4_194_304, length: 64 });
          expect(c1.ok && c1.data.totalBytes === blob5Mb.byteLength).toBe(true);
          if (c1.ok) {
            expect(Buffer.from(c1.data.bytesBase64, 'base64')).toEqual(blob5Mb.subarray(4_194_304, 4_194_368));
          }
          // Adjacent 4KB chunk inside same aligned window
          const c2 = await session.getBlob(row0Col1.ref, { offset: 4_198_400, length: 32 });
          expect(c2.ok).toBe(true);
          if (c2.ok) {
            expect(Buffer.from(c2.data.bytesBase64, 'base64')).toEqual(blob5Mb.subarray(4_198_400, 4_198_432));
          }
        }
        if (row0Col2 && typeof row0Col2 === 'object' && '$t' in row0Col2 && row0Col2.$t === 'blob') {
          const cDup = await session.getBlob(row0Col2.ref, { offset: 128, length: 32 });
          expect(cDup.ok).toBe(true);
          if (cDup.ok) {
            expect(Buffer.from(cDup.data.bytesBase64, 'base64')).toEqual(blob5Mb.subarray(128, 160));
          }
        }
        if (row3Col1 && typeof row3Col1 === 'object' && '$t' in row3Col1 && row3Col1.$t === 'blob') {
          const c3 = await session.getBlob(row3Col1.ref, { offset: 0, length: 16 });
          expect(c3.ok && c3.data.totalBytes === blob3_5MbC.byteLength).toBe(true);
        }

        // 2. WITH RECURSIVE + trailing comment + semicolon
        const cteQ = await session.query(
          'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 3)\nSELECT x, (SELECT b FROM blobs WHERE id = 2) FROM cnt; -- trailing comment',
        );
        expect(cteQ.ok).toBe(true);
        if (cteQ.ok) {
          const bCell = cteQ.data.rows[2]?.[1];
          if (bCell && typeof bCell === 'object' && '$t' in bCell && bCell.$t === 'blob') {
            const bRes = await session.getBlob(bCell.ref, { offset: 1000, length: 32 });
            expect(bRes.ok && bRes.data.totalBytes === blob3_5MbA.byteLength).toBe(true);
          }
        }

        // 3. Non-deterministic randomblob: small (<=256KB) hits RAM cache, large (>256KB) fails closed cleanly
        const smallRand = await session.query('SELECT randomblob(16384)');
        expect(smallRand.ok).toBe(true);
        if (smallRand.ok) {
          const cell = smallRand.data.rows[0]?.[0];
          if (cell && typeof cell === 'object' && '$t' in cell && cell.$t === 'blob') {
            const r1 = await session.getBlob(cell.ref, { offset: 0, length: 64 });
            const r2 = await session.getBlob(cell.ref, { offset: 64, length: 64 });
            expect(r1.ok && r2.ok).toBe(true);
          }
        }

        const bigRand = await session.query('SELECT randomblob(500000)');
        expect(bigRand.ok).toBe(true);
        if (bigRand.ok) {
          const cell = bigRand.data.rows[0]?.[0];
          if (cell && typeof cell === 'object' && '$t' in cell && cell.$t === 'blob') {
            const drifted = await session.getBlob(cell.ref, { offset: 0, length: 64 });
            expect(drifted).toMatchObject({
              ok: false,
              error: {
                code: 'HANDLE_EXPIRED',
                message: 'Query result cell handle expired or value changed; re-run query.',
              },
            });
          }
        }

        // 4. Mutating INSERT ... RETURNING >4MB is never re-executed (returns HANDLE_EXPIRED)
        const ed = (await session.unlockEditing()).ok ? session.editor! : null!;
        const insRet = await ed.executeSql('INSERT INTO blobs VALUES (99, zeroblob(5000000)) RETURNING id, b');
        expect(insRet.ok).toBe(true);
        if (insRet.ok) {
          const out = insRet.data.statements[0];
          if (out?.kind === 'rows') {
            const retCell = out.rows[0]?.[1];
            if (retCell && typeof retCell === 'object' && '$t' in retCell && retCell.$t === 'blob') {
              const exp = await session.getBlob(retCell.ref, { offset: 0, length: 64 });
              expect(exp).toMatchObject({ ok: false, error: { code: 'HANDLE_EXPIRED' } });
            }
          }
        }

        // 5. refresh() clears registered QuerySources -> prior query ref expires cleanly
        if (row0Col1 && typeof row0Col1 === 'object' && '$t' in row0Col1 && row0Col1.$t === 'blob') {
          await session.refresh();
          const postRefresh = await session.getBlob(row0Col1.ref, { offset: 0, length: 64 });
          expect(postRefresh).toMatchObject({ ok: false, error: { code: 'HANDLE_EXPIRED' } });
        }
      } finally {
        await session.close();
      }
    });
  });
});
