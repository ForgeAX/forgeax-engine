#!/usr/bin/env node
// Multi-threaded offline ClusterLodBin v1 baker for the 100M+ Triangle Sanctum Tier.
// Uses node:worker_threads (concurrency <= 4) to bake all 6 ultra-dense (145k-209k tri)
// archetypes into /tmp/cluster-lod-sanctum-100m-generated/ (zero overlap with assets/generated/).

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
const DEFAULT_OUT_DIR = '/tmp/cluster-lod-sanctum-100m-generated';

const GEOMETRY_DIST = resolve(REPO_ROOT, 'packages/geometry/dist/index.mjs');
const IMPORT_DIST = resolve(REPO_ROOT, 'packages/import/dist/index.mjs');
const PACK_DIST = resolve(REPO_ROOT, 'packages/pack/dist/index.mjs');
const TIER_100M_SRC = resolve(SHOWCASE_DIR, 'assets/shared/sanctum-100m-tier.ts');

function tryReuseExistingArchetypeClod(spec, outDir, decodeClusterLodBin) {
  const fileName = `${spec.id}.clod`;
  const clodPath = resolve(outDir, fileName);
  if (!existsSync(clodPath)) return undefined;
  const bytes = new Uint8Array(readFileSync(clodPath));
  const dec = decodeClusterLodBin(bytes);
  if (!dec.ok || dec.value.header.levelCount < 10) return undefined;
  const h = dec.value.header;
  const beyondRoot = h.groupCount + 1;
  let finestTriangles = 0;
  let coarsestTriangles = 0;
  for (const c of dec.value.clusters) {
    if (c.producer === 0) finestTriangles += c.indexCount / 3;
    if (c.consumer === beyondRoot) coarsestTriangles += c.indexCount / 3;
  }
  if (h.baseVertexCount <= 0 || finestTriangles !== spec.targetTriangles) return undefined;
  const rawHex = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const digestShort = `${rawHex.slice(0, 4)}-${rawHex.slice(4, 8)}-${rawHex.slice(8, 12)}-${rawHex.slice(12, 16)}`;
  return {
    entry: {
      id: spec.id,
      label: spec.label,
      defaultMaterial: spec.defaultMaterial,
      file: fileName,
      byteLength: bytes.byteLength,
      digestShort,
      sourceTriangles: finestTriangles,
      coarsestTriangles,
      baseVertexCount: h.baseVertexCount,
      vertexCount: h.vertexCount,
      clusterCount: h.clusterCount,
      groupCount: h.groupCount,
      levelCount: h.levelCount,
      maxLevel: h.levelCount - 1,
      openBoundaryEdges: 0,
      boundsMin: [...h.boundsMin].map((v) => Number(v.toFixed(4))),
      boundsMax: [...h.boundsMax].map((v) => Number(v.toFixed(4))),
      boundsSphere: [...h.boundsSphere].map((v) => Number(v.toFixed(4))),
    },
    bakeMs: 0,
    reused: true,
  };
}

async function bakeSingle100mArchetype(archetypeId, outDir, ifMissing) {
  const tStart = performance.now();
  const [
    { computeTangentVec4 },
    { buildCanonicalSingleSubmeshAsset, buildClusterLod },
    { decodeClusterLodBin },
    { getSanctum100mArchetype },
  ] = await Promise.all([
    import(GEOMETRY_DIST),
    import(IMPORT_DIST),
    import(PACK_DIST),
    import(TIER_100M_SRC),
  ]);

  const spec = getSanctum100mArchetype(archetypeId);
  if (ifMissing) {
    const cached = tryReuseExistingArchetypeClod(spec, outDir, decodeClusterLodBin);
    if (cached) return cached;
  }
  const raw = spec.buildMesh();
  const tangentRes = computeTangentVec4(raw.positions, raw.normals, raw.uvs, raw.indices);
  if (!tangentRes.ok) {
    throw new Error(`[100m:${archetypeId}] tangent generation failed: ${tangentRes.error.message}`);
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
      `[100m:${archetypeId}] buildClusterLod failed (${buildRes.error.code}): ${buildRes.error.message}`,
    );
  }

  const product = buildRes.value;
  const decodedRes = decodeClusterLodBin(product.bytes);
  if (!decodedRes.ok) {
    throw new Error(
      `[100m:${archetypeId}] decodeClusterLodBin failed: ${decodedRes.error.message}`,
    );
  }

  const header = decodedRes.value.header;
  if (header.levelCount < 10) {
    throw new Error(
      `[100m:${archetypeId}] expected >= 10 Cluster LOD DAG levels, got ${header.levelCount}`,
    );
  }
  if (product.report.openBoundaryEdgeCount !== 0) {
    throw new Error(
      `[100m:${archetypeId}] expected closed 2-manifold (0 open boundary edges), got ${product.report.openBoundaryEdgeCount}`,
    );
  }

  mkdirSync(outDir, { recursive: true });
  const fileName = `${archetypeId}.clod`;
  writeFileSync(resolve(outDir, fileName), product.bytes);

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
    const result = await bakeSingle100mArchetype(workerData.archetypeId, workerData.outDir, workerData.ifMissing);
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
  let outDir = DEFAULT_OUT_DIR;
  let requestedConcurrency = Math.min(4, Math.max(1, availableParallelism() - 1));
  for (const arg of argv) {
    if (arg === '--if-missing') ifMissing = true;
    else if (arg === '--force') force = true;
    else if (arg.startsWith('--out-dir=')) {
      outDir = resolve(arg.slice('--out-dir='.length));
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isInteger(n) && n >= 1) requestedConcurrency = Math.min(4, n);
    }
  }
  return { ifMissing, force, outDir, concurrency: Math.min(4, requestedConcurrency) };
}

async function checkExisting100mOutputs(outDir, specs) {
  const manifestPath = resolve(outDir, 'manifest.json');
  if (!existsSync(manifestPath)) return false;
  try {
    const { decodeClusterLodBin } = await import(PACK_DIST);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!manifest || !Array.isArray(manifest.archetypes)) return false;
    if (manifest.archetypes.length !== specs.length) return false;
    for (const spec of specs) {
      const clodPath = resolve(outDir, `${spec.id}.clod`);
      if (!existsSync(clodPath)) return false;
      const bytes = new Uint8Array(readFileSync(clodPath));
      const dec = decodeClusterLodBin(bytes);
      if (!dec.ok || dec.value.header.levelCount < 10) return false;
      const entry = manifest.archetypes.find((a) => a.id === spec.id);
      if (!entry || entry.sourceTriangles !== spec.targetTriangles) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function spawnBakeWorker(archetypeId, outDir, ifMissing) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(SCRIPT_FILE, {
      workerData: { archetypeId, outDir, ifMissing },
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
  const { SANCTUM_100M_ARCHETYPES, SANCTUM_ARCHETYPE_IDS, computeSanctum100mStats } =
    await import(TIER_100M_SRC);

  if (opts.ifMissing && !opts.force) {
    const valid = await checkExisting100mOutputs(opts.outDir, SANCTUM_100M_ARCHETYPES);
    if (valid) {
      console.log(`[bake-cluster-lod-100m] All 6 baked 100M-tier .clod binaries in ${opts.outDir} are valid.`);
      return;
    }
  }

  // Schedule heaviest triangle-count archetypes first (LPT scheduling) across 4 workers
  const scheduled = [...SANCTUM_100M_ARCHETYPES]
    .sort((a, b) => b.targetTriangles - a.targetTriangles)
    .map((s) => s.id);

  const wallStart = performance.now();
  const concurrency = Math.min(4, opts.concurrency, scheduled.length);
  console.log(
    `[bake-cluster-lod-100m] Baking ${scheduled.length} 100M-tier archetypes into ${opts.outDir} (${concurrency} workers)...`,
  );

  const resultsById = new Map();
  let queueIdx = 0;

  async function workerLoop() {
    while (queueIdx < scheduled.length) {
      const id = scheduled[queueIdx++];
      const out = await spawnBakeWorker(id, opts.outDir, opts.ifMissing && !opts.force);
      resultsById.set(id, out);
      const e = out.entry;
      console.log(
        `  + ${e.id.padEnd(24)} | ${String(e.sourceTriangles).padStart(7)} -> ${String(e.coarsestTriangles).padStart(3)} tris | ` +
          `${String(e.clusterCount).padStart(5)} clusters | ${String(e.groupCount).padStart(4)} groups | ` +
          `${e.levelCount} levels (max L${e.maxLevel}) | ${(e.byteLength / (1024 * 1024)).toFixed(2).padStart(6)} MiB | ${out.bakeMs} ms`,
      );
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

  const orderedEntries = SANCTUM_ARCHETYPE_IDS.map((id) => resultsById.get(id).entry);
  const totalBytes = orderedEntries.reduce((acc, e) => acc + e.byteLength, 0);
  const totalSourceTriangles = orderedEntries.reduce((acc, e) => acc + e.sourceTriangles, 0);
  const totalClusters = orderedEntries.reduce((acc, e) => acc + e.clusterCount, 0);
  const sceneStats = computeSanctum100mStats();

  const manifest = {
    schemaVersion: 1,
    tier: 'sanctum-100m',
    format: 'ClusterLodBin-v1',
    archetypeCount: orderedEntries.length,
    totalUniqueSourceTriangles: totalSourceTriangles,
    totalUniqueClusters: totalClusters,
    totalBytes,
    sceneInstanceCount: sceneStats.instanceCount,
    sceneTotalVirtualTriangles: sceneStats.totalVirtualTriangles,
    archetypes: orderedEntries,
  };

  mkdirSync(opts.outDir, { recursive: true });
  writeFileSync(resolve(opts.outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const wallMs = Math.round(performance.now() - wallStart);
  console.log(
    `[bake-cluster-lod-100m] Completed ${orderedEntries.length} archetypes ` +
      `(${totalSourceTriangles} unique tris, ${sceneStats.totalVirtualTriangles} scene virtual tris across ${sceneStats.instanceCount} instances, ` +
      `${totalClusters} unique clusters, ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB) in ${(wallMs / 1000).toFixed(2)}s.`,
  );
}
