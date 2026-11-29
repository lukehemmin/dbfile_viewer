/**
 * Desktop / Remote (Node.js Extension Host) entry point.
 * Wires Tier 1 NodeSqliteDriver (node:sqlite) + Tier 2 NodeWasmSqliteDriver (node-sqlite3-wasm).
 */

import path from 'node:path';
import * as vscode from 'vscode';
import { createNodeSqliteDriverFactory } from './drivers/sqlite/nodeSqliteDriver';
import { createNodeWasmSqliteDriverFactory } from './drivers/sqlite/nodeWasmSqliteDriver';
import { registerDbViewerExtension } from './host/dbEditorProvider';

export function activate(context: vscode.ExtensionContext): void {
  const workerPath = path.join(__dirname, 'sqliteWorker.js');
  registerDbViewerExtension(context, {
    driverFactories: [
      createNodeSqliteDriverFactory(workerPath),
      createNodeWasmSqliteDriverFactory(workerPath),
    ],
    supportsExternalWatch: true,
  });
}

export function deactivate(): void {
  // CustomDocument disposal handles closing active DatabaseSessions cleanly.
}
