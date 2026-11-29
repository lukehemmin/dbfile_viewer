/**
 * Tier 1 Desktop/Remote DriverFactory using Node's built-in node:sqlite inside worker_threads.
 */

import { createRequire } from 'node:module';
import type {
  DatabaseDriver,
  DatabaseSource,
  DriverFactory,
  DriverOpenOptions,
} from '../../core/driverPort';
import { NodeWorkerSqliteDriver } from './nodeWorkerDriverBase';

const nodeRequire = createRequire(__filename);

export function isNodeSqliteAvailable(): boolean {
  try {
    if (typeof process === 'undefined' || !process.versions?.node) return false;
    const mod = nodeRequire('node:sqlite') as { Database?: unknown; DatabaseSync?: unknown };
    return Boolean(mod.Database || mod.DatabaseSync);
  } catch {
    return false;
  }
}

export function createNodeSqliteDriverFactory(workerScriptPath?: string): DriverFactory {
  return {
    id: 'node-sqlite',
    supports(source: DatabaseSource): number | null {
      if (source.kind !== 'sqlite-file' && source.kind !== 'sqlite-memory') return null;
      if (source.kind === 'sqlite-file' && !source.fsPath && !source.uri.startsWith('file://')) {
        return null;
      }
      return isNodeSqliteAvailable() ? 100 : null;
    },
    open(source: DatabaseSource, opts: DriverOpenOptions): Promise<DatabaseDriver> {
      return NodeWorkerSqliteDriver.open('node-sqlite', source, opts, workerScriptPath);
    },
  };
}
