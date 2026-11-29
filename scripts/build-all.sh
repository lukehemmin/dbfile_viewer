#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MINIFY=0
SKIP_BENCH=0
SKIP_PACKAGE=0
ROWS_ARG=""

usage() {
  cat <<'EOF'
Usage: ./scripts/build-all.sh [options]

Runs a clean end-to-end build and verification pipeline:
  1. Remove stale build outputs, test/coverage caches, and old VSIX files
  2. Bundle all extension/worker/webview targets with esbuild
  3. Run TypeScript typecheck (tsc --noEmit)
  4. Run Vitest test suite with V8 coverage
  5. Run performance benchmark (unless --skip-bench)
  6. Package VSIX and verify included/excluded archive entries (unless --skip-package)

Options:
  --minify         Build minified production bundles without sourcemaps
  --skip-bench     Skip the benchmark step
  --skip-package   Skip VSIX packaging and archive verification
  --rows=<N>       Pass row count to scripts/bench.mjs (e.g. --rows=60000)
  -h, --help       Show this help message and exit
EOF
}

for arg in "$@"; do
  case "$arg" in
    --minify)
      MINIFY=1
      ;;
    --skip-bench)
      SKIP_BENCH=1
      ;;
    --skip-package)
      SKIP_PACKAGE=1
      ;;
    --rows=*)
      ROWS_VAL="${arg#--rows=}"
      if [[ ! "$ROWS_VAL" =~ ^[0-9]+$ ]]; then
        echo "[ERROR] Invalid --rows value: '$ROWS_VAL' (expected positive integer)" >&2
        exit 1
      fi
      ROWS_ARG="$arg"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

START_TIME=$SECONDS
CURRENT_STEP="Initialization"

on_error() {
  local exit_code=$?
  echo "" >&2
  echo "[ERROR] Step '${CURRENT_STEP}' failed (exit code: ${exit_code})." >&2
  exit "$exit_code"
}
trap on_error ERR

step_banner() {
  CURRENT_STEP="$1"
  echo ""
  echo "============================================================"
  echo "==> ${CURRENT_STEP}"
  echo "============================================================"
}

remove_if_exists() {
  local target="$1"
  if [[ -e "$target" || -L "$target" ]]; then
    echo "  - Removing stale path: ${target}"
    rm -rf -- "$target"
  fi
}

# 1. Clean stale outputs and caches (never touch node_modules/.bin or .package-lock.json)
step_banner "1/6 Clean stale outputs & caches"
CLEAN_TARGETS=(
  "out"
  "coverage"
  "bench/results.md"
  "node_modules/.vite"
  "node_modules/.vite-temp"
  "node_modules/.vitest"
  "node_modules/.vitest-cache"
  "node_modules/.cache"
)
for target in "${CLEAN_TARGETS[@]}"; do
  remove_if_exists "$target"
done

shopt -s nullglob
for file in *.vsix *.tsbuildinfo; do
  remove_if_exists "$file"
done
shopt -u nullglob

# 2. Bundle Build
step_banner "2/6 Bundle build (esbuild)"
if [[ "$MINIFY" -eq 1 ]]; then
  node esbuild.mjs --minify
else
  node esbuild.mjs
fi

# 3. Typecheck
step_banner "3/6 Typecheck (tsc --noEmit)"
npm run typecheck

# 4. Test & Coverage
step_banner "4/6 Test & coverage (vitest)"
npm run test:coverage

# 5. Benchmark
if [[ "$SKIP_BENCH" -eq 1 ]]; then
  echo ""
  echo "==> 5/6 Benchmark skipped (--skip-bench)"
else
  step_banner "5/6 Benchmark (scripts/bench.mjs)"
  if [[ -n "$ROWS_ARG" ]]; then
    node ./scripts/bench.mjs "$ROWS_ARG"
  else
    node ./scripts/bench.mjs
  fi
fi

# 6. VSIX Packaging & Verification
VSIX_FILE=""
if [[ "$SKIP_PACKAGE" -eq 1 ]]; then
  echo ""
  echo "==> 6/6 VSIX packaging skipped (--skip-package)"
else
  step_banner "6/6 Package & verify VSIX"
  npm run package

  shopt -s nullglob
  VSIX_FILES=( *.vsix )
  shopt -u nullglob

  if [[ "${#VSIX_FILES[@]}" -ne 1 ]]; then
    echo "[ERROR] Expected exactly 1 .vsix file in ${ROOT_DIR}, found ${#VSIX_FILES[@]}." >&2
    exit 1
  fi
  VSIX_FILE="${VSIX_FILES[0]}"

  if command -v unzip >/dev/null 2>&1; then
    VSIX_LIST="$(unzip -l "$VSIX_FILE")"

    REQUIRED_ENTRIES=(
      "extension/out/node/extension.js"
      "extension/out/node/sqliteWorker.js"
      "extension/out/node/node-sqlite3-wasm.wasm"
      "extension/out/web/extension.js"
      "extension/out/webview/main.js"
      "extension/out/webview/styles.css"
      "extension/out/wasm/sqlite3.wasm"
      "extension/out/wasm/node-sqlite3-wasm.wasm"
    )
    for entry in "${REQUIRED_ENTRIES[@]}"; do
      if ! grep -Fq "$entry" <<< "$VSIX_LIST"; then
        echo "[ERROR] Missing required VSIX entry: ${entry}" >&2
        exit 1
      fi
    done

    FORBIDDEN_ENTRIES=(
      "extension/coverage/"
      "extension/src/"
      "extension/test/"
      "extension/Plan/"
      "extension/scripts/"
    )
    for entry in "${FORBIDDEN_ENTRIES[@]}"; do
      if grep -Fq "$entry" <<< "$VSIX_LIST"; then
        echo "[ERROR] Forbidden path bundled inside VSIX: ${entry}" >&2
        exit 1
      fi
    done
    echo "VSIX archive verification passed (${#REQUIRED_ENTRIES[@]} required assets present, 0 forbidden paths)."
  else
    echo "[WARN] 'unzip' not found; skipping VSIX content verification."
  fi
fi

ELAPSED=$((SECONDS - START_TIME))
echo ""
echo "============================================================"
echo "ALL STEPS SUCCEEDED in ${ELAPSED}s"
if [[ -n "$VSIX_FILE" ]]; then
  echo "Generated VSIX: ${ROOT_DIR}/${VSIX_FILE}"
  ls -lh "$VSIX_FILE"
fi
echo "============================================================"
