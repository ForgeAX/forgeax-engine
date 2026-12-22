#!/usr/bin/env node
// Real-GPU Dawn WebGPU benchmark, A/A & A/B comparator (`geometry-ab/1`), quality/GPU-counter
// verification, and RHI Debug v7 capture/replay harness for Cluster LOD optimization & streaming.
//
// Examples:
//   node scripts/bench/cluster-lod-ab.mjs --scene=bridge --mode=verify --variant=clod-gbuffer --out-dir=/tmp/clod-1a
//   node scripts/bench/cluster-lod-ab.mjs --scene=bridge --mode=aa --variant=clod-gbuffer --out-dir=/tmp/clod-1a
//   node scripts/bench/cluster-lod-ab.mjs --scene=bridge --mode=controls --out-dir=/tmp/clod-1a
//   node scripts/bench/cluster-lod-ab.mjs --scene=bridge --mode=ab --variant-a=clod-gbuffer --variant-b=clod-gbuffer '--clod-opt-a={"gpuTraversalMode":"flat"}' '--clod-opt-b={"gpuTraversalMode":"hierarchy-frustum"}' --change="flat-vs-hierarchy-frustum" --out-dir=/tmp/clod-1c
//   node scripts/bench/cluster-lod-ab.mjs --scene=sanctum --tier=standard --mode=verify --variant=clod-vb --out-dir=/tmp/clod-1a

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyse,
  collect,
  measureControlWindow,
  measureWindow,
  summarizeRepeatControl,
  validateVerifyProof,
} from './lib/geometry-ab-measure.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

function parseFlag(prefix, fallback = undefined) {
  const hit = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return hit !== undefined ? hit.slice(prefix.length) : fallback;
}

function parseJsonFlag(prefix) {
  const raw = parseFlag(prefix);
  if (!raw) return undefined;
  return JSON.parse(raw);
}

const SCENE = (parseFlag('--scene=', 'bridge') ?? 'bridge').toLowerCase();
const MODE = (parseFlag('--mode=', 'verify') ?? 'verify').toLowerCase();
const TIER = (parseFlag('--tier=', 'standard') ?? 'standard').toLowerCase();
const INSTANCES = Math.max(1, Number(parseFlag('--instances=', '100')));
const WIDTH = Math.max(128, Number(parseFlag('--width=', '1280')));
const HEIGHT = Math.max(128, Number(parseFlag('--height=', '720')));
const WARMUP = Math.max(60, Number(parseFlag('--warmup=', '60')));
const FRAMES = Math.max(240, Number(parseFlag('--frames=', '240')));
const IN_FLIGHT = Number(parseFlag('--in-flight=', '2'));
const TARGET_PX = Number(parseFlag('--target-px=', '1.5'));
const VARIANT = parseFlag('--variant=', 'clod-gbuffer');
const VARIANT_A = parseFlag('--variant-a=', VARIANT);
const VARIANT_B = parseFlag('--variant-b=', VARIANT_A);
const RAW_CLOD_OPT_A = parseJsonFlag('--clod-opt-a=') ?? parseJsonFlag('--clod-opt=');
const RAW_CLOD_OPT_B = parseJsonFlag('--clod-opt-b=');
const CLOD_OPT_A =
  RAW_CLOD_OPT_A ??
  (MODE === 'ab' && RAW_CLOD_OPT_B === undefined ? { gpuTraversalMode: 'flat' } : {});
const CLOD_OPT_B =
  RAW_CLOD_OPT_B ??
  (MODE === 'ab' && RAW_CLOD_OPT_A === undefined ? { gpuTraversalMode: 'hierarchy-frustum' } : {});
const CHANGE_LABEL = parseFlag(
  '--change=',
  MODE === 'ab' &&
    VARIANT_A === VARIANT_B &&
    RAW_CLOD_OPT_A === undefined &&
    RAW_CLOD_OPT_B === undefined
    ? 'flat-vs-hierarchy-frustum'
    : `${VARIANT_A}-vs-${VARIANT_B}`,
);
const PROOF_A = parseFlag('--proof-a=', '');
const PROOF_B = parseFlag('--proof-b=', '');
const OUT_DIR = resolve(parseFlag('--out-dir=', '/tmp/cluster-lod-ab'));
const SKIP_RHI = process.argv.includes('--skip-rhi');

mkdirSync(OUT_DIR, { recursive: true });

if (SCENE === 'alpine') {
  const { runAlpineS01Benchmark } = await import('./lib/alpine-s01-harness.mjs');
  const alpineMode = MODE === 'verify' || MODE === 'correctness' ? 'correctness' : 'performance';
  const protocol =
    MODE === 'ab' || MODE === 'abba' ? 'abba' : (parseFlag('--protocol=', 'aa') ?? 'aa');
  const out = await runAlpineS01Benchmark({
    siteDir: parseFlag('--alpine-site-dir=', 'dist'),
    outDir: OUT_DIR,
    mode: alpineMode,
    executionThread: parseFlag('--thread=', 'main'),
    streamingMode: parseFlag('--streaming=', 'live-streaming'),
    ...(parseFlag('--route=', 'still') === 'tour' ? { trajectory: { startT: 0, endT: 40 } } : {}),
    protocol,
    t: Number(parseFlag('--t=', '8')),
    warmup: WARMUP,
    frames: FRAMES,
    width: Number(parseFlag('--width=', '1600')),
    height: Number(parseFlag('--height=', '900')),
  });
  console.log(
    JSON.stringify({
      ok: out.valid,
      mode: out.mode,
      protocol: out.protocol,
      outPath: out.outPath,
      summary: out.result?.calibrationSummary,
    }),
  );
  if (!out.valid) process.exitCode = 1;
  process.exit(0);
}

function readGitBuildId() {
  let base = 'unknown-build';
  let isDirty = false;
  try {
    base = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    isDirty = dirty.length > 0;
  } catch {
    // keep fallback
  }
  const artifactPaths = [
    'packages/shader/dist/kernel-srp.mjs',
    'packages/render-kernel/dist/index.mjs',
    'packages/render/dist/kernel/index.mjs',
    'packages/pack/dist/index.mjs',
  ];
  const hash = createHash('sha256');
  for (const rel of artifactPaths) {
    const abs = resolve(REPO_ROOT, rel);
    hash.update(rel);
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
    } else {
      hash.update('missing');
    }
  }
  const digest = hash.digest('hex').slice(0, 12);
  return `${base}${isDirty ? '-dirty' : ''}+${digest}`;
}

const BUILD_ID = readGitBuildId();

// Bootstrap Dawn WebGPU
const { create, globals } = await import('upstream-webgpu');
Object.assign(globalThis, globals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
}
const dawnGpu = create([]);
dawnGpu.getPreferredCanvasFormat = () => 'rgba8unorm';
Object.defineProperty(globalThis.navigator, 'gpu', {
  value: dawnGpu,
  configurable: true,
  writable: true,
});

const rawRequestAdapter = dawnGpu.requestAdapter.bind(dawnGpu);
let adapterLabel = 'WebGPU-Dawn';
dawnGpu.requestAdapter = async (opts) => {
  const adapter = await rawRequestAdapter(opts);
  if (adapter?.info) {
    const parts = [adapter.info.vendor, adapter.info.architecture, adapter.info.device].filter(
      (s) => typeof s === 'string' && s.trim().length > 0,
    );
    if (parts.length > 0) adapterLabel = parts.join(' ');
  }
  return adapter;
};

const [
  { AssetRegistry },
  { createWorldContext, World },
  { encodePng },
  { buildClusterLod, createCurvedIrregularBridgeMesh, buildCanonicalSingleSubmeshAsset },
  { quat },
  { WasmWgpuRenderKernel },
  { ensureReady },
  {
    Atmosphere,
    Camera,
    DirectionalLight,
    Materials,
    MeshFilter,
    MeshRenderer,
    perspective,
    renderComponentsPlugin,
    Skylight,
  },
  { KernelRenderHost },
  { buildFrameModel, decodeTape, kernelDeviceRecorder, summarizeFrame, summarizePasses },
  { Name, scenePlugin, Transform },
] = await Promise.all([
  import(resolve(REPO_ROOT, 'packages/assets-runtime/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/ecs/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/image/dist/png-encoder.mjs')),
  import(resolve(REPO_ROOT, 'packages/import/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/math/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render-kernel/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render-wasm/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render/dist/kernel/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/rhi-debug/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/scene/dist/index.mjs')),
]);

const wasmMod = await ensureReady();

function cameraQuatFromYawPitch(yawDeg, pitchDeg) {
  const qYaw = quat.fromAxisAngle(quat.create(), [0, 1, 0], (yawDeg * Math.PI) / 180);
  const qPitch = quat.fromAxisAngle(quat.create(), [1, 0, 0], (pitchDeg * Math.PI) / 180);
  const out = quat.multiply(quat.create(), qYaw, qPitch);
  return [out[0], out[1], out[2], out[3]];
}

function lookAtQuat(eye, target) {
  const dx = target[0] - eye[0];
  const dy = target[1] - eye[1];
  const dz = target[2] - eye[2];
  const horiz = Math.max(1e-6, Math.hypot(dx, dz));
  const yawDeg = (Math.atan2(-dx, -dz) * 180) / Math.PI;
  const pitchDeg = (Math.atan2(dy, horiz) * 180) / Math.PI;
  return cameraQuatFromYawPitch(yawDeg, pitchDeg);
}

/**
 * Splits a single-submesh interleaved MeshAsset into `segmentCount` spatial slices along Z
 * for the manual-8-segment ordinary-mesh control benchmark.
 */
function buildManualSegmentedMeshes(sourceMesh, segmentCount = 8) {
  const vertexCount =
    sourceMesh.submeshes[0]?.vertexCount ?? Math.floor(sourceMesh.vertices.length / 12);
  const strideFloats = Math.max(
    3,
    Math.round(sourceMesh.vertices.length / Math.max(1, vertexCount)),
  );
  const verts = sourceMesh.vertices;
  const idx = sourceMesh.indices;
  const zMin = sourceMesh.aabb[2];
  const zMax = sourceMesh.aabb[5];
  const span = Math.max(1e-4, zMax - zMin);
  const buckets = Array.from({ length: segmentCount }, () => []);
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i];
    const i1 = idx[i + 1];
    const i2 = idx[i + 2];
    const cz =
      (verts[i0 * strideFloats + 2] + verts[i1 * strideFloats + 2] + verts[i2 * strideFloats + 2]) /
      3;
    const rawBin = Math.floor(((cz - zMin) / span) * segmentCount);
    const b = Number.isFinite(rawBin) ? Math.min(segmentCount - 1, Math.max(0, rawBin)) : 0;
    buckets[b].push(i0, i1, i2);
  }
  const segments = [];
  for (let s = 0; s < segmentCount; s++) {
    const tris = buckets[s];
    if (tris.length < 3) continue;
    const remap = new Map();
    const pos = [];
    const nrm = [];
    const uv = [];
    const tan = [];
    const newIdx = new Uint32Array(tris.length);
    for (let k = 0; k < tris.length; k++) {
      const oldV = tris[k];
      let nv = remap.get(oldV);
      if (nv === undefined) {
        nv = remap.size;
        remap.set(oldV, nv);
        const base = oldV * strideFloats;
        pos.push(verts[base], verts[base + 1], verts[base + 2]);
        nrm.push(verts[base + 3], verts[base + 4], verts[base + 5]);
        uv.push(verts[base + 6], verts[base + 7]);
        tan.push(verts[base + 8], verts[base + 9], verts[base + 10], verts[base + 11]);
      }
      newIdx[k] = nv;
    }
    segments.push(
      buildCanonicalSingleSubmeshAsset({
        positions: new Float32Array(pos),
        normals: new Float32Array(nrm),
        uvs: new Float32Array(uv),
        tangents: new Float32Array(tan),
        indices: newIdx,
        materialSlotName: `bridge-seg-${s}`,
      }),
    );
  }
  return segments;
}

/**
 * Creates a simple watertight box MeshAsset for city walls and gate piers.
 */
function createBoxMesh(hx, hy, hz, label) {
  const faces = [
    {
      n: [0, 0, 1],
      t: [1, 0, 0, 1],
      c: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      n: [0, 0, -1],
      t: [-1, 0, 0, 1],
      c: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    {
      n: [1, 0, 0],
      t: [0, 0, -1, 1],
      c: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    {
      n: [-1, 0, 0],
      t: [0, 0, 1, 1],
      c: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, 1, 0],
      t: [1, 0, 0, 1],
      c: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, -1, 0],
      t: [1, 0, 0, 1],
      c: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
  ];
  const pos = [];
  const nrm = [];
  const uv = [];
  const tan = [];
  const idx = [];
  const uvs = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    const base = f * 4;
    for (let k = 0; k < 4; k++) {
      pos.push(...face.c[k]);
      nrm.push(...face.n);
      uv.push(...uvs[k]);
      tan.push(...face.t);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return buildCanonicalSingleSubmeshAsset({
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    uvs: new Float32Array(uv),
    tangents: new Float32Array(tan),
    indices: new Uint32Array(idx),
    materialSlotName: label,
  });
}

function buildBridgeSceneCache() {
  const bridgeMesh = createCurvedIrregularBridgeMesh({
    length: 120,
    width: 9,
    archHeight: 8.5,
    curveAmplitude: 10,
    reliefAmplitude: 0.42,
    spanSegments: 160,
    crossSegments: 18,
  });
  const builtRes = buildClusterLod(bridgeMesh, { sourceKey: 'bridge-corridor' });
  if (!builtRes.ok) {
    throw new Error(`buildClusterLod failed: ${builtRes.error.code} ${builtRes.error.detail}`);
  }
  const clodBytes = builtRes.value.bytes;
  const bridgeWithClod = { ...bridgeMesh, clusterLod: clodBytes };
  const manualSegments = buildManualSegmentedMeshes(bridgeMesh, 8);
  const wallLeftMesh = createBoxMesh(14, 14, 2.5, 'city-wall-left');
  const wallRightMesh = createBoxMesh(14, 14, 2.5, 'city-wall-right');
  const gateLintelMesh = createBoxMesh(8, 5, 2.8, 'city-gate-lintel');
  const assetsDigest = createHash('sha256').update(clodBytes).digest('hex').slice(0, 12);
  return {
    bridgeMesh,
    bridgeWithClod,
    manualSegments,
    wallLeftMesh,
    wallRightMesh,
    gateLintelMesh,
    sourceTrianglesPerInstance: bridgeMesh.indices.length / 3,
    hierarchyStats: {
      groupCount: builtRes.value.asset.header.groupCount,
      levelCount: builtRes.value.asset.header.levelCount,
      clusterCount: builtRes.value.asset.header.clusterCount,
      clodBytes: clodBytes.byteLength,
    },
    assetsId: `bridge-160x18-${INSTANCES}inst-${assetsDigest}`,
  };
}

let cachedBridge = null;
let cachedSanctum = null;

async function buildSanctumSceneCache() {
  const showcaseDir = resolve(REPO_ROOT, 'apps/showcase/cluster-lod-sanctum');
  const genDir =
    TIER === '100m'
      ? resolve(process.env.SANCTUM_100M_DIR ?? '/tmp/cluster-lod-sanctum-100m-generated')
      : resolve(showcaseDir, 'assets/generated');
  const [
    { createCompactMeshAssetFromClod, readClodHierarchyStats },
    { SANCTUM_ARCHETYPE_IDS, SANCTUM_MATERIAL_IDS },
    { generateSanctumProceduralPbrSet },
    standardLayout,
    tier100mLayout,
  ] = await Promise.all([
    import(resolve(showcaseDir, 'assets/shared/clod-mesh-helper.ts')),
    import(resolve(showcaseDir, 'assets/shared/sanctum-archetypes.ts')),
    import(resolve(showcaseDir, 'assets/shared/pbr-textures.ts')),
    import(resolve(showcaseDir, 'assets/shared/sanctum-layout.ts')),
    import(resolve(showcaseDir, 'assets/shared/sanctum-100m-tier.ts')),
  ]);
  if (!existsSync(resolve(genDir, `${SANCTUM_ARCHETYPE_IDS[0]}.clod`))) {
    const baker = resolve(
      showcaseDir,
      TIER === '100m' ? 'scripts/bake-cluster-lod-100m.mjs' : 'scripts/bake-cluster-lod.mjs',
    );
    execFileSync(
      process.execPath,
      TIER === '100m' ? [baker, '--if-missing', `--out=${genDir}`] : [baker, '--if-missing'],
      { stdio: 'inherit' },
    );
  }
  const pbrByMat = {};
  for (const matId of SANCTUM_MATERIAL_IDS) {
    pbrByMat[matId] = generateSanctumProceduralPbrSet(matId, 512);
  }
  const meshAssets = {};
  const ordinaryAssets = {};
  const hash = createHash('sha256');
  const hierarchyStats = {};
  for (const archId of SANCTUM_ARCHETYPE_IDS) {
    const bytes = new Uint8Array(readFileSync(resolve(genDir, `${archId}.clod`)));
    hash.update(bytes);
    hierarchyStats[archId] = readClodHierarchyStats(archId, bytes);
    const clodMesh = createCompactMeshAssetFromClod(archId, bytes);
    meshAssets[archId] = clodMesh;
    const { clusterLod: _omit, ...ordinary } = clodMesh;
    ordinaryAssets[archId] = ordinary;
  }
  const instances =
    TIER === '100m' ? tier100mLayout.SANCTUM_100M_INSTANCES : standardLayout.SANCTUM_INSTANCES;
  const getCamera =
    TIER === '100m' ? tier100mLayout.getSanctum100mCamera : standardLayout.getSanctumCamera;
  return {
    pbrByMat,
    meshAssets,
    ordinaryAssets,
    instances,
    getCamera,
    archetypeIds: SANCTUM_ARCHETYPE_IDS,
    materialIds: SANCTUM_MATERIAL_IDS,
    hierarchyStats,
    assetsId: `sanctum-${TIER}-${instances.length}inst-${hash.digest('hex').slice(0, 12)}`,
  };
}

function resolveVariantSpec(variantName, extraClodOpt = {}) {
  switch (variantName) {
    case 'ordinary-gbuffer':
      return {
        label: variantName,
        renderPath: 'deferred',
        compactGbuffer: true,
        visibilityBuffer: false,
        clusterLodEnabled: false,
        manualSegments: false,
        shading: 'CompactDeferred-GBuffer',
        clodOpt: false,
      };
    case 'ordinary-vb':
      return {
        label: variantName,
        renderPath: 'deferred',
        compactGbuffer: true,
        visibilityBuffer: true,
        clusterLodEnabled: false,
        manualSegments: false,
        shading: 'CompactDeferred-VB',
        clodOpt: false,
      };
    case 'clod-gbuffer':
      return {
        label: variantName,
        renderPath: 'deferred',
        compactGbuffer: true,
        visibilityBuffer: false,
        clusterLodEnabled: true,
        manualSegments: false,
        shading: 'CompactDeferred-GBuffer',
        clodOpt: { enabled: true, targetPixelsPerEdge: TARGET_PX, ...extraClodOpt },
      };
    case 'clod-vb':
      return {
        label: variantName,
        renderPath: 'deferred',
        compactGbuffer: true,
        visibilityBuffer: true,
        clusterLodEnabled: true,
        manualSegments: false,
        shading: 'CompactDeferred-VB',
        clodOpt: { enabled: true, targetPixelsPerEdge: TARGET_PX, ...extraClodOpt },
      };
    case 'clod-forward':
      return {
        label: variantName,
        renderPath: 'forward',
        compactGbuffer: false,
        visibilityBuffer: false,
        clusterLodEnabled: true,
        manualSegments: false,
        shading: 'Forward',
        clodOpt: { enabled: true, targetPixelsPerEdge: TARGET_PX, ...extraClodOpt },
      };
    case 'ordinary-forward':
      return {
        label: variantName,
        renderPath: 'forward',
        compactGbuffer: false,
        visibilityBuffer: false,
        clusterLodEnabled: false,
        manualSegments: false,
        shading: 'Forward',
        clodOpt: false,
      };
    case 'manual-8-seg':
      return {
        label: variantName,
        renderPath: 'deferred',
        compactGbuffer: true,
        visibilityBuffer: false,
        clusterLodEnabled: false,
        manualSegments: true,
        shading: 'CompactDeferred-GBuffer',
        clodOpt: false,
      };
    default:
      throw new Error(`Unknown variant: ${variantName}`);
  }
}

const BRIDGE_LENGTH = 120;
const BRIDGE_CURVE_AMP = 10;
const BRIDGE_ARCH_HEIGHT = 8.5;

function bridgeCenterlineAtU(u) {
  const uc = Math.max(0, Math.min(1, u));
  const z = (uc - 0.5) * BRIDGE_LENGTH;
  const x =
    BRIDGE_CURVE_AMP * Math.sin(uc * Math.PI * 1.65 - 0.35) +
    0.22 * BRIDGE_CURVE_AMP * Math.cos(uc * Math.PI * 3.3);
  const y = BRIDGE_ARCH_HEIGHT * Math.sin(Math.PI * uc) * (1 - 0.15 * Math.sin(3 * Math.PI * uc));
  return [x, y, z];
}

const GATE_EXIT = bridgeCenterlineAtU(1.0);
const GATE_CENTER_X = GATE_EXIT[0];
const GATE_WALL_Z = 64;

/**
 * Deterministic 4-segment bridge-to-city-gate camera dolly driven strictly by normalized `t in [0, 1]`.
 *  [0.00..0.25): bridgehead -> walking onto the curved deck with near parapets
 *  [0.25..0.50): mid-bridge crest -> looking down the curved span & flanking aqueducts (near-to-far LOD)
 *  [0.50..0.75): approaching the opaque city wall (courtyard behind wall occluded)
 *  [0.75..1.00]: passing through the city gate portal -> courtyard monuments revealed
 */
function evalBridgeCamera(t) {
  const s = Math.max(0, Math.min(1, t));
  if (s <= 0.72) {
    // Walk along the hero bridge deck centerline from u=0.05 to u=0.98
    const u = 0.05 + (s / 0.72) * 0.93;
    const [cx, cy, cz] = bridgeCenterlineAtU(u);
    const [tx, ty, tz] = bridgeCenterlineAtU(Math.min(1.0, u + 0.14));
    const eye = [cx, cy + 3.6, cz];
    const target = u > 0.85 ? [GATE_CENTER_X, 4.2, GATE_WALL_Z + 18] : [tx, ty + 2.4, tz];
    return { pos: eye, quat: lookAtQuat(eye, target) };
  }
  // Pass cleanly through the city gate portal at (GATE_CENTER_X, z=64) into the courtyard (z=64..102)
  const p = (s - 0.72) / 0.28;
  const z = 58 + p * 44;
  const x = GATE_CENTER_X + Math.sin(p * Math.PI) * 1.2;
  const y = 3.8 + p * 1.4;
  const target = [GATE_CENTER_X + p * 6.0, 4.0, z + 34];
  return { pos: [x, y, z], quat: lookAtQuat([x, y, z], target) };
}

function generateBridgeInstanceTransforms(count) {
  // Deterministic non-intersecting layout:
  // 0: Hero curved bridge at origin (footprint x in [-24, +20], z in [-63, +62])
  // Flanking aqueduct bridges cleanly separated outside |x| >= 46 (never intersecting hero deck!)
  // Courtyard bridge-arches & monuments behind the opaque city wall (z >= 88, separated by 34 units)
  const list = [{ pos: [0, 0, 0], scale: 1.0, yawDeg: 0 }];
  for (let i = 1; i < count; i++) {
    const idx = i - 1;
    if (idx % 3 !== 2) {
      // Flanking aqueduct valleys left and right of the hero canyon (non-overlapping rows)
      const side = idx % 2 === 0 ? -1 : 1;
      const col = Math.floor(idx / 2) % 4;
      const row = Math.floor(idx / 8);
      const scale = 0.42;
      const x = side * (46 + col * 28);
      const z = -95 + row * 68;
      const y = -3.0 + (col % 2) * 1.4;
      list.push({ pos: [x, y, z], scale, yawDeg: side * 8 });
    } else {
      // Courtyard monuments behind the city wall (z >= 96) — occluded before passing the gate!
      const cIdx = Math.floor(idx / 3);
      const col = cIdx % 6;
      const row = Math.floor(cIdx / 6);
      const scale = 0.28;
      const x = GATE_CENTER_X + (col - 2.5) * 24;
      const z = 96 + row * 46;
      list.push({ pos: [x, -0.5, z], scale, yawDeg: (cIdx * 35) % 180 });
    }
  }
  return list;
}

async function createSceneSession(
  variantSpec,
  { enableRhiCapture = false, shadowMapSize = 1024 } = {},
) {
  const rhiRec = enableRhiCapture ? kernelDeviceRecorder() : null;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(
    wasmMod,
    null,
    'webgpu',
    rhiRec ? { gpuDeviceObserver: rhiRec.observer } : undefined,
  );

  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize,
  }).unwrap();

  const assets = new AssetRegistry();
  const world = new World({ assets });
  await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

  world
    .spawn(
      { component: Name, data: { value: 'Atmosphere' } },
      { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Atmosphere, data: { backgroundOnly: false } },
    )
    .unwrap();
  world
    .spawn(
      { component: Name, data: { value: 'Skylight' } },
      { component: Transform, data: { pos: [0, 120, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Skylight, data: { intensity: 0.42 } },
    )
    .unwrap();
  world
    .spawn(
      { component: Name, data: { value: 'Sun' } },
      {
        component: DirectionalLight,
        data: {
          direction: [-0.48, -0.74, 0.47],
          color: [1, 0.93, 0.82],
          intensity: 1.85,
          castShadow: true,
        },
      },
    )
    .unwrap();

  const camEntity = world
    .spawn(
      { component: Name, data: { value: 'MainCamera' } },
      { component: Transform, data: { pos: [0, 8, -64], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Camera, data: perspective({ fov: (52 * Math.PI) / 180, near: 0.25, far: 900 }) },
    )
    .unwrap();

  let setCameraAtFrame;
  let assetsId;
  let totalVirtualTriangles = 0;

  if (SCENE === 'bridge') {
    cachedBridge ??= buildBridgeSceneCache();
    assetsId = cachedBridge.assetsId;
    const stoneMat = assets
      .create(
        Materials.standard({ baseColor: [0.36, 0.31, 0.25, 1], roughness: 0.86, metallic: 0.04 }),
      )
      .unwrap();
    const wallMat = assets
      .create(
        Materials.standard({ baseColor: [0.22, 0.2, 0.18, 1], roughness: 0.9, metallic: 0.05 }),
      )
      .unwrap();

    const transforms = generateBridgeInstanceTransforms(INSTANCES);
    if (variantSpec.manualSegments) {
      const segHandles = cachedBridge.manualSegments.map((m) => assets.create(m).unwrap());
      for (let i = 0; i < transforms.length; i++) {
        const tf = transforms[i];
        const q = cameraQuatFromYawPitch(tf.yawDeg, 0);
        for (let s = 0; s < segHandles.length; s++) {
          world
            .spawn(
              { component: Name, data: { value: `Bridge-${i}-S${s}` } },
              {
                component: Transform,
                data: { pos: tf.pos, quat: q, scale: [tf.scale, tf.scale, tf.scale] },
              },
              { component: MeshFilter, data: { assetHandle: segHandles[s] } },
              { component: MeshRenderer, data: { materials: [stoneMat] } },
            )
            .unwrap();
        }
      }
    } else {
      const bridgeHandle = assets
        .create(
          variantSpec.clusterLodEnabled ? cachedBridge.bridgeWithClod : cachedBridge.bridgeMesh,
        )
        .unwrap();
      for (let i = 0; i < transforms.length; i++) {
        const tf = transforms[i];
        const q = cameraQuatFromYawPitch(tf.yawDeg, 0);
        world
          .spawn(
            { component: Name, data: { value: `Bridge-${i}` } },
            {
              component: Transform,
              data: { pos: tf.pos, quat: q, scale: [tf.scale, tf.scale, tf.scale] },
            },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [stoneMat] } },
          )
          .unwrap();
      }
    }
    totalVirtualTriangles = transforms.length * cachedBridge.sourceTrianglesPerInstance;

    // Opaque city wall & gate portal aligned to hero bridge exit at (GATE_CENTER_X, z = GATE_WALL_Z)
    const wlH = assets.create(cachedBridge.wallLeftMesh).unwrap();
    const wrH = assets.create(cachedBridge.wallRightMesh).unwrap();
    const glH = assets.create(cachedBridge.gateLintelMesh).unwrap();
    for (const [label, h, pos] of [
      ['CityWallLeft', wlH, [GATE_CENTER_X - 21, 10, GATE_WALL_Z]],
      ['CityWallRight', wrH, [GATE_CENTER_X + 21, 10, GATE_WALL_Z]],
      ['CityGateLintel', glH, [GATE_CENTER_X, 17, GATE_WALL_Z]],
    ]) {
      world
        .spawn(
          { component: Name, data: { value: label } },
          { component: Transform, data: { pos, quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: h } },
          { component: MeshRenderer, data: { materials: [wallMat] } },
        )
        .unwrap();
    }

    setCameraAtFrame = (frameIndex, totalFrames) => {
      const t = (frameIndex % Math.max(1, totalFrames)) / Math.max(1, totalFrames);
      const pose = evalBridgeCamera(t);
      world
        .set(camEntity, Transform, { pos: pose.pos, quat: pose.quat, scale: [1, 1, 1] })
        .unwrap();
      world.update(1 / 60).unwrap();
      return pose.pos;
    };
  } else if (SCENE === 'sanctum') {
    cachedSanctum ??= await buildSanctumSceneCache();
    assetsId = cachedSanctum.assetsId;
    const matHandles = {};
    for (const matId of cachedSanctum.materialIds) {
      const pbr = cachedSanctum.pbrByMat[matId];
      const albedoTex = assets
        .create({
          kind: 'texture',
          format: 'rgba8unorm-srgb',
          colorSpace: 'srgb',
          data: pbr.albedo,
          shape: { viewDimension: '2d', extent: { width: pbr.size, height: pbr.size } },
          mips: { kind: 'generate' },
        })
        .unwrap();
      matHandles[matId] = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.72,
            metallic: 0.08,
            baseColorTexture: albedoTex,
          }),
        )
        .unwrap();
    }
    const meshHandles = {};
    for (const archId of cachedSanctum.archetypeIds) {
      const src = variantSpec.clusterLodEnabled
        ? cachedSanctum.meshAssets[archId]
        : cachedSanctum.ordinaryAssets[archId];
      meshHandles[archId] = assets.create(src).unwrap();
    }
    for (const inst of cachedSanctum.instances) {
      const s = inst.uniformScale ?? 1;
      world
        .spawn(
          { component: Name, data: { value: inst.id } },
          {
            component: Transform,
            data: { pos: [...inst.position], quat: [...inst.rotationQuat], scale: [s, s, s] },
          },
          { component: MeshFilter, data: { assetHandle: meshHandles[inst.archetypeId] } },
          { component: MeshRenderer, data: { materials: [matHandles[inst.materialId]] } },
        )
        .unwrap();
      totalVirtualTriangles += cachedSanctum.hierarchyStats[inst.archetypeId].finestTriangles;
    }
    setCameraAtFrame = (frameIndex, totalFrames) => {
      const base = cachedSanctum.getCamera('grand-vista');
      const u = (frameIndex % Math.max(1, totalFrames)) / Math.max(1, totalFrames);
      // Real deterministic dolly advancing down the canyon colonnade with lateral sway & gentle yaw
      const swayX = Math.sin(u * Math.PI * 2) * 3.5;
      const swayY = Math.sin(u * Math.PI) * 1.6;
      const pushZ = -u * 38.0;
      const yawOffset = Math.sin(u * Math.PI * 2) * 5.0;
      const pos = [base.position[0] + swayX, base.position[1] + swayY, base.position[2] + pushZ];
      world
        .set(camEntity, Transform, {
          pos,
          quat: cameraQuatFromYawPitch(base.yawDeg + yawOffset, base.pitchDeg),
          scale: [1, 1, 1],
        })
        .unwrap();
      world.update(1 / 60).unwrap();
      return pos;
    };
  } else {
    throw new Error(`Unsupported --scene=${SCENE} (expected bridge or sanctum)`);
  }

  world.update(1 / 60).unwrap();
  host.setViewportOutputMode('lit');
  const renderOpts = {
    width: WIDTH,
    height: HEIGHT,
    renderPath: variantSpec.renderPath,
    compactGbuffer: variantSpec.compactGbuffer,
    visibilityBuffer: variantSpec.visibilityBuffer,
    clusterLod: variantSpec.clodOpt,
    deltaSeconds: 1 / 60,
  };

  let ticketCounter = 0;
  return {
    kernel,
    host,
    world,
    rhiRec,
    assetsId,
    totalVirtualTriangles,
    renderOpts,
    setCameraAtFrame,
    renderFrame(frameIndex, totalFrames, withReadback = false) {
      const cameraPos = setCameraAtFrame(frameIndex, totalFrames);
      const ticket = withReadback ? ++ticketCounter : undefined;
      host
        .renderWorld(world, {
          ...renderOpts,
          elapsedSeconds: (frameIndex + 1) / 60,
          ...(ticket !== undefined ? { readbackTicketId: ticket } : {}),
        })
        .unwrap();
      return { ticket, cameraPos };
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

function analyzeRgbaImage(pixels) {
  let lumaSum = 0;
  let nonSky = 0;
  let magentaFallback = 0;
  let overexposed = 0;
  const totalPixels = pixels.length / 4;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (r >= 252 && g >= 252 && b >= 252) overexposed++;
    if (r > 235 && g < 25 && b > 235) magentaFallback++;
    if (!(b > r + 28 && b > 140)) nonSky++;
  }
  return {
    pixels: totalPixels,
    meanLuma: Number((lumaSum / Math.max(1, totalPixels)).toFixed(2)),
    foregroundCoveragePct: Number(((nonSky / Math.max(1, totalPixels)) * 100).toFixed(2)),
    overexposedPct: Number(((overexposed / Math.max(1, totalPixels)) * 100).toFixed(2)),
    magentaFallbackPixels: magentaFallback,
  };
}

function diffRgbaImages(a, b) {
  const n = Math.min(a.length, b.length) / 4;
  let absSum = 0;
  let sqSum = 0;
  let diffPixels = 0;
  for (let i = 0; i < n * 4; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    const d = (dr + dg + db) / 3;
    absSum += d;
    sqSum += (dr * dr + dg * dg + db * db) / 3;
    if (d > 4) diffPixels++;
  }
  const mae = absSum / Math.max(1, n);
  const mse = sqSum / Math.max(1, n);
  const psnr = mse > 1e-9 ? 10 * Math.log10((255 * 255) / mse) : 99.99;
  return {
    mae: Number(mae.toFixed(3)),
    psnrDb: Number(psnr.toFixed(2)),
    changedPixelPct: Number(((diffPixels / Math.max(1, n)) * 100).toFixed(2)),
  };
}

function ordinaryRefVariantFor(variantName) {
  if (variantName === 'clod-gbuffer') return 'ordinary-gbuffer';
  if (variantName === 'clod-vb') return 'ordinary-vb';
  if (variantName === 'clod-forward') return 'ordinary-forward';
  return null;
}

function buildContext(variantSpec, changeLabel) {
  return {
    device: `${adapterLabel} (${cpus()[0]?.model ?? 'CPU'})`.slice(0, 290),
    os: `${platform()} ${release()}`,
    backend: 'WebGPU (Dawn)',
    host: 'Local-Node',
    workers: '0',
    resolution: `${WIDTH}x${HEIGHT}`,
    scene: SCENE === 'bridge' ? `bridge-corridor-${INSTANCES}inst` : `sanctum-${TIER}`,
    assets:
      SCENE === 'bridge'
        ? (cachedBridge?.assetsId ?? 'bridge')
        : (cachedSanctum?.assetsId ?? 'sanctum'),
    trajectory:
      SCENE === 'bridge' ? 'bridgehead-railing-lod-wall-gate-v1' : 'sanctum-grand-vista-dolly-v1',
    quality: `targetPx=${TARGET_PX}`,
    views: 'main+csm',
    shading: variantSpec.shading,
    change: changeLabel,
  };
}

async function renderVerifyReferenceFrames(refVariantName, keyframeTs, totalSpan) {
  const refPixelsByKf = [];
  if (refVariantName === null) return refPixelsByKf;
  const refSpec = resolveVariantSpec(refVariantName, {});
  const refSession = await createSceneSession(refSpec, { enableRhiCapture: false });
  try {
    for (let w = 0; w < 2; w++) refSession.renderFrame(w, totalSpan, false);
    await refSession.kernel.onSubmittedWorkDone();
    for (let k = 0; k < keyframeTs.length; k++) {
      const fIdx = Math.round(keyframeTs[k] * totalSpan);
      const { ticket } = refSession.renderFrame(fIdx, totalSpan, true);
      const img = (await refSession.host.readbackTicket(ticket)).unwrap();
      const copy = new Uint8Array(img.pixels);
      refPixelsByKf.push(copy);
      writeFileSync(
        join(OUT_DIR, `verify-ref-${SCENE}-${refVariantName}-kf${k}.png`),
        encodePng(WIDTH, HEIGHT, copy),
      );
    }
  } finally {
    refSession.dispose();
  }
  return refPixelsByKf;
}

function evaluateVerifyKeyframeGpuParity(clusterLodEnabled, diag, gpuCounters) {
  const cpuPrimary = diag?.views.find((v) => !v.isShadow);
  const gpuPrimary = gpuCounters?.views.find((v) => !v.isShadow);
  if (!clusterLodEnabled) {
    return {
      cpuPrimary,
      gpuMatchesExactCpu: true,
      gpuMatchesVisibilityBound: true,
      gpuMatchesCpu: true,
    };
  }
  const hasBoth = gpuPrimary !== undefined && cpuPrimary !== undefined;
  const noFallback = hasBoth && gpuPrimary.fallbackInstances === 0;
  const gpuMatchesExactCpu =
    noFallback &&
    gpuPrimary.selectedClusters === cpuPrimary.selectedClusters &&
    gpuPrimary.emittedTriangles === cpuPrimary.submittedTriangles;
  const gpuMatchesVisibilityBound =
    noFallback &&
    gpuPrimary.emittedTriangles > 0 &&
    gpuPrimary.emittedTriangles <= cpuPrimary.submittedTriangles;
  const isExactCpuMode =
    diag?.counterSource === 'cpu-estimate' && diag?.gpuTraversalMode !== 'hierarchy-frustum';
  return {
    cpuPrimary,
    gpuMatchesExactCpu,
    gpuMatchesVisibilityBound,
    gpuMatchesCpu: isExactCpuMode ? gpuMatchesExactCpu : gpuMatchesVisibilityBound,
  };
}

function summarizeVerifyCpuDiagnostics(diag, cpuPrimary) {
  if (!diag) return null;
  return {
    counterSource: diag.counterSource,
    gpuTimingAvailable: diag.gpuTimingAvailable,
    gpuSelectMs: diag.gpuSelectMs,
    staticAssetBufferBytes: diag.staticAssetBufferBytes,
    activeDynamicBufferBytes: diag.activeDynamicBufferBytes,
    peakDynamicBufferBytes: diag.peakDynamicBufferBytes,
    admittedInstances: diag.admittedInstances,
    rejectedInstances: diag.rejectedInstances,
    fallbackCount: diag.fallbackCount,
    primarySelectedClusters: cpuPrimary?.selectedClusters ?? 0,
    primarySubmittedTriangles: cpuPrimary?.submittedTriangles ?? 0,
    totalSubmittedTriangles: diag.submittedTriangles,
    cpuCutEvalMs: diag.cpuCutEvalMs,
    cpuPrepareMs: diag.cpuPrepareMs,
  };
}

async function captureAndAnalyzeVerifyRhi(session, variantName, optTag, totalSpan) {
  if (!session.rhiRec) return null;
  const capPromise = session.rhiRec.recorder.captureFrame();
  (await session.rhiRec.recorder.frameBoundary()).unwrap();
  session.renderFrame(Math.round(0.38 * totalSpan), totalSpan, false);
  (await session.rhiRec.recorder.frameBoundary()).unwrap();
  const encoded = (await capPromise).unwrap();
  const tapeFile = `capture-${SCENE}-${variantName}${optTag}.rhitape`;
  writeFileSync(join(OUT_DIR, tapeFile), encoded.bytes);
  const tapeDigest = createHash('sha256').update(encoded.bytes).digest('hex').slice(0, 16);
  const model = buildFrameModel(decodeTape(encoded.bytes).unwrap());
  const summary = summarizeFrame(model);
  const passes = summarizePasses(model);
  let clodSelectDispatches = 0;
  let totalComputeDispatches = 0;
  let indirectDraws = 0;
  for (const p of passes) {
    const d =
      (p.workCounts.dispatchWorkgroups ?? 0) + (p.workCounts.dispatchWorkgroupsIndirect ?? 0);
    totalComputeDispatches += d;
    if (p.label === 'cluster-lod-select') clodSelectDispatches += d;
    indirectDraws += (p.workCounts.drawIndexedIndirect ?? 0) + (p.workCounts.drawIndirect ?? 0);
  }
  return {
    tapeFile,
    tapeBytes: encoded.bytes.byteLength,
    tapeDigest,
    passCount: passes.length,
    totalComputeDispatches,
    clodSelectDispatches,
    indirectDraws,
    summary,
    passes: passes.map((p) => ({
      index: p.index,
      kind: p.kind,
      label: p.label,
      workCounts: p.workCounts,
    })),
  };
}

async function runVerify(variantName, clodExtra = {}) {
  const spec = resolveVariantSpec(variantName, clodExtra);
  const refVariantName = ordinaryRefVariantFor(variantName);
  const keyframeTs = [0.08, 0.36, 0.64, 0.88];
  const totalSpan = 300;
  const refPixelsByKf = await renderVerifyReferenceFrames(refVariantName, keyframeTs, totalSpan);

  const optKeys = Object.keys(clodExtra).sort();
  const optTag =
    optKeys.length > 0
      ? `-${createHash('sha256').update(JSON.stringify(clodExtra, optKeys)).digest('hex').slice(0, 8)}`
      : '';
  const session = await createSceneSession(spec, { enableRhiCapture: !SKIP_RHI });
  const keyframes = [];
  const rawPixelsByKf = [];
  try {
    for (let w = 0; w < 2; w++) {
      session.renderFrame(w, totalSpan, false);
      if (session.rhiRec) (await session.rhiRec.recorder.frameBoundary()).unwrap();
    }
    await session.kernel.onSubmittedWorkDone();

    for (let k = 0; k < keyframeTs.length; k++) {
      const fIdx = Math.round(keyframeTs[k] * totalSpan);
      const { ticket, cameraPos } = session.renderFrame(fIdx, totalSpan, true);
      const img = (await session.host.readbackTicket(ticket)).unwrap();
      if (session.rhiRec) (await session.rhiRec.recorder.frameBoundary()).unwrap();
      const diag = session.host.getClusterLodDiagnostics();
      const gpuCounters = spec.clusterLodEnabled
        ? await session.host.readClusterLodGpuCounters()
        : undefined;
      const pixelsCopy = new Uint8Array(img.pixels);
      rawPixelsByKf.push(pixelsCopy);
      const pngName = `verify-${SCENE}-${variantName}${optTag}-kf${k}.png`;
      writeFileSync(join(OUT_DIR, pngName), encodePng(WIDTH, HEIGHT, pixelsCopy));

      const parity = evaluateVerifyKeyframeGpuParity(spec.clusterLodEnabled, diag, gpuCounters);
      keyframes.push({
        keyframe: k,
        t: keyframeTs[k],
        cameraPos: cameraPos.map((v) => Number(v.toFixed(3))),
        png: pngName,
        pixelSha256: createHash('sha256').update(pixelsCopy).digest('hex').slice(0, 16),
        image: analyzeRgbaImage(pixelsCopy),
        referenceVariant: refVariantName,
        referenceDiff:
          refPixelsByKf[k] !== undefined ? diffRgbaImages(pixelsCopy, refPixelsByKf[k]) : null,
        prevKeyframeDiff: k > 0 ? diffRgbaImages(pixelsCopy, rawPixelsByKf[k - 1]) : null,
        cpuDiagnostics: summarizeVerifyCpuDiagnostics(diag, parity.cpuPrimary),
        gpuReadback: gpuCounters ?? null,
        gpuMatchesExactCpu: parity.gpuMatchesExactCpu,
        gpuMatchesVisibilityBound: parity.gpuMatchesVisibilityBound,
        gpuMatchesCpu: parity.gpuMatchesCpu,
      });
    }

    const rhiAnalysis = await captureAndAnalyzeVerifyRhi(session, variantName, optTag, totalSpan);
    const distinctPixelHashes = new Set(keyframes.map((kf) => kf.pixelSha256)).size;
    const motionVerified =
      distinctPixelHashes === keyframes.length &&
      keyframes.slice(1).every((kf) => (kf.prevKeyframeDiff?.mae ?? 0) > 1.0);
    const qualityPassed =
      motionVerified &&
      keyframes.every(
        (kf) =>
          kf.image.magentaFallbackPixels === 0 &&
          kf.image.foregroundCoveragePct > 1 &&
          kf.image.overexposedPct <= 35 &&
          kf.gpuMatchesCpu &&
          (kf.referenceDiff === null || kf.referenceDiff.mae <= 16),
      );
    const variantLabel = `${variantName}${optKeys.length > 0 ? `:${JSON.stringify(clodExtra)}` : ''}`;
    const ctx = buildContext(spec, 'verify');
    const payload = {
      mode: 'verify',
      build: BUILD_ID,
      scene: SCENE,
      sceneId: ctx.scene,
      assets: ctx.assets,
      targetPx: TARGET_PX,
      views: ctx.views,
      shading: ctx.shading,
      variant: variantLabel,
      resolution: `${WIDTH}x${HEIGHT}`,
      totalVirtualTriangles: session.totalVirtualTriangles,
      distinctPixelHashes,
      motionVerified,
      qualityPassed,
      keyframes,
      rhiAnalysis,
    };
    const proofDigest = createHash('sha256')
      .update(JSON.stringify({ build: BUILD_ID, scene: SCENE, variant: variantLabel, keyframes }))
      .digest('hex')
      .slice(0, 16);
    payload.proof = `verify:${SCENE}:${variantName}${optTag}:${proofDigest}`;
    const outPath = join(OUT_DIR, `verify-${SCENE}-${variantName}${optTag}.json`);
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          outPath,
          proof: payload.proof,
          qualityPassed,
          keyframes: keyframes.map((k) => ({
            kf: k.keyframe,
            covPct: k.image.foregroundCoveragePct,
            luma: k.image.meanLuma,
            cpuTris: k.cpuDiagnostics?.primarySubmittedTriangles,
            gpuTris: k.gpuReadback?.views.find((v) => !v.isShadow)?.emittedTriangles,
            gpuMatchesCpu: k.gpuMatchesCpu,
          })),
          rhiPasses: rhiAnalysis?.passCount ?? null,
          clodSelectDispatches: rhiAnalysis?.clodSelectDispatches ?? null,
        },
        null,
        2,
      ),
    );
    return payload;
  } finally {
    session.dispose();
  }
}

async function ensureSceneCache() {
  if (SCENE === 'bridge') {
    cachedBridge ??= buildBridgeSceneCache();
  } else if (SCENE === 'sanctum') {
    cachedSanctum ??= await buildSanctumSceneCache();
  }
}

async function resolveVerifiedProof(variantName, clodExtra, explicitProofPath) {
  await ensureSceneCache();
  const spec = resolveVariantSpec(variantName, clodExtra);
  const variantLabel = `${variantName}${Object.keys(clodExtra).length > 0 ? `:${JSON.stringify(clodExtra)}` : ''}`;
  let proofObj;
  if (explicitProofPath) {
    if (!existsSync(explicitProofPath)) {
      return {
        ok: false,
        proof: '',
        reasons: [`proof-file-not-found:${explicitProofPath}`],
      };
    }
    proofObj = JSON.parse(readFileSync(explicitProofPath, 'utf8'));
  } else {
    // Run each side's verify pass in an isolated fresh process so A and B share identical cold state.
    const optKeys = Object.keys(clodExtra).sort();
    const optTag =
      optKeys.length > 0
        ? `-${createHash('sha256').update(JSON.stringify(clodExtra, optKeys)).digest('hex').slice(0, 8)}`
        : '';
    const verifyOutPath = join(OUT_DIR, `verify-${SCENE}-${variantName}${optTag}.json`);
    const childArgs = [
      fileURLToPath(import.meta.url),
      `--scene=${SCENE}`,
      `--tier=${TIER}`,
      `--instances=${INSTANCES}`,
      `--width=${WIDTH}`,
      `--height=${HEIGHT}`,
      `--target-px=${TARGET_PX}`,
      '--mode=verify',
      `--variant=${variantName}`,
      `--out-dir=${OUT_DIR}`,
    ];
    if (SKIP_RHI) childArgs.push('--skip-rhi');
    if (optKeys.length > 0) childArgs.push(`--clod-opt-a=${JSON.stringify(clodExtra)}`);
    execFileSync(process.execPath, childArgs, { stdio: 'inherit' });
    proofObj = JSON.parse(readFileSync(verifyOutPath, 'utf8'));
  }
  const ctx = buildContext(spec, 'verify');
  return validateVerifyProof(proofObj, {
    build: BUILD_ID,
    scene: SCENE,
    sceneId: ctx.scene,
    assets: ctx.assets,
    targetPx: TARGET_PX,
    views: ctx.views,
    shading: ctx.shading,
    variant: variantLabel,
    resolution: `${WIDTH}x${HEIGHT}`,
  });
}

async function openMeasureHost(variantName, clodExtra, side, _index, changeLabel, proofCheck) {
  const spec = resolveVariantSpec(variantName, clodExtra);
  const session = await createSceneSession(spec, { enableRhiCapture: false });
  const totalSpan = WARMUP + FRAMES + 1;
  // Never mask differing shading paths across A/B: each window records its true context.
  const context = buildContext(spec, changeLabel);
  const variantLabel = `${variantName}${Object.keys(clodExtra).length > 0 ? `:${JSON.stringify(clodExtra)}` : ''}`;
  return {
    metadata: {
      side,
      context,
      build: BUILD_ID,
      variant: variantLabel,
      valid: proofCheck.ok,
      invalidReasons: proofCheck.ok ? [] : [...proofCheck.reasons],
      proof: proofCheck.proof,
      qualityPassed: proofCheck.ok,
      capture: false,
      readback: false,
    },
    submit(i) {
      session.renderFrame(i, totalSpan, false);
      return session.kernel.onSubmittedWorkDone();
    },
    diagnostics() {
      // Strictly return real Cluster LOD diagnostics; missing diagnostics reject normal A/B.
      return session.host.getClusterLodDiagnostics();
    },
    close() {
      session.dispose();
    },
  };
}

async function runAA() {
  const proofCheck = await resolveVerifiedProof(VARIANT, CLOD_OPT_A, PROOF_A);
  const windows = [];
  for (let i = 0; i < 2; i++) {
    const host = await openMeasureHost(
      VARIANT,
      CLOD_OPT_A,
      'A',
      i,
      `repeat-aa:${VARIANT}`,
      proofCheck,
    );
    try {
      windows.push({
        ...(await measureWindow(host, { warmup: WARMUP, frames: FRAMES, inFlight: IN_FLIGHT })),
        side: 'A',
      });
    } finally {
      host.close();
    }
  }
  const rawPath = join(OUT_DIR, `aa-${SCENE}-${VARIANT}-raw.json`);
  writeFileSync(
    rawPath,
    `${JSON.stringify({ format: 'geometry-ab/1', source: 'live', windows }, null, 2)}\n`,
  );
  const summary = summarizeRepeatControl(windows);
  const repPath = join(OUT_DIR, `aa-${SCENE}-${VARIANT}-report.json`);
  writeFileSync(
    repPath,
    `${JSON.stringify({ build: BUILD_ID, variant: VARIANT, ...summary }, null, 2)}\n`,
  );
  console.log(JSON.stringify({ rawPath, repPath, ...summary }, null, 2));
}

async function runAB() {
  const specA = resolveVariantSpec(VARIANT_A, CLOD_OPT_A);
  const specB = resolveVariantSpec(VARIANT_B, CLOD_OPT_B);
  if (specA.shading !== specB.shading) {
    throw new Error(
      `--mode=ab requires matched shading paths (got --variant-a=${VARIANT_A} [${specA.shading}] vs --variant-b=${VARIANT_B} [${specB.shading}]). Compare options within one shading path (e.g. --variant-a=clod-gbuffer --variant-b=clod-gbuffer --clod-opt-a='{"gpuTraversalMode":"flat"}' --clod-opt-b='{"gpuTraversalMode":"hierarchy-frustum"}').`,
    );
  }
  const proofCheckA = await resolveVerifiedProof(VARIANT_A, CLOD_OPT_A, PROOF_A);
  const proofCheckB = await resolveVerifiedProof(VARIANT_B, CLOD_OPT_B, PROOF_B);
  const raw = await collect(
    async (side, index) =>
      openMeasureHost(
        side === 'A' ? VARIANT_A : VARIANT_B,
        side === 'A' ? CLOD_OPT_A : CLOD_OPT_B,
        side,
        index,
        CHANGE_LABEL,
        side === 'A' ? proofCheckA : proofCheckB,
      ),
    { warmup: WARMUP, frames: FRAMES, inFlight: IN_FLIGHT },
  );
  const slug = CHANGE_LABEL.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const rawPath = join(OUT_DIR, `ab-${SCENE}-${slug}-raw.json`);
  // Always persist raw windows first (including failed/invalid windows) before analyse() validation.
  writeFileSync(rawPath, `${JSON.stringify(raw, null, 2)}\n`);
  const report = analyse(raw);
  const repPath = join(OUT_DIR, `ab-${SCENE}-${slug}-report.json`);
  writeFileSync(repPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        rawPath,
        repPath,
        verdict: report.verdict,
        p50: report.metrics.p50,
        p95: report.metrics.p95,
        p99: report.metrics.p99,
        mean: report.metrics.mean,
        cpu: report.metrics.cpu,
        peak: report.metrics.peak,
        triangles: report.metrics.triangles,
      },
      null,
      2,
    ),
  );
}

async function runControls() {
  const variants =
    SCENE === 'bridge'
      ? [
          'ordinary-gbuffer',
          'ordinary-vb',
          'clod-gbuffer',
          'clod-vb',
          'clod-forward',
          'ordinary-forward',
          'manual-8-seg',
        ]
      : ['ordinary-gbuffer', 'ordinary-vb', 'clod-gbuffer', 'clod-vb', 'clod-forward'];
  const results = [];
  for (const v of variants) {
    const spec = resolveVariantSpec(v, {});
    const session = await createSceneSession(spec, { enableRhiCapture: false });
    const totalSpan = WARMUP + FRAMES + 1;
    let stats;
    try {
      stats = await measureControlWindow(
        {
          submit(i) {
            session.renderFrame(i, totalSpan, false);
            return session.kernel.onSubmittedWorkDone();
          },
          diagnostics() {
            return session.host.getClusterLodDiagnostics();
          },
        },
        { warmup: WARMUP, frames: FRAMES, inFlight: IN_FLIGHT },
      );
    } finally {
      session.dispose();
    }
    results.push({
      variant: v,
      shading: spec.shading,
      clusterLodEnabled: spec.clusterLodEnabled,
      build: BUILD_ID,
      scene: SCENE,
      resolution: `${WIDTH}x${HEIGHT}`,
      sceneSourceTriangles: Math.round(session.totalVirtualTriangles),
      ...stats,
      p50Ms: stats.p50Ms !== null ? Number(stats.p50Ms.toFixed(4)) : null,
      p95Ms: stats.p95Ms !== null ? Number(stats.p95Ms.toFixed(4)) : null,
      p99Ms: stats.p99Ms !== null ? Number(stats.p99Ms.toFixed(4)) : null,
      meanMs: stats.meanMs !== null ? Number(stats.meanMs.toFixed(4)) : null,
      cpuCutEvalP50Ms:
        stats.cpuCutEvalP50Ms !== null ? Number(stats.cpuCutEvalP50Ms.toFixed(4)) : null,
    });
  }
  const outPath = join(OUT_DIR, `controls-${SCENE}.json`);
  writeFileSync(
    outPath,
    `${JSON.stringify({ build: BUILD_ID, scene: SCENE, results }, null, 2)}\n`,
  );
  console.log(JSON.stringify({ outPath, results }, null, 2));
}

if (MODE === 'verify') {
  await runVerify(VARIANT, CLOD_OPT_A);
} else if (MODE === 'aa') {
  await runAA();
} else if (MODE === 'ab') {
  await runAB();
} else if (MODE === 'controls') {
  await runControls();
} else {
  throw new Error(`Unknown --mode=${MODE} (expected verify | aa | ab | controls)`);
}
