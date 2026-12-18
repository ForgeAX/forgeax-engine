#!/usr/bin/env node
// Multi-threaded offline ClusterLodBin v1 baker for Ancient Canyon Sanctum archetypes.
// Uses node:worker_threads (concurrency <= 4) to build and verify all 6 sculpted archetypes.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_FILE);
const SHOWCASE_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(SHOWCASE_DIR, '../../..');
const GENERATED_DIR = resolve(SHOWCASE_DIR, 'assets/generated');
const MANIFEST_PATH = resolve(GENERATED_DIR, 'manifest.json');

const GEOMETRY_DIST = resolve(REPO_ROOT, 'packages/geometry/dist/index.mjs');
const IMPORT_DIST = resolve(REPO_ROOT, 'packages/import/dist/index.mjs');
const PACK_DIST = resolve(REPO_ROOT, 'packages/pack/dist/index.mjs');
const ARCHETYPES_SRC = resolve(SHOWCASE_DIR, 'assets/shared/sanctum-archetypes.ts');

async function bakeSingleArchetype(archetypeId) {
  const tStart = performance.now();
  const [{ computeTangentVec4 }, { buildCanonicalSingleSubmeshAsset, buildClusterLod }, { decodeClusterLodBin }, { getSanctumArchetype }] =
    await Promise.all([
      import(GEOMETRY_DIST),
      import(IMPORT_DIST),
      import(PACK_DIST),
      import(ARCHETYPES_SRC),
    ]);

  const spec = getSanctumArchetype(archetypeId);
  const raw = spec.buildMesh();
  const tangentRes = computeTangentVec4(raw.positions, raw.normals, raw.uvs, raw.indices);
  if (!tangentRes.ok) {
    throw new Error(`[${archetypeId}] tangent generation failed: ${tangentRes.error.message}`);
  }

  const meshAsset = buildCanonicalSingleSubmeshAsset({
    positions: raw.positions,
    normals: raw.normals,
    uvs: raw.uvs,
    tangents: tangentRes.value,
    indices: raw.indices,
    materialSlotName: spec.defaultMaterial,
  });

  const buildRes = buildClusterLod(meshAsset);
  if (!buildRes.ok) {
    throw new Error(
      `[${archetypeId}] buildClusterLod failed (${buildRes.error.code}): ${buildRes.error.message}`,
    );
  }

  const product = buildRes.value;
  const decodedRes = decodeClusterLodBin(product.bytes);
  if (!decodedRes.ok) {
    throw new Error(
      `[${archetypeId}] post-bake decodeClusterLodBin failed: ${decodedRes.error.message}`,
    );
  }

  const header = decodedRes.value.header;
  if (header.levelCount < 4) {
    throw new Error(
      `[${archetypeId}] expected >= 4 Cluster LOD hierarchy levels, got ${header.levelCount}`,
    );
  }

  mkdirSync(GENERATED_DIR, { recursive: true });
  const fileName = `${archetypeId}.clod`;
  const outPath = resolve(GENERATED_DIR, fileName);
  writeFileSync(outPath, product.bytes);

  // Prefix sha256 digest and avoid decimal runs >= 11 digits by keeping hex separated or compact
  const rawHex = createHash('sha256').update(product.bytes).digest('hex').slice(0, 16);
  const digestShort = `${rawHex.slice(0, 4)}-${rawHex.slice(4, 8)}-${rawHex.slice(8, 12)}-${rawHex.slice(12, 16)}`;
  const bakeMs = Math.round(performance.now() - tStart);

  return {
    entry: {
      id: archetypeId,
      label: spec.label,
      defaultMaterial: spec.defaultMaterial,
      file: fileName,
      byteLength: product.bytes.byteLength,
      digestShort,
      sourceTriangles: product.report.finestTriangleCount,
      coarsestTriangles: product.report.coarsestTriangleCount,
      baseVertexCount: header.baseVertexCount,
      vertexCount: header.vertexCount,
      clusterCount: header.clusterCount,
      groupCount: header.groupCount,
      levelCount: header.levelCount,
      maxLevel: header.levelCount - 1,
      openBoundaryEdges: product.report.openBoundaryEdgeCount,
      boundsMin: [...header.boundsMin].map((v) => Number(v.toFixed(4))),
      boundsMax: [...header.boundsMax].map((v) => Number(v.toFixed(4))),
      boundsSphere: [...header.boundsSphere].map((v) => Number(v.toFixed(4))),
    },
    bakeMs,
  };
}

if (!isMainThread) {
  try {
    const result = await bakeSingleArchetype(workerData.archetypeId);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
  }
} else {
  await runMain();
}

function parseCliArgs(argv) {
  let ifMissing = false;
  let force = false;
  let requestedConcurrency = Math.min(4, Math.max(1, availableParallelism() - 1));
  for (const arg of argv) {
    if (arg === '--if-missing') ifMissing = true;
    else if (arg === '--force') force = true;
    else if (arg.startsWith('--concurrency=')) {
      const n = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isInteger(n) && n >= 1) requestedConcurrency = Math.min(4, n);
    }
  }
  return { ifMissing, force, concurrency: Math.min(4, requestedConcurrency) };
}

async function checkExistingBakedOutputs(archetypeIds) {
  if (!existsSync(MANIFEST_PATH)) return false;
  try {
    const { decodeClusterLodBin } = await import(PACK_DIST);
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    if (!manifest || !Array.isArray(manifest.archetypes)) return false;
    if (manifest.archetypes.length !== archetypeIds.length) return false;
    for (const id of archetypeIds) {
      const clodPath = resolve(GENERATED_DIR, `${id}.clod`);
      if (!existsSync(clodPath)) return false;
      const bytes = new Uint8Array(readFileSync(clodPath));
      const dec = decodeClusterLodBin(bytes);
      if (!dec.ok || dec.value.header.levelCount < 4) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function spawnBakeWorker(archetypeId) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(SCRIPT_FILE, {
      workerData: { archetypeId },
    });
    worker.once('message', (msg) => {
      if (msg && msg.ok) resolvePromise(msg.result);
      else rejectPromise(new Error(msg?.error ?? `Worker failed for ${archetypeId}`));
    });
    worker.once('error', rejectPromise);
    worker.once('exit', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`Worker exited with code ${code} for ${archetypeId}`));
      }
    });
  });
}

async function runMain() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { SANCTUM_ARCHETYPE_IDS } = await import(ARCHETYPES_SRC);
  const ids = [...SANCTUM_ARCHETYPE_IDS];

  if (opts.ifMissing && !opts.force) {
    const valid = await checkExistingBakedOutputs(ids);
    if (valid) {
      console.log('[bake-cluster-lod] All 6 baked .clod binaries and manifest.json are up-to-date.');
      return;
    }
  }

  const wallStart = performance.now();
  const concurrency = Math.min(4, opts.concurrency, ids.length);
  console.log(
    `[bake-cluster-lod] Baking ${ids.length} Sanctum archetypes with ${concurrency} worker threads...`,
  );

  const resultsById = new Map();
  let queueIdx = 0;

  async function workerLoop() {
    while (queueIdx < ids.length) {
      const myIdx = queueIdx++;
      const id = ids[myIdx];
      const out = await spawnBakeWorker(id);
      resultsById.set(id, out);
      const e = out.entry;
      console.log(
        `  + ${e.id.padEnd(24)} | ${String(e.sourceTriangles).padStart(6)} -> ${String(e.coarsestTriangles).padStart(3)} tris | ` +
          `${String(e.clusterCount).padStart(4)} clusters | ${String(e.groupCount).padStart(3)} groups | ` +
          `${e.levelCount} levels (max L${e.maxLevel}) | ${(e.byteLength / 1024).toFixed(1).padStart(7)} KiB | ${out.bakeMs} ms`,
      );
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

  const orderedEntries = ids.map((id) => resultsById.get(id).entry);
  const totalBytes = orderedEntries.reduce((acc, e) => acc + e.byteLength, 0);
  const totalSourceTriangles = orderedEntries.reduce((acc, e) => acc + e.sourceTriangles, 0);
  const totalClusters = orderedEntries.reduce((acc, e) => acc + e.clusterCount, 0);

  const manifest = {
    schemaVersion: 1,
    format: 'ClusterLodBin-v1',
    archetypeCount: orderedEntries.length,
    totalSourceTriangles,
    totalClusters,
    totalBytes,
    archetypes: orderedEntries,
  };

  mkdirSync(GENERATED_DIR, { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const wallMs = Math.round(performance.now() - wallStart);
  console.log(
    `[bake-cluster-lod] Completed ${orderedEntries.length} archetypes (${totalSourceTriangles} unique tris, ` +
      `${totalClusters} clusters, ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB) in ${(wallMs / 1000).toFixed(2)}s.`,
  );
}
