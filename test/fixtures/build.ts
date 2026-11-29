import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { DatabaseSource, FileDatabaseSource, VirtualFilePort } from '../../src/core/driverPort';
import type {
  AuditEntry,
  AuditSink,
  BackupStoragePort,
  BackupTarget,
  ConfirmationPort,
  ExternalChangeEvent,
  ExternalChangeSource,
  ExternalChangeSubscription,
  SessionHostPorts,
} from '../../src/core/hostPorts';
import type { RelationRef, SnapshotBackupInfo } from '../../src/shared/sqlTypes';

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbfile_viewer_test_'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function fileSourceFromPath(filePath: string, opts?: { readonly isWritableFs?: boolean; readonly sizeBytes?: number }): FileDatabaseSource {
  const st = fs.statSync(filePath);
  return {
    kind: 'sqlite-file',
    uri: pathToFileURL(filePath).href,
    label: path.basename(filePath),
    fsPath: filePath,
    sizeBytes: opts?.sizeBytes ?? st.size,
    isWritableFs: opts?.isWritableFs ?? true,
  };
}

export function createBasicDb(dir: string, filename = 'basic.db'): string {
  const filePath = path.join(dir, filename);
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      score INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_users_email ON users(email);
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      total REAL NOT NULL
    );
  `);
  const insertUser = db.prepare('INSERT INTO users (id, name, email, score) VALUES (?, ?, ?, ?)');
  for (let i = 1; i <= 120; i++) {
    const email = i % 10 === 0 ? null : `user_${i}@example.com`;
    const name = i === 1 ? '100%_Match' : i === 2 ? 'Alice_User' : `User ${i}`;
    insertUser.run(BigInt(i), name, email, BigInt(i * 10));
  }
  const insertOrder = db.prepare('INSERT INTO orders (id, user_id, total) VALUES (?, ?, ?)');
  insertOrder.run(1n, 1n, 19.5);
  insertOrder.run(2n, 2n, 42.0);
  db.close();
  return filePath;
}

export function createTypesDb(dir: string, filename = 'types.db'): { readonly filePath: string; readonly blobBytes: Uint8Array; readonly longText: string } {
  const filePath = path.join(dir, filename);
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE typed_rows (
      id INTEGER PRIMARY KEY,
      n_col TEXT,
      big_col INTEGER,
      real_col REAL,
      text_col TEXT,
      blob_col BLOB
    );
  `);
  const blobBytes = new Uint8Array(1024 * 256); // 256 KB deterministic BLOB
  for (let i = 0; i < blobBytes.length; i++) {
    blobBytes[i] = (i * 31 + 7) & 0xff;
  }
  const longText = `한글 시작 🚀\n${'X'.repeat(10_240)}\n끝`;
  const stmt = db.prepare('INSERT INTO typed_rows VALUES (?, ?, ?, ?, ?, ?)');
  stmt.run(1n, null, 9007199254740999n, 1e999, longText, blobBytes);
  stmt.run(2n, '한글 🚀\n줄바꿈', -9007199254740999n, -1e999, 'short', new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  db.close();
  return { filePath, blobBytes, longText };
}

export function createEdgeDb(dir: string, filename = 'edge.db'): string {
  const filePath = path.join(dir, filename);
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE kv_store (
      ns TEXT NOT NULL,
      k INTEGER NOT NULL,
      val TEXT,
      PRIMARY KEY (ns, k)
    ) WITHOUT ROWID;
    INSERT INTO kv_store VALUES ('app', 1, 'v1'), ('app', 2, NULL);

    CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL
    );
    INSERT INTO items VALUES (10, 'Alpha'), (20, 'Beta');

    CREATE TABLE codes (
      code TEXT NOT NULL UNIQUE,
      note TEXT
    );
    INSERT INTO codes VALUES ('C-01', 'one');

    CREATE TABLE logs_nokey (
      rowid TEXT,
      _rowid_ TEXT,
      oid TEXT,
      msg TEXT
    );
    INSERT INTO logs_nokey VALUES ('dup', 'dup', 'dup', 'boot');

    CREATE VIEW v_items AS SELECT id, title FROM items;
  `);
  db.close();
  return filePath;
}

export function createCascadeTriggersDb(dir: string, filename = 'cascade_triggers.db'): string {
  const filePath = path.join(dir, filename);
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE audited (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      touches INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE audit_log (msg TEXT);
    CREATE TRIGGER tr_audited_update AFTER UPDATE ON audited
    BEGIN
      INSERT INTO audit_log VALUES (NEW.name);
    END;
    INSERT INTO audited VALUES (1, 'one', 0);

    CREATE TABLE parents (
      id INTEGER PRIMARY KEY,
      label TEXT NOT NULL
    );
    CREATE TABLE children (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
      note TEXT
    );
    INSERT INTO parents VALUES (1, 'p1');
    INSERT INTO children VALUES (10, 1, 'c10');
  `);
  db.close();
  return filePath;
}

export function createWalDb(dir: string, filename = 'wal.db'): { readonly filePath: string; readonly releaseLock: () => void } {
  const filePath = path.join(dir, filename);
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE wal_items (
      id INTEGER PRIMARY KEY,
      val TEXT NOT NULL
    );
    INSERT INTO wal_items VALUES (1, 'initial');
  `);
  db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
  // Keep a second reader/writer DB connection with uncheckpointed WAL write until test cleans up
  db.exec(`INSERT INTO wal_items VALUES (2, 'in-wal');`);
  return {
    filePath,
    releaseLock: () => {
      try {
        db.close();
      } catch {
        // Ignore
      }
    },
  };
}

export interface ScriptedConfirmationOptions {
  unlock?: boolean;
  largeBackup?: 'backup' | 'skip' | 'cancel';
  dangerousSql?: boolean;
  undo?: boolean;
  enforceTypedName?: string;
}

export class ScriptedConfirmationPort implements ConfirmationPort {
  readonly calls: { readonly kind: string; readonly detail: unknown }[] = [];
  options: Required<Omit<ScriptedConfirmationOptions, 'enforceTypedName'>> & {
    enforceTypedName?: string;
  };

  constructor(opts: ScriptedConfirmationOptions = {}) {
    this.options = {
      unlock: opts.unlock ?? true,
      largeBackup: opts.largeBackup ?? 'backup',
      dangerousSql: opts.dangerousSql ?? true,
      undo: opts.undo ?? true,
      enforceTypedName: opts.enforceTypedName,
    };
  }

  async confirmUnlockEditing(info: {
    readonly displayName: string;
    readonly backupLocationLabel: string;
    readonly supportsBackup: boolean;
  }): Promise<boolean> {
    this.calls.push({ kind: 'unlock', detail: info });
    return this.options.unlock;
  }

  async confirmLargeBackup(info: {
    readonly displayName: string;
    readonly sizeBytes: number;
  }): Promise<'backup' | 'skip' | 'cancel'> {
    this.calls.push({ kind: 'largeBackup', detail: info });
    return this.options.largeBackup;
  }

  async confirmDangerousSql(info: {
    readonly sql: string;
    readonly reason: string;
    readonly estimatedRows?: number;
    readonly requireTypedName?: string;
  }): Promise<boolean> {
    this.calls.push({ kind: 'dangerousSql', detail: info });
    if (info.requireTypedName && this.options.enforceTypedName !== undefined) {
      return this.options.enforceTypedName === info.requireTypedName;
    }
    return this.options.dangerousSql;
  }

  async confirmUndo(info: {
    readonly table: RelationRef;
    readonly operation: 'update' | 'insert' | 'delete';
    readonly summary: string;
  }): Promise<boolean> {
    this.calls.push({ kind: 'undo', detail: info });
    return this.options.undo;
  }
}

export class InMemoryAuditSink implements AuditSink {
  readonly entries: AuditEntry[] = [];
  record(entry: AuditEntry): void {
    this.entries.push(entry);
  }
}

export class TempBackupStoragePort implements BackupStoragePort {
  readonly locationLabel = 'Test Global Storage';
  readonly created: SnapshotBackupInfo[] = [];
  failNextBackup = false;
  private seq = 0;

  constructor(private readonly dir: string) {}

  async allocateTarget(source: FileDatabaseSource): Promise<BackupTarget> {
    if (this.failNextBackup) {
      throw new Error('Injected backup allocation failure');
    }
    const backupDir = path.join(this.dir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const file = path.join(backupDir, `${++this.seq}-${source.label}.bak`);
    return { backupUri: pathToFileURL(file).href, fsPath: file };
  }

  async writeBytes(backupUri: string, bytes: Uint8Array): Promise<SnapshotBackupInfo> {
    if (this.failNextBackup) {
      throw new Error('Injected backup writeBytes failure');
    }
    const p = fileURLToPath(backupUri);
    fs.writeFileSync(p, bytes);
    const info: SnapshotBackupInfo = { uri: backupUri, createdAt: Date.now(), byteLength: bytes.byteLength };
    this.created.push(info);
    return info;
  }

  async copyFile(sourceUri: string, backupUri: string): Promise<SnapshotBackupInfo> {
    if (this.failNextBackup) {
      throw new Error('Injected backup copyFile failure');
    }
    const src = fileURLToPath(sourceUri);
    const dst = fileURLToPath(backupUri);
    fs.copyFileSync(src, dst);
    const st = fs.statSync(dst);
    const info: SnapshotBackupInfo = { uri: backupUri, createdAt: Date.now(), byteLength: st.size };
    this.created.push(info);
    return info;
  }

  async stat(uri: string): Promise<{ readonly byteLength: number }> {
    const p = fileURLToPath(uri);
    return { byteLength: fs.statSync(p).size };
  }

  async pruneOldBackups(): Promise<void> {
    // No-op in single-session tests
  }

  notifyBackupCreated(info: SnapshotBackupInfo): void {
    if (!this.created.some((b) => b.uri === info.uri)) {
      this.created.push(info);
    }
  }
}

export class ManualExternalChangeSource implements ExternalChangeSource {
  private listener: ((ev: ExternalChangeEvent) => void) | null = null;
  private suppressed = 0;

  watch(_source: DatabaseSource, onChange: (ev: ExternalChangeEvent) => void): ExternalChangeSubscription {
    this.listener = onChange;
    return {
      suppressDuring: async <T>(fn: () => Promise<T>): Promise<T> => {
        this.suppressed++;
        try {
          return await fn();
        } finally {
          this.suppressed = Math.max(0, this.suppressed - 1);
        }
      },
      dispose: () => {
        this.listener = null;
      },
    };
  }

  emitChange(ev: ExternalChangeEvent): boolean {
    if (this.suppressed > 0 || !this.listener) return false;
    this.listener(ev);
    return true;
  }
}

export class InMemoryVirtualFilePort implements VirtualFilePort {
  private readonly files = new Map<string, Uint8Array>();

  constructor(private writableFs = true) {}

  seed(uri: string, bytes: Uint8Array): void {
    this.files.set(uri, new Uint8Array(bytes));
  }

  getBytes(uri: string): Uint8Array | undefined {
    return this.files.get(uri);
  }

  setWritable(val: boolean): void {
    this.writableFs = val;
  }

  async readFile(uri: string): Promise<Uint8Array> {
    const found = this.files.get(uri);
    if (!found) throw new Error(`File not found: ${uri}`);
    return new Uint8Array(found);
  }

  async writeFile(uri: string, bytes: Uint8Array): Promise<void> {
    this.files.set(uri, new Uint8Array(bytes));
  }

  async stat(uri: string): Promise<{ readonly size: number; readonly mtime: number }> {
    const found = this.files.get(uri);
    if (!found) throw new Error(`File not found: ${uri}`);
    return { size: found.byteLength, mtime: Date.now() };
  }

  isWritableFileSystem(): boolean {
    return this.writableFs;
  }
}

export function createTestPorts(
  tempDir: string,
  confirmOpts?: ScriptedConfirmationOptions,
): {
  readonly ports: SessionHostPorts;
  readonly confirmation: ScriptedConfirmationPort;
  readonly audit: InMemoryAuditSink;
  readonly backupStorage: TempBackupStoragePort;
  readonly externalChanges: ManualExternalChangeSource;
} {
  const confirmation = new ScriptedConfirmationPort(confirmOpts);
  const audit = new InMemoryAuditSink();
  const backupStorage = new TempBackupStoragePort(tempDir);
  const externalChanges = new ManualExternalChangeSource();
  return {
    ports: { confirmation, audit, backupStorage, externalChanges },
    confirmation,
    audit,
    backupStorage,
    externalChanges,
  };
}
