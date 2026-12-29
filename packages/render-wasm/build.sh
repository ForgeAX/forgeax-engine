#!/usr/bin/env bash
# packages/render-wasm/build.sh — wasm-pack build entry for full + modular WASM variants.
#
# Production-form contract:
# - --target web outputs an ES module + manual instantiation glue + the
#   `render_wasm.js` default `init(input?)` export.
# - Emits:
#     * ./pkg/           (full compatibility bundle: webgpu + webgl2 + shader-composer)
#     * ./pkg/webgpu/    (lean WebGPU-only runtime: no WebGL2/glow/wgpu-core, no Naga/naga_oil)
#     * ./pkg/webgl2/    (WebGL2 fallback runtime: no Naga/naga_oil composition)
#     * ./pkg/composer/  (Naga + naga_oil shader composer: no wgpu/kernel runtime)
#     * ./pkg/wechat/    (linked WeChat carrier built by scripts/build-wechat.mjs)
# - Runs system binaryen wasm-opt -Oz --strip-debug --strip-producers when available
#   so custom (name) and producers sections drop to 0 B in production WASM artifacts.
# - pkg/ output is NOT committed to git (see .gitignore). CI publishes the whole pkg/
#   as one content-keyed tarball to the `wasm-artifacts` GitHub Release.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v rustc >/dev/null 2>&1; then
  echo "[render-wasm] rustc not found on PATH." >&2
  echo "  install: see https://rustup.rs" >&2
  exit 1
fi

RUSTC_VERSION="$(rustc --version | awk '{print $2}')"
RUSTC_MAJOR="$(echo "$RUSTC_VERSION" | cut -d. -f1)"
RUSTC_MINOR="$(echo "$RUSTC_VERSION" | cut -d. -f2)"
echo "[render-wasm] rustc version: $RUSTC_VERSION"
if [ "$RUSTC_MAJOR" -lt 1 ] || { [ "$RUSTC_MAJOR" -eq 1 ] && [ "$RUSTC_MINOR" -lt 93 ]; }; then
  echo "[render-wasm] rustc $RUSTC_VERSION is older than required 1.93." >&2
  echo "  install: rustup install 1.93" >&2
  echo "  the rust-toolchain.toml in this directory should pin 1.93 automatically;" >&2
  echo "  if rustup did not honour it, run: rustup show" >&2
  exit 1
fi

if ! command -v wasm-pack >/dev/null 2>&1; then
  echo "[render-wasm] wasm-pack not found on PATH." >&2
  echo "  install: cargo install wasm-pack" >&2
  exit 1
fi

if ! rustup target list --installed 2>/dev/null | grep -q '^wasm32-unknown-unknown$'; then
  echo "[render-wasm] missing target wasm32-unknown-unknown." >&2
  echo "  install: rustup target add wasm32-unknown-unknown" >&2
  exit 1
fi

RUSTFLAGS_ENV="$(node "$SCRIPT_DIR/../../scripts/lib/rust-build-paths.mjs" "$SCRIPT_DIR/../..")"
WASM_OPT_MODE="${FORGEAX_RENDER_WASM_OPT_MODE:-${FORGEAX_WGPU_WASM_OPT_MODE:-auto}}"
if [ "$WASM_OPT_MODE" != "auto" ] && [ "$WASM_OPT_MODE" != "disabled" ]; then
  echo "[render-wasm] unsupported FORGEAX_RENDER_WASM_OPT_MODE=$WASM_OPT_MODE (expected auto or disabled)" >&2
  exit 1
fi

optimize_and_verify() {
  local wasm_file="$1"
  if [ "$WASM_OPT_MODE" = "disabled" ]; then
    echo "[render-wasm] wasm-opt disabled by the canonical source-build contract ($wasm_file)"
  elif command -v wasm-opt >/dev/null 2>&1; then
    echo "[render-wasm] running system wasm-opt -Oz --strip-debug --strip-producers on $wasm_file ..."
    wasm-opt -Oz --strip-debug --strip-producers \
      --enable-bulk-memory --enable-multivalue --enable-reference-types \
      "$wasm_file" -o "$wasm_file"
    echo "[render-wasm] wasm-opt done: $wasm_file"
  else
    echo "[render-wasm] wasm-opt not found on PATH, skipping post-optimisation (dev build only)"
  fi
  node --input-type=module -e \
    'import { readFileSync } from "node:fs"; import { assertPortableRustArtifact } from "../../scripts/lib/rust-build-paths.mjs"; assertPortableRustArtifact(readFileSync(process.argv[1]));' \
    "$wasm_file"
}

build_variant() {
  local label="$1"
  local out_dir="$2"
  shift 2
  echo "[render-wasm] building variant '$label' -> $out_dir"
  CARGO_ENCODED_RUSTFLAGS="$RUSTFLAGS_ENV" \
    wasm-pack build --target web --out-dir "$out_dir" --release -- "$@"
  optimize_and_verify "$out_dir/render_wasm_bg.wasm"
}

# Build the full compatibility bundle first, then modular split variants.
# Preserve pkg/wechat/ across the root wasm-pack out-dir step (build-wechat runs after).
build_variant "full" "$SCRIPT_DIR/pkg" --features full
cp "$SCRIPT_DIR/README.md" "$SCRIPT_DIR/pkg/README.md"
cp "$SCRIPT_DIR/README.zh-CN.md" "$SCRIPT_DIR/pkg/README.zh-CN.md"

build_variant "webgpu" "$SCRIPT_DIR/pkg/webgpu" --no-default-features --features webgpu
build_variant "webgl2" "$SCRIPT_DIR/pkg/webgl2" --no-default-features --features webgl2
build_variant "composer" "$SCRIPT_DIR/pkg/composer" --no-default-features --features shader-composer

# Build the linked WeChat carrier and emit verified provenance for every bundle.
node "$SCRIPT_DIR/scripts/build-wechat.mjs"
node "$SCRIPT_DIR/scripts/provenance.mjs"
