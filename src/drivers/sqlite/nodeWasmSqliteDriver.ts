/**
 * Tier 2 Desktop/Remote Legacy Fallback DriverFactory using node-sqlite3-wasm inside worker_threads.
 * Targets VS Code 1.90–1.100 or Electron builds where node:sqlite is unavailable.
 */

import type {
  DatabaseDriver,
  DatabaseSource,
  DriverFactory,
  DriverOpenOptions,
} from '../../core/driverPort';
import { NodeWorkerSqliteDriver } from './nodeWorkerDriverBase';

export function createNodeWasmSqliteDriverFactory(workerScriptPath?: string): DriverFactory {
  return {
    id: 'node-wasm-sqlite',
    supports(source: DatabaseSource): number | null {
      if (typeof process === 'undefined' || !process.versions?.node) return null;
      if (source.kind !== 'sqlite-file' && source.kind !== 'sqlite-memory') return null;
      if (source.kind === 'sqlite-file' && !source.fsPath && !source.uri.startsWith('file://')) {
        return null;
      }
      return 50;
    },
    open(source: DatabaseSource, opts: DriverOpenOptions): Promise<DatabaseDriver> {
      return NodeWorkerSqliteDriver.open('node-wasm-sqlite', source, opts, workerScriptPath);
    },
  };
}
