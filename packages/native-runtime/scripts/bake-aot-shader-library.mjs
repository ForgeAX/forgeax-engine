#!/usr/bin/env node
// Build-time AOT Shader Library baker for ForgeAX mobile & desktop bundles.
//
// Produces read-only bundle assets under `<out-dir>/` (shipped inside APK `assets/shaders/`
// or iOS `.app/shaders/`):
//   1. `tsl-plan-templates-v1.json` -- merged & validated TSL->WGSL templates (Android + iOS)
//   2. `shaders.spvpack`            -- portable Vulkan 1.1+ / SPIR-V 1.3 FSPK v1 archive (Android/Linux)
//
// Usage:
//   node packages/native-runtime/scripts/bake-aot-shader-library.mjs \
//     --tsl-cache <cache1.json> [--tsl-cache <cache2.json> ...] \
//     [--wgsl-dir <harvested-wgsl-dir> ...] \
//     --out-dir <bundle/shaders> \
//     [--target all|android|ios] [--jobs N] [--baker-bin <path>]

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TSL_TEMPLATE_DISK_CACHE_VERSION = 10;
const MAX_PERSISTED_TSL_TEMPLATES = 512;
const FSPM_MAGIC = Buffer.from('FSPM', 'ascii');
const FSPM_VERSION = 1;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');

function parseArgs(argv) {
  const opts = {
    tslCaches: [],
    wgslDirs: [],
    outDir: null,
    target: 'all',
    jobs: null,
    bakerBin: null,
    cargoTargetDir: process.env.CARGO_TARGET_DIR ?? null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tsl-cache') opts.tslCaches.push(resolve(argv[++i]));
    else if (arg === '--wgsl-dir') opts.wgslDirs.push(resolve(argv[++i]));
    else if (arg === '--out-dir') opts.outDir = resolve(argv[++i]);
    else if (arg === '--target') opts.target = argv[++i];
    else if (arg === '--jobs') opts.jobs = argv[++i];
    else if (arg === '--baker-bin') opts.bakerBin = resolve(argv[++i]);
    else if (arg === '--cargo-target-dir') opts.cargoTargetDir = resolve(argv[++i]);
    else {
      console.error(`[bake-aot-shader-library] Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!opts.outDir) {
    console.error(
      'Usage: bake-aot-shader-library.mjs [--tsl-cache <json>]... [--wgsl-dir <dir>]... --out-dir <dir> [--target all|android|ios]',
    );
    process.exit(2);
  }
  if (!['all', 'android', 'ios'].includes(opts.target)) {
    console.error(`[bake-aot-shader-library] Invalid --target '${opts.target}' (expected all|android|ios)`);
    process.exit(2);
  }
  return opts;
}

function isValidPersistedTemplate(v) {
  return (
    v !== null &&
    typeof v === 'object' &&
    typeof v.shaderKey === 'string' &&
    typeof v.attrSignature === 'string' &&
    typeof v.wgsl === 'string' &&
    v.wgsl.length > 0 &&
    typeof v.extraVec4Count === 'number' &&
    typeof v.maxTextureSlot === 'number' &&
    typeof v.uniformCount === 'number' &&
    typeof v.textureCount === 'number' &&
    typeof v.storageCount === 'number' &&
    Array.isArray(v.textureSpecs) &&
    Array.isArray(v.storageSpecs) &&
    Array.isArray(v.readerSpecs)
  );
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, filePath);
}

function encodeFspmManifest(items) {
  const chunks = [];
  const header = Buffer.alloc(12);
  FSPM_MAGIC.copy(header, 0);
  header.writeUInt32LE(FSPM_VERSION, 4);
  header.writeUInt32LE(items.length, 8);
  chunks.push(header);
  for (const item of items) {
    const vsBuf = Buffer.from(item.vsEntry, 'utf8');
    const fsBuf = item.fsEntry ? Buffer.from(item.fsEntry, 'utf8') : Buffer.alloc(0);
    const wgslBuf = Buffer.from(item.wgsl, 'utf8');
    // Layout per entry: [vs_len][vs][fs_len][fs][wgsl_len][wgsl]
    const bVs = Buffer.alloc(4);
    bVs.writeUInt32LE(vsBuf.length, 0);
    const bFs = Buffer.alloc(4);
    bFs.writeUInt32LE(fsBuf.length, 0);
    const bWgsl = Buffer.alloc(4);
    bWgsl.writeUInt32LE(wgslBuf.length, 0);
    chunks.push(bVs, vsBuf, bFs, fsBuf, bWgsl, wgslBuf);
  }
  return Buffer.concat(chunks);
}

const opts = parseArgs(process.argv.slice(2));
mkdirSync(opts.outDir, { recursive: true });

// 1. Merge & validate TSL->WGSL template caches (Layer 1 read-only seed for Android + iOS).
const mergedTsl = new Map();
let mergedKernelShaderHash = null;
let skippedTsl = 0;
for (const cachePath of opts.tslCaches) {
  if (!existsSync(cachePath)) {
    console.warn(`[bake-aot-shader-library] WARN missing --tsl-cache: ${cachePath}`);
    continue;
  }
  const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
  const kh = typeof parsed?.kernelShaderHash === 'string' && parsed.kernelShaderHash.length > 0
    ? parsed.kernelShaderHash
    : null;
  if (parsed?.v !== TSL_TEMPLATE_DISK_CACHE_VERSION || !kh || !parsed.entries) {
    skippedTsl += 1;
    continue;
  }
  if (mergedKernelShaderHash === null) {
    mergedKernelShaderHash = kh;
  } else if (mergedKernelShaderHash !== kh) {
    console.warn(
      `[bake-aot-shader-library] WARN kernelShaderHash mismatch in ${cachePath} (${kh} !== ${mergedKernelShaderHash}); skipping stale cache`,
    );
    skippedTsl += 1;
    continue;
  }
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (!isValidPersistedTemplate(entry)) {
      skippedTsl += 1;
      continue;
    }
    if (mergedTsl.size >= MAX_PERSISTED_TSL_TEMPLATES && !mergedTsl.has(key)) continue;
    mergedTsl.set(key, entry);
  }
}

const tslOutPath = join(opts.outDir, 'tsl-plan-templates-v1.json');
let tslBytes = 0;
if (mergedTsl.size > 0 && mergedKernelShaderHash !== null) {
  const sortedEntries = {};
  for (const key of Array.from(mergedTsl.keys()).sort()) {
    sortedEntries[key] = mergedTsl.get(key);
  }
  const payload = JSON.stringify({
    v: TSL_TEMPLATE_DISK_CACHE_VERSION,
    kernelShaderHash: mergedKernelShaderHash,
    entries: sortedEntries,
  });
  writeAtomic(tslOutPath, payload);
  tslBytes = Buffer.byteLength(payload, 'utf8');
}

// 2. Collect all WGSL shaders (TSL main + shadow WGSL + harvested built-in WGSL dirs).
let spvSummary = null;
if (opts.target !== 'ios') {
  const wgslItems = [];
  for (const entry of mergedTsl.values()) {
    wgslItems.push({ vsEntry: 'vs_main', fsEntry: 'fs_main', wgsl: entry.wgsl });
    if (typeof entry.shadowWgsl === 'string' && entry.shadowWgsl.length > 0) {
      wgslItems.push({
        vsEntry: 'vs_shadow',
        fsEntry: entry.shadowHasFragment === true ? 'fs_shadow' : null,
        wgsl: entry.shadowWgsl,
      });
    }
  }
  for (const dir of opts.wgslDirs) {
    if (!existsSync(dir)) {
      console.warn(`[bake-aot-shader-library] WARN missing --wgsl-dir: ${dir}`);
      continue;
    }
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        if (typeof rec?.wgsl === 'string' && rec.wgsl.length > 0 && typeof rec.vsEntry === 'string') {
          wgslItems.push({
            vsEntry: rec.vsEntry,
            fsEntry: typeof rec.fsEntry === 'string' && rec.fsEntry.length > 0 ? rec.fsEntry : null,
            wgsl: rec.wgsl,
          });
        }
      } catch {
        // Ignore malformed harvest file.
      }
    }
  }

  if (wgslItems.length > 0) {
    const manifestPath = join(opts.outDir, `.bake-manifest.${process.pid}.fspm`);
    const spvOutPath = join(opts.outDir, 'shaders.spvpack');
    writeFileSync(manifestPath, encodeFspmManifest(wgslItems));
    try {
      const env = { ...process.env };
      if (opts.cargoTargetDir) env.CARGO_TARGET_DIR = opts.cargoTargetDir;
      const bakeArgs = ['--manifest', manifestPath, '--out', spvOutPath];
      if (opts.jobs) bakeArgs.push('--jobs', String(opts.jobs));

      let res;
      if (opts.bakerBin) {
        res = spawnSync(opts.bakerBin, bakeArgs, { encoding: 'utf8', env });
      } else {
        const cargoManifest = join(repoRoot, 'packages', 'render-kernel', 'rust', 'Cargo.toml');
        res = spawnSync(
          'cargo',
          [
            'run',
            '--release',
            '--manifest-path',
            cargoManifest,
            '-p',
            'forgeax-render-kernel-wgpu',
            '--features',
            'aot-spv-bake',
            '--bin',
            'forgeax-spvpack-bake',
            '--',
            ...bakeArgs,
          ],
          { encoding: 'utf8', env },
        );
      }
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.status !== 0) {
        throw new Error(`forgeax-spvpack-bake failed with exit ${res.status}`);
      }
      const stdoutLine = (res.stdout ?? '').trim().split('\n').pop() ?? '{}';
      spvSummary = JSON.parse(stdoutLine);
    } finally {
      rmSync(manifestPath, { force: true });
    }
  }
}

console.log(
  JSON.stringify({
    ok: true,
    target: opts.target,
    outDir: opts.outDir,
    tslTemplates: {
      outPath: mergedTsl.size > 0 ? tslOutPath : null,
      entries: mergedTsl.size,
      skippedInvalid: skippedTsl,
      bytes: tslBytes,
    },
    spirvPack: spvSummary,
  }),
);
