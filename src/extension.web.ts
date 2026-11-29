/**
 * vscode.dev (Browser Web Extension Host) entry point.
 * ZERO Node.js built-in imports. Uses @sqlite.org/sqlite-wasm + vscode.workspace.fs.
 */

import * as vscode from 'vscode';
import { createWebWasmSqliteDriverFactory } from './drivers/sqlite/webWasmSqliteDriver';
import { registerDbViewerExtension } from './host/dbEditorProvider';
import { VscodeVirtualFilePort } from './host/vscodePorts';

export function activate(context: vscode.ExtensionContext): void {
  const wasmUri = vscode.Uri.joinPath(context.extensionUri, 'out', 'wasm', 'sqlite3.wasm');
  registerDbViewerExtension(context, {
    driverFactories: [
      createWebWasmSqliteDriverFactory({
        virtualFs: new VscodeVirtualFilePort(),
        loadWasmBytes: () => Promise.resolve(vscode.workspace.fs.readFile(wasmUri)),
      }),
    ],
    supportsExternalWatch: true,
  });
}

export function deactivate(): void {
  // CustomDocument disposal handles closing active DatabaseSessions cleanly.
}
