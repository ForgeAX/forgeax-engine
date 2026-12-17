#!/usr/bin/env node
// fetch-meshopt.mjs -- Download + pin zeux/meshoptimizer C++ decoder sources
// for native Zero-WASM vertex/index/filter decoding in `forgeax-codec-native`.
//
// Vendored sources land in packages/codec/vendor/meshopt/ (gitignored).
// Usage: node packages/codec/scripts/fetch-meshopt.mjs

import { execSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CODEC_ROOT = join(__dirname, '..');
const VENDOR_DIR = join(CODEC_ROOT, 'vendor', 'meshopt');

const VERSION = {
  commit: '3e9d1ff3135794f519f3237515277c8d9a3fd3f2',
  tag: 'v0.23',
};

const NEEDED_FILES = [
  'src/meshoptimizer.h',
  'src/vertexcodec.cpp',
  'src/indexcodec.cpp',
  'src/vertexfilter.cpp',
  'LICENSE.md',
];

const LOCAL_CLONE = process.env.FORGEAX_MESHOPT_SOURCE_DIR;
const VERSION_MARKER = join(VENDOR_DIR, '.meshopt-pin');

function isAlreadyFetched() {
  if (!existsSync(VERSION_MARKER)) return false;
  if (readFileSync(VERSION_MARKER, 'utf8').trim() !== VERSION.commit) return false;
  return (
    existsSync(join(VENDOR_DIR, 'src', 'meshoptimizer.h')) &&
    existsSync(join(VENDOR_DIR, 'src', 'vertexcodec.cpp')) &&
    existsSync(join(VENDOR_DIR, 'src', 'indexcodec.cpp')) &&
    existsSync(join(VENDOR_DIR, 'src', 'vertexfilter.cpp'))
  );
}

function copyFromRoot(srcRoot) {
  if (existsSync(VENDOR_DIR)) rmSync(VENDOR_DIR, { recursive: true, force: true });
  mkdirSync(join(VENDOR_DIR, 'src'), { recursive: true });
  for (const rel of NEEDED_FILES) {
    const from = join(srcRoot, rel);
    if (!existsSync(from)) throw new Error(`missing meshoptimizer file: ${rel}`);
    cpSync(from, join(VENDOR_DIR, rel));
  }
  writeFileSync(VERSION_MARKER, `${VERSION.commit}\n`);
}

async function fetchFromGitHub() {
  const url = `https://codeload.github.com/zeux/meshoptimizer/tar.gz/${VERSION.commit}`;
  const tmp = mkdtempSync(join(tmpdir(), 'meshopt-fetch-'));
  const tarPath = join(tmp, 'meshopt.tar.gz');
  try {
    console.log(`Fetching ${url} ...`);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`download failed: HTTP ${resp.status}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    writeFileSync(tarPath, buf);
    const prefix = `meshoptimizer-${VERSION.commit}`;
    const members = NEEDED_FILES.map((p) => `${prefix}/${p}`).join(' ');
    execSync(`tar xzf ${tarPath} -C ${tmp} ${members}`, { stdio: 'inherit' });
    copyFromRoot(join(tmp, prefix));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function fetchFromLocalClone() {
  if (!LOCAL_CLONE || !existsSync(LOCAL_CLONE)) return false;
  copyFromRoot(LOCAL_CLONE);
  return true;
}

async function main() {
  if (isAlreadyFetched()) {
    console.log(`meshoptimizer source already at pinned ${VERSION.tag} (${VERSION.commit}), skipping.`);
    return;
  }
  if (LOCAL_CLONE) {
    if (!fetchFromLocalClone()) throw new Error(`Invalid meshoptimizer source: ${LOCAL_CLONE}`);
  } else {
    await fetchFromGitHub();
  }
  console.log(`Done. Vendored meshoptimizer ${VERSION.tag} -> ${VENDOR_DIR}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
