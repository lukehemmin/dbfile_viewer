/**
 * VS Code Host Port Adapters (Confirmation, Audit, BackupStorage, ExternalChanges, VirtualFs, Config).
 * Uses vscode.Uri and vscode.workspace.fs exclusively (no Node fs/path) so it runs in both
 * Desktop/Remote Node hosts and vscode.dev Web Extension Hosts.
 */

import * as vscode from 'vscode';
import type { DatabaseSource, FileDatabaseSource, VirtualFilePort } from '../core/driverPort';
import type {
  AuditEntry,
  AuditSink,
  BackupLocation,
  BackupStoragePort,
  BackupTarget,
  ConfirmationPort,
  ExternalChangeEvent,
  ExternalChangeSource,
  ExternalChangeSubscription,
  SessionConfig,
} from '../core/hostPorts';
import { sha256Hex } from '../core/internal/portableEncoding';
import type { DatabaseSession } from '../core/session';
import type { SnapshotBackupInfo } from '../shared/sqlTypes';
import type { HostActionDelegate } from './protocolRouter';

export function uriBasename(uri: vscode.Uri): string {
  const parts = uri.path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'database.db';
}

export function uriDirname(uri: vscode.Uri): vscode.Uri {
  const idx = uri.path.lastIndexOf('/');
  const dirPath = idx > 0 ? uri.path.slice(0, idx) : '/';
  return uri.with({ path: dirPath });
}

function formatBackupTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export class VscodeConfirmationAdapter implements ConfirmationPort {
  async confirmUnlockEditing(info: {
    readonly displayName: string;
    readonly backupLocationLabel: string;
    readonly supportsBackup: boolean;
  }): Promise<boolean> {
    const enableLabel = vscode.l10n.t('Enable Editing');
    const msg = vscode.l10n.t(
      'Unlock editing on "{0}"? Direct writes modify the database. Backup storage: {1}.',
      info.displayName,
      info.backupLocationLabel,
    );
    const picked = await vscode.window.showWarningMessage(msg, { modal: true }, enableLabel);
    return picked === enableLabel;
  }

  async confirmLargeBackup(info: {
    readonly displayName: string;
    readonly sizeBytes: number;
  }): Promise<'backup' | 'skip' | 'cancel'> {
    const mb = Math.max(1, Math.round(info.sizeBytes / (1024 * 1024)));
    const backupLabel = vscode.l10n.t('Backup & Continue');
    const skipLabel = vscode.l10n.t('Skip Backup (Risky)');
    const msg = vscode.l10n.t(
      '"{0}" is {1} MB. Creating a Snapshot Backup before first write may take time and disk space.',
      info.displayName,
      String(mb),
    );
    const picked = await vscode.window.showWarningMessage(
      msg,
      { modal: true },
      backupLabel,
      skipLabel,
    );
    if (picked === backupLabel) return 'backup';
    if (picked === skipLabel) return 'skip';
    return 'cancel';
  }

  async confirmDangerousSql(info: {
    readonly sql: string;
    readonly reason: string;
    readonly estimatedRows?: number;
    readonly requireTypedName?: string;
  }): Promise<boolean> {
    if (info.requireTypedName) {
      const target = info.requireTypedName;
      const entered = await vscode.window.showInputBox({
        prompt: vscode.l10n.t(
          'Type "{0}" to confirm dangerous operation: {1}',
          target,
          info.reason,
        ),
        placeHolder: target,
        ignoreFocusOut: true,
      });
      return entered === target;
    }

    const executeLabel = vscode.l10n.t('Execute');
    const impact =
      info.estimatedRows !== undefined ? `${info.estimatedRows.toLocaleString()} row(s)` : info.reason;
    const msg = vscode.l10n.t(
      'This action cannot be automatically undone and modifies {0}. Continue?',
      impact,
    );
    const picked = await vscode.window.showWarningMessage(
      msg,
      { modal: true, detail: info.sql },
      executeLabel,
    );
    return picked === executeLabel;
  }

  async confirmUndo(info: {
    readonly table: { readonly name: string };
    readonly operation: 'update' | 'insert' | 'delete';
    readonly summary: string;
  }): Promise<boolean> {
    const undoLabel = vscode.l10n.t('Undo');
    const msg = vscode.l10n.t(
      'Undo {0} on "{1}" ({2})?',
      info.operation,
      info.table.name,
      info.summary,
    );
    const picked = await vscode.window.showWarningMessage(msg, { modal: true }, undoLabel);
    return picked === undoLabel;
  }
}

export class VscodeAuditSink implements AuditSink {
  constructor(private readonly channel: vscode.OutputChannel) {}

  record(entry: AuditEntry): void {
    const ts = new Date(entry.timestamp).toISOString().replace('T', ' ').slice(0, 19);
    this.channel.appendLine(`[${ts}] ${entry.sourceLabel} [${entry.operation}] ${entry.sql}`);
    this.channel.appendLine(
      `  params: [${entry.paramsPreview.join(', ')}]  changes: ${entry.changes}  outcome: ${entry.outcome}  (${entry.durationMs}ms)`,
    );
  }
}

export class VscodeBackupStorageAdapter implements BackupStoragePort {
  constructor(
    private readonly globalStorageUri: vscode.Uri,
    private readonly location: BackupLocation,
  ) {}

  get locationLabel(): string {
    return this.location === 'sibling' ? 'Source Folder (.bak)' : 'VS Code Global Storage';
  }

  private getBackupDir(source: FileDatabaseSource): vscode.Uri {
    const srcUri = vscode.Uri.parse(source.uri);
    if (this.location === 'sibling') {
      return uriDirname(srcUri);
    }
    return vscode.Uri.joinPath(this.globalStorageUri, 'backups');
  }

  private getPrefix(source: FileDatabaseSource): string {
    const srcUri = vscode.Uri.parse(source.uri);
    const base = uriBasename(srcUri);
    if (this.location === 'sibling') {
      return `${base}.`;
    }
    const shortHash = sha256Hex(source.uri).slice(0, 8);
    return `${shortHash}-${base}.`;
  }

  async allocateTarget(source: FileDatabaseSource): Promise<BackupTarget> {
    const dir = this.getBackupDir(source);
    await vscode.workspace.fs.createDirectory(dir);
    const name = `${this.getPrefix(source)}${formatBackupTimestamp()}.bak`;
    const targetUri = vscode.Uri.joinPath(dir, name);
    return {
      backupUri: targetUri.toString(),
      fsPath: targetUri.scheme === 'file' ? targetUri.fsPath : undefined,
    };
  }

  async writeBytes(backupUri: string, bytes: Uint8Array): Promise<SnapshotBackupInfo> {
    const target = vscode.Uri.parse(backupUri);
    await vscode.workspace.fs.createDirectory(uriDirname(target));
    await vscode.workspace.fs.writeFile(target, bytes);
    return {
      uri: backupUri,
      createdAt: Date.now(),
      byteLength: bytes.byteLength,
    };
  }

  async copyFile(sourceUri: string, backupUri: string): Promise<SnapshotBackupInfo> {
    const src = vscode.Uri.parse(sourceUri);
    const dst = vscode.Uri.parse(backupUri);
    await vscode.workspace.fs.createDirectory(uriDirname(dst));
    if (src.scheme === dst.scheme) {
      await vscode.workspace.fs.copy(src, dst, { overwrite: true });
      const st = await vscode.workspace.fs.stat(dst);
      return { uri: backupUri, createdAt: Date.now(), byteLength: st.size };
    }
    const data = await vscode.workspace.fs.readFile(src);
    await vscode.workspace.fs.writeFile(dst, data);
    return { uri: backupUri, createdAt: Date.now(), byteLength: data.byteLength };
  }

  async stat(uri: string): Promise<{ readonly byteLength: number }> {
    const st = await vscode.workspace.fs.stat(vscode.Uri.parse(uri));
    return { byteLength: st.size };
  }

  async pruneOldBackups(
    source: FileDatabaseSource,
    maxRetained: number,
    autoPrune: boolean,
  ): Promise<void> {
    if (!autoPrune) return;
    const dir = this.getBackupDir(source);
    const prefix = this.getPrefix(source);
    const entries = await vscode.workspace.fs.readDirectory(dir);
    const matching = entries
      .filter(([name, type]) => type === vscode.FileType.File && name.startsWith(prefix) && name.endsWith('.bak'))
      .map(([name]) => name)
      .sort()
      .reverse();

    const toDelete = matching.slice(Math.max(1, maxRetained));
    await Promise.all(
      toDelete.map((name) => vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, name))),
    );
  }

  notifyBackupCreated(info: SnapshotBackupInfo): void {
    const targetUri = vscode.Uri.parse(info.uri);
    const openLabel = vscode.l10n.t('Open Folder');
    const msg = vscode.l10n.t('Snapshot Backup created: {0}', targetUri.fsPath || info.uri);
    void vscode.window.showInformationMessage(msg, openLabel).then((picked) => {
      if (picked === openLabel) {
        void vscode.env.openExternal(uriDirname(targetUri));
      }
    });
  }

  async openBackupFolder(source: FileDatabaseSource): Promise<void> {
    const dir = this.getBackupDir(source);
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.env.openExternal(dir);
  }
}

export class VscodeExternalChangeSource implements ExternalChangeSource {
  watch(
    source: DatabaseSource,
    onChange: (ev: ExternalChangeEvent) => void,
  ): ExternalChangeSubscription {
    if (source.kind !== 'sqlite-file') {
      return {
        suppressDuring: (fn) => fn(),
        dispose: () => undefined,
      };
    }

    const fileUri = vscode.Uri.parse(source.uri);
    const dirUri = uriDirname(fileUri);
    const fileName = uriBasename(fileUri);

    let lastMtime = 0;
    let lastSize = source.sizeBytes ?? 0;
    let suppressDepth = 0;
    let suppressUntil = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    void Promise.resolve(vscode.workspace.fs.stat(fileUri)).then(
      (st) => {
        lastMtime = st.mtime;
        lastSize = st.size;
      },
      () => undefined,
    );

    const scheduleCheck = () => {
      if (disposed || suppressDepth > 0 || Date.now() < suppressUntil) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void (async () => {
          if (disposed || suppressDepth > 0 || Date.now() < suppressUntil) return;
          try {
            const st = await vscode.workspace.fs.stat(fileUri);
            if (st.mtime !== lastMtime || st.size !== lastSize) {
              lastMtime = st.mtime;
              lastSize = st.size;
              onChange({ mtime: st.mtime, size: st.size });
            }
          } catch {
            // File temporarily missing or inaccessible
          }
        })();
      }, 500);
    };

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(dirUri, fileName),
      true,
      false,
      false,
    );
    const subChange = watcher.onDidChange(() => scheduleCheck());
    const subDelete = watcher.onDidDelete(() => scheduleCheck());

    // Polling fallback handles browser contexts where FileSystemObserver is unsupported
    const poll = setInterval(() => {
      scheduleCheck();
    }, 1000);

    return {
      async suppressDuring<T>(fn: () => Promise<T>): Promise<T> {
        suppressDepth++;
        try {
          return await fn();
        } finally {
          suppressDepth = Math.max(0, suppressDepth - 1);
          suppressUntil = Date.now() + 600;
          try {
            const st = await vscode.workspace.fs.stat(fileUri);
            lastMtime = st.mtime;
            lastSize = st.size;
          } catch {
            // Ignore
          }
        }
      },
      dispose() {
        disposed = true;
        if (debounceTimer) clearTimeout(debounceTimer);
        clearInterval(poll);
        subChange.dispose();
        subDelete.dispose();
        watcher.dispose();
      },
    };
  }
}

export class VscodeVirtualFilePort implements VirtualFilePort {
  async readFile(uri: string): Promise<Uint8Array> {
    return vscode.workspace.fs.readFile(vscode.Uri.parse(uri));
  }

  async writeFile(uri: string, bytes: Uint8Array): Promise<void> {
    await vscode.workspace.fs.writeFile(vscode.Uri.parse(uri), bytes);
  }

  async stat(uri: string): Promise<{ readonly size: number; readonly mtime: number }> {
    const st = await vscode.workspace.fs.stat(vscode.Uri.parse(uri));
    return { size: st.size, mtime: st.mtime };
  }

  isWritableFileSystem(uri: string): boolean {
    const parsed = vscode.Uri.parse(uri);
    return vscode.workspace.fs.isWritableFileSystem(parsed.scheme) ?? false;
  }
}

export function readSessionConfig(): {
  readonly sessionConfig: Partial<SessionConfig>;
  readonly backupLocation: BackupLocation;
} {
  const cfg = vscode.workspace.getConfiguration('dbfile');
  const pageSize = Math.min(500, Math.max(1, cfg.get<number>('pageSize', 200)));
  const maxRowsPerMessage = Math.min(500, Math.max(1, cfg.get<number>('maxRowsPerMessage', 500)));
  const queryTimeoutMs = Math.max(1000, cfg.get<number>('queryTimeoutMs', 30_000));
  const countMode = cfg.get<'cached' | 'always' | 'never'>('countMode', 'cached');
  const defaultWorkingMode = cfg.get<'read-only' | 'editing'>('defaultWorkingMode', 'read-only');
  const foreignKeysEnabled = cfg.get<boolean>('sqlite.foreignKeys', true);
  const backupLocation = cfg.get<BackupLocation>('backup.location', 'globalStorage');
  const backupMaxRetained = Math.max(1, cfg.get<number>('backup.maxRetained', 5));
  const backupAutoPrune = cfg.get<boolean>('backup.autoPrune', false);
  const auditEnabled = cfg.get<boolean>('audit.enabled', true);

  return {
    backupLocation,
    sessionConfig: {
      pageSize,
      maxRowsPerMessage,
      queryTimeoutMs,
      countMode,
      defaultWorkingMode,
      foreignKeysEnabled,
      backupMaxRetained,
      backupAutoPrune,
      auditEnabled,
    },
  };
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
