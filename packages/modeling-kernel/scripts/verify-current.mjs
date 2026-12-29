#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

import { abiDeclaration, collectTieredAbiDeclarations } from './abi-declaration.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = resolve(PKG_ROOT, '../..');

const ARTIFACT_SPECS = {
  core: {
    tier: 'core',
    wasmFile: 'modeling_kernel_core.wasm',
    gzipFile: 'modeling_kernel_core.wasm.gz',
  },
  full: {
    tier: 'full',
    wasmFile: 'modeling_kernel.wasm',
    gzipFile: 'modeling_kernel.wasm.gz',
  },
  poly: {
    tier: 'poly',
    wasmFile: 'modeling_kernel_poly.wasm',
    gzipFile: 'modeling_kernel_poly.wasm.gz',
  },
};

export const MODELING_KERNEL_WASM_FILES = Object.freeze([
  ...Object.values(ARTIFACT_SPECS).flatMap(({ wasmFile, gzipFile }) => [wasmFile, gzipFile]),
  'provenance.json',
]);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function normalizeTextLineEndings(bytes) {
  if (bytes.includes(0)) return bytes;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return bytes;
  return Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8');
}

function deterministicGzip(bytes) {
  const gz = Buffer.from(gzipSync(bytes, { level: 9 }));
  // Zero MTIME (bytes 4..7) and set OS byte (byte 9) to 0xff (unknown/portable) for bit-identical archives.
  if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
    gz[4] = 0;
    gz[5] = 0;
    gz[6] = 0;
    gz[7] = 0;
    gz[9] = 0xff;
  }
  return gz;
}

function collectRustSources(dir, out) {
  for (const entry of readdirSync(dir).sort()) {
    const full = resolve(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectRustSources(full, out);
    } else if (entry.endsWith('.rs')) {
      out.push(full);
    }
  }
}

export function computeSourceSha256() {
  const files = [
    resolve(PKG_ROOT, 'rust/Cargo.toml'),
    resolve(PKG_ROOT, 'rust/crates/kernel-core/Cargo.toml'),
    resolve(PKG_ROOT, 'rust/crates/kernel-protocol/Cargo.toml'),
    resolve(PKG_ROOT, 'rust/crates/kernel-wasm/Cargo.toml'),
    resolve(PKG_ROOT, 'build.sh'),
  ];
  collectRustSources(resolve(PKG_ROOT, 'rust/crates/kernel-core/src'), files);
  collectRustSources(resolve(PKG_ROOT, 'rust/crates/kernel-protocol/src'), files);
  collectRustSources(resolve(PKG_ROOT, 'rust/crates/kernel-wasm/src'), files);
  const entries = files
    .map((file) => ({ file, rel: relative(REPO_ROOT, file).replaceAll('\\', '/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const hash = createHash('sha256');
  for (const { file, rel } of entries) {
    hash.update(`${rel}\0`);
    hash.update(normalizeTextLineEndings(readFileSync(file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function buildArtifactProvenance(dir, spec, expectedExportCount) {
  const wasmPath = resolve(dir, spec.wasmFile);
  if (!existsSync(wasmPath)) {
    throw new Error(`modeling-kernel WASM (${spec.tier}) missing at ${wasmPath}`);
  }
  const bytes = readFileSync(wasmPath);
  if (!WebAssembly.validate(bytes)) {
    throw new Error(`modeling-kernel WASM (${spec.tier}) failed WebAssembly.validate: ${wasmPath}`);
  }
  const declaration = abiDeclaration(new WebAssembly.Module(bytes), { tier: spec.tier });
  const gzBytes = deterministicGzip(bytes);
  writeFileSync(resolve(dir, spec.gzipFile), gzBytes);
  return {
    declaration,
    record: {
      wasmFile: spec.wasmFile,
      gzipFile: spec.gzipFile,
      wasmSha256: sha256Hex(bytes),
      gzipSha256: sha256Hex(gzBytes),
      bytes: bytes.byteLength,
      gzipBytes: gzBytes.byteLength,
      exports: expectedExportCount,
    },
  };
}

export function writeProvenance(dirName = 'pkg') {
  const dir = resolve(PKG_ROOT, dirName);
  const { core, poly, bake } = collectTieredAbiDeclarations();
  const coreBuilt = buildArtifactProvenance(dir, ARTIFACT_SPECS.core, core.size);
  const fullBuilt = buildArtifactProvenance(dir, ARTIFACT_SPECS.full, poly.size + bake.size);
  const polyBuilt = buildArtifactProvenance(dir, ARTIFACT_SPECS.poly, poly.size);
  writeFileSync(resolve(PKG_ROOT, 'src/generated/modeling-kernel-abi.d.ts'), fullBuilt.declaration);
  const provenance = {
    schemaVersion: 2,
    sourceSha256: computeSourceSha256(),
    artifacts: {
      core: coreBuilt.record,
      full: fullBuilt.record,
      poly: polyBuilt.record,
    },
  };
  writeFileSync(resolve(dir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}

function verifySingleArtifact(dir, spec, record) {
  if (!record || typeof record !== 'object') {
    throw new Error(`modeling-kernel provenance missing '${spec.tier}' artifact record`);
  }
  const wasmPath = resolve(dir, spec.wasmFile);
  const gzipPath = resolve(dir, spec.gzipFile);
  if (!existsSync(wasmPath)) throw new Error(`modeling-kernel WASM missing: ${wasmPath}`);
  if (!existsSync(gzipPath)) throw new Error(`modeling-kernel gzip archive missing: ${gzipPath}`);

  const bytes = readFileSync(wasmPath);
  if (!WebAssembly.validate(bytes)) {
    throw new Error(`modeling-kernel invalid WebAssembly binary: ${wasmPath}`);
  }
  const actualWasmSha = sha256Hex(bytes);
  if (record.wasmSha256 !== actualWasmSha || record.bytes !== bytes.byteLength) {
    throw new Error(
      `modeling-kernel (${spec.tier}) digest mismatch: expected ${record.wasmSha256}, got ${actualWasmSha}`,
    );
  }
  abiDeclaration(new WebAssembly.Module(bytes), { tier: spec.tier });

  const gzBytes = readFileSync(gzipPath);
  const actualGzSha = sha256Hex(gzBytes);
  if (record.gzipSha256 !== actualGzSha || record.gzipBytes !== gzBytes.byteLength) {
    throw new Error(
      `modeling-kernel (${spec.tier}) gzip digest mismatch: expected ${record.gzipSha256}, got ${actualGzSha}`,
    );
  }
  if (sha256Hex(gunzipSync(gzBytes)) !== actualWasmSha) {
    throw new Error(`modeling-kernel (${spec.tier}) gzip content disagrees with ${spec.wasmFile}`);
  }
}

export function verifyCurrent(dirName = 'pkg') {
  const dir = resolve(PKG_ROOT, dirName);
  const provenancePath = resolve(dir, 'provenance.json');
  if (!existsSync(provenancePath)) {
    throw new Error(`modeling-kernel provenance missing: ${provenancePath}`);
  }
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  if (provenance.schemaVersion !== 2 || !provenance.artifacts) {
    throw new Error(`modeling-kernel provenance schemaVersion must be 2 in ${provenancePath}`);
  }
  const expectedSource = computeSourceSha256();
  if (provenance.sourceSha256 !== expectedSource) {
    throw new Error(
      `modeling-kernel source mismatch: expected ${expectedSource}, got ${provenance.sourceSha256}`,
    );
  }
  verifySingleArtifact(dir, ARTIFACT_SPECS.core, provenance.artifacts.core);
  verifySingleArtifact(dir, ARTIFACT_SPECS.full, provenance.artifacts.full);
  verifySingleArtifact(dir, ARTIFACT_SPECS.poly, provenance.artifacts.poly);
  const expectedAbi = abiDeclaration().replaceAll('\r\n', '\n');
  if (
    readFileSync(resolve(PKG_ROOT, 'src/generated/modeling-kernel-abi.d.ts'), 'utf8').replaceAll(
      '\r\n',
      '\n',
    ) !== expectedAbi
  ) {
    throw new Error('Modeling kernel ABI declaration is stale. Run pnpm build:wasm.');
  }
  if (dir === resolve(PKG_ROOT, 'dist')) {
    const distAbiPath = resolve(PKG_ROOT, 'dist/generated/modeling-kernel-abi.d.ts');
    if (
      !existsSync(distAbiPath) ||
      readFileSync(distAbiPath, 'utf8').replaceAll('\r\n', '\n') !== expectedAbi
    ) {
      throw new Error(
        'Modeling kernel dist ABI declaration is missing or stale. Run pnpm --filter @forgeax/modeling-kernel build.',
      );
    }
  }
  return provenance;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? '--verify';
  try {
    if (mode === '--source-key') {
      process.stdout.write(`${computeSourceSha256()}\n`);
    } else if (mode === '--write-provenance') {
      const p = writeProvenance('pkg');
      process.stdout.write(
        `[modeling-kernel] wrote provenance v2 (source=${p.sourceSha256.slice(0, 12)}, core=${p.artifacts.core.bytes}B/${p.artifacts.core.gzipBytes}B gz, full=${p.artifacts.full.bytes}B/${p.artifacts.full.gzipBytes}B gz, poly=${p.artifacts.poly.bytes}B/${p.artifacts.poly.gzipBytes}B gz)\n`,
      );
    } else if (mode === '--verify' || mode === '--verify-dist') {
      const target = mode === '--verify-dist' ? 'dist' : 'pkg';
      const p = verifyCurrent(target);
      process.stdout.write(
        `[modeling-kernel] OK (${target} source=${p.sourceSha256.slice(0, 12)}, core=${p.artifacts.core.gzipBytes}B gz, full=${p.artifacts.full.gzipBytes}B gz, poly=${p.artifacts.poly.gzipBytes}B gz)\n`,
      );
    } else {
      throw new Error('usage: verify-current.mjs [--verify|--verify-dist|--source-key|--write-provenance]');
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
