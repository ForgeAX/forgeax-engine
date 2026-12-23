// Content-addressed binary (v8.serialize) disk cache for runtime-cooked Sponza demo materials.
// Eliminates both cold Naga WASM compilation (~150s) and warm JSON round-trip/validation (~56s),
// cutting warm Showcase startup to < 1s while invalidating automatically on shader/spec changes.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { monorepoRoot, shaderSourceDir } from './gi-dawn.mjs';

const CACHE_VERSION = 'v4';
const CACHE_DIR = resolve(tmpdir(), `forgeax-sponza-cook-cache-${CACHE_VERSION}`);

let sharedCookerPromise = null;
let shaderFingerprintPromise = null;
let activeRasterSourceDigests = undefined;

export function setCookerRasterSourceDigests(digests) {
  const normalized =
    Array.isArray(digests) && digests.length > 0 ? [...new Set(digests)].sort() : undefined;
  activeRasterSourceDigests = normalized;
  sharedCookerPromise = null;
  shaderFingerprintPromise = null;
}

async function getSharedMaterialCooker() {
  if (!sharedCookerPromise) {
    sharedCookerPromise = (async () => {
      const { createMaterialPackCooker } = await import('@forgeax/engine-shader-compiler');
      return createMaterialPackCooker([shaderSourceDir], {
        profile: 'webgpu-storage-ray',
        ...(activeRasterSourceDigests === undefined
          ? {}
          : { rasterSourceDigests: activeRasterSourceDigests }),
      });
    })();
  }
  return sharedCookerPromise;
}

async function computeShaderFingerprint() {
  const hash = createHash('sha256');
  hash.update(CACHE_VERSION);
  if (activeRasterSourceDigests !== undefined) {
    hash.update(`:rsd=${activeRasterSourceDigests.join(',')}`);
  }
  const dirs = [
    shaderSourceDir,
    resolve(monorepoRoot, 'packages/shader/dist'),
    resolve(monorepoRoot, 'packages/shader-compiler/dist'),
    resolve(monorepoRoot, 'packages/water/dist'),
  ];
  for (const dir of dirs) {
    try {
      const entries = (await readdir(dir)).sort();
      for (const name of entries) {
        if (!name.endsWith('.wgsl') && !name.endsWith('.mjs')) continue;
        const full = join(dir, name);
        const st = await stat(full);
        hash.update(`${dir}:${name}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      }
    } catch {
      // Directory may not exist in packaged layouts; ignore.
    }
  }
  return hash.digest('hex').slice(0, 24);
}

function getShaderFingerprint() {
  shaderFingerprintPromise ??= computeShaderFingerprint();
  return shaderFingerprintPromise;
}

export function encodeCachedCookRecord(record) {
  return serialize(record);
}

export function decodeCachedCookRecord(buffer) {
  return deserialize(buffer);
}

async function cacheKeyPath(kind, guid, source) {
  const fp = await getShaderFingerprint();
  const key = createHash('sha256')
    .update(fp)
    .update('\0')
    .update(kind)
    .update('\0')
    .update(String(guid))
    .update('\0')
    .update(JSON.stringify(source))
    .digest('hex');
  return join(CACHE_DIR, `${key}.v8`);
}

async function readCacheFile(cachePath) {
  try {
    return decodeCachedCookRecord(await readFile(cachePath));
  } catch {
    return null;
  }
}

async function writeCacheFile(cachePath, value) {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(cachePath, encodeCachedCookRecord(value));
  } catch {
    // Cache write is best-effort; never fail material cooking if tmpdir is read-only.
  }
}

export async function cookMaterialCached({ guid, source }) {
  const cachePath = await cacheKeyPath('draft', guid, source);
  const hit = await readCacheFile(cachePath);
  if (hit && hit.payload && Array.isArray(hit.refs)) {
    return hit;
  }

  await new Promise((r) => setImmediate(r));
  const cooker = await getSharedMaterialCooker();
  const draft = await cooker.cook({ guid, source });
  const record = {
    payload: draft.payload,
    refs: draft.refs,
    artifacts: draft.artifacts,
  };
  await writeCacheFile(cachePath, record);
  return record;
}

export async function cookValidatedMaterialCached({ guid, source, label }) {
  const cachePath = await cacheKeyPath('validated', guid, source);
  const { createMaterialLoader } = await import('@forgeax/engine-assets-runtime');
  let entry = await readCacheFile(cachePath);
  if (!entry || !entry.record || !entry.row) {
    const [{ normaliseForPack }, { validateCookedMaterialRecord }] = await Promise.all([
      import('@forgeax/engine-import'),
      import('@forgeax/engine-pack'),
    ]);
    await new Promise((r) => setImmediate(r));
    const cooker = await getSharedMaterialCooker();
    const draft = await cooker.cook({ guid, source });
    const row = {
      guid,
      kind: 'material',
      payload: draft.payload,
      artifacts: draft.artifacts,
      refs: draft.refs.map((refGuid) => ({ guid: refGuid })),
    };
    const record = validateCookedMaterialRecord(
      JSON.parse(JSON.stringify(normaliseForPack(draft.payload.cooked))),
    ).unwrap();
    entry = { record, row, artifacts: draft.artifacts };
    await writeCacheFile(cachePath, entry);
  }
  const ready = await createMaterialLoader({
    loadPublication: async () => ({ guid, record: entry.record, artifacts: entry.artifacts }),
  }).load({ guid, specializationKey: entry.record.specializationKey ?? '' });
  if (ready.status !== 'Ready') {
    throw new Error(`material ${label ?? guid} failed to cook: ${JSON.stringify(ready)}`);
  }
  return { source, ready, row: entry.row };
}
