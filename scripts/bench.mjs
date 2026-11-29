import esbuild from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const rowsArg = process.argv.find((a) => a.startsWith('--rows='));
const totalRows = rowsArg ? Math.max(1000, Number(rowsArg.split('=')[1])) : 60_000;

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbfile_viewer_bench_'));
  try {
    const harnessTs = path.join(tmpDir, 'bench_harness.ts');
    const harnessJs = path.join(tmpDir, 'bench_harness.cjs');
    fs.writeFileSync(
      harnessTs,
      `export { openDatabaseSession } from ${JSON.stringify(path.resolve(process.cwd(), 'src/core/session'))};
       export { createNodeSqliteDriverFactory } from ${JSON.stringify(path.resolve(process.cwd(), 'src/drivers/sqlite/nodeSqliteDriver'))};`,
    );

    await esbuild.build({
      entryPoints: [harnessTs],
      outfile: harnessJs,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['node:sqlite'],
    });

    const { openDatabaseSession, createNodeSqliteDriverFactory } = require(harnessJs);
    const workerPath = path.resolve(process.cwd(), 'out/node/sqliteWorker.js');
    const dbPath = path.join(tmpDir, 'bench.db');

    const seed = new DatabaseSync(dbPath);
    seed.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score INTEGER, payload TEXT);');
    seed.exec('BEGIN');
    const stmt = seed.prepare('INSERT INTO items VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= totalRows; i++) {
      stmt.run(BigInt(i), `item_${i}`, BigInt(i % 1000), 'x'.repeat(120));
    }
    seed.exec('COMMIT; ANALYZE;');
    seed.close();

    const sizeBytes = fs.statSync(dbPath).size;
    const ports = {
      confirmation: {
        confirmUnlockEditing: async () => true,
        confirmLargeBackup: async () => 'skip',
        confirmDangerousSql: async () => true,
        confirmUndo: async () => true,
      },
      audit: { record: () => {} },
      backupStorage: {
        locationLabel: 'tmp',
        allocateTarget: async () => {
          const p = path.join(tmpDir, 'bench.bak');
          return { backupUri: `file://${p}`, fsPath: p };
        },
        writeBytes: async (uri, bytes) => {
          fs.writeFileSync(new URL(uri).pathname, bytes);
          return { uri, createdAt: Date.now(), byteLength: bytes.byteLength };
        },
        copyFile: async (srcUri, dstUri) => {
          const b = fs.readFileSync(new URL(srcUri).pathname);
          fs.writeFileSync(new URL(dstUri).pathname, b);
          return { uri: dstUri, createdAt: Date.now(), byteLength: b.byteLength };
        },
        stat: async (uri) => ({ byteLength: fs.statSync(new URL(uri).pathname).size }),
        pruneOldBackups: async () => {},
      },
    };

    const measure = async (label, fn) => {
      const t0 = performance.now();
      const res = await fn();
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      return { label, ms, res };
    };

    const openM = await measure('open', () =>
      openDatabaseSession(
        {
          kind: 'sqlite-file',
          uri: `file://${dbPath}`,
          label: 'bench.db',
          fsPath: dbPath,
          sizeBytes,
          isWritableFs: true,
        },
        { driverFactories: [createNodeSqliteDriverFactory(workerPath)], ports },
      ),
    );
    if (!openM.res.ok) throw new Error(openM.res.error.message);
    const session = openM.res.data;

    const listM = await measure('listCatalog', () => session.listCatalog());
    const firstM = await measure('firstPage (200)', () =>
      session.getPage({ schema: 'main', name: 'items' }, { limit: 200, offset: 0 }),
    );
    const deepOffset = Math.min(totalRows - 200, 50_500);
    const deepM = await measure(`deepPage (offset ${deepOffset})`, () =>
      session.getPage({ schema: 'main', name: 'items' }, { limit: 200, offset: deepOffset }),
    );
    const countM = await measure('countAll (exact)', () =>
      session.getRowCount({ schema: 'main', name: 'items' }, { forceExact: true }),
    );

    const unlocked = await session.unlockEditing();
    if (!unlocked.ok) throw new Error(unlocked.error.message);
    const row0 = firstM.res.data.rows[0];
    const updM = await measure('updateRow', () =>
      unlocked.data.updateRow({ schema: 'main', name: 'items' }, row0.key, [
        { column: 'name', expected: row0.cells.name, next: 'item_updated' },
      ]),
    );

    await session.close();

    const rows = [openM, listM, firstM, deepM, countM, updM];
    fs.mkdirSync(path.resolve(process.cwd(), 'bench'), { recursive: true });
    const md = [
      `# DB File Viewer Benchmark`,
      ``,
      `- Rows: **${totalRows.toLocaleString()}** (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB)`,
      `- Driver: \`NodeSqliteDriver\` (\`node:sqlite\` in \`worker_threads\`)`,
      `- Recorded: ${new Date().toISOString()}`,
      ``,
      `| Operation | Latency (ms) |`,
      `|---|---|`,
      ...rows.map((r) => `| ${r.label} | ${r.ms} ms |`),
      ``,
    ].join('\n');
    fs.writeFileSync(path.resolve(process.cwd(), 'bench/results.md'), md);

    console.log(md);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
