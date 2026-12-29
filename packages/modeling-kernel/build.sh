#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
CARGO_DIR="${CARGO_HOME:-$HOME/.cargo}"
export PATH="$CARGO_DIR/bin:$PATH"
cd "$SCRIPT_DIR"

if command -v rustup >/dev/null 2>&1; then
  if ! rustup target list --installed 2>/dev/null | grep -qx 'wasm32-unknown-unknown'; then
    rustup target add wasm32-unknown-unknown
  fi
fi

TARGET_DIR="${CARGO_TARGET_DIR:-$SCRIPT_DIR/rust/target}"
REMAP_FLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/builder --remap-path-prefix=$CARGO_DIR=/cargo --remap-path-prefix=$REPO_ROOT=/workspace"
WASM_CORE_SRC="$TARGET_DIR/wasm32-unknown-unknown/wasm-core/forgeax_modeling_kernel_wasm.wasm"
WASM_SRC="$TARGET_DIR/wasm32-unknown-unknown/wasm-release/forgeax_modeling_kernel_wasm.wasm"
WASM_CORE_OUT="pkg/modeling_kernel_core.wasm"
WASM_FULL_OUT="pkg/modeling_kernel.wasm"
WASM_POLY_OUT="pkg/modeling_kernel_poly.wasm"

mkdir -p pkg

CARGO_TARGET_DIR="$TARGET_DIR" RUSTFLAGS="$REMAP_FLAGS" \
  cargo build --manifest-path "$SCRIPT_DIR/rust/Cargo.toml" \
  -p forgeax-modeling-kernel-wasm --target wasm32-unknown-unknown --profile wasm-core \
  --no-default-features --features runtime-core
cp "$WASM_CORE_SRC" "$WASM_CORE_OUT"

CARGO_TARGET_DIR="$TARGET_DIR" RUSTFLAGS="$REMAP_FLAGS" \
  cargo build --manifest-path "$SCRIPT_DIR/rust/Cargo.toml" \
  -p forgeax-modeling-kernel-wasm --target wasm32-unknown-unknown --profile wasm-release \
  --no-default-features --features full
cp "$WASM_SRC" "$WASM_FULL_OUT"

CARGO_TARGET_DIR="$TARGET_DIR" RUSTFLAGS="$REMAP_FLAGS" \
  cargo build --manifest-path "$SCRIPT_DIR/rust/Cargo.toml" \
  -p forgeax-modeling-kernel-wasm --target wasm32-unknown-unknown --profile wasm-release \
  --no-default-features --features runtime-poly
cp "$WASM_SRC" "$WASM_POLY_OUT"

if command -v wasm-opt >/dev/null 2>&1; then
  for out in "$WASM_CORE_OUT" "$WASM_FULL_OUT" "$WASM_POLY_OUT"; do
    wasm-opt -Oz --enable-bulk-memory --enable-multivalue --enable-sign-ext \
      --enable-nontrapping-float-to-int \
      "$out" -o "$out"
  done
fi

node "$SCRIPT_DIR/scripts/verify-current.mjs" --write-provenance
ls -lh "$WASM_CORE_OUT" "$WASM_CORE_OUT.gz" "$WASM_FULL_OUT" "$WASM_FULL_OUT.gz" "$WASM_POLY_OUT" "$WASM_POLY_OUT.gz"
