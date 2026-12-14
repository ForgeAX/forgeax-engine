#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PKG_ROOT, verifyCurrent } from './verify-current.mjs';

const MIRROR_FILES = [
  'modeling_kernel.wasm',
  'modeling_kernel.wasm.gz',
  'modeling_kernel_poly.wasm',
  'modeling_kernel_poly.wasm.gz',
  'provenance.json',
];

function isCurrent(dirName) {
  try {
    verifyCurrent(dirName);
    return true;
  } catch {
    return false;
  }
}

function mirrorPair(fromDir, toDir) {
  const srcRoot = resolve(PKG_ROOT, fromDir);
  const dstRoot = resolve(PKG_ROOT, toDir);
  mkdirSync(dstRoot, { recursive: true });
  for (const name of MIRROR_FILES) {
    copyFileSync(resolve(srcRoot, name), resolve(dstRoot, name));
  }
}

const args = process.argv.slice(2);
if (args.length > 0) {
  if (args.length !== 2 || args[0] !== '--from-core-dist' || !args[1])
    throw new Error('usage: ensure-dist-wasm.mjs [--from-core-dist DIRECTORY]');
  const source = resolve(args[1]);
  verifyCurrent(source);
  mirrorPair(source, 'pkg');
  mirrorPair(source, 'dist');
} else if (isCurrent('pkg')) {
  if (!isCurrent('dist')) mirrorPair('pkg', 'dist');
} else if (isCurrent('dist')) {
  mirrorPair('dist', 'pkg');
} else {
  execFileSync('bash', [resolve(PKG_ROOT, 'build.sh')], {
    cwd: PKG_ROOT,
    stdio: 'inherit',
  });
  verifyCurrent('pkg');
  mirrorPair('pkg', 'dist');
}

verifyCurrent('dist');
verifyCurrent('pkg');
