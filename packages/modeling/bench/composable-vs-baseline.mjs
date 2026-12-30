#!/usr/bin/env node
// Gate A benchmark: 3-way rotating-parameter comparison across:
//   1) composable-ts : @forgeax/engine-modeling composable Solid API on unified modeling_kernel.wasm
//   2) legacy-model  : @forgeax/engine-modeling stateful model()/sel on unified modeling_kernel.wasm
//   3) ts-geometry   : @forgeax/engine-geometry pure-TS builders (CSG/bevel/shell marked unsupported)
//
// Usage:
//   node --expose-gc packages/modeling/bench/composable-vs-baseline.mjs \
//     [--out /tmp/forgeax-composable-bench/composable-bench-3way.json] \
//     [--html /tmp/forgeax-composable-bench/composable-bench-3way.html] \
//     [--runs 20] [--heavy-runs 5] [--warmup 3] [--skip-legacy] [--skip-regressions]
//
// Output files are required to live outside the repository checkout.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { PerformanceObserver } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../..');
const CORE_WASM_PATH = resolve(REPO_ROOT, 'packages/modeling-kernel/pkg/modeling_kernel.wasm');
const FULL_WASM_PATH = resolve(REPO_ROOT, 'packages/modeling-kernel/pkg/modeling_kernel.wasm');
const WASM_SOLID_NODE = resolve(REPO_ROOT, 'packages/modeling-kernel/wasm-node.mjs');
const WASM_FULL_NODE = resolve(REPO_ROOT, 'packages/modeling-kernel/wasm-node.mjs');
const MODELING_DIST = resolve(REPO_ROOT, 'packages/modeling/dist/index.mjs');
const MODELING_EDIT_DIST = resolve(REPO_ROOT, 'packages/modeling/dist/edit/index.mjs');
const GEOMETRY_DIST = resolve(REPO_ROOT, 'packages/geometry/dist/index.mjs');
const WASM_STATE_KEY = Symbol.for('@forgeax/modeling-kernel.wasmState');
const BENCH_SHARP_ANGLE_DEG = 35;

const SOLID_DIR = Object.freeze({
  TOP: 1 << 0,
  BOTTOM: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  FRONT: 1 << 4,
  BACK: 1 << 5,
  SIDES: 1 << 6,
  VERTICAL: 1 << 7,
  ALL: 1 << 8,
  SHARP_ONLY: 1 << 9,
});
const SOLID_FLAG_CONSUME = 1 << 0;
const CSG_CUT = 1;
const NORMAL_WEIGHTED = 2;
const UV_AUTO = 0;
const UV_LSCM = 1;

function parseArgs(argv) {
  const opts = {
    out: resolve(tmpdir(), 'forgeax-composable-bench/composable-bench-3way.json'),
    html: undefined,
    runs: 20,
    heavyRuns: 5,
    warmup: 3,
    skipLegacy: false,
    skipRegressions: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--out') opts.out = resolve(next());
    else if (arg === '--html') opts.html = resolve(next());
    else if (arg === '--runs') opts.runs = Math.max(1, Number(next()));
    else if (arg === '--heavy-runs') opts.heavyRuns = Math.max(1, Number(next()));
    else if (arg === '--warmup') opts.warmup = Math.max(0, Number(next()));
    else if (arg === '--skip-legacy') opts.skipLegacy = true;
    else if (arg === '--skip-regressions') opts.skipRegressions = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  assertOutsideRepo(opts.out, '--out');
  if (opts.html !== undefined) assertOutsideRepo(opts.html, '--html');
  return opts;
}

function assertOutsideRepo(target, flag) {
  const rel = relative(REPO_ROOT, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error(`${flag} must write outside the repository checkout: ${target}`);
  }
}

function threadCpuMs() {
  const fn = process.threadCpuUsage;
  if (typeof fn !== 'function') return undefined;
  const u = fn.call(process);
  return (u.user + u.system) / 1000;
}

function round(x, digits = 3) {
  return Math.round(x * 10 ** digits) / 10 ** digits;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function summarizeMs(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    min: round(sorted[0] ?? 0),
    p50: round(quantile(sorted, 0.5)),
    p90: round(quantile(sorted, 0.9)),
    p95: round(quantile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

const ALLOC_OR_SCOPE_EXPORTS = new Set([
  'mk_solid_scope_push',
  'mk_solid_scope_pop',
  'mk_solid_drop',
  'mk_solid_clone',
  'mk_solid_live_count',
  'mk_mesh_create',
  'mk_mesh_dispose',
  'mk_mesh_clone',
  'mk_live_meshes',
  'mk_live_builders',
  'mk_live_images',
  'mk_live_surfaces',
  'mk_live_correspondences',
  'mk_scratch_ensure',
]);

const EXPORT_EXPORTS = new Set(['mk_solid_export_render', 'mk_mesh_build_render']);

const QUERY_EXPORTS = new Set([
  'mk_solid_inspect',
  'mk_solid_grounded',
  'mk_solid_clearance',
  'mk_solid_almost_touch',
  'mk_mesh_counts',
  'mk_mesh_soa_ptrs',
  'mk_mesh_channel_ptrs',
]);

function classifyFfi(name) {
  if (ALLOC_OR_SCOPE_EXPORTS.has(name)) return 'allocOrScope';
  if (name.startsWith('mk_last_error_')) return 'error';
  if (name.includes('_built_')) return 'meta';
  if (EXPORT_EXPORTS.has(name)) return 'export';
  if (QUERY_EXPORTS.has(name)) return 'query';
  if (name.startsWith('mk_solid_') || name.startsWith('mk_mesh_')) return 'op';
  return 'other';
}

function createFfiMeter(rawExports) {
  const resetState = () => ({
    totalCalls: 0,
    scratchRequestedBytes: 0,
    bytesIn: 0,
    bytesOut: 0,
    byCategory: {
      allocOrScope: 0,
      op: 0,
      query: 0,
      export: 0,
      meta: 0,
      error: 0,
      other: 0,
    },
    peakMemoryBytes: rawExports.memory?.buffer.byteLength ?? 0,
  });
  let state = resetState();

  const proxy = new Proxy(rawExports, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      if (!prop.startsWith('mk_')) return value;
      const category = classifyFfi(prop);
      return (...args) => {
        state.totalCalls += 1;
        state.byCategory[category] += 1;
        if (prop === 'mk_scratch_ensure' && typeof args[0] === 'number') {
          state.scratchRequestedBytes += args[0];
        }
        const result = value.apply(target, args);
        const curMem = target.memory?.buffer.byteLength ?? 0;
        if (curMem > state.peakMemoryBytes) state.peakMemoryBytes = curMem;
        return result;
      };
    },
  });

  return {
    proxy,
    reset() {
      state = resetState();
    },
    recordBytesIn(bytes) {
      state.bytesIn += bytes;
    },
    recordBytesOut(bytes) {
      state.bytesOut += bytes;
    },
    sampleMemory() {
      const curMem = rawExports.memory?.buffer.byteLength ?? 0;
      if (curMem > state.peakMemoryBytes) state.peakMemoryBytes = curMem;
      return curMem;
    },
    snapshot() {
      return {
        totalCalls: state.totalCalls,
        scratchRequestedBytes: state.scratchRequestedBytes,
        bytesIn: state.bytesIn,
        bytesOut: state.bytesOut,
        byCategory: { ...state.byCategory },
        peakMemoryBytes: state.peakMemoryBytes,
      };
    },
  };
}

function installSingletonProxy(meter, slot = 'cachedExports') {
  const hostState = globalThis[WASM_STATE_KEY];
  if (!hostState) {
    throw new Error('modeling-kernel WASM singleton state is not initialized');
  }
  const activeSlot = 'cachedExports';
  if (!hostState[activeSlot]) {
    throw new Error(`modeling-kernel WASM singleton slot '${activeSlot}' is not initialized`);
  }
  const original = hostState[activeSlot];
  hostState[activeSlot] = meter.proxy;
  return () => {
    hostState[activeSlot] = original;
  };
}

function liveHandlesOf(rawExports) {
  if (typeof rawExports.mk_live_meshes !== 'function' && typeof rawExports.mk_solid_live_count === 'function') {
    return rawExports.mk_solid_live_count();
  }
  const corr = typeof rawExports.mk_live_correspondences === 'function' ? rawExports.mk_live_correspondences() : 0;
  return (
    (rawExports.mk_live_meshes?.() ?? 0) +
    (rawExports.mk_live_builders?.() ?? 0) +
    (rawExports.mk_live_images?.() ?? 0) +
    (rawExports.mk_live_surfaces?.() ?? 0) +
    corr
  );
}

function createStager(wasm, meter) {
  function align8(minLen) {
    return (wasm.mk_scratch_ensure(Math.max(8, minLen) + 8) + 7) & ~7;
  }
  return {
    f64(values) {
      const arr = values instanceof Float64Array ? values : Float64Array.from(values);
      const ptr = align8(arr.byteLength);
      new Float64Array(wasm.memory.buffer, ptr, arr.length).set(arr);
      meter.recordBytesIn(arr.byteLength);
      return ptr;
    },
    u64(values) {
      const arr = values instanceof BigUint64Array ? values : BigUint64Array.from(values);
      const ptr = align8(arr.byteLength);
      new BigUint64Array(wasm.memory.buffer, ptr, arr.length).set(arr);
      meter.recordBytesIn(arr.byteLength);
      return ptr;
    },
    pair(a, b) {
      const aAlign = (a.byteLength + 7) & ~7;
      const base = align8(aAlign + b.byteLength + 16);
      new Uint8Array(wasm.memory.buffer, base, a.byteLength).set(
        new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
      );
      const ptrB = base + aAlign;
      new Uint8Array(wasm.memory.buffer, ptrB, b.byteLength).set(
        new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
      );
      meter.recordBytesIn(a.byteLength + b.byteLength);
      return [base, ptrB];
    },
    scratch(bytes) {
      return align8(bytes);
    },
  };
}

function requireHandle(wasm, handle, label, readErrorFn) {
  if (handle === 0n) {
    const err = readErrorFn(wasm);
    throw new Error(`${label} failed [${err.code}]: ${err.reason}`);
  }
  return handle;
}

function inspectSolid(wasm, stager, meter, h) {
  const base = stager.scratch(128);
  const rc = wasm.mk_solid_inspect(h, base, base + 80);
  if (rc !== 0) throw new Error(`mk_solid_inspect failed (${rc})`);
  meter.recordBytesOut(112);
  const f = new Float64Array(wasm.memory.buffer, base, 10);
  const u = new Uint32Array(wasm.memory.buffer, base + 80, 8);
  const euler = new Int32Array(wasm.memory.buffer, base + 108, 1)[0];
  return {
    min: [f[0], f[1], f[2]],
    max: [f[3], f[4], f[5]],
    volume: f[6],
    centroid: [f[7], f[8], f[9]],
    vertCount: u[0],
    edgeCount: u[1],
    triCount: u[2],
    faceCount: u[3],
    watertight: u[4] === 1,
    manifold: u[5] === 1,
    degenerateCount: u[6],
    eulerChar: euler,
  };
}

function exportBuiltMesh(wasm, stager, meter, h, normalMode = NORMAL_WEIGHTED, sharpDeg = 35) {
  const rc = wasm.mk_solid_export_render(h, 2, normalMode, sharpDeg);
  if (rc !== 0) throw new Error(`mk_solid_export_render failed (${rc})`);
  const metaPtr = stager.scratch(64);
  if (wasm.mk_mesh_built_meta(h, metaPtr) !== 0) {
    throw new Error('mk_mesh_built_meta failed');
  }
  meter.recordBytesOut(64);
  const metaU32 = new Uint32Array(wasm.memory.buffer, metaPtr, 16);
  const vertexCount = metaU32[0];
  const arrayStride = metaU32[1];
  const interleavedPtr = metaU32[3];
  const interleavedByteLen = metaU32[4];
  const indexKind = metaU32[5];
  const indexPtr = metaU32[6];
  const indexCount = metaU32[7];
  const channelCount = metaU32[8];

  const interleavedBytes = new Uint8Array(interleavedByteLen);
  if (interleavedByteLen > 0) {
    interleavedBytes.set(new Uint8Array(wasm.memory.buffer, interleavedPtr, interleavedByteLen));
    meter.recordBytesOut(interleavedByteLen);
  }
  const vertices = new Float32Array(interleavedBytes.buffer);

  let indices;
  if (indexKind === 1) {
    indices = new Uint16Array(indexCount);
    indices.set(new Uint16Array(wasm.memory.buffer, indexPtr, indexCount));
    meter.recordBytesOut(indices.byteLength);
  } else {
    indices = new Uint32Array(indexCount);
    indices.set(new Uint32Array(wasm.memory.buffer, indexPtr, indexCount));
    meter.recordBytesOut(indices.byteLength);
  }

  const channels = {};
  for (let i = 0; i < channelCount; i++) {
    wasm.mk_mesh_built_channel_meta(h, i, metaPtr);
    const chU32 = new Uint32Array(wasm.memory.buffer, metaPtr, 4);
    const keyIdx = chU32[0];
    const fmtIdx = chU32[1];
    const ptr = chU32[2];
    const byteLen = chU32[3];
    meter.recordBytesOut(16 + byteLen);
    const raw = new Uint8Array(byteLen);
    raw.set(new Uint8Array(wasm.memory.buffer, ptr, byteLen));
    channels[`k${keyIdx}`] = { keyIdx, fmtIdx, raw };
  }

  const layoutLen = wasm.mk_mesh_built_layout_len(h);
  const layout = [];
  for (let i = 0; i < layoutLen; i++) {
    wasm.mk_mesh_built_layout_entry(h, i, metaPtr);
    const lU32 = new Uint32Array(wasm.memory.buffer, metaPtr, 2);
    meter.recordBytesOut(8);
    layout.push({ keyIdx: lU32[0], fmtIdx: lU32[1] });
  }
  return { vertexCount, arrayStride, vertices, indices, channels, layout };
}

function computePositionsAabb(positions, vertCount) {
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let nonFiniteCoords = 0;
  for (let i = 0; i < vertCount * 3; i++) {
    const v = positions[i];
    if (!Number.isFinite(v)) {
      nonFiniteCoords += 1;
      continue;
    }
    const axis = i % 3;
    if (v < min[axis]) min[axis] = v;
    if (v > max[axis]) max[axis] = v;
  }
  const aabbFinite =
    vertCount > 0 &&
    nonFiniteCoords === 0 &&
    min.every(Number.isFinite) &&
    max.every(Number.isFinite);
  return { min, max, aabbFinite, nonFiniteCoords };
}

function validateTriangleIndices(indices, vertCount) {
  let oobIndices = 0;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    if (!Number.isInteger(idx) || idx < 0 || idx >= vertCount) oobIndices += 1;
  }
  return oobIndices;
}

function weldPositionIndices(positions, vertCount) {
  const keyMap = new Map();
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  const normBits = (v) => {
    f32[0] = v === 0 ? 0 : v;
    return u32[0];
  };
  const weld = new Uint32Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    const key = `${normBits(positions[i * 3])},${normBits(positions[i * 3 + 1])},${normBits(positions[i * 3 + 2])}`;
    let id = keyMap.get(key);
    if (id === undefined) {
      id = keyMap.size;
      keyMap.set(key, id);
    }
    weld[i] = id;
  }
  return { weld, weldedVertices: keyMap.size };
}

function accumulateTriangleStats(positions, indices, weld, triCount) {
  let signedVolume = 0;
  let zeroAreaTriangles = 0;
  let degenerateTriangles = 0;
  const edgeDirCounts = new Map();
  const addEdge = (a, b) => {
    const k = `${a}:${b}`;
    edgeDirCounts.set(k, (edgeDirCounts.get(k) ?? 0) + 1);
  };
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= weld.length || i1 >= weld.length || i2 >= weld.length) {
      degenerateTriangles += 1;
      zeroAreaTriangles += 1;
      continue;
    }
    const w0 = weld[i0];
    const w1 = weld[i1];
    const w2 = weld[i2];
    if (w0 === w1 || w1 === w2 || w2 === w0) {
      degenerateTriangles += 1;
      zeroAreaTriangles += 1;
      continue;
    }
    const ax = positions[i0 * 3];
    const ay = positions[i0 * 3 + 1];
    const az = positions[i0 * 3 + 2];
    const bx = positions[i1 * 3];
    const by = positions[i1 * 3 + 1];
    const bz = positions[i1 * 3 + 2];
    const cx = positions[i2 * 3];
    const cy = positions[i2 * 3 + 1];
    const cz = positions[i2 * 3 + 2];
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    if (!Number.isFinite(area2) || area2 <= 1e-12) zeroAreaTriangles += 1;
    signedVolume +=
      (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    addEdge(w0, w1);
    addEdge(w1, w2);
    addEdge(w2, w0);
  }
  return { signedVolume, zeroAreaTriangles, degenerateTriangles, edgeDirCounts };
}

function summarizeEdgeTopology(edgeDirCounts) {
  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let misorientedEdges = 0;
  for (const [k, fwd] of edgeDirCounts) {
    const sep = k.indexOf(':');
    const a = k.slice(0, sep);
    const b = k.slice(sep + 1);
    const rev = edgeDirCounts.get(`${b}:${a}`) ?? 0;
    if (fwd > 1) nonManifoldEdges += 1;
    if (fwd + rev === 1) boundaryEdges += 1;
    else if (fwd + rev > 2) nonManifoldEdges += 1;
    else if (fwd !== 1 || rev !== 1) misorientedEdges += 1;
  }
  return {
    boundaryEdges,
    nonManifoldEdges,
    oriented: misorientedEdges === 0,
    manifold: nonManifoldEdges === 0,
    watertight: boundaryEdges === 0 && nonManifoldEdges === 0 && misorientedEdges === 0,
  };
}

function measureIndexedTriangles(positions, indices) {
  if (!positions || positions.length % 3 !== 0) {
    throw new Error(`invalid position buffer length: ${positions?.length ?? 'missing'}`);
  }
  if (!indices || indices.length % 3 !== 0) {
    throw new Error(`invalid index buffer length: ${indices?.length ?? 'missing'}`);
  }
  const vertCount = positions.length / 3;
  const triCount = indices.length / 3;
  const { min, max, aabbFinite, nonFiniteCoords } = computePositionsAabb(positions, vertCount);
  const oobIndices = validateTriangleIndices(indices, vertCount);
  const { weld, weldedVertices } = weldPositionIndices(positions, vertCount);
  const triStats = accumulateTriangleStats(positions, indices, weld, triCount);
  const edgeStats = summarizeEdgeTopology(triStats.edgeDirCounts);
  return {
    vertices: vertCount,
    weldedVertices,
    triangles: triCount,
    aabbMin: min.map((v) => (Number.isFinite(v) ? round(v, 5) : v)),
    aabbMax: max.map((v) => (Number.isFinite(v) ? round(v, 5) : v)),
    aabbFinite,
    nonFiniteCoords,
    oobIndices,
    signedVolume: Number.isFinite(triStats.signedVolume)
      ? round(triStats.signedVolume, 6)
      : triStats.signedVolume,
    zeroAreaTriangles: triStats.zeroAreaTriangles,
    degenerateTriangles: triStats.degenerateTriangles,
    ...edgeStats,
  };
}

function extractPositionsFromMeshAsset(mesh, geometryMod) {
  if (!mesh) throw new Error('missing MeshAsset');
  if (typeof geometryMod?.copyMeshAttribute !== 'function') {
    throw new Error('@forgeax/engine-geometry copyMeshAttribute is required to decode MeshAsset positions');
  }
  const positions = geometryMod.copyMeshAttribute(mesh, 'position');
  if (!(positions instanceof Float32Array) || positions.length === 0 || positions.length % 3 !== 0) {
    throw new Error(
      `MeshAsset position channel missing or invalid (storage=${String(mesh.attributeStorage)}, length=${positions?.length ?? 'missing'})`,
    );
  }
  return positions;
}

function assertBoxParityStats(label, stats) {
  const checks = [
    [stats.vertices === 24, `vertices=${stats.vertices} (expected 24)`],
    [stats.weldedVertices === 8, `weldedVertices=${stats.weldedVertices} (expected 8)`],
    [stats.triangles === 12, `triangles=${stats.triangles} (expected 12)`],
    [Math.abs(stats.signedVolume - 1) <= 1e-5, `signedVolume=${stats.signedVolume} (expected 1)`],
    [stats.degenerateTriangles === 0, `degenerateTriangles=${stats.degenerateTriangles}`],
    [stats.zeroAreaTriangles === 0, `zeroAreaTriangles=${stats.zeroAreaTriangles}`],
    [stats.watertight === true, `watertight=${String(stats.watertight)}`],
    [stats.aabbFinite === true, 'AABB must be finite'],
    [stats.nonFiniteCoords === 0, `nonFiniteCoords=${stats.nonFiniteCoords}`],
    [stats.oobIndices === 0, `oobIndices=${stats.oobIndices}`],
  ];
  const bad = checks.filter(([ok]) => !ok).map(([, msg]) => msg);
  if (bad.length > 0) throw new Error(`${label} parity check failed: ${bad.join(', ')}`);
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function verifyBoxStatsParity(geometryMod) {
  if (
    !geometryMod ||
    typeof geometryMod.createBoxGeometry !== 'function' ||
    typeof geometryMod.interleavedMesh !== 'function' ||
    typeof geometryMod.meshAttributeChannels !== 'function'
  ) {
    return { status: 'fail', reason: 'geometry dist missing required box/interleaved/channel helpers' };
  }
  try {
    const sepRes = geometryMod.createBoxGeometry(1, 1, 1);
    if (!sepRes.ok) throw sepRes.error;
    const sep = sepRes.value;
    const inter = geometryMod.interleavedMesh(sep);
    if (inter.attributeStorage !== 'interleaved') {
      throw new Error(`expected interleaved attributeStorage, got ${String(inter.attributeStorage)}`);
    }
    if ((inter.attributes.position?.length ?? -1) !== 0) {
      throw new Error('interleaved box placeholder position must be zero-length');
    }
    const sepStats = measureIndexedTriangles(extractPositionsFromMeshAsset(sep, geometryMod), sep.indices);
    const interStats = measureIndexedTriangles(extractPositionsFromMeshAsset(inter, geometryMod), inter.indices);
    assertBoxParityStats('separate-box', sepStats);
    assertBoxParityStats('interleaved-box', interStats);
    if (
      !arraysEqual(sepStats.aabbMin, interStats.aabbMin) ||
      !arraysEqual(sepStats.aabbMax, interStats.aabbMax)
    ) {
      throw new Error('separate and interleaved box AABBs differ');
    }
    const chPos = geometryMod.meshAttributeChannels(inter).position;
    if (!chPos || !arraysEqual(Array.from(chPos), Array.from(sep.attributes.position))) {
      throw new Error('meshAttributeChannels(interleaved).position disagrees with separate box');
    }
    const strideBytes = inter.vertices.byteLength / interStats.vertices;
    return { status: 'pass', strideBytes, separate: sepStats, interleaved: interStats };
  } catch (e) {
    return { status: 'fail', error: e instanceof Error ? e.message : String(e) };
  }
}

function meshByteSize(mesh) {
  let bytes = mesh.vertices?.byteLength ?? 0;
  bytes += mesh.indices?.byteLength ?? 0;
  if (mesh.attributes) {
    for (const arr of Object.values(mesh.attributes)) {
      if (arr && typeof arr.byteLength === 'number') bytes += arr.byteLength;
    }
  }
  return bytes;
}

function extractPositionsFromBuilt(built) {
  const strideFloats = built.arrayStride / 4;
  const out = new Float32Array(built.vertexCount * 3);
  for (let i = 0; i < built.vertexCount; i++) {
    out[i * 3] = built.vertices[i * strideFloats];
    out[i * 3 + 1] = built.vertices[i * strideFloats + 1];
    out[i * 3 + 2] = built.vertices[i * strideFloats + 2];
  }
  return out;
}

function extractUvFromBuilt(built) {
  const formatBytes = (fmtIdx) => {
    switch (fmtIdx) {
      case 0:
        return 8;
      case 1:
        return 12;
      case 2:
        return 16;
      case 3:
        return 8;
      case 4:
        return 4;
      case 5:
        return 8;
      case 6:
        return 4;
      default:
        return 4;
    }
  };
  let offsetBytes = 0;
  let uvOffsetBytes = -1;
  for (const entry of built.layout) {
    if (entry.keyIdx === 2) {
      uvOffsetBytes = offsetBytes;
      break;
    }
    offsetBytes += formatBytes(entry.fmtIdx);
  }
  const ch = built.channels.k2;
  const channelUv = ch ? new Float32Array(ch.raw.buffer, ch.raw.byteOffset, ch.raw.byteLength / 4) : undefined;
  return { uvOffsetBytes, channelUv };
}

function rayIntersectsTriZ(ox, oy, oz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const px = e2y;
  const py = -e2x;
  const det = e1x * px + e1y * py;
  if (Math.abs(det) < 1e-12) return undefined;
  const invDet = 1 / det;
  const tx = ox - ax;
  const ty = oy - ay;
  const tz = oz - az;
  const u = (tx * px + ty * py) * invDet;
  if (u < -1e-6 || u > 1 + 1e-6) return undefined;
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = -qz * invDet;
  if (v < -1e-6 || u + v > 1 + 1e-6) return undefined;
  const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  return t >= 0 ? t : undefined;
}

function makeCircleRing(rx, rz, y, zCenter, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push(rx * Math.cos(a), y, zCenter + rz * Math.sin(a));
  }
  return out;
}

function makeCircleRingVec3(rx, rz, y, zCenter, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push([rx * Math.cos(a), y, zCenter + rz * Math.sin(a)]);
  }
  return out;
}

function runComposableScene(modelingMod, sceneName, iter) {
  return modelingMod.modelingScope((m) => {
    let solid;
    if (sceneName === 'bracket-bevel-bolts') {
      const holeCounts = [4, 6, 8];
      const holeCount = holeCounts[iter % holeCounts.length];
      const thickness = 0.08 + (iter % 3) * 0.015;
      const bevelW = 0.01 + (iter % 4) * 0.004;
      const plate = m.rect(1.2, 0.8);
      const base = m.extrude(plate, thickness, { rot: [-90, 0, 0], at: [0, thickness * 0.5, 0] });
      const rib = m.box([1.2, 0.5, thickness], { at: [0, 0.25 + thickness, -0.4 + thickness * 0.5] });
      const holeOffsets = [];
      for (let i = 0; i < holeCount; i++) {
        const col = i % (holeCount / 2);
        const row = Math.floor(i / (holeCount / 2));
        const x = -0.42 + (0.84 * col) / Math.max(1, holeCount / 2 - 1);
        const z = row === 0 ? -0.1 : 0.22;
        holeOffsets.push([x, 0, z]);
      }
      const holes = m.cylinder(0.045, 0.5, {
        segments: 16,
        at: holeOffsets.map(([x, , z]) => [x, thickness * 0.5, z]),
      });
      solid = base
        .add(rib)
        .bevel('top', { width: bevelW, segments: 2 })
        .cut(holes)
        .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    } else if (sceneName === 'helmet-parametric') {
      const boltCounts = [10, 12, 16];
      const boltCount = boltCounts[iter % boltCounts.length];
      const visorLift = (iter % 4) * 0.008;
      const podRadius = 0.042 + (iter % 3) * 0.004;
      const dome = m
        .loft([
          makeCircleRingVec3(0.11, 0.135, 0.12, -0.01, 20),
          makeCircleRingVec3(0.128, 0.155, 0.22, -0.005, 20),
          makeCircleRingVec3(0.122, 0.148, 0.34, -0.01, 20),
          makeCircleRingVec3(0.075, 0.095, 0.43, -0.015, 20),
        ])
        .shell({ thickness: 0.012, open: 'bottom', clamp: true, angleDeg: 35, tolerance: 1e-5 });
      const visorCut = m.extrude(
        m.poly([
          [-0.088, 0.22 + visorLift],
          [0.088, 0.22 + visorLift],
          [0.098, 0.3 + visorLift],
          [0.04, 0.32 + visorLift],
          [-0.04, 0.32 + visorLift],
          [-0.098, 0.3 + visorLift],
        ]),
        0.24,
        { at: [0, 0, 0.08] },
      );
      const domeCut = dome.cut(visorCut, { tolerance: 1e-5 });
      const pods = m
        .cylinder([podRadius, podRadius * 1.15], 0.055, {
          segments: 16,
          at: [0.132, 0.25, 0],
          rot: [0, 0, 90],
        })
        .mirror('x');
      const pedProfile = m.poly([
        [0, 0.0],
        [0.165, 0.0],
        [0.165, 0.03],
        [0.145, 0.055],
        [0.115, 0.06],
        [0.115, 0.12],
        [0, 0.12],
      ]);
      const pedestal = m.revolve(pedProfile, { axis: 'y', angleDeg: 360, segments: 24 });
      const boltOffsets = [];
      for (let i = 0; i < boltCount; i++) {
        const a = (2 * Math.PI * i) / boltCount;
        boltOffsets.push([0.135 * Math.cos(a), 0.058, 0.135 * Math.sin(a)]);
      }
      const bolts = m.cylinder(0.008, 0.012, { segments: 8, at: boltOffsets });
      solid = m
        .join([domeCut, pods, pedestal, bolts])
        .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    } else if (sceneName === 'prop-batch-64') {
      const ringRadius = 1.2 + (iter % 5) * 0.15;
      const h = 0.25 + (iter % 3) * 0.05;
      const offsets = [];
      for (let i = 0; i < 64; i++) {
        const row = Math.floor(i / 8);
        const col = i % 8;
        const jitter = Math.sin(i * 0.7 + iter * 0.4) * 0.08;
        offsets.push([
          (col - 3.5) * (ringRadius * 0.35),
          jitter + h * 0.5,
          (row - 3.5) * (ringRadius * 0.35),
        ]);
      }
      // Match single-prototype-bevel + scatter + auto-UV parity with prop-batch-64.
      const proto = m.cylinder([0.08, 0.1], h, { segments: 16 }).bevel('top', { width: 0.015, segments: 2 });
      const parts = offsets.map((at) => proto.translate(at));
      solid = m.join(parts).unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    } else {
      throw new Error(`unknown scene: ${sceneName}`);
    }
    const res = solid.toMeshAsset({ key: sceneName, normals: 'smooth', sharpAngleDeg: BENCH_SHARP_ANGLE_DEG });
    if (!res.ok) throw res.error;
    return res.value;
  });
}

function runComposableProtoBevelArrayPoints(modelingMod, iter) {
  return modelingMod.modelingScope((m) => {
    const ringRadius = 1.2 + (iter % 5) * 0.15;
    const h = 0.25 + (iter % 3) * 0.05;
    const offsets = [];
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8);
      const col = i % 8;
      const jitter = Math.sin(i * 0.7 + iter * 0.4) * 0.08;
      offsets.push([
        (col - 3.5) * (ringRadius * 0.35),
        jitter + h * 0.5,
        (row - 3.5) * (ringRadius * 0.35),
      ]);
    }
    const solid = m
      .cylinder([0.08, 0.1], h, { segments: 16 })
      .bevel('top', { width: 0.015, segments: 2 })
      .array({ kind: 'points', at: offsets })
      .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    const res = solid.toMeshAsset({
      key: 'prop-batch-64-proto-array-points',
      normals: 'smooth',
      sharpAngleDeg: BENCH_SHARP_ANGLE_DEG,
    });
    if (!res.ok) throw res.error;
    return res.value;
  });
}

function runComposableBatchedProp64(modelingMod, iter) {
  // Fast batch-argument path using at: Vec3[64] in one Rust mk_solid_scatter call (cylinder + unwrapUvs).
  return modelingMod.modelingScope((m) => {
    const ringRadius = 1.2 + (iter % 5) * 0.15;
    const h = 0.25 + (iter % 3) * 0.05;
    const offsets = [];
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8);
      const col = i % 8;
      const jitter = Math.sin(i * 0.7 + iter * 0.4) * 0.08;
      offsets.push([
        (col - 3.5) * (ringRadius * 0.35),
        jitter + h * 0.5,
        (row - 3.5) * (ringRadius * 0.35),
      ]);
    }
    const solid = m
      .cylinder([0.08, 0.1], h, { segments: 16, at: offsets })
      .bevel('top', { width: 0.015, segments: 2 })
      .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    const res = solid.toMeshAsset({
      key: 'prop-batch-64-at',
      normals: 'smooth',
      sharpAngleDeg: BENCH_SHARP_ANGLE_DEG,
    });
    if (!res.ok) throw res.error;
    return res.value;
  });
}

function runLegacyScene(modelingMod, sceneName, iter) {
  const { model, sel } = modelingMod;
  const toDispose = [];
  const track = (m) => {
    toDispose.push(m);
    return m;
  };
  try {
    let target;
    if (sceneName === 'bracket-bevel-bolts') {
      const holeCounts = [4, 6, 8];
      const holeCount = holeCounts[iter % holeCounts.length];
      const thickness = 0.08 + (iter % 3) * 0.015;
      const bevelW = 0.01 + (iter % 4) * 0.004;
      const base = track(model());
      base.box({ size: [1.2, thickness, 0.8], center: [0, thickness * 0.5, 0], tag: 'base' });
      const rib = track(model());
      rib.box({ size: [1.2, 0.5, thickness], center: [0, 0.25 + thickness, -0.4 + thickness * 0.5], tag: 'rib' });
      base.boolean('union', rib);
      base.bevel(sel.facing('+y', 15).boundary(), { width: bevelW, segments: 2 });
      for (let i = 0; i < holeCount; i++) {
        const col = i % (holeCount / 2);
        const row = Math.floor(i / (holeCount / 2));
        const x = -0.42 + (0.84 * col) / Math.max(1, holeCount / 2 - 1);
        const z = row === 0 ? -0.1 : 0.22;
        const hole = track(model());
        hole.cylinder({ radiusTop: 0.045, radiusBottom: 0.045, height: 0.5, radialSegments: 16, center: [x, thickness * 0.5, z] });
        base.boolean('difference', hole);
      }
      base.uv.auto({ resolution: 512, padding: 2 });
      target = base;
    } else if (sceneName === 'helmet-parametric') {
      const boltCounts = [10, 12, 16];
      const boltCount = boltCounts[iter % boltCounts.length];
      const visorLift = (iter % 4) * 0.008;
      const podRadius = 0.042 + (iter % 3) * 0.004;
      const dome = track(model());
      dome.loft({
        profiles: [
          makeCircleRingVec3(0.11, 0.135, 0.12, -0.01, 20),
          makeCircleRingVec3(0.128, 0.155, 0.22, -0.005, 20),
          makeCircleRingVec3(0.122, 0.148, 0.34, -0.01, 20),
          makeCircleRingVec3(0.075, 0.095, 0.43, -0.015, 20),
        ],
        caps: true,
      });
      dome.shell(sel.all(), { thickness: 0.012, direction: 'in', open: sel.facing('-y', 20), clamp: true });
      const visor = track(model());
      visor.extrudePolygon({
        points: [
          [-0.088, 0.22 + visorLift],
          [0.088, 0.22 + visorLift],
          [0.098, 0.3 + visorLift],
          [0.04, 0.32 + visorLift],
          [-0.04, 0.32 + visorLift],
          [-0.098, 0.3 + visorLift],
        ],
        depth: 0.24,
      });
      visor.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.08]);
      dome.boolean('difference', visor, { tolerance: 1e-5 });
      const pods = track(model());
      pods.cylinder({
        radiusTop: podRadius,
        radiusBottom: podRadius * 1.15,
        height: 0.055,
        radialSegments: 16,
        center: [0.132, 0.25, 0],
      });
      // Exact +90 deg rotation around Z pivoted at [0.132, 0.25, 0].
      pods.transform(sel.all(), [0, -1, 0, 0.382, 1, 0, 0, 0.118, 0, 0, 1, 0]);
      pods.mirror({ axis: 'x', weldDistance: 1e-4 });
      const pedestal = track(model());
      pedestal.revolve({
        points: [
          [0, 0.0],
          [0.165, 0.0],
          [0.165, 0.03],
          [0.145, 0.055],
          [0.115, 0.06],
          [0.115, 0.12],
          [0, 0.12],
        ],
        segments: 24,
        closed: false,
      });
      const assembly = track(model());
      assembly.append(dome);
      assembly.append(pods);
      assembly.append(pedestal);
      for (let i = 0; i < boltCount; i++) {
        const a = (2 * Math.PI * i) / boltCount;
        const bolt = track(model());
        bolt.cylinder({
          radiusTop: 0.008,
          radiusBottom: 0.008,
          height: 0.012,
          radialSegments: 8,
          center: [0.135 * Math.cos(a), 0.058, 0.135 * Math.sin(a)],
        });
        assembly.append(bolt);
      }
      assembly.uv.auto({ resolution: 512, padding: 2 });
      target = assembly;
    } else if (sceneName === 'prop-batch-64') {
      const ringRadius = 1.2 + (iter % 5) * 0.15;
      const h = 0.25 + (iter % 3) * 0.05;
      const proto = track(model());
      proto.cylinder({ radiusTop: 0.08, radiusBottom: 0.1, height: h, radialSegments: 16, center: [0, h * 0.5, 0] });
      proto.bevel(sel.facing('+y', 15).boundary(), { width: 0.015, segments: 2 });
      const assembly = track(model());
      for (let i = 0; i < 64; i++) {
        const row = Math.floor(i / 8);
        const col = i % 8;
        const jitter = Math.sin(i * 0.7 + iter * 0.4) * 0.08;
        assembly.append(proto, {
          translate: [(col - 3.5) * (ringRadius * 0.35), jitter, (row - 3.5) * (ringRadius * 0.35)],
        });
      }
      assembly.uv.auto({ resolution: 512, padding: 2 });
      target = assembly;
    } else {
      throw new Error(`unknown scene: ${sceneName}`);
    }
    const out = target.toMesh({ normals: { mode: 'autoSmooth', angle: BENCH_SHARP_ANGLE_DEG } });
    if (!out.ok) throw out.error;
    return out.value.mesh;
  } finally {
    for (const m of toDispose) m.dispose();
  }
}

function measureWithGc(fn, warmup, runs, checkLiveHandles) {
  for (let i = 0; i < warmup; i++) {
    fn(i);
    if (checkLiveHandles) {
      const live = checkLiveHandles();
      if (live !== 0) throw new Error(`handle leak during warmup iteration ${i}: live=${live}`);
    }
  }

  const gcEvents = [];
  let observer;
  if (typeof PerformanceObserver === 'function') {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) gcEvents.push(entry.duration);
    });
    try {
      observer.observe({ entryTypes: ['gc'] });
    } catch {
      observer = undefined;
    }
  }

  const wallSamples = [];
  const cpuSamples = [];
  let lastResult;
  const memBeforeStart = process.memoryUsage().heapUsed;
  let peakHeap = memBeforeStart;
  for (let i = 0; i < runs; i++) {
    const cpu0 = threadCpuMs();
    const t0 = performance.now();
    lastResult = fn(i + warmup);
    const t1 = performance.now();
    const cpu1 = threadCpuMs();
    wallSamples.push(t1 - t0);
    if (cpu0 !== undefined && cpu1 !== undefined) cpuSamples.push(cpu1 - cpu0);
    const curHeap = process.memoryUsage().heapUsed;
    if (curHeap > peakHeap) peakHeap = curHeap;
    if (checkLiveHandles) {
      const live = checkLiveHandles();
      if (live !== 0) throw new Error(`handle leak at iteration ${i}: live=${live}`);
    }
  }
  observer?.disconnect();

  let heapDeltaAfterGcBytes = null;
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    const base = process.memoryUsage().heapUsed;
    fn(0);
    globalThis.gc();
    heapDeltaAfterGcBytes = process.memoryUsage().heapUsed - base;
  }

  return {
    lastResult,
    wallMs: summarizeMs(wallSamples),
    threadCpuMs: cpuSamples.length > 0 ? summarizeMs(cpuSamples) : null,
    peakHeapUsedBytes: peakHeap,
    heapDeltaAfterGcBytes,
    gcPauses: {
      count: gcEvents.length,
      totalMs: round(gcEvents.reduce((a, b) => a + b, 0)),
      maxPauseMs: round(gcEvents.reduce((a, b) => Math.max(a, b), 0)),
    },
  };
}

function measurePathRun({ label, warmup, runs, fn, meter, liveCountFn, statsOf }) {
  const memStart = meter ? meter.sampleMemory() : null;
  meter?.reset();
  let memAfterWarmup = memStart ?? 0;
  const measured = measureWithGc(
    (iter) => {
      const res = fn(iter);
      if (meter && iter === warmup - 1) memAfterWarmup = meter.sampleMemory();
      return res;
    },
    warmup,
    runs,
    liveCountFn,
  );
  const ffiSnap = meter ? meter.snapshot() : undefined;
  const avgDiv = runs + warmup;
  const output = statsOf(measured.lastResult);
  return {
    status: 'ok',
    label,
    runs,
    warmup,
    wallMs: measured.wallMs,
    threadCpuMs: measured.threadCpuMs,
    peakHeapUsedBytes: measured.peakHeapUsedBytes,
    heapDeltaAfterGcBytes: measured.heapDeltaAfterGcBytes,
    gcPauses: measured.gcPauses,
    ...(ffiSnap
      ? {
          ffi: {
            totalCalls: Math.round(ffiSnap.totalCalls / avgDiv),
            scratchRequestedBytes: Math.round(ffiSnap.scratchRequestedBytes / avgDiv),
            outputMeshBytes: meshByteSize(measured.lastResult),
            byCategoryTotal: ffiSnap.byCategory,
          },
          wasmLinearMemoryStartBytes: memStart,
          wasmLinearMemoryPeakBytes: ffiSnap.peakMemoryBytes,
          wasmGrowthAfterWarmupBytes: ffiSnap.peakMemoryBytes - memAfterWarmup,
        }
      : {}),
    output,
    ...(liveCountFn ? { liveHandlesAfterExit: liveCountFn() } : {}),
  };
}

function runScopedRegression(wasm, liveCountFn, fn) {
  const token = wasm.mk_solid_scope_push();
  let result;
  try {
    result = fn();
  } catch (e) {
    result = { status: 'fail', error: String(e) };
  } finally {
    wasm.mk_solid_scope_pop(token, 0, 0);
  }
  return { ...result, liveAfter: liveCountFn() };
}

function checkRevolveAxisTouching(wasm, stager, meter, readErrorFn) {
  const prof = stager.f64([0, -0.5, 0.5, -0.5, 0.5, 0.5, 0, 0.5, 0, -0.5]);
  const rev = requireHandle(wasm, wasm.mk_solid_revolve2d(prof, 5, 360, 16, 1), 'rev3', readErrorFn);
  const info = inspectSolid(wasm, stager, meter, rev);
  const expected = 16 * 0.5 * 0.5 * 0.5 * Math.sin((2 * Math.PI) / 16);
  return {
    status: info.watertight && Math.abs(info.volume - expected) < 1e-4 ? 'pass' : 'fail',
    watertight: info.watertight,
    volume: round(info.volume, 6),
    expectedVolume: round(expected, 6),
  };
}

function checkClosedSolidUnwrapUvs(wasm, stager, meter, readErrorFn) {
  const sph = requireHandle(wasm, wasm.mk_solid_sphere(0.5, 16, 12, 0, 0, 0), 'sph4', readErrorFn);
  const uv = requireHandle(wasm, wasm.mk_solid_unwrap_uvs(sph, UV_LSCM, 45, 512, 2, SOLID_FLAG_CONSUME), 'uv4', readErrorFn);
  const built = exportBuiltMesh(wasm, stager, meter, uv);
  const { channelUv } = extractUvFromBuilt(built);
  let finite = channelUv !== undefined && channelUv.length === built.vertexCount * 2;
  let outOfRange = 0;
  if (finite && channelUv) {
    for (let i = 0; i < channelUv.length; i++) {
      const v = channelUv[i];
      if (!Number.isFinite(v)) finite = false;
      else if (v < -0.01 || v > 1.01) outOfRange += 1;
    }
  }
  return { status: finite && outOfRange === 0 ? 'pass' : 'fail', vertexCount: built.vertexCount, finite, outOfRange };
}

function hasFrontWallApertureHit(built) {
  const pos = extractPositionsFromBuilt(built);
  for (let t = 0; t < built.indices.length; t += 3) {
    const i0 = built.indices[t] * 3;
    const i1 = built.indices[t + 1] * 3;
    const i2 = built.indices[t + 2] * 3;
    const hit = rayIntersectsTriZ(
      0, 0.26, 0.4,
      pos[i0], pos[i0 + 1], pos[i0 + 2],
      pos[i1], pos[i1 + 1], pos[i1 + 2],
      pos[i2], pos[i2 + 1], pos[i2 + 2],
    );
    if (hit !== undefined && hit >= 0.15 && hit <= 0.35) return true;
  }
  return false;
}

function checkCurvedLoftBooleanVisibility(wasm, stager, meter, readErrorFn) {
  const outerRings = [
    ...makeCircleRing(0.12, 0.14, 0.1, 0, 20),
    ...makeCircleRing(0.14, 0.16, 0.25, 0, 20),
    ...makeCircleRing(0.11, 0.13, 0.4, 0, 20),
  ];
  const [op, or] = stager.pair(new Float64Array(outerRings), new Uint32Array([20, 20, 20]));
  const outerLoft = requireHandle(wasm, wasm.mk_solid_loft(op, 60, or, 3, 1), 'outer-loft', readErrorFn);
  const shelled = requireHandle(
    wasm,
    wasm.mk_solid_shell(outerLoft, SOLID_DIR.BOTTOM, 35, 0.014, 0, 1, SOLID_FLAG_CONSUME, 1e-5),
    'shell6',
    readErrorFn,
  );
  const before = inspectSolid(wasm, stager, meter, shelled);
  const cutterRings = [
    ...makeCircleRing(0.06, 0.03, 0.21, 0.15, 16),
    ...makeCircleRing(0.07, 0.035, 0.26, 0.15, 16),
    ...makeCircleRing(0.055, 0.025, 0.31, 0.15, 16),
  ];
  const [cp, cr] = stager.pair(new Float64Array(cutterRings), new Uint32Array([16, 16, 16]));
  const cutterLoft = requireHandle(wasm, wasm.mk_solid_loft(cp, 48, cr, 3, 1), 'cutter-loft', readErrorFn);
  const cutterBuilt = exportBuiltMesh(wasm, stager, meter, cutterLoft);
  const cutterMeasured = measureIndexedTriangles(extractPositionsFromBuilt(cutterBuilt), cutterBuilt.indices);
  const cutterInfo = inspectSolid(wasm, stager, meter, cutterLoft);
  if (cutterMeasured.signedVolume <= 0) {
    return {
      status: 'fail',
      reason: 'cutter loft exported inward-facing (negative signedVolume)',
      cutterSignedVolume: cutterMeasured.signedVolume,
      cutterInspectVolume: round(cutterInfo.volume, 6),
    };
  }
  const cut = requireHandle(
    wasm,
    wasm.mk_solid_csg(shelled, CSG_CUT, stager.u64([cutterLoft]), 1, SOLID_FLAG_CONSUME, 1e-5),
    'loft-bool6',
    readErrorFn,
  );
  const after = inspectSolid(wasm, stager, meter, cut);
  const frontWallHit = hasFrontWallApertureHit(exportBuiltMesh(wasm, stager, meter, cut));
  const volReduced = after.volume > 0 && after.volume < before.volume * 0.98;
  return {
    status: after.watertight && volReduced && !frontWallHit ? 'pass' : 'fail',
    watertight: after.watertight,
    volumeBefore: round(before.volume, 6),
    cutterVolume: round(cutterInfo.volume, 6),
    cutterSignedVolume: cutterMeasured.signedVolume,
    volumeAfter: round(after.volume, 6),
    frontWallOccluded: frontWallHit,
  };
}

function checkBooleanThenBevelF32(wasm, stager, meter, readErrorFn) {
  const jaw = requireHandle(wasm, wasm.mk_solid_box(0.24, 0.12, 0.16, 1, 1, 1, 0, 0.06, 0), 'jaw7', readErrorFn);
  const pocket = requireHandle(wasm, wasm.mk_solid_cylinder(0.035, 0.035, 0.25, 16, 1, 0, 0, 0.06, 0.07), 'pocket7', readErrorFn);
  const cut = requireHandle(wasm, wasm.mk_solid_csg(jaw, CSG_CUT, stager.u64([pocket]), 1, SOLID_FLAG_CONSUME, 1e-5), 'cut7', readErrorFn);
  const bev = requireHandle(
    wasm,
    wasm.mk_solid_bevel(cut, SOLID_DIR.TOP | SOLID_DIR.SHARP_ONLY, 35, 25, 0.006, 2, SOLID_FLAG_CONSUME, 1e-5),
    'bev7',
    readErrorFn,
  );
  const built = exportBuiltMesh(wasm, stager, meter, bev);
  const stats = measureIndexedTriangles(extractPositionsFromBuilt(built), built.indices);
  return {
    status: stats.watertight && stats.zeroAreaTriangles === 0 && stats.degenerateTriangles === 0 ? 'pass' : 'fail',
    ...stats,
  };
}

function checkMeshAssetUvInterleavedParity(wasm, stager, meter, readErrorFn) {
  const box = requireHandle(wasm, wasm.mk_solid_box(0.3, 0.2, 0.1, 1, 1, 1, 0, 0.1, 0), 'box9', readErrorFn);
  const uv = requireHandle(wasm, wasm.mk_solid_unwrap_uvs(box, UV_AUTO, 45, 256, 2, SOLID_FLAG_CONSUME), 'uv9', readErrorFn);
  const built = exportBuiltMesh(wasm, stager, meter, uv);
  const { uvOffsetBytes, channelUv } = extractUvFromBuilt(built);
  if (uvOffsetBytes < 0 || !channelUv) {
    return {
      status: 'fail',
      reason: `missing uv stream or layout offset (uvOffsetBytes=${uvOffsetBytes}, hasChannelUv=${Boolean(channelUv)})`,
    };
  }
  const view = new DataView(built.vertices.buffer, built.vertices.byteOffset, built.vertices.byteLength);
  let mismatches = 0;
  for (let i = 0; i < built.vertexCount; i++) {
    const base = i * built.arrayStride + uvOffsetBytes;
    if (view.getFloat32(base, true) !== channelUv[i * 2] || view.getFloat32(base + 4, true) !== channelUv[i * 2 + 1]) {
      mismatches += 1;
    }
  }
  return { status: mismatches === 0 ? 'pass' : 'fail', vertexCount: built.vertexCount, uvOffsetBytes, mismatches };
}

function runCoreRegressions(wasm, stager, meter, readErrorFn, liveCountFn) {
  return {
    revolveAxisTouching: runScopedRegression(wasm, liveCountFn, () =>
      checkRevolveAxisTouching(wasm, stager, meter, readErrorFn),
    ),
    closedSolidUnwrapUvs: runScopedRegression(wasm, liveCountFn, () =>
      checkClosedSolidUnwrapUvs(wasm, stager, meter, readErrorFn),
    ),
    curvedLoftBooleanVisibility: runScopedRegression(wasm, liveCountFn, () =>
      checkCurvedLoftBooleanVisibility(wasm, stager, meter, readErrorFn),
    ),
    booleanThenBevelF32: runScopedRegression(wasm, liveCountFn, () =>
      checkBooleanThenBevelF32(wasm, stager, meter, readErrorFn),
    ),
    curvedLoftPanelLine: {
      status: 'not-in-core-abi',
      reason: 'solid ABI does not yet export a curved-loft groove/cutPanelLine operator',
    },
    meshAssetUvInterleavedParity: runScopedRegression(wasm, liveCountFn, () =>
      checkMeshAssetUvInterleavedParity(wasm, stager, meter, readErrorFn),
    ),
  };
}

function renderHtmlReport(report) {
  const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const rows = [];
  for (const [scene, paths] of Object.entries(report.scenes)) {
    for (const [pathName, entry] of Object.entries(paths)) {
      if (entry.status !== 'ok') {
        rows.push(
          `<tr><td>${esc(scene)}</td><td>${esc(pathName)}</td><td colspan="7">${esc(entry.status)}: ${esc(entry.reason ?? entry.error ?? '')}</td></tr>`,
        );
        continue;
      }
      rows.push(
        `<tr><td>${esc(scene)}</td><td>${esc(pathName)}</td><td>${entry.wallMs.p50} / ${entry.wallMs.p95}</td><td>${entry.ffi?.totalCalls ?? '-'}</td><td>${Math.round((entry.peakHeapUsedBytes ?? 0) / 1024)} KiB</td><td>${entry.gcPauses.count} (${entry.gcPauses.totalMs} ms)</td><td>${entry.wasmLinearMemoryPeakBytes ? `${(entry.wasmLinearMemoryPeakBytes / 1048576).toFixed(2)} MiB` : '-'}</td><td>${entry.output?.triangles ?? '-'}</td><td>${entry.liveHandlesAfterExit ?? '-'}</td></tr>`,
      );
    }
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Track 7 Gate A 3-Way Benchmark</title>
<style>body{font-family:system-ui,sans-serif;background:#12161d;color:#e6edf3;padding:24px}table{border-collapse:collapse;width:100%;margin-top:16px}th,td{border:1px solid #30363d;padding:8px 10px;text-align:left;font-size:13px}th{background:#1c222d}pre{background:#161b22;padding:12px;overflow:auto;font-size:12px}</style>
</head><body>
<h1>Track 7 Gate A 3-Way Benchmark</h1>
<p>Host: ${esc(report.host.cpu)} (${report.host.cores} cores), Node ${esc(report.host.node)}, load ${report.host.loadAverage}</p>
<p>Cold WASM load — core (${report.coldLoad.coreWasmBytes} B): ${report.coldLoad.coreWasmMs} ms | full (${report.coldLoad.fullWasmBytes} B): ${report.coldLoad.fullWasmMs} ms</p>
<table><thead><tr><th>Scene</th><th>Path</th><th>Wall p50/p95 (ms)</th><th>FFI calls</th><th>Peak Heap</th><th>GC pauses</th><th>WASM peak</th><th>Tris</th><th>Live handles</th></tr></thead><tbody>${rows.join('\n')}</tbody></table>
<h2>Raw JSON</h2><pre>${esc(JSON.stringify(report, null, 2))}</pre>
</body></html>\n`;
}

function measureColdWasm(bytes, kind) {
  const t0 = performance.now();
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  if (kind === 'core') {
    const h = inst.exports.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
    inst.exports.mk_solid_drop(h);
  } else {
    const h = inst.exports.mk_mesh_create();
    inst.exports.mk_mesh_dispose(h);
  }
  return round(performance.now() - t0);
}

async function tryImportDist(path) {
  if (!existsSync(path)) return { mod: undefined, error: `${relative(REPO_ROOT, path)} not built` };
  try {
    return { mod: await import(pathToFileURL(path).href), error: undefined };
  } catch (e) {
    const msg = e instanceof Error ? e.message.split('\n')[0] : String(e);
    return { mod: undefined, error: `failed to import ${relative(REPO_ROOT, path)}: ${msg}` };
  }
}

function fillSkippedScenes(scenes, sceneDefs, key, reason) {
  for (const scene of sceneDefs) {
    scenes[scene.name][key] = { status: 'skipped', reason };
  }
}

function runMeasuredOrFail(options) {
  try {
    return measurePathRun(options);
  } catch (e) {
    return {
      status: 'fail',
      error: e instanceof Error ? e.message : String(e),
      liveHandlesAfterExit: options.liveCountFn(),
    };
  }
}

function runComposablePass({ report, modelingLoaded, wasmSolidMod, coreBytes, sceneDefs, opts, meshStatsOf }) {
  const modelingMod = modelingLoaded.mod;
  if (!modelingMod || typeof modelingMod.modelingScope !== 'function') {
    fillSkippedScenes(report.scenes, sceneDefs, 'composable-ts', modelingLoaded.error ?? 'modelingScope not exported');
    return;
  }
  const rawCore = wasmSolidMod.initModelingKernelWasmSync(coreBytes);
  const meter = createFfiMeter(rawCore);
  const restore = installSingletonProxy(meter, 'cachedExports');
  const liveCore = () => liveHandlesOf(rawCore);
  try {
    for (const scene of sceneDefs) {
      report.scenes[scene.name]['composable-ts'] = runMeasuredOrFail({
        label: '@forgeax/engine-modeling composable Solid (unified WASM)',
        warmup: opts.warmup,
        runs: scene.runs,
        fn: (iter) => runComposableScene(modelingMod, scene.name, iter),
        meter,
        liveCountFn: liveCore,
        statsOf: meshStatsOf,
      });
    }
    report.scenes['prop-batch-64']['composable-ts-proto-array-points'] = runMeasuredOrFail({
      label: "@forgeax/engine-modeling proto.bevel().array({ kind: 'points', at: Vec3[64] }).unwrapUvs()",
      warmup: opts.warmup,
      runs: opts.runs,
      fn: (iter) => runComposableProtoBevelArrayPoints(modelingMod, iter),
      meter,
      liveCountFn: liveCore,
      statsOf: meshStatsOf,
    });
    report.scenes['prop-batch-64']['composable-ts-batched-at'] = runMeasuredOrFail({
      label: '@forgeax/engine-modeling cylinder({ at: Vec3[64] }) + bevel + unwrapUvs',
      warmup: opts.warmup,
      runs: opts.runs,
      fn: (iter) => runComposableBatchedProp64(modelingMod, iter),
      meter,
      liveCountFn: liveCore,
      statsOf: meshStatsOf,
    });
    report.finalLiveHandles.core = liveCore();
  } finally {
    restore();
    wasmSolidMod.unloadModelingKernelWasm();
  }
}

function runLegacyPass({ report, legacyLoaded, wasmFullMod, fullBytes, sceneDefs, opts, meshStatsOf }) {
  if (opts.skipLegacy) {
    fillSkippedScenes(report.scenes, sceneDefs, 'legacy-model', '--skip-legacy set');
    return;
  }
  const legacyMod = legacyLoaded.mod;
  if (!legacyMod || typeof legacyMod.model !== 'function') {
    fillSkippedScenes(
      report.scenes,
      sceneDefs,
      'legacy-model',
      legacyLoaded.error ?? 'model() not exported from /edit dist',
    );
    return;
  }
  const rawFull = wasmFullMod.initModelingKernelWasmSync(fullBytes);
  const meter = createFfiMeter(rawFull);
  const restore = installSingletonProxy(meter, 'cachedExports');
  const liveFull = () => liveHandlesOf(rawFull);
  try {
    for (const scene of sceneDefs) {
      report.scenes[scene.name]['legacy-model'] = runMeasuredOrFail({
        label: '@forgeax/engine-modeling/edit legacy model()/sel (full WASM)',
        warmup: opts.warmup,
        runs: scene.runs,
        fn: (iter) => runLegacyScene(legacyMod, scene.name, iter),
        meter,
        liveCountFn: liveFull,
        statsOf: meshStatsOf,
      });
    }
    report.finalLiveHandles.full = liveFull();
  } finally {
    restore();
    wasmFullMod.unloadModelingKernelWasm();
  }
}

function buildGeometryBatch64(geometryMod, iter) {
  const ringRadius = 1.2 + (iter % 5) * 0.15;
  const h = 0.25 + (iter % 3) * 0.05;
  const proto = geometryMod.createCylinderGeometry(0.08, 0.1, h, 16, 1, false);
  if (!proto.ok) throw proto.error;
  const batcher = new geometryMod.GeometryBatcher();
  for (let i = 0; i < 64; i++) {
    const row = Math.floor(i / 8);
    const col = i % 8;
    const jitter = Math.sin(i * 0.7 + iter * 0.4) * 0.08;
    const r = batcher.addTransformed('prop', proto.value, {
      position: [(col - 3.5) * (ringRadius * 0.35), jitter + h * 0.5, (row - 3.5) * (ringRadius * 0.35)],
    });
    if (!r.ok) throw r.error;
  }
  const built = batcher.build();
  if (!built.ok) throw built.error;
  return built.value.get('prop');
}

function runGeometryPass({ report, geometryLoaded, sceneDefs, opts, meshStatsOf }) {
  const geometryMod = geometryLoaded.mod;
  for (const scene of sceneDefs) {
    if (scene.name !== 'prop-batch-64') {
      report.scenes[scene.name]['ts-geometry'] = {
        status: 'unsupported',
        reason: `${scene.name} requires CSG/bevel/shell/auto-UV operations absent from @forgeax/engine-geometry`,
      };
    } else if (!geometryMod || typeof geometryMod.GeometryBatcher !== 'function') {
      report.scenes[scene.name]['ts-geometry'] = {
        status: 'skipped',
        reason: geometryLoaded.error ?? 'GeometryBatcher not exported',
      };
    } else {
      report.scenes[scene.name]['ts-geometry'] = {
        ...measurePathRun({
          label: '@forgeax/engine-geometry GeometryBatcher (un-beveled, no auto-UV)',
          warmup: opts.warmup,
          runs: scene.runs,
          fn: (iter) => buildGeometryBatch64(geometryMod, iter),
          statsOf: meshStatsOf,
        }),
        note: 'un-beveled, no auto-UV unwrap (4,096 tris vs 7,936 tris modeled)',
      };
    }
  }
}

function runRegressionsPass({ report, wasmSolidMod, coreBytes, opts }) {
  if (opts.skipRegressions) return;
  const rawCore = wasmSolidMod.initModelingKernelWasmSync(coreBytes);
  const meter = createFfiMeter(rawCore);
  const stager = createStager(meter.proxy, meter);
  const liveCore = () => liveHandlesOf(rawCore);
  try {
    report.regressions = runCoreRegressions(
      meter.proxy,
      stager,
      meter,
      wasmSolidMod.readSolidKernelError,
      liveCore,
    );
    report.finalLiveHandles.core = liveCore();
  } finally {
    wasmSolidMod.unloadModelingKernelWasm();
  }
}

function runCoexistenceCheck({ modelingMod, legacyMod, wasmSolidMod, wasmFullMod, coreBytes, fullBytes }) {
  if (!modelingMod || typeof modelingMod.modelingScope !== 'function') {
    return { status: 'skipped', reason: 'modeling root dist not available' };
  }
  if (!legacyMod || typeof legacyMod.model !== 'function') {
    return { status: 'skipped', reason: 'modeling /edit dist not available' };
  }
  const rawCore = wasmSolidMod.initModelingKernelWasmSync(coreBytes);
  const rawFull = wasmFullMod.initModelingKernelWasmSync(fullBytes);
  try {
    const coreActive = Boolean(wasmSolidMod.getModelingKernelWasm());
    const fullActive = Boolean(wasmFullMod.getModelingKernelWasm());
    const solidRes = modelingMod.modelingScope((m) =>
      m.box(1).bevel('top', { width: 0.05, segments: 1 }).unwrapUvs().toMeshAsset({ key: 'coex-core' }),
    );
    const legacy = legacyMod.model();
    legacy.box({ size: [1, 1, 1] });
    legacy.uv.project({ mode: 'box', scale: 1 });
    const legacyRes = legacy.toMesh();
    legacy.dispose();
    const liveCoreAfter = liveHandlesOf(rawCore);
    const liveFullAfter = liveHandlesOf(rawFull);
    const passed =
      coreActive && fullActive && solidRes.ok && legacyRes.ok && liveCoreAfter === 0 && liveFullAfter === 0;
    return { status: passed ? 'pass' : 'fail', coreActive, fullActive, solidOk: solidRes.ok, legacyOk: legacyRes.ok, liveCoreAfter, liveFullAfter };
  } catch (e) {
    return { status: 'fail', error: e instanceof Error ? e.message : String(e) };
  } finally {
    wasmSolidMod.unloadModelingKernelWasm();
  }
}

function validateMeasuredOutput(label, output, failures) {
  if (!output) {
    failures.push(`${label}: missing mesh output stats`);
    return;
  }
  if (!output.aabbFinite || !output.aabbMin?.every(Number.isFinite) || !output.aabbMax?.every(Number.isFinite)) {
    failures.push(`${label}: non-finite AABB`);
  }
  if ((output.oobIndices ?? 0) > 0) failures.push(`${label}: ${output.oobIndices} out-of-bounds indices`);
  if ((output.nonFiniteCoords ?? 0) > 0) failures.push(`${label}: ${output.nonFiniteCoords} non-finite coords`);
  if ((output.vertices ?? 0) <= 0 || (output.triangles ?? 0) <= 0) {
    failures.push(`${label}: empty mesh (${output.vertices} verts, ${output.triangles} tris)`);
  }
}

function collectSceneFailures(scenes, opts, failures) {
  for (const [sceneName, paths] of Object.entries(scenes)) {
    for (const [pathName, entry] of Object.entries(paths)) {
      const label = `scene ${sceneName}/${pathName}`;
      if (entry.status === 'fail') {
        failures.push(`${label}: fail (${entry.error ?? entry.reason ?? 'unknown'})`);
      } else if (entry.status === 'skipped' && !(opts.skipLegacy && pathName === 'legacy-model')) {
        failures.push(`${label}: skipped (${entry.reason ?? 'unknown'})`);
      } else if (entry.status === 'ok') {
        validateMeasuredOutput(label, entry.output, failures);
      }
    }
  }
}

function collectRegressionFailures(regressions, opts, failures) {
  const entries = Object.entries(regressions);
  if (!opts.skipRegressions && entries.length === 0) {
    failures.push('regressions: expected core regression checks to run');
    return;
  }
  for (const [name, reg] of entries) {
    const label = `regression ${name}`;
    if (reg.status === 'fail' || reg.status === 'skipped') {
      failures.push(`${label}: ${reg.status} (${reg.error ?? reg.reason ?? 'unknown'})`);
    }
    if (reg.liveAfter !== undefined && reg.liveAfter !== 0) {
      failures.push(`${label}: live handle leak (${reg.liveAfter})`);
    }
    if (reg.aabbFinite === false) failures.push(`${label}: non-finite AABB`);
    if ((reg.oobIndices ?? 0) > 0) failures.push(`${label}: ${reg.oobIndices} out-of-bounds indices`);
  }
}

function collectBenchmarkFailures(report, opts) {
  const failures = [];
  if (report.finalLiveHandles.core !== 0) {
    failures.push(`finalLiveHandles.core=${report.finalLiveHandles.core}`);
  }
  if (report.finalLiveHandles.full !== 0) {
    failures.push(`finalLiveHandles.full=${report.finalLiveHandles.full}`);
  }
  if (report.parityCheck?.status !== 'pass') {
    failures.push(`parityCheck: ${report.parityCheck?.status ?? 'missing'} (${report.parityCheck?.error ?? report.parityCheck?.reason ?? 'unknown'})`);
  }
  if (
    report.coexistence?.status === 'fail' ||
    (report.coexistence?.status === 'skipped' && !opts.skipLegacy)
  ) {
    failures.push(`coexistence: ${report.coexistence.status} (${report.coexistence.error ?? report.coexistence.reason ?? 'unknown'})`);
  }
  collectSceneFailures(report.scenes, opts, failures);
  collectRegressionFailures(report.regressions, opts, failures);
  return failures;
}

function formatSummaryEntry(entry) {
  if (entry.status !== 'ok') {
    return { status: entry.status, reason: entry.reason ?? entry.error ?? null };
  }
  return {
    p50: entry.wallMs.p50,
    p95: entry.wallMs.p95,
    ffi: entry.ffi?.totalCalls ?? null,
    heapKb: Math.round((entry.peakHeapUsedBytes ?? 0) / 1024),
    gc: `${entry.gcPauses.count}/${entry.gcPauses.totalMs}ms`,
    wasmMb: entry.wasmLinearMemoryPeakBytes ? round(entry.wasmLinearMemoryPeakBytes / 1048576, 2) : null,
    tris: entry.output?.triangles ?? null,
    wt: entry.output?.watertight ?? null,
    live: entry.liveHandlesAfterExit ?? null,
  };
}

function buildBenchmarkSummary(report, opts) {
  return {
    out: opts.out,
    html: opts.html ?? null,
    host: report.host,
    coldLoad: report.coldLoad,
    finalLiveHandles: report.finalLiveHandles,
    scenes: Object.fromEntries(
      Object.entries(report.scenes).map(([scene, paths]) => [
        scene,
        Object.fromEntries(Object.entries(paths).map(([p, e]) => [p, formatSummaryEntry(e)])),
      ]),
    ),
    normalConfig: report.normalConfig,
    parityCheck: report.parityCheck?.status ?? 'missing',
    regressions: Object.fromEntries(Object.entries(report.regressions).map(([k, v]) => [k, v.status])),
    coexistence: report.coexistence,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const coreBytes = readFileSync(CORE_WASM_PATH);
  const fullBytes = readFileSync(FULL_WASM_PATH);
  const modelingLoaded = await tryImportDist(MODELING_DIST);
  const legacyLoaded = await tryImportDist(MODELING_EDIT_DIST);
  const geometryLoaded = await tryImportDist(GEOMETRY_DIST);
  const wasmSolidMod = await import(pathToFileURL(WASM_SOLID_NODE).href);
  const wasmFullMod = await import(pathToFileURL(WASM_FULL_NODE).href);
  const sceneDefs = [
    { name: 'bracket-bevel-bolts', runs: opts.runs },
    { name: 'helmet-parametric', runs: opts.heavyRuns },
    { name: 'prop-batch-64', runs: opts.runs },
  ];
  const report = {
    schema: 'forgeax-composable-bench/2',
    generatedAt: new Date().toISOString(),
    host: {
      cpu: cpus()[0]?.model ?? 'unknown',
      cores: cpus().length,
      node: process.version,
      loadAverage: round(loadavg()[0] ?? 0, 2),
      gcExposed: typeof globalThis.gc === 'function',
    },
    normalConfig: {
      composable: { normals: 'smooth', sharpAngleDeg: BENCH_SHARP_ANGLE_DEG },
      legacy: { mode: 'autoSmooth', angle: BENCH_SHARP_ANGLE_DEG },
      note: 'Legacy weighted mode omits angle; smooth/autoSmooth aligns sharp angle cutoff until single-exporter parity lands.',
    },
    coldLoad: {
      coreWasmBytes: coreBytes.byteLength,
      coreWasmMs: measureColdWasm(coreBytes, 'core'),
      fullWasmBytes: fullBytes.byteLength,
      fullWasmMs: measureColdWasm(fullBytes, 'full'),
    },
    parityCheck: verifyBoxStatsParity(geometryLoaded.mod),
    scenes: { 'bracket-bevel-bolts': {}, 'helmet-parametric': {}, 'prop-batch-64': {} },
    regressions: {},
    finalLiveHandles: { core: 0, full: 0 },
  };
  const meshStatsOf = (mesh) =>
    measureIndexedTriangles(extractPositionsFromMeshAsset(mesh, geometryLoaded.mod), mesh.indices);

  runComposablePass({ report, modelingLoaded, wasmSolidMod, coreBytes, sceneDefs, opts, meshStatsOf });
  runLegacyPass({ report, legacyLoaded, wasmFullMod, fullBytes, sceneDefs, opts, meshStatsOf });
  runGeometryPass({ report, geometryLoaded, sceneDefs, opts, meshStatsOf });
  runRegressionsPass({ report, wasmSolidMod, coreBytes, opts });
  report.coexistence = runCoexistenceCheck({
    modelingMod: modelingLoaded.mod,
    legacyMod: legacyLoaded.mod,
    wasmSolidMod,
    wasmFullMod,
    coreBytes,
    fullBytes,
  });

  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
  if (opts.html !== undefined) {
    mkdirSync(dirname(opts.html), { recursive: true });
    writeFileSync(opts.html, renderHtmlReport(report));
  }
  process.stdout.write(`${JSON.stringify(buildBenchmarkSummary(report, opts), null, 2)}\n`);
  const failures = collectBenchmarkFailures(report, opts);
  if (failures.length > 0) {
    process.stderr.write(`benchmark gate failed (${failures.length}):\n${failures.map((f) => `- ${f}`).join('\n')}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
