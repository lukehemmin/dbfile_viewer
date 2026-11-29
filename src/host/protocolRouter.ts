/**
 * Thin ProtocolRouter validating untrusted Webview JSON messages and forwarding them
 * to DatabaseSession / SessionEditor. Guarantees every request settles with a Res.
 */

import * as vscode from 'vscode';
import type { DatabaseSession } from '../core/session';
import type { BackupStoragePort, SessionResult } from '../core/hostPorts';
import type { Req, Res, SessionError } from '../shared/protocol';
import type { CellInput, CellPatch, ExpectedCell, FilterSpec, RelationRef, SortSpec, SqlScriptResult } from '../shared/sqlTypes';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isRelationRef(v: unknown): v is RelationRef {
  return isObject(v) && typeof v.name === 'string' && v.name.length > 0;
}

function invalidReq(id: number, message: string): Res {
  return { id, ok: false, error: { code: 'INVALID_REQUEST', message } };
}

function readOnlyLocked(id: number): Res {
  return {
    id,
    ok: false,
    error: {
      code: 'READ_ONLY',
      message: 'Database is in read-only mode. Unlock editing to modify data.',
    },
  };
}

function toRes<T>(id: number, result: SessionResult<T>): Res<T> {
  return result.ok ? { id, ok: true, data: result.data } : { id, ok: false, error: result.error };
}

export interface HostActionDelegate {
  saveExportedFile(format: 'csv' | 'json', defaultBaseName: string, bytes: Uint8Array): Promise<string | undefined>;
  openBackupFolder(): Promise<void>;
}

export function createVscodeHostDelegate(
  session: DatabaseSession,
  backupStorage?: BackupStoragePort,
): HostActionDelegate {
  return {
    async saveExportedFile(format, defaultBaseName, bytes) {
      const filters: Record<string, string[]> =
        format === 'csv'
          ? { CSV: ['csv'] }
          : { JSON: ['json'] };
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${defaultBaseName}.${format}`),
        filters,
      });
      if (!target) return undefined;
      await vscode.workspace.fs.writeFile(target, bytes);
      return target.toString();
    },
    async openBackupFolder() {
      if (session.source.kind === 'sqlite-file' && backupStorage?.openBackupFolder) {
        await backupStorage.openBackupFolder(session.source);
      }
    },
  };
}

export async function routeProtocolMessage(
  session: DatabaseSession,
  rawMsg: unknown,
  delegate?: HostActionDelegate,
): Promise<Res> {
  if (!isObject(rawMsg) || typeof rawMsg.id !== 'number' || typeof rawMsg.type !== 'string') {
    return invalidReq(-1, 'Malformed protocol message envelope.');
  }

  const req = rawMsg as unknown as Req;
  const opts = { requestId: req.id };

  try {
    switch (req.type) {
      case 'schema.list':
        return toRes(req.id, await session.listCatalog({ ...opts, forceRefresh: Boolean(req.forceRefresh) }));

      case 'schema.detail':
        if (!isRelationRef(req.table)) return invalidReq(req.id, 'Missing table reference.');
        return toRes(req.id, await session.getTableDetail(req.table, opts));

      case 'table.page':
        if (!isRelationRef(req.table) || typeof req.limit !== 'number') {
          return invalidReq(req.id, 'Invalid table.page parameters.');
        }
        return toRes(
          req.id,
          await session.getPage(
            req.table,
            {
              limit: req.limit,
              offset: typeof req.offset === 'number' ? req.offset : undefined,
              cursor: req.cursor,
              orderBy: req.orderBy as readonly SortSpec[] | undefined,
              filters: req.filters as readonly FilterSpec[] | undefined,
            },
            opts,
          ),
        );

      case 'table.count':
        if (!isRelationRef(req.table)) return invalidReq(req.id, 'Missing table reference.');
        return toRes(
          req.id,
          await session.getRowCount(req.table, {
            ...opts,
            filters: req.filters as readonly FilterSpec[] | undefined,
            forceExact: Boolean(req.forceExact),
          }),
        );

      case 'cell.get':
        if (typeof req.handle !== 'string') return invalidReq(req.id, 'Missing cell handle.');
        return toRes(req.id, await session.getCellText(req.handle, opts));

      case 'blob.get':
        if (typeof req.ref !== 'string') return invalidReq(req.id, 'Missing blob ref.');
        return toRes(
          req.id,
          await session.getBlob(req.ref, {
            ...opts,
            offset: typeof req.offset === 'number' ? req.offset : undefined,
            length: typeof req.length === 'number' ? req.length : undefined,
          }),
        );

      case 'row.update': {
        const editor = session.editor;
        if (!editor) return readOnlyLocked(req.id);
        if (!isRelationRef(req.table) || typeof req.key !== 'string' || !Array.isArray(req.patches) || req.patches.length === 0) {
          return invalidReq(req.id, 'Invalid row.update parameters.');
        }
        return toRes(
          req.id,
          await editor.updateRow(
            req.table,
            req.key as never,
            req.patches as unknown as readonly [CellPatch, ...CellPatch[]],
            opts,
          ),
        );
      }

      case 'row.insert': {
        const editor = session.editor;
        if (!editor) return readOnlyLocked(req.id);
        if (!isRelationRef(req.table) || !Array.isArray(req.rows)) {
          return invalidReq(req.id, 'Invalid row.insert parameters.');
        }
        return toRes(
          req.id,
          await editor.insertRows(
            req.table,
            req.rows as readonly Readonly<Record<string, CellInput>>[],
            opts,
          ),
        );
      }

      case 'row.delete': {
        const editor = session.editor;
        if (!editor) return readOnlyLocked(req.id);
        if (!isRelationRef(req.table) || !Array.isArray(req.keys)) {
          return invalidReq(req.id, 'Invalid row.delete parameters.');
        }
        return toRes(
          req.id,
          await editor.deleteRows(
            req.table,
            req.keys as unknown as readonly { key: never; expected?: Readonly<Record<string, ExpectedCell>> }[],
            opts,
          ),
        );
      }

      case 'sql.run': {
        if (typeof req.sql !== 'string') return invalidReq(req.id, 'Missing SQL string.');
        const editor = session.editor;
        if (editor) {
          return toRes(req.id, await editor.executeSql(req.sql, { ...opts, maxRows: req.maxRows }));
        }
        const readRes = await session.query(req.sql, { ...opts, maxRows: req.maxRows });
        if (!readRes.ok) return { id: req.id, ok: false, error: readRes.error };
        const scriptResult: SqlScriptResult = {
          statements: [{ kind: 'rows', statementIndex: 0, ...readRes.data }],
          undoCleared: false,
        };
        return { id: req.id, ok: true, data: scriptResult };
      }

      case 'request.cancel': {
        if (typeof req.targetId !== 'number') return invalidReq(req.id, 'Missing targetId.');
        const cancelled = await session.cancel(req.targetId);
        return { id: req.id, ok: true, data: { cancelled } };
      }

      case 'mode.set': {
        if (req.mode === 'editing') {
          const unlocked = await session.unlockEditing(opts);
          if (!unlocked.ok) return { id: req.id, ok: false, error: unlocked.error };
          return { id: req.id, ok: true, data: session.getSnapshot() };
        }
        if (req.mode === 'read-only') {
          session.lockReadOnly();
          return { id: req.id, ok: true, data: session.getSnapshot() };
        }
        return invalidReq(req.id, 'Invalid working mode.');
      }

      case 'edit.undo': {
        const editor = session.editor;
        if (!editor) return readOnlyLocked(req.id);
        return toRes(req.id, await editor.undo(opts));
      }

      case 'export.data': {
        if (req.format !== 'csv' && req.format !== 'json') {
          return invalidReq(req.id, 'Unsupported export format.');
        }
        if (!delegate) {
          return {
            id: req.id,
            ok: false,
            error: { code: 'UNSUPPORTED', message: 'Export target delegate unavailable.' },
          };
        }
        const defaultName = req.table?.name ?? 'query_result';
        return toRes(
          req.id,
          await session.exportData(
            {
              format: req.format,
              table: req.table,
              sql: req.sql,
              filters: req.filters as readonly FilterSpec[] | undefined,
              orderBy: req.orderBy as readonly SortSpec[] | undefined,
              writeBytes: async (bytes) => {
                const uri = await delegate.saveExportedFile(req.format, defaultName, bytes);
                if (!uri) throw new Error('CANCELLED:Export cancelled by user.');
                return uri;
              },
            },
            opts,
          ),
        );
      }

      case 'backup.openFolder':
        await delegate?.openBackupFolder();
        return { id: req.id, ok: true, data: {} };

      default:
        return invalidReq((rawMsg as { id: number }).id, `Unknown request type: ${String((rawMsg as Record<string, unknown>).type)}`);
    }
  } catch (err) {
    const error: SessionError = {
      code: 'IO_ERROR',
      message: err instanceof Error ? err.message : String(err),
    };
    return { id: req.id, ok: false, error };
  }
}
