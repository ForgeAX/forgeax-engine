#!/usr/bin/env node
// Immutable generated-bundle provenance for the render-wasm package and its split variants.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAsset } from './content-key.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PKG = join(ROOT, 'pkg');

export const SPLIT_VARIANTS = ['webgpu', 'webgl2', 'composer'];

const VARIANT_CONFIG = {
  full: {
    dir: '',
    wechat: false,
    requiredDeps: ['wgpu', 'naga', 'naga_oil', 'wasm-bindgen'],
  },
  webgpu: {
    dir: 'webgpu',
    wechat: false,
    requiredDeps: ['wgpu', 'wasm-bindgen'],
  },
  webgl2: {
    dir: 'webgl2',
    wechat: false,
    requiredDeps: ['wgpu', 'naga', 'wasm-bindgen'],
  },
  composer: {
    dir: 'composer',
    wechat: false,
    requiredDeps: ['naga', 'naga_oil', 'wasm-bindgen'],
  },
  wechat: {
    dir: 'wechat',
    wechat: true,
    requiredDeps: ['wgpu', 'naga', 'naga_oil', 'wasm-bindgen'],
  },
};

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toolVersion(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8' }).trim();
  } catch {
    return 'unavailable';
  }
}

async function fileFact(path) {
  const bytes = await readFile(path);
  const info = await stat(path);
  return { bytes: info.size, sha256: digest(bytes) };
}

function fingerprintInput(manifest) {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    sourceContentKey: manifest.sourceContentKey,
    artifactSha256: manifest.artifactSha256,
    glueSha256: manifest.glueSha256,
    toolchain: manifest.toolchain,
    dependencies: manifest.dependencies,
  });
}

export async function writeProvenance(variant = 'full') {
  const normalized = variant === true ? 'wechat' : variant === false ? 'full' : variant;
  const config = VARIANT_CONFIG[normalized];
  if (!config) {
    throw new Error(`unknown render-wasm provenance variant: ${String(variant)}`);
  }
  const pkg = config.dir ? join(PKG, config.dir) : PKG;
  const source = await resolveAsset();
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        ...(config.wechat ? ['+1.99.0'] : []),
        'metadata',
        '--locked',
        '--offline',
        '--format-version',
        '1',
        ...(config.wechat
          ? ['--manifest-path', 'wechat/Cargo.toml', '--filter-platform', 'wasm32-unknown-unknown']
          : []),
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    ),
  );
  const required = new Set(config.requiredDeps);
  const version = (name) => {
    if (!required.has(name)) return 'not-included';
    const packages = metadata.packages.filter((entry) => entry.name === name);
    if (packages.length !== 1) throw new Error(`provenance requires one locked ${name} package`);
    return packages[0].version;
  };
  const artifact = await fileFact(join(pkg, 'render_wasm_bg.wasm'));
  const glue = await fileFact(join(pkg, 'render_wasm.js'));
  const manifest = {
    schemaVersion: 'wgpu-wasm-provenance/1',
    sourceContentKey: `sha256-${source.sha256}`,
    artifactSha256: artifact.sha256,
    artifactBytes: artifact.bytes,
    glueSha256: glue.sha256,
    glueBytes: glue.bytes,
    toolchain: {
      rustc: toolVersion('rustc', config.wechat ? ['+1.99.0', '--version'] : ['--version']),
      wasmPack: config.wechat ? 'not-used' : toolVersion('wasm-pack', ['--version']),
      wasmBindgen: toolVersion('wasm-bindgen', ['--version']),
    },
    dependencies: {
      wgpu: version('wgpu'),
      naga: version('naga'),
      nagaOil: version('naga_oil'),
      wasmBindgen: version('wasm-bindgen'),
    },
  };
  manifest.compilerFingerprint = `sha256-${digest(fingerprintInput(manifest))}`;
  await writeFile(join(pkg, 'provenance.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function assertCurrentSourceContentKey(manifest, expectedSourceContentKey) {
  if (manifest.sourceContentKey !== expectedSourceContentKey) {
    throw new Error(
      `provenance sourceContentKey does not match current source content key ` +
        `(manifest=${manifest.sourceContentKey}; current=${expectedSourceContentKey})`,
    );
  }
}

export async function verifyProvenance({
  expectedSourceContentKey,
  pkgDirectory = PKG,
  requireVariants = false,
} = {}) {
  const manifest = await verifyArtifactProvenance({ pkgDirectory });
  const currentSourceContentKey =
    expectedSourceContentKey ?? `sha256-${(await resolveAsset()).sha256}`;
  assertCurrentSourceContentKey(manifest, currentSourceContentKey);
  const wechat = await verifyArtifactProvenance({ pkgDirectory: join(pkgDirectory, 'wechat') });
  assertCurrentSourceContentKey(wechat, currentSourceContentKey);
  for (const variant of SPLIT_VARIANTS) {
    const variantDir = join(pkgDirectory, variant);
    if (requireVariants || existsSync(join(variantDir, 'provenance.json'))) {
      const variantManifest = await verifyArtifactProvenance({ pkgDirectory: variantDir });
      assertCurrentSourceContentKey(variantManifest, currentSourceContentKey);
    }
  }
  return manifest;
}

/** Consumers derive bindings from an admitted published artifact, without a Rust checkout. */
export async function verifyArtifactProvenance({ pkgDirectory = PKG } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(pkgDirectory, 'provenance.json'), 'utf8'));
  } catch (error) {
    throw new Error(
      `provenance manifest unavailable: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (manifest.schemaVersion !== 'wgpu-wasm-provenance/1') {
    throw new Error('provenance manifest schemaVersion is not wgpu-wasm-provenance/1');
  }
  const artifact = await fileFact(join(pkgDirectory, 'render_wasm_bg.wasm'));
  const glue = await fileFact(join(pkgDirectory, 'render_wasm.js'));
  if (artifact.sha256 !== manifest.artifactSha256 || artifact.bytes !== manifest.artifactBytes) {
    throw new Error('provenance artifact bytes do not match manifest');
  }
  if (glue.sha256 !== manifest.glueSha256 || glue.bytes !== manifest.glueBytes) {
    throw new Error('provenance glue bytes do not match manifest');
  }
  const expectedFingerprint = `sha256-${digest(fingerprintInput(manifest))}`;
  if (expectedFingerprint !== manifest.compilerFingerprint) {
    throw new Error('provenance compilerFingerprint does not match manifest facts');
  }
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeProvenance('wechat')
    .then(() => writeProvenance('webgpu'))
    .then(() => writeProvenance('webgl2'))
    .then(() => writeProvenance('composer'))
    .then(() => writeProvenance('full'))
    .then((manifest) =>
      verifyProvenance({
        expectedSourceContentKey: manifest.sourceContentKey,
        requireVariants: true,
      }).then(() => console.log(JSON.stringify(manifest))),
    )
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
