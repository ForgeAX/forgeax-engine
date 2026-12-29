import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPortableRustArtifact, portableRustFlags } from '../../../scripts/lib/rust-build-paths.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// The two toolchains emit an unversioned librender_wasm.rlib. Never allow
// Cargo to reuse the browser build's rlib for the linked WeChat module.
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'wechat');
const out = join(root, 'pkg/wechat');
const env = { ...process.env, CARGO_TARGET_DIR: target };
const version = execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }).trim();
if (version !== 'wasm-bindgen 0.2.129') throw new Error(`WeChat requires wasm-bindgen 0.2.129, got ${version}`);
env.CARGO_ENCODED_RUSTFLAGS = portableRustFlags(resolve(root, '../..'), env);
const run = (exe, args) => execFileSync(exe, args, { cwd: root, env, stdio: 'inherit' });
run('cargo', ['+1.99.0', 'build', '--locked', '--manifest-path', 'wechat/Cargo.toml', '--target', 'wasm32-unknown-unknown', '--release']);
run('wasm-bindgen', ['--target', 'web', '--out-name', 'render_wasm', '--out-dir', out,
  join(target, 'wasm32-unknown-unknown/release/forgeax_wechat.wasm')]);
const wasmPath = join(out, 'render_wasm_bg.wasm');
const wasmOptMode = process.env.FORGEAX_RENDER_WASM_OPT_MODE ?? process.env.FORGEAX_WGPU_WASM_OPT_MODE ?? 'auto';
if (wasmOptMode === 'auto' && spawnSync('wasm-opt', ['--version'], { stdio: 'ignore' }).status === 0) {
  run('wasm-opt', ['--strip-debug', '--strip-producers',
    '--enable-bulk-memory', '--enable-multivalue', '--enable-reference-types',
    wasmPath, '-o', wasmPath]);
} else if (wasmOptMode !== 'auto' && wasmOptMode !== 'disabled') {
  throw new Error(`unsupported FORGEAX_RENDER_WASM_OPT_MODE=${wasmOptMode} (expected auto or disabled)`);
}
assertPortableRustArtifact(readFileSync(wasmPath));
