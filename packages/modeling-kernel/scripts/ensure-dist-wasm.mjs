#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { MODELING_KERNEL_WASM_FILES, PKG_ROOT, verifyCurrent } from './verify-current.mjs';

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
  for (const name of MODELING_KERNEL_WASM_FILES) {
    copyFileSync(resolve(srcRoot, name), resolve(dstRoot, name));
  }
}

function mirrorAbiDeclaration() {
  const dstDir = resolve(PKG_ROOT, 'dist/generated');
  mkdirSync(dstDir, { recursive: true });
  copyFileSync(
    resolve(PKG_ROOT, 'src/generated/modeling-kernel-abi.d.ts'),
    resolve(dstDir, 'modeling-kernel-abi.d.ts'),
  );
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--preserve-pkg') {
  if (!isCurrent('pkg') && isCurrent('dist')) {
    mirrorPair('dist', 'pkg');
  }
  process.exit(0);
}
if (args.length > 0) {
  if (args.length !== 2 || args[0] !== '--from-core-dist' || !args[1])
    throw new Error('usage: ensure-dist-wasm.mjs [--from-core-dist DIRECTORY | --preserve-pkg]');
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

mirrorAbiDeclaration();
verifyCurrent('dist');
verifyCurrent('pkg');
