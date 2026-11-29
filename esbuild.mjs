import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes('--watch');
const isMinify = process.argv.includes('--minify');

async function copyAssets() {
  await Promise.all([
    fs.mkdir(path.join(__dirname, 'out/node'), { recursive: true }),
    fs.mkdir(path.join(__dirname, 'out/web'), { recursive: true }),
    fs.mkdir(path.join(__dirname, 'out/webview'), { recursive: true }),
    fs.mkdir(path.join(__dirname, 'out/wasm'), { recursive: true }),
  ]);

  const copies = [
    [
      path.join(__dirname, 'src/webview/styles.css'),
      path.join(__dirname, 'out/webview/styles.css'),
    ],
    [
      path.join(__dirname, 'node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm'),
      path.join(__dirname, 'out/wasm/sqlite3.wasm'),
    ],
    [
      path.join(__dirname, 'node_modules/node-sqlite3-wasm/dist/node-sqlite3-wasm.wasm'),
      path.join(__dirname, 'out/wasm/node-sqlite3-wasm.wasm'),
    ],
    [
      path.join(__dirname, 'node_modules/node-sqlite3-wasm/dist/node-sqlite3-wasm.wasm'),
      path.join(__dirname, 'out/node/node-sqlite3-wasm.wasm'),
    ],
  ];

  await Promise.all(copies.map(([src, dest]) => fs.copyFile(src, dest)));
}

const assetCopyPlugin = {
  name: 'copy-static-assets',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length === 0) {
        await copyAssets();
      }
    });
  },
};

const commonOptions = {
  bundle: true,
  sourcemap: !isMinify,
  minify: isMinify,
  logLevel: 'info',
};

const configs = [
  {
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src/extension.node.ts')],
    outfile: path.join(__dirname, 'out/node/extension.js'),
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode', 'node:sqlite'],
    plugins: [assetCopyPlugin],
  },
  {
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src/drivers/sqlite/sqliteWorker.ts')],
    outfile: path.join(__dirname, 'out/node/sqliteWorker.js'),
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['node:sqlite'],
  },
  {
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src/extension.web.ts')],
    outfile: path.join(__dirname, 'out/web/extension.js'),
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    mainFields: ['browser', 'module', 'main'],
    external: ['vscode'],
  },
  {
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src/webview/main.tsx')],
    outfile: path.join(__dirname, 'out/webview/main.js'),
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
];

async function run() {
  await fs.rm(path.join(__dirname, 'out'), { recursive: true, force: true });

  if (isWatch) {
    const contexts = await Promise.all(configs.map((cfg) => esbuild.context(cfg)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('Watching 4 esbuild targets...');
  } else {
    await Promise.all(configs.map((cfg) => esbuild.build(cfg)));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
