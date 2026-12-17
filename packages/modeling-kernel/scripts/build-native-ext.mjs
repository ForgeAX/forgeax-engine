#!/usr/bin/env node
/**
 * Build the optional ForgeAX Game Native Extension (`forgeax.modeling`) dynamic library
 * for Desktop / Android hosts (`packages/modeling-kernel/rust/crates/kernel-native-ext`).
 *
 * Usage:
 *   node packages/modeling-kernel/scripts/build-native-ext.mjs [--profile runtime-poly|runtime-cad|full] [--strip]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const RUST_WORKSPACE = resolve(SCRIPT_DIR, '../rust');

const args = process.argv.slice(2);
let profile = 'runtime-poly';
let doStrip = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--profile' && args[i + 1]) {
    profile = args[i + 1];
    i += 1;
  } else if (arg === '--strip') {
    doStrip = true;
  }
}

const VALID_PROFILES = new Set(['runtime-poly', 'runtime-cad', 'full']);
if (!VALID_PROFILES.has(profile)) {
  console.error(`Invalid --profile "${profile}". Expected one of: runtime-poly, runtime-cad, full`);
  process.exit(1);
}

const cargoArgs = [
  'build',
  '--release',
  '-p',
  'forgeax-modeling-kernel-native-ext',
  '--lib',
  '--no-default-features',
  '--features',
  profile,
];

const res = spawnSync('cargo', cargoArgs, { cwd: RUST_WORKSPACE, stdio: 'inherit' });
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
const prefix = process.platform === 'win32' ? '' : 'lib';
const outPath = resolve(RUST_WORKSPACE, `target/release/${prefix}forgeax_modeling_ext.${ext}`);

if (doStrip && process.platform !== 'win32' && existsSync(outPath)) {
  const stripArgs = process.platform === 'darwin' ? ['-x', outPath] : ['--strip-unneeded', outPath];
  spawnSync('strip', stripArgs, { stdio: 'inherit' });
}

if (existsSync(outPath)) {
  const bytes = statSync(outPath).size;
  console.log(
    `[modeling-native-ext] built ${profile}: ${outPath} (${(bytes / 1024 / 1024).toFixed(2)} MB)`,
  );
}
