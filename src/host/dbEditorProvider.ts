/**
 * CustomReadonlyEditorProvider implementation (immediate commit, no dirty state in v1)
 * plus shared extension registration used by both extension.node.ts and extension.web.ts.
 */

import * as vscode from 'vscode';
import type { DatabaseSource, DriverFactory } from '../core/driverPort';
import type { AuditSink } from '../core/hostPorts';
import { openDatabaseSession } from '../core/session';
import type { HostToWebviewMessage } from '../shared/protocol';
import { DbDocument } from './dbDocument';
import { routeProtocolMessage } from './protocolRouter';
import {
  createVscodeHostDelegate,
  readSessionConfig,
  uriBasename,
  VscodeAuditSink,
  VscodeBackupStorageAdapter,
  VscodeConfirmationAdapter,
  VscodeExternalChangeSource,
} from './vscodePorts';
import { buildWebviewHtml } from './webviewHtml';

export interface ExtensionRegistrationDeps {
  readonly driverFactories: readonly DriverFactory[];
  readonly supportsExternalWatch: boolean;
}

export class DbEditorProvider implements vscode.CustomReadonlyEditorProvider<DbDocument> {
  static readonly viewType = 'dbfile.viewer';

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: ExtensionRegistrationDeps,
    private readonly audit: AuditSink,
  ) {}

  async openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken,
  ): Promise<DbDocument> {
    const label = uriBasename(uri);
    let sizeBytes: number | undefined;
    try {
      const st = await vscode.workspace.fs.stat(uri);
      sizeBytes = st.size;
    } catch {
      sizeBytes = undefined;
    }

    const { sessionConfig, backupLocation } = readSessionConfig();
    const isWritableFs = vscode.workspace.fs.isWritableFileSystem(uri.scheme) ?? false;

    const source: DatabaseSource = {
      kind: 'sqlite-file',
      uri: uri.toString(),
      label,
      fsPath: uri.scheme === 'file' ? uri.fsPath : undefined,
      sizeBytes,
      isWritableFs,
    };

    const backupStorage = new VscodeBackupStorageAdapter(this.context.globalStorageUri, backupLocation);
    const opened = await openDatabaseSession(source, {
      driverFactories: this.deps.driverFactories,
      ports: {
        confirmation: new VscodeConfirmationAdapter(),
        audit: this.audit,
        backupStorage,
        externalChanges: this.deps.supportsExternalWatch ? new VscodeExternalChangeSource() : undefined,
      },
      config: sessionConfig,
    });

    return new DbDocument(uri, opened, label);
  }

  resolveCustomEditor(
    document: DbDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): void {
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview')],
    };
    webviewPanel.webview.html = buildWebviewHtml(webviewPanel.webview, this.context.extensionUri);

    const post = (msg: HostToWebviewMessage) => {
      void webviewPanel.webview.postMessage(msg);
    };

    if (!document.opened.ok) {
      const errSub = webviewPanel.webview.onDidReceiveMessage((rawMsg: unknown) => {
        if (isWebviewReadyMessage(rawMsg) && !document.opened.ok) {
          post({ kind: 'init-error', sourceLabel: document.label, error: document.opened.error });
        }
      });
      webviewPanel.onDidDispose(() => errSub.dispose());
      return;
    }

    const session = document.opened.data;
    const { backupLocation } = readSessionConfig();
    const backupStorage = new VscodeBackupStorageAdapter(this.context.globalStorageUri, backupLocation);
    const delegate = createVscodeHostDelegate(session, backupStorage);

    let unsubEvents: (() => void) | null = null;
    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (rawMsg: unknown) => {
      if (isWebviewReadyMessage(rawMsg)) {
        unsubEvents?.();
        let initialized = false;
        unsubEvents = session.subscribe((evt) => {
          if (!initialized && evt.type === 'session.state') {
            initialized = true;
            post({ kind: 'init', snapshot: evt.state });
            return;
          }
          post({ kind: 'event', event: evt });
        });
        return;
      }

      const res = await routeProtocolMessage(session, rawMsg, delegate);
      post({ kind: 'res', ...res });
    });

    webviewPanel.onDidDispose(() => {
      unsubEvents?.();
      unsubEvents = null;
      msgSub.dispose();
    });
  }
}

function isWebviewReadyMessage(rawMsg: unknown): boolean {
  return (
    typeof rawMsg === 'object' &&
    rawMsg !== null &&
    'kind' in rawMsg &&
    (rawMsg as { readonly kind?: unknown }).kind === 'webview.ready'
  );
}

export function registerDbViewerExtension(
  context: vscode.ExtensionContext,
  deps: ExtensionRegistrationDeps,
): void {
  const outputChannel = vscode.window.createOutputChannel('DB File Viewer');
  const audit = new VscodeAuditSink(outputChannel);
  const provider = new DbEditorProvider(context, deps, audit);

  context.subscriptions.push(
    outputChannel,
    vscode.window.registerCustomEditorProvider(DbEditorProvider.viewType, provider, {
      supportsMultipleEditorsPerDocument: true,
      webviewOptions: { retainContextWhenHidden: false },
    }),
    vscode.commands.registerCommand('dbfile.openFile', async (resource?: vscode.Uri) => {
      let target = resource;
      if (!target) {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { 'SQLite Databases': ['db', 'sqlite', 'sqlite3', 'db3'] },
        });
        target = picked?.[0];
      }
      if (!target) return;
      await vscode.commands.executeCommand('vscode.openWith', target, DbEditorProvider.viewType);
    }),
    vscode.commands.registerCommand('dbfile.openPath', async () => {
      const raw = await vscode.window.showInputBox({
        prompt: 'Enter database file path or URI',
        placeHolder: '/path/to/database.db',
      });
      if (!raw || !raw.trim()) return;
      const trimmed = raw.trim();
      const target = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
        ? vscode.Uri.parse(trimmed)
        : vscode.Uri.file(trimmed);
      await vscode.commands.executeCommand('vscode.openWith', target, DbEditorProvider.viewType);
    }),
  );
}
