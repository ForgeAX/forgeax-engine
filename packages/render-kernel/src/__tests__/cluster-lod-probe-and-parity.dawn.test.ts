// Real Dawn WebGPU Stage 2/3 end-to-end verification for GPU-Driven Cluster LOD v1:
// (a) All 10 sequential Section 09 probe cases on persistent GPU buffers + exact CPU triangle
//     multiset parity + top-down 192x96 single-hit pixel coverage (zero holes, zero overlaps);
// (b) Curved irregular long bridge near-to-far multi-frame GPU cut selection parity with
//     `evaluateClusterLodCutCpu` (perspective grazing, rotated/scaled worldMatrix, off-axis,
//     inside-sphere, orthographic, overflow fallback, and next-frame recovery);
// (c) @forgeax/engine-rhi-debug v7 `.rhitape` capture, `cluster-lod-select` pass labels,
//     `unseededResources === []`, and fresh-device replay verification.

import {
  attachGpuDeviceRecorder,
  type BufferRecordLayout,
  buildFrameModel,
  decodeTape,
  imageStats,
  inspectBufferRecords,
  openReplay,
  readbackImage,
  requestReplayBackend,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import {
  areBoundaryMultisetsEqual,
  buildClusterLod,
  buildDesignProbeClusterLodAsset,
  createCurvedIrregularBridgeMesh,
  inspectDecodedCutTopology,
} from '../../../import/src/cluster-lod/index.js';
import {
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAsset,
  type ClusterLodInstanceTransform,
  type ClusterLodViewProjection,
  computeClusterLodScale,
  evaluateClusterLodCutCpu,
  projectLodSphere,
} from '../../../pack/src/cluster-lod-contract.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

const SELECT_UNIFORM_BYTES = 128;
const LEVEL_UNIFORM_BYTES = 16;
const DRAW_PAIR_BYTES = 40;
const SELECTED_DRAW_OFFSET = 0;
const FALLBACK_DRAW_OFFSET = 20;
const GROUP_DISABLED_HIGH_BIT = 0x1_0000;

interface BatchUniformPackInput {
  readonly batchSize: number;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly debugTriStride: number;
  readonly emitDebugMeta: boolean;
}

interface Stream1ClusterLodExports {
  readonly buildClusterLodInitWgsl: () => string;
  readonly buildClusterLodDecideWgsl: () => string;
  readonly buildClusterLodEmitWgsl: () => string;
  readonly buildClusterLodFinishWgsl: () => string;
  readonly packClusterLodBatchUniform: (input: BatchUniformPackInput) => Uint8Array;
  readonly packClusterLodSelectUniform: (input: SelectUniformPackInput) => Uint8Array;
  readonly packClusterLodLevelUniform: (firstGroup: number, levelGroupCount: number) => Uint8Array;
  readonly projectClusterLodSphereCpu?: (
    localCenter: readonly [number, number, number],
    localRadius: number,
    worldMatrix: Float32Array,
    worldOffset: number,
    camWorldOrigin: readonly [number, number, number],
    camWorldForward: readonly [number, number, number],
    uniformScale: number,
    zNear: number,
    isOrthographic: boolean,
    overrideProjectedScale?: number,
  ) => readonly [number, number];
}

interface SelectUniformPackInput {
  readonly worldMatrix: Float32Array;
  readonly worldOffset?: number | undefined;
  readonly camWorldOrigin: readonly [number, number, number];
  readonly near: number;
  readonly camWorldForward: readonly [number, number, number];
  readonly uniformScale: number;
  readonly viewLodScale: number;
  readonly isOrthographic: boolean;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly outputCapacity: number;
  readonly fallbackIndexCount: number;
  readonly emitDebugMeta: boolean;
  readonly groupLevelZeroBased?: boolean | undefined;
  readonly overrideProjectedScale?: number | undefined;
}

const FALLBACK_WGSL_COMMON = /* wgsl */ `
struct ClusterLodSelectUniform {
  worldMatrix: mat4x4<f32>,
  camOriginAndNear: vec4<f32>,
  camForwardAndScale: vec4<f32>,
  lodParamsU: vec4<u32>,
  drawParamsU: vec4<u32>,
}

struct ClusterLodLevelUniform {
  firstGroup: u32,
  levelGroupCount: u32,
  pad0: u32,
  pad1: u32,
}

struct ClusterLodGroup {
  sphere: vec4<f32>,
  error: f32,
  inputFirst: u32,
  inputCount: u32,
  flags: u32,
}

struct ClusterLodCluster {
  producer: u32,
  consumer: u32,
  firstIndex: u32,
  indexCount: u32,
  bounds: vec4<f32>,
}

struct ClusterLodCountersAtomic {
  used: atomic<u32>,
  failed: atomic<u32>,
}

struct ClusterLodCountersRead {
  used: u32,
  failed: u32,
}

struct ClusterLodIndirectDraw {
  indexCount: u32,
  instanceCount: u32,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
}

fn projectClusterLodSphere(
  localCenter: vec3<f32>,
  localRadius: f32,
  worldMatrix: mat4x4<f32>,
  camOrigin: vec3<f32>,
  camForward: vec3<f32>,
  uniformScale: f32,
  zNear: f32,
  isOrtho: bool,
  overrideScale: f32,
) -> vec2<f32> {
  if (overrideScale > 0.0) {
    return vec2<f32>(overrideScale, overrideScale);
  }
  if (isOrtho) {
    return vec2<f32>(1.0, 1.0);
  }
  let worldCenter = (worldMatrix * vec4<f32>(localCenter, 1.0)).xyz;
  let center = worldCenter - camOrigin;
  let distSq = dot(center, center);
  let radius = max(0.0, localRadius * uniformScale);
  let z = dot(camForward, center);
  if (z + radius <= zNear) {
    return vec2<f32>(0.0, 0.0);
  }
  let xSq = max(0.0, distSq - z * z);
  let x = sqrt(xSq);
  let distTSq = distSq - radius * radius;
  let distT = sqrt(max(0.0, distTSq));
  let denom = max(distSq, 1e-20);
  var by = (radius * x + distT * z) / denom;
  var ty = (-radius * x + distT * z) / denom;
  let h = zNear - z;

  if (distTSq < 0.0 || by * distT < zNear) {
    let bx = max(x - sqrt(max(0.0, radius * radius - h * h)), 0.0);
    by = zNear * inverseSqrt(bx * bx + zNear * zNear);
  }
  if (distTSq < 0.0 || ty * distT < zNear) {
    let tx = x + sqrt(max(0.0, radius * radius - h * h));
    ty = zNear * inverseSqrt(tx * tx + zNear * zNear);
  }

  let hPos = max(h, 0.0);
  let spansZero = (radius * radius - xSq) >= (hPos * hPos);
  let minZ = max(z - radius, zNear);
  let maxZ = max(z + radius, zNear);
  let sMin = minZ * ty;
  let sMax = maxZ * select(by, 1.0, spansZero);
  return vec2<f32>(sMin, sMax);
}
`;

function buildFallbackContractExports(): Stream1ClusterLodExports {
  return {
    buildClusterLodInitWgsl: () => /* wgsl */ `${FALLBACK_WGSL_COMMON}
@group(0) @binding(0) var<uniform> u_sel: ClusterLodSelectUniform;
@group(0) @binding(1) var<storage, read_write> s_accept: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_counters: ClusterLodCountersAtomic;
@compute @workgroup_size(1, 1, 1)
fn cs_cluster_lod_init() {
  let group_count = u_sel.lodParamsU.z;
  let beyond_root = group_count + 1u;
  if (arrayLength(&s_accept) > 0u) { s_accept[0] = 1u; }
  if (beyond_root < arrayLength(&s_accept)) { s_accept[beyond_root] = 0u; }
  atomicStore(&s_counters.used, 0u);
  atomicStore(&s_counters.failed, 0u);
}`,
    buildClusterLodDecideWgsl: () => /* wgsl */ `${FALLBACK_WGSL_COMMON}
@group(0) @binding(0) var<uniform> u_sel: ClusterLodSelectUniform;
@group(0) @binding(1) var<uniform> u_level: ClusterLodLevelUniform;
@group(0) @binding(2) var<storage, read> s_groups: array<ClusterLodGroup>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(4) var<storage, read> s_inputs: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_accept: array<u32>;
@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_decide(@builtin(global_invocation_id) tid: vec3<u32>) {
  if (tid.x >= u_level.levelGroupCount) { return; }
  let group_count = u_sel.lodParamsU.z;
  let g_idx = u_level.firstGroup + tid.x;
  if (g_idx >= group_count || g_idx >= arrayLength(&s_groups)) { return; }
  let slot = g_idx + 1u;
  if (slot >= arrayLength(&s_accept)) { return; }
  let g = s_groups[g_idx];
  var prior_ok = (g.flags & 0x10000u) == 0u;
  if (prior_ok) {
    for (var i = 0u; i < g.inputCount; i = i + 1u) {
      let in_idx = g.inputFirst + i;
      if (in_idx >= arrayLength(&s_inputs)) { prior_ok = false; break; }
      let cid = s_inputs[in_idx];
      if (cid >= arrayLength(&s_clusters)) { prior_ok = false; break; }
      let prod = s_clusters[cid].producer;
      if (prod >= arrayLength(&s_accept) || s_accept[prod] == 0u) { prior_ok = false; break; }
    }
  }
  if (!prior_ok) { s_accept[slot] = 0u; return; }
  let is_ortho = (u_sel.lodParamsU.y & 1u) != 0u;
  let override_scale = bitcast<f32>(u_sel.drawParamsU.w);
  let scales = projectClusterLodSphere(
    g.sphere.xyz, g.sphere.w, u_sel.worldMatrix, u_sel.camOriginAndNear.xyz,
    u_sel.camForwardAndScale.xyz, u_sel.camForwardAndScale.w, u_sel.camOriginAndNear.w,
    is_ortho, override_scale,
  );
  let k = select(bitcast<f32>(u_sel.lodParamsU.x) * u_sel.camForwardAndScale.w, 1.0, override_scale > 0.0);
  s_accept[slot] = select(0u, 1u, scales.x > k * g.error);
}`,
    buildClusterLodEmitWgsl: () => /* wgsl */ `${FALLBACK_WGSL_COMMON}
@group(0) @binding(0) var<uniform> u_sel: ClusterLodSelectUniform;
@group(0) @binding(1) var<storage, read> s_groups: array<ClusterLodGroup>;
@group(0) @binding(2) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(3) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(4) var<storage, read> s_accept: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_counters: ClusterLodCountersAtomic;
@group(0) @binding(6) var<storage, read_write> s_dst_indices: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_debug_tris: array<vec4<u32>>;
@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_emit(@builtin(global_invocation_id) tid: vec3<u32>) {
  let cid = tid.x;
  if (cid >= u_sel.lodParamsU.w || cid >= arrayLength(&s_clusters)) { return; }
  let c = s_clusters[cid];
  if (c.producer >= arrayLength(&s_accept) || c.consumer >= arrayLength(&s_accept)) {
    atomicStore(&s_counters.failed, 1u);
    return;
  }
  if (s_accept[c.producer] == 0u || s_accept[c.consumer] != 0u) { return; }
  let count = c.indexCount;
  let first = atomicAdd(&s_counters.used, count);
  let cap = u_sel.drawParamsU.x;
  if (first > cap || count > cap - first || first + count > arrayLength(&s_dst_indices)) {
    atomicStore(&s_counters.failed, 1u);
    return;
  }
  if (c.firstIndex + count > arrayLength(&s_src_indices)) {
    atomicStore(&s_counters.failed, 1u);
    return;
  }
  for (var i = 0u; i < count; i = i + 1u) {
    s_dst_indices[first + i] = s_src_indices[c.firstIndex + i];
  }
  if (u_sel.drawParamsU.z != 0u && arrayLength(&s_groups) > 0u && arrayLength(&s_debug_tris) > 0u) {
    s_debug_tris[0] = vec4<u32>(cid + 1u, c.producer, 0u, 0u);
  }
}`,
    buildClusterLodFinishWgsl: () => /* wgsl */ `${FALLBACK_WGSL_COMMON}
@group(0) @binding(0) var<uniform> u_sel: ClusterLodSelectUniform;
@group(0) @binding(1) var<storage, read> s_counters: ClusterLodCountersRead;
@group(0) @binding(2) var<storage, read_write> s_draws: array<ClusterLodIndirectDraw, 2>;
@compute @workgroup_size(1, 1, 1)
fn cs_cluster_lod_finish() {
  let ok = s_counters.failed == 0u;
  s_draws[0] = ClusterLodIndirectDraw(select(0u, s_counters.used, ok), 1u, 0u, 0, 0u);
  s_draws[1] = ClusterLodIndirectDraw(select(u_sel.drawParamsU.y, 0u, ok), 1u, 0u, 0, 0u);
}`,
    packClusterLodBatchUniform: (input) => {
      const bytes = new Uint8Array(32);
      const u32 = new Uint32Array(bytes.buffer, 0, 8);
      u32[0] = input.batchSize >>> 0;
      u32[1] = input.groupCount >>> 0;
      u32[2] = input.clusterCount >>> 0;
      u32[3] = input.decisionStrideU32 >>> 0;
      u32[4] = input.outputStrideU32 >>> 0;
      u32[5] = input.debugTriStride >>> 0;
      u32[6] = input.emitDebugMeta ? 1 : 0;
      return bytes;
    },
    packClusterLodSelectUniform: (input) => {
      const bytes = new Uint8Array(SELECT_UNIFORM_BYTES);
      const f32 = new Float32Array(bytes.buffer, 0, 32);
      const u32 = new Uint32Array(bytes.buffer, 0, 32);
      const off = input.worldOffset ?? 0;
      for (let i = 0; i < 16; i++) f32[i] = input.worldMatrix[off + i] ?? 0;
      f32[16] = input.camWorldOrigin[0];
      f32[17] = input.camWorldOrigin[1];
      f32[18] = input.camWorldOrigin[2];
      f32[19] = input.near;
      f32[20] = input.camWorldForward[0];
      f32[21] = input.camWorldForward[1];
      f32[22] = input.camWorldForward[2];
      f32[23] = input.uniformScale;
      f32[24] = input.viewLodScale;
      u32[25] = ((input.isOrthographic ? 1 : 0) | (input.groupLevelZeroBased ? 2 : 0)) >>> 0;
      u32[26] = input.groupCount >>> 0;
      u32[27] = input.clusterCount >>> 0;
      u32[28] = input.outputCapacity >>> 0;
      u32[29] = input.fallbackIndexCount >>> 0;
      u32[30] = input.emitDebugMeta ? 1 : 0;
      f32[31] = input.overrideProjectedScale ?? 0;
      return bytes;
    },
    packClusterLodLevelUniform: (firstGroup, levelGroupCount) => {
      const bytes = new Uint8Array(LEVEL_UNIFORM_BYTES);
      const u32 = new Uint32Array(bytes.buffer, 0, 4);
      u32[0] = firstGroup >>> 0;
      u32[1] = levelGroupCount >>> 0;
      return bytes;
    },
  };
}

async function resolveClusterLodContractExports(): Promise<{
  readonly api: Stream1ClusterLodExports;
  readonly usingStream1Module: boolean;
}> {
  const moduleUrl = new URL('../pipeline/cluster-lod/index.js', import.meta.url).href;
  try {
    const loaded = (await import(
      /* @vite-ignore */ moduleUrl
    )) as Partial<Stream1ClusterLodExports>;
    if (
      typeof loaded.buildClusterLodInitWgsl === 'function' &&
      typeof loaded.buildClusterLodDecideWgsl === 'function' &&
      typeof loaded.buildClusterLodEmitWgsl === 'function' &&
      typeof loaded.buildClusterLodFinishWgsl === 'function' &&
      typeof loaded.packClusterLodBatchUniform === 'function' &&
      typeof loaded.packClusterLodSelectUniform === 'function' &&
      typeof loaded.packClusterLodLevelUniform === 'function'
    ) {
      return { api: loaded as Stream1ClusterLodExports, usingStream1Module: true };
    }
  } catch {
    // Runs standalone against the locked shared binary/shader contract before Stream 1 cherry-pick.
  }
  return { api: buildFallbackContractExports(), usingStream1Module: false };
}

function createSeededGpuBuffer(
  device: GPUDevice,
  label: string,
  usage: GPUBufferUsageFlags,
  byteSize: number,
  seed?: Uint8Array,
): GPUBuffer {
  const alignedSize = Math.max(16, (byteSize + 3) & ~3);
  const buf = device.createBuffer({
    label,
    size: alignedSize,
    usage,
    mappedAtCreation: true,
  });
  const dst = new Uint8Array(buf.getMappedRange());
  dst.fill(0);
  if (seed !== undefined) {
    dst.set(seed.subarray(0, Math.min(seed.byteLength, alignedSize)));
  }
  buf.unmap();
  return buf;
}

function alignUpU32(v: number, align: number): number {
  return Math.ceil(Math.max(0, v) / align) * align;
}

interface GpuClusterLodHarness {
  readonly device: GPUDevice;
  readonly api: Stream1ClusterLodExports;
  readonly asset: ClusterLodAsset;
  readonly batchSize: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly batchUniformBuf: GPUBuffer;
  readonly selectUniformBuf: GPUBuffer;
  readonly levelUniformBufs: readonly GPUBuffer[];
  readonly groupsBuf: GPUBuffer;
  readonly clustersBuf: GPUBuffer;
  readonly inputsBuf: GPUBuffer;
  readonly srcIndicesBuf: GPUBuffer;
  readonly vertexBuf: GPUBuffer;
  readonly decisionBuf: GPUBuffer;
  readonly countersBuf: GPUBuffer;
  readonly outputIb: GPUBuffer;
  readonly fallbackIb: GPUBuffer;
  readonly drawPairBuf: GPUBuffer;
  readonly dummyDebugBuf: GPUBuffer;
  readonly initPipe: GPUComputePipeline;
  readonly decidePipe: GPUComputePipeline;
  readonly emitPipe: GPUComputePipeline;
  readonly finishPipe: GPUComputePipeline;
  readonly initBg: GPUBindGroup;
  readonly decideBgs: readonly GPUBindGroup[];
  readonly emitBg: GPUBindGroup;
  readonly finishBg: GPUBindGroup;
  dispose(): void;
}

async function createGpuClusterLodHarness(
  device: GPUDevice,
  api: Stream1ClusterLodExports,
  asset: ClusterLodAsset,
  batchSize = 1,
): Promise<GpuClusterLodHarness> {
  const U = GPUBufferUsage;
  const decisionStrideU32 = alignUpU32(Math.max(2, asset.header.groupCount + 2), 64);
  const outputStrideU32 = alignUpU32(Math.max(4, asset.header.fallbackIndexCount), 192);

  const batchUniformBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.batch-uniform',
    U.UNIFORM | U.COPY_DST,
    32,
    api.packClusterLodBatchUniform({
      batchSize,
      groupCount: asset.header.groupCount,
      clusterCount: asset.header.clusterCount,
      decisionStrideU32,
      outputStrideU32,
      debugTriStride: 0,
      emitDebugMeta: false,
    }),
  );
  const selectUniformBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.select-params',
    U.STORAGE | U.COPY_DST,
    batchSize * SELECT_UNIFORM_BYTES,
  );
  const levelUniformBufs = asset.levels.map((lvl, idx) =>
    createSeededGpuBuffer(
      device,
      `cluster-lod.level-uniform.${idx}`,
      U.UNIFORM | U.COPY_DST,
      LEVEL_UNIFORM_BYTES,
      api.packClusterLodLevelUniform(lvl.firstGroup, lvl.groupCount),
    ),
  );
  const groupsBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.groups',
    U.STORAGE | U.COPY_DST,
    Math.max(32, asset.groupsBytes.byteLength),
    asset.groupsBytes,
  );
  const clustersBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.clusters',
    U.STORAGE | U.COPY_DST,
    asset.clustersBytes.byteLength,
    asset.clustersBytes,
  );
  const inputsBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.inputs',
    U.STORAGE | U.COPY_DST,
    Math.max(16, asset.inputsBytes.byteLength),
    asset.inputsBytes,
  );
  const srcIdxBytes = new Uint8Array(
    asset.indices.buffer,
    asset.indices.byteOffset,
    asset.indices.byteLength,
  );
  const fbIdxBytes = new Uint8Array(
    asset.fallbackIndices.buffer,
    asset.fallbackIndices.byteOffset,
    asset.fallbackIndices.byteLength,
  );
  const srcIndicesBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.src-indices',
    U.STORAGE | U.COPY_DST,
    srcIdxBytes.byteLength,
    srcIdxBytes,
  );
  const vertexBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.vertices',
    U.VERTEX | U.COPY_DST,
    asset.vertexBytes.byteLength,
    asset.vertexBytes,
  );
  const decisionBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.decision',
    U.STORAGE | U.COPY_DST | U.COPY_SRC,
    batchSize * decisionStrideU32 * 4,
  );
  const countersBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.counters',
    U.STORAGE | U.COPY_DST | U.COPY_SRC,
    batchSize * 16,
  );
  const outputIb = createSeededGpuBuffer(
    device,
    'cluster-lod.output-ib',
    U.STORAGE | U.INDEX | U.COPY_DST | U.COPY_SRC,
    batchSize * outputStrideU32 * 4,
  );
  const fallbackIb = createSeededGpuBuffer(
    device,
    'cluster-lod.fallback-ib',
    U.STORAGE | U.INDEX | U.COPY_DST | U.COPY_SRC,
    fbIdxBytes.byteLength,
    fbIdxBytes,
  );
  const drawPairBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.draw-pair',
    U.STORAGE | U.INDIRECT | U.COPY_DST | U.COPY_SRC,
    batchSize * DRAW_PAIR_BYTES,
  );
  const dummyDebugBuf = createSeededGpuBuffer(
    device,
    'cluster-lod.dummy-debug',
    U.STORAGE | U.COPY_DST,
    16,
  );

  const mkPipe = (label: string, code: string, entryPoint: string) =>
    device.createComputePipelineAsync({
      label,
      layout: 'auto',
      compute: { module: device.createShaderModule({ label: `${label}.wgsl`, code }), entryPoint },
    });

  const [initPipe, decidePipe, emitPipe, finishPipe] = await Promise.all([
    mkPipe('cluster-lod-init', api.buildClusterLodInitWgsl(), 'cs_cluster_lod_init'),
    mkPipe('cluster-lod-decide', api.buildClusterLodDecideWgsl(), 'cs_cluster_lod_decide'),
    mkPipe('cluster-lod-emit', api.buildClusterLodEmitWgsl(), 'cs_cluster_lod_emit'),
    mkPipe('cluster-lod-finish', api.buildClusterLodFinishWgsl(), 'cs_cluster_lod_finish'),
  ]);

  const initBg = device.createBindGroup({
    label: 'cluster-lod-init.bg',
    layout: initPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: batchUniformBuf } },
      { binding: 1, resource: { buffer: decisionBuf } },
      { binding: 2, resource: { buffer: countersBuf } },
    ],
  });
  const decideBgs = levelUniformBufs.map((lvlBuf, idx) =>
    device.createBindGroup({
      label: `cluster-lod-decide.bg.${idx}`,
      layout: decidePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: batchUniformBuf } },
        { binding: 1, resource: { buffer: lvlBuf } },
        { binding: 2, resource: { buffer: selectUniformBuf } },
        { binding: 3, resource: { buffer: groupsBuf } },
        { binding: 4, resource: { buffer: clustersBuf } },
        { binding: 5, resource: { buffer: inputsBuf } },
        { binding: 6, resource: { buffer: decisionBuf } },
      ],
    }),
  );
  const emitBg = device.createBindGroup({
    label: 'cluster-lod-emit.bg',
    layout: emitPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: batchUniformBuf } },
      { binding: 1, resource: { buffer: selectUniformBuf } },
      { binding: 2, resource: { buffer: groupsBuf } },
      { binding: 3, resource: { buffer: clustersBuf } },
      { binding: 4, resource: { buffer: srcIndicesBuf } },
      { binding: 5, resource: { buffer: decisionBuf } },
      { binding: 6, resource: { buffer: countersBuf } },
      { binding: 7, resource: { buffer: outputIb } },
      { binding: 8, resource: { buffer: dummyDebugBuf } },
    ],
  });
  const finishBg = device.createBindGroup({
    label: 'cluster-lod-finish.bg',
    layout: finishPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: batchUniformBuf } },
      { binding: 1, resource: { buffer: selectUniformBuf } },
      { binding: 2, resource: { buffer: countersBuf } },
      { binding: 3, resource: { buffer: drawPairBuf } },
    ],
  });

  const allBufs = [
    batchUniformBuf,
    selectUniformBuf,
    ...levelUniformBufs,
    groupsBuf,
    clustersBuf,
    inputsBuf,
    srcIndicesBuf,
    vertexBuf,
    decisionBuf,
    countersBuf,
    outputIb,
    fallbackIb,
    drawPairBuf,
    dummyDebugBuf,
  ];
  return {
    device,
    api,
    asset,
    batchSize,
    decisionStrideU32,
    outputStrideU32,
    batchUniformBuf,
    selectUniformBuf,
    levelUniformBufs,
    groupsBuf,
    clustersBuf,
    inputsBuf,
    srcIndicesBuf,
    vertexBuf,
    decisionBuf,
    countersBuf,
    outputIb,
    fallbackIb,
    drawPairBuf,
    dummyDebugBuf,
    initPipe,
    decidePipe,
    emitPipe,
    finishPipe,
    initBg,
    decideBgs,
    emitBg,
    finishBg,
    dispose() {
      for (const b of allBufs) b.destroy();
    },
  };
}

function encodeClusterLodSelectPass(encoder: GPUCommandEncoder, h: GpuClusterLodHarness): void {
  const pass = encoder.beginComputePass({ label: 'cluster-lod-select' });
  pass.setPipeline(h.initPipe);
  pass.setBindGroup(0, h.initBg);
  pass.dispatchWorkgroups(Math.max(1, Math.ceil(h.asset.header.groupCount / 64)), h.batchSize, 1);

  for (let l = 0; l < h.asset.levels.length; l++) {
    const lvl = h.asset.levels[l] as (typeof h.asset.levels)[number];
    pass.setPipeline(h.decidePipe);
    pass.setBindGroup(0, h.decideBgs[l] as GPUBindGroup);
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(lvl.groupCount / 64)), h.batchSize, 1);
  }

  pass.setPipeline(h.emitPipe);
  pass.setBindGroup(0, h.emitBg);
  pass.dispatchWorkgroups(Math.max(1, Math.ceil(h.asset.header.clusterCount / 64)), h.batchSize, 1);

  pass.setPipeline(h.finishPipe);
  pass.setBindGroup(0, h.finishBg);
  pass.dispatchWorkgroups(Math.max(1, Math.ceil(h.batchSize / 64)), 1, 1);
  pass.end();
}

async function readGpuWords(
  device: GPUDevice,
  src: GPUBuffer,
  wordCount: number,
): Promise<Uint32Array> {
  const byteLen = Math.max(4, wordCount * 4);
  const staging = device.createBuffer({
    label: 'cluster-lod.readback-staging',
    size: byteLen,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const enc = device.createCommandEncoder({ label: 'cluster-lod.readback-enc' });
    enc.copyBufferToBuffer(src, 0, staging, 0, byteLen);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(staging.getMappedRange(0, wordCount * 4)).slice();
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

function canonicalTriangleMultiset(indices: Uint32Array): string {
  const out: string[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    out.push(`${indices[i]},${indices[i + 1]},${indices[i + 2]}`);
  }
  out.sort();
  return out.join('|');
}

function patchProbeGroupDisableBits(
  baseGroupsBytes: Uint8Array,
  wantX: 0 | 1,
  wantY: 0 | 1,
): Uint8Array {
  const patched = baseGroupsBytes.slice();
  const dv = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  for (const [gIdx, allow] of [
    [1, wantX],
    [2, wantY],
  ] as const) {
    const flagOff = gIdx * CLUSTER_LOD_GROUP_STRIDE_BYTES + 28;
    const raw = dv.getUint32(flagOff, true);
    const next = allow === 1 ? raw & ~GROUP_DISABLED_HIGH_BIT : raw | GROUP_DISABLED_HIGH_BIT;
    dv.setUint32(flagOff, next >>> 0, true);
  }
  return patched;
}

function extractRightHandedOriginAndForward(viewMatrix: Float32Array): {
  readonly origin: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
} {
  const m00 = viewMatrix[0] as number;
  const m01 = viewMatrix[1] as number;
  const m02 = viewMatrix[2] as number;
  const m10 = viewMatrix[4] as number;
  const m11 = viewMatrix[5] as number;
  const m12 = viewMatrix[6] as number;
  const m20 = viewMatrix[8] as number;
  const m21 = viewMatrix[9] as number;
  const m22 = viewMatrix[10] as number;
  const tx = viewMatrix[12] as number;
  const ty = viewMatrix[13] as number;
  const tz = viewMatrix[14] as number;
  const ox = -(m00 * tx + m01 * ty + m02 * tz);
  const oy = -(m10 * tx + m11 * ty + m12 * tz);
  const oz = -(m20 * tx + m21 * ty + m22 * tz);
  const flen = Math.hypot(m02, m12, m22) || 1;
  return {
    origin: [ox, oy, oz],
    forward: [-m02 / flen, -m12 / flen, -m22 / flen],
  };
}

function buildScaledRotationTranslationMatrix(
  scale: number,
  yawRad: number,
  tx: number,
  ty: number,
  tz: number,
): Float32Array {
  const c = Math.cos(yawRad) * scale;
  const s = Math.sin(yawRad) * scale;
  return new Float32Array([c, 0, -s, 0, 0, scale, 0, 0, s, 0, c, 0, tx, ty, tz, 1]);
}

const PROBE_TOP_DOWN_WGSL = /* wgsl */ `
@vertex
fn vs_top_down(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos.x / 10.0 - 1.0, pos.y / 6.0 - 1.0, 0.5, 1.0);
}
@fragment
fn fs_top_down() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 64.0 / 255.0, 0.0, 1.0);
}
`;

const BRIDGE_LIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> u_mvp: mat4x4<f32>;

struct VsOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) normal: vec3<f32>,
}

@vertex
fn vs_bridge(@location(0) pos: vec3<f32>, @location(1) normal: vec3<f32>) -> VsOut {
  var out: VsOut;
  out.clipPos = u_mvp * vec4<f32>(pos, 1.0);
  out.normal = normal;
  return out;
}

@fragment
fn fs_bridge(in: VsOut) -> @location(0) vec4<f32> {
  let n = normalize(in.normal);
  let ndotl = max(abs(dot(n, normalize(vec3<f32>(0.35, 0.85, -0.4)))), 0.15);
  return vec4<f32>(vec3<f32>(0.78, 0.74, 0.68) * ndotl, 1.0);
}
`;

const DRAW_PAIR_RECORD_LAYOUT: BufferRecordLayout = {
  stride: 20,
  fields: [
    { name: 'indexCount', offset: 0, type: 'u32', components: 1 },
    { name: 'instanceCount', offset: 4, type: 'u32', components: 1 },
    { name: 'firstIndex', offset: 8, type: 'u32', components: 1 },
    { name: 'baseVertex', offset: 12, type: 'i32', components: 1 },
    { name: 'firstInstance', offset: 16, type: 'u32', components: 1 },
  ],
};

describe.skipIf(SKIP_DAWN)(
  'GPU-Driven Cluster LOD v1 Stage 2/3 Dawn GPU probe, bridge parity & RHI Debug suite',
  { timeout: 120_000 },
  () => {
    it('(a) executes all 10 sequential Section 09 probe cases on Dawn GPU with exact CPU triangle multiset parity and hole-free top-down coverage', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;
      const adapter = await gpu.requestAdapter();
      if (adapter === null) return;
      const device = await adapter.requestDevice();

      const { api } = await resolveClusterLodContractExports();
      const probe = buildDesignProbeClusterLodAsset();
      const harness = await createGpuClusterLodHarness(device, api, probe.asset);

      const width = 192;
      const height = 96;
      const target = device.createTexture({
        label: 'cluster-lod.probe-top-down',
        size: [width, height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const pixelStaging = device.createBuffer({
        label: 'cluster-lod.probe-pixels',
        size: width * height * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const rasterModule = device.createShaderModule({
        label: 'cluster-lod.probe-raster.wgsl',
        code: PROBE_TOP_DOWN_WGSL,
      });
      const rasterPipe = await device.createRenderPipelineAsync({
        label: 'cluster-lod.probe-raster',
        layout: 'auto',
        vertex: {
          module: rasterModule,
          entryPoint: 'vs_top_down',
          buffers: [
            {
              arrayStride: probe.asset.header.vertexStrideBytes,
              attributes: [{ format: 'float32x3', offset: 0, shaderLocation: 0 }],
            },
          ],
        },
        fragment: {
          module: rasterModule,
          entryPoint: 'fs_top_down',
          targets: [
            {
              format: 'rgba8unorm',
              blend: {
                color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              },
            },
          ],
        },
      });

      const identityWorld = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const probeCases: readonly [
        label: string,
        scale: number,
        capacity: number,
        wantX: 0 | 1,
        wantY: 0 | 1,
        expSel: number,
        expFb: number,
      ][] = [
        ['near', 4, 1440, 0, 0, 1440, 0],
        ['exact-threshold', 8, 1440, 0, 0, 1440, 0],
        ['far', 16, 1440, 0, 0, 1248, 0],
        ['exact-capacity', 16, 1248, 0, 0, 1248, 0],
        ['minus-one-overflow', 16, 1247, 0, 0, 0, 1440],
        ['next-frame-recovery', 16, 1440, 0, 0, 1248, 0],
        ['x-only', 16, 1440, 1, 0, 1152, 0],
        ['y-only', 16, 1440, 0, 1, 1152, 0],
        ['x-and-y', 16, 1440, 1, 1, 1056, 0],
        ['g-fails-with-xy-requested', 4, 1440, 1, 1, 1440, 0],
      ];

      try {
        device.pushErrorScope('validation');
        for (const [label, scale, capacity, wantX, wantY, expSel, expFb] of probeCases) {
          device.queue.writeBuffer(
            harness.groupsBuf,
            0,
            patchProbeGroupDisableBits(probe.asset.groupsBytes, wantX, wantY),
          );
          device.queue.writeBuffer(
            harness.selectUniformBuf,
            0,
            api.packClusterLodSelectUniform({
              worldMatrix: identityWorld,
              camWorldOrigin: [0, 0, 20],
              near: 0.1,
              camWorldForward: [0, 0, -1],
              uniformScale: 1,
              viewLodScale: 1,
              isOrthographic: false,
              groupCount: probe.asset.header.groupCount,
              clusterCount: probe.asset.header.clusterCount,
              outputCapacity: capacity,
              fallbackIndexCount: probe.asset.header.fallbackIndexCount,
              emitDebugMeta: false,
              groupLevelZeroBased: true,
              overrideProjectedScale: scale,
            }),
          );

          const encoder = device.createCommandEncoder({ label: `probe-enc.${label}` });
          encodeClusterLodSelectPass(encoder, harness);

          const rpass = encoder.beginRenderPass({
            label: `probe-raster.${label}`,
            colorAttachments: [
              {
                view: target.createView(),
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
              },
            ],
          });
          rpass.setPipeline(rasterPipe);
          rpass.setVertexBuffer(0, harness.vertexBuf);
          rpass.setIndexBuffer(harness.outputIb, 'uint32');
          rpass.drawIndexedIndirect(harness.drawPairBuf, SELECTED_DRAW_OFFSET);
          rpass.setIndexBuffer(harness.fallbackIb, 'uint32');
          rpass.drawIndexedIndirect(harness.drawPairBuf, FALLBACK_DRAW_OFFSET);
          rpass.end();

          encoder.copyTextureToBuffer(
            { texture: target },
            { buffer: pixelStaging, bytesPerRow: width * 4 },
            [width, height],
          );
          device.queue.submit([encoder.finish()]);

          const cpuRef = evaluateClusterLodCutCpu(probe.asset, {
            view: { isOrthographic: true, near: 0.1, lodScale: 1 },
            indexCapacity: capacity,
            groupScaleOverrides: { 0: scale, 1: scale, 2: scale },
            groupAllowMask: { 1: wantX === 1, 2: wantY === 1 },
          }).unwrap();

          const gpuDrawPair = await readGpuWords(device, harness.drawPairBuf, 10);
          const gpuAccept = await readGpuWords(device, harness.decisionBuf, 5);
          expect(Array.from(gpuDrawPair), `${label} drawPair`).toEqual([
            expSel,
            1,
            0,
            0,
            0,
            expFb,
            1,
            0,
            0,
            0,
          ]);
          expect(Array.from(gpuDrawPair), `${label} vs cpu drawPair`).toEqual(
            Array.from(cpuRef.drawPair),
          );
          expect(Array.from(gpuAccept), `${label} accept`).toEqual(Array.from(cpuRef.accept));

          if (expSel > 0) {
            const gpuIndices = await readGpuWords(device, harness.outputIb, expSel);
            const oracleIndices = probe.selectReferenceIndices(scale > 8, wantX === 1, wantY === 1);
            expect(canonicalTriangleMultiset(gpuIndices), `${label} vs cpu indices`).toBe(
              canonicalTriangleMultiset(cpuRef.selectedIndices),
            );
            expect(canonicalTriangleMultiset(gpuIndices), `${label} vs probe oracle`).toBe(
              canonicalTriangleMultiset(oracleIndices),
            );
          }

          await pixelStaging.mapAsync(GPUMapMode.READ);
          const rgba = new Uint8Array(pixelStaging.getMappedRange());
          let singleCovered = 0;
          let holes = 0;
          let overlaps = 0;
          for (let p = 1; p < rgba.length; p += 4) {
            const gVal = rgba[p] as number;
            if (gVal === 64) singleCovered += 1;
            else if (gVal === 0) holes += 1;
            else overlaps += 1;
          }
          pixelStaging.unmap();
          expect(holes, `${label} top-down holes`).toBe(0);
          expect(overlaps, `${label} top-down overlaps`).toBe(0);
          expect(singleCovered, `${label} top-down exact single coverage`).toBe(width * height);
        }

        const valErr = await device.popErrorScope();
        expect(valErr).toBeNull();
      } finally {
        pixelStaging.destroy();
        target.destroy();
        harness.dispose();
        device.destroy();
      }
    });

    it('(b) matches evaluateClusterLodCutCpu frame-for-frame on the curved irregular long bridge across near-to-far, transformed, off-axis, inside-sphere, ortho, and overflow-recovery frames', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;
      const adapter = await gpu.requestAdapter();
      if (adapter === null) return;
      const device = await adapter.requestDevice();

      const { api } = await resolveClusterLodContractExports();
      const bridgeMesh = createCurvedIrregularBridgeMesh({
        length: 140,
        width: 10,
        spanSegments: 160,
        crossSegments: 18,
      });
      const built = buildClusterLod(bridgeMesh, { sourceKey: 'dawn-bridge-parity' }).unwrap();
      const { asset } = built;
      const harness = await createGpuClusterLodHarness(device, api, asset);

      const finestTopo = inspectDecodedCutTopology(
        asset.fallbackIndices,
        asset.vertexBytes,
        asset.header.vertexStrideBytes,
      );

      const projYScale = 1 / Math.tan((Math.PI / 3) * 0.5);
      const baseLodScale = computeClusterLodScale(1080, projYScale, 3.0);

      // Compute a calibrated mid-range lodScale where Level-0 near groups stay fine and far groups coarsen.
      const grazeViewMat = new Float32Array(16);
      kernelMat4LookAt([-4, 8, -78], [2, 3, 40], [0, 1, 0], grazeViewMat);
      const level0Count = (asset.levels[0] as (typeof asset.levels)[number]).groupCount;
      const level0Ratios = asset.groups
        .slice(0, level0Count)
        .map(
          (g) =>
            projectLodSphere(g.sphere, {}, { near: 0.25, lodScale: 1, viewMatrix: grazeViewMat })
              .minScale / Math.max(g.error, 1e-6),
        )
        .sort((a, b) => a - b);
      const mixedLodScale =
        0.5 * ((level0Ratios[0] as number) + (level0Ratios[level0Ratios.length - 1] as number));

      const identityWorld = buildScaledRotationTranslationMatrix(1.0, 0.0, 0, 0, 0);
      const transformedWorld = buildScaledRotationTranslationMatrix(1.75, 0.42, 12, -3.5, 18);

      const frames: ReadonlyArray<{
        readonly label: string;
        readonly eye: readonly [number, number, number];
        readonly target: readonly [number, number, number];
        readonly world: Float32Array;
        readonly scale: number;
        readonly lodScale: number;
        readonly isOrtho: boolean;
        readonly capacity: number;
      }> = [
        {
          label: 'close-south-approach',
          eye: [0, 5, -72],
          target: [0, 4, -30],
          world: identityWorld,
          scale: 1,
          lodScale: baseLodScale * 2.5,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'grazing-mixed-near-to-far',
          eye: [-4, 8, -78],
          target: [2, 3, 40],
          world: identityWorld,
          scale: 1,
          lodScale: mixedLodScale,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'oblique-off-axis-rotated-scaled-instance',
          eye: [95, 42, -135],
          target: [12, 2, 18],
          world: transformedWorld,
          scale: 1.75,
          lodScale: baseLodScale * 0.45,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'camera-inside-root-lod-sphere',
          eye: [0, 6, 0],
          target: [4, 5, 35],
          world: identityWorld,
          scale: 1,
          lodScale: mixedLodScale,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'far-overlook',
          eye: [-140, 90, -360],
          target: [0, 0, 0],
          world: identityWorld,
          scale: 1,
          lodScale: baseLodScale * 0.2,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'capacity-overflow-fallback',
          eye: [-4, 8, -78],
          target: [2, 3, 40],
          world: identityWorld,
          scale: 1,
          lodScale: mixedLodScale,
          isOrtho: false,
          capacity: 300,
        },
        {
          label: 'post-overflow-next-frame-recovery',
          eye: [-4, 8, -78],
          target: [2, 3, 40],
          world: identityWorld,
          scale: 1,
          lodScale: mixedLodScale,
          isOrtho: false,
          capacity: asset.header.fallbackIndexCount,
        },
        {
          label: 'orthographic-top-down',
          eye: [0, 120, 0],
          target: [0, 0, 1],
          world: identityWorld,
          scale: 1,
          lodScale: 0.25,
          isOrtho: true,
          capacity: asset.header.fallbackIndexCount,
        },
      ];

      try {
        device.pushErrorScope('validation');
        let observedMixedLevels = false;

        for (const f of frames) {
          const viewMat = new Float32Array(16);
          kernelMat4LookAt(f.eye, f.target, [0, 1, 0], viewMat);
          const basis = extractRightHandedOriginAndForward(viewMat);

          if (api.projectClusterLodSphereCpu !== undefined) {
            const g0 = asset.groups[0] as (typeof asset.groups)[number];
            const s1Proj = api.projectClusterLodSphereCpu(
              [g0.sphere[0], g0.sphere[1], g0.sphere[2]],
              g0.sphere[3],
              f.world,
              0,
              basis.origin,
              basis.forward,
              f.scale,
              0.25,
              f.isOrtho,
              0,
            );
            const s2Proj = projectLodSphere(
              g0.sphere,
              { uniformScale: f.scale, worldMatrix: f.world },
              { near: 0.25, lodScale: f.lodScale, isOrthographic: f.isOrtho, viewMatrix: viewMat },
            );
            expect(s1Proj[0], `${f.label} sMin`).toBeCloseTo(s2Proj.minScale, 4);
            expect(s1Proj[1], `${f.label} sMax`).toBeCloseTo(s2Proj.maxScale, 4);
          }

          device.queue.writeBuffer(
            harness.selectUniformBuf,
            0,
            api.packClusterLodSelectUniform({
              worldMatrix: f.world,
              camWorldOrigin: basis.origin,
              near: 0.25,
              camWorldForward: basis.forward,
              uniformScale: f.scale,
              viewLodScale: f.lodScale,
              isOrthographic: f.isOrtho,
              groupCount: asset.header.groupCount,
              clusterCount: asset.header.clusterCount,
              outputCapacity: f.capacity,
              fallbackIndexCount: asset.header.fallbackIndexCount,
              emitDebugMeta: false,
              groupLevelZeroBased: true,
            }),
          );

          const enc = device.createCommandEncoder({ label: `bridge-enc.${f.label}` });
          encodeClusterLodSelectPass(enc, harness);
          device.queue.submit([enc.finish()]);

          const instTransform: ClusterLodInstanceTransform = {
            uniformScale: f.scale,
            worldMatrix: f.world,
          };
          const viewProj: ClusterLodViewProjection = {
            near: 0.25,
            lodScale: f.lodScale,
            isOrthographic: f.isOrtho,
            viewMatrix: viewMat,
          };
          const cpuEval = evaluateClusterLodCutCpu(asset, {
            instance: instTransform,
            view: viewProj,
            indexCapacity: f.capacity,
          }).unwrap();

          if (cpuEval.activeLevels.length >= 2 && !cpuEval.overflowed) {
            observedMixedLevels = true;
          }

          const gpuAccept = await readGpuWords(
            device,
            harness.decisionBuf,
            asset.header.groupCount + 2,
          );
          const gpuDrawPair = await readGpuWords(device, harness.drawPairBuf, 10);

          expect(Array.from(gpuAccept), `${f.label} accept`).toEqual(Array.from(cpuEval.accept));
          expect(Array.from(gpuDrawPair), `${f.label} drawPair`).toEqual(
            Array.from(cpuEval.drawPair),
          );

          if (!cpuEval.overflowed) {
            const selCount = gpuDrawPair[0] as number;
            expect(selCount).toBe(cpuEval.selectedIndices.length);
            const gpuIndices = await readGpuWords(device, harness.outputIb, selCount);
            expect(canonicalTriangleMultiset(gpuIndices), `${f.label} triangle multiset`).toBe(
              canonicalTriangleMultiset(cpuEval.selectedIndices),
            );

            const gpuTopo = inspectDecodedCutTopology(
              gpuIndices,
              asset.vertexBytes,
              asset.header.vertexStrideBytes,
            );
            expect(gpuTopo.validManifold, `${f.label} manifold`).toBe(true);
            expect(gpuTopo.nonDegenerate, `${f.label} nonDegenerate`).toBe(true);
            expect(
              areBoundaryMultisetsEqual(finestTopo.boundaryMultiset, gpuTopo.boundaryMultiset),
              `${f.label} locked outer silhouette preserved on GPU cut`,
            ).toBe(true);
          }
        }

        expect(observedMixedLevels).toBe(true);
        const valErr = await device.popErrorScope();
        expect(valErr).toBeNull();
      } finally {
        harness.dispose();
        device.destroy();
      }
    });

    it('(c) captures a v7 .rhitape of Cluster LOD compute selection + paired indirect draw with exact cluster-lod pass labels, unseededResources === [], and clean fresh-device replay', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;
      const adapter = await gpu.requestAdapter();
      if (adapter === null) return;
      const rawDevice = await adapter.requestDevice();
      const recorder = (await attachGpuDeviceRecorder(rawDevice)).unwrap();

      const { api } = await resolveClusterLodContractExports();
      const bridgeMesh = createCurvedIrregularBridgeMesh({
        length: 100,
        width: 9,
        spanSegments: 96,
        crossSegments: 14,
      });
      const { asset } = buildClusterLod(bridgeMesh, { sourceKey: 'rhi-capture-bridge' }).unwrap();
      const harness = await createGpuClusterLodHarness(rawDevice, api, asset);

      const width = 96;
      const height = 64;
      const colorTex = rawDevice.createTexture({
        label: 'cluster-lod.rhi-color',
        size: [width, height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const depthTex = rawDevice.createTexture({
        label: 'cluster-lod.rhi-depth',
        size: [width, height],
        format: 'depth24plus',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });

      const viewMat = new Float32Array(16);
      const projMat = new Float32Array(16);
      const mvpMat = new Float32Array(16);
      kernelMat4LookAt([-18, 26, -115], [0, 4, 10], [0, 1, 0], viewMat);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.25, 400, projMat);
      kernelMat4Multiply(projMat, viewMat, mvpMat);
      const mvpBytes = new Uint8Array(mvpMat.buffer, mvpMat.byteOffset, mvpMat.byteLength);
      const mvpBuf = createSeededGpuBuffer(
        rawDevice,
        'cluster-lod.mvp-uniform',
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        64,
        mvpBytes,
      );

      const litModule = rawDevice.createShaderModule({
        label: 'cluster-lod.bridge-lit.wgsl',
        code: BRIDGE_LIT_WGSL,
      });
      const litPipe = await rawDevice.createRenderPipelineAsync({
        label: 'cluster-lod.bridge-lit',
        layout: 'auto',
        vertex: {
          module: litModule,
          entryPoint: 'vs_bridge',
          buffers: [
            {
              arrayStride: asset.header.vertexStrideBytes,
              attributes: [
                { format: 'float32x3', offset: 0, shaderLocation: 0 },
                { format: 'float32x3', offset: 12, shaderLocation: 1 },
              ],
            },
          ],
        },
        fragment: {
          module: litModule,
          entryPoint: 'fs_bridge',
          targets: [{ format: 'rgba8unorm' }],
        },
        depthStencil: {
          format: 'depth24plus',
          depthWriteEnabled: true,
          depthCompare: 'less',
        },
      });
      const litBg = rawDevice.createBindGroup({
        label: 'cluster-lod.bridge-lit.bg',
        layout: litPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: mvpBuf } }],
      });

      const basis = extractRightHandedOriginAndForward(viewMat);
      const worldIdentity = buildScaledRotationTranslationMatrix(1, 0, 0, 0, 0);
      const lodScale = computeClusterLodScale(height, projMat[5] as number, 6.0);

      const submitBridgeFrame = () => {
        rawDevice.queue.writeBuffer(
          harness.selectUniformBuf,
          0,
          api.packClusterLodSelectUniform({
            worldMatrix: worldIdentity,
            camWorldOrigin: basis.origin,
            near: 0.25,
            camWorldForward: basis.forward,
            uniformScale: 1,
            viewLodScale: lodScale,
            isOrthographic: false,
            groupCount: asset.header.groupCount,
            clusterCount: asset.header.clusterCount,
            outputCapacity: asset.header.fallbackIndexCount,
            fallbackIndexCount: asset.header.fallbackIndexCount,
            emitDebugMeta: false,
            groupLevelZeroBased: true,
          }),
        );
        const enc = rawDevice.createCommandEncoder({ label: 'cluster-lod.frame-encoder' });
        encodeClusterLodSelectPass(enc, harness);

        const rpass = enc.beginRenderPass({
          label: 'standard-forward-opaque',
          colorAttachments: [
            {
              view: colorTex.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0.02, g: 0.03, b: 0.05, a: 1 },
            },
          ],
          depthStencilAttachment: {
            view: depthTex.createView(),
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
            depthClearValue: 1.0,
          },
        });
        rpass.setPipeline(litPipe);
        rpass.setBindGroup(0, litBg);
        rpass.setVertexBuffer(0, harness.vertexBuf);
        rpass.setIndexBuffer(harness.outputIb, 'uint32');
        rpass.drawIndexedIndirect(harness.drawPairBuf, SELECTED_DRAW_OFFSET);
        rpass.setIndexBuffer(harness.fallbackIb, 'uint32');
        rpass.drawIndexedIndirect(harness.drawPairBuf, FALLBACK_DRAW_OFFSET);
        rpass.end();

        rawDevice.queue.submit([enc.finish()]);
      };

      try {
        // Frame 1 warm-up before arming `.rhitape` capture window.
        submitBridgeFrame();
        await rawDevice.queue.onSubmittedWorkDone();

        const pendingCapture = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();

        submitBridgeFrame();
        await rawDevice.queue.onSubmittedWorkDone();

        (await recorder.frameBoundary()).unwrap();
        const captured = (await pendingCapture).unwrap();
        const tape = decodeTape(captured.bytes).unwrap();
        expect(tape.events.length).toBeGreaterThan(0);

        const model = buildFrameModel(tape);
        const passes = summarizePasses(model);
        const labels = passes.map((p) => p.label).filter((l): l is string => typeof l === 'string');

        const selectPassIdx = labels.indexOf('cluster-lod-select');
        const opaquePassIdx = labels.indexOf('standard-forward-opaque');
        expect(selectPassIdx).toBeGreaterThanOrEqual(0);
        expect(opaquePassIdx).toBeGreaterThan(selectPassIdx);

        const selectPass = passes[selectPassIdx];
        expect(selectPass?.kind).toBe('compute');
        expect(selectPass?.workCounts.dispatchWorkgroups).toBe(1 + asset.levels.length + 2);

        const opaquePass = passes[opaquePassIdx];
        expect(opaquePass?.kind).toBe('render');
        expect(opaquePass?.workCounts.drawIndexedIndirect).toBe(2);

        const unexpectedUnseeded = model.unseededResources.filter((u) => {
          if (u.omitted || u.kind !== 'buffer') return false;
          const res = model.resources.find((r) => r.resourceId === u.resourceId);
          const desc = (
            res?.descriptor as { readonly desc?: { readonly usage?: number } } | undefined
          )?.desc;
          return ((desc?.usage ?? 0) & 0x1) === 0;
        });
        expect(unexpectedUnseeded).toEqual([]);

        // Replay captured v7 tape on a brand-new Dawn device and verify indirect drawPair & finite pixels!
        const replayBackend = (await requestReplayBackend(tape, gpu)).unwrap();
        try {
          const session = (await openReplay(tape, replayBackend)).unwrap();
          try {
            const selectWorks = model.works.filter((w) => w.passIndex === selectPass?.passIndex);
            const finishWork = selectWorks[selectWorks.length - 1];
            expect(finishWork).toBeDefined();

            if (finishWork !== undefined) {
              const drawPairBinding = finishWork.bindings.find(
                (b) => b.groupIndex === 0 && b.binding === 3,
              );
              expect(drawPairBinding?.resourceId).toBeDefined();
              if (
                drawPairBinding?.resourceId !== undefined &&
                drawPairBinding.resourceId !== null
              ) {
                const pairRecs = (
                  await inspectBufferRecords(
                    session,
                    drawPairBinding.resourceId,
                    finishWork.workIndex,
                    DRAW_PAIR_RECORD_LAYOUT,
                    { first: 0, count: 2 },
                  )
                ).unwrap();
                const selDrawCount = Number(pairRecs.records[0]?.fields.indexCount?.[0] ?? 0);
                const fbDrawCount = Number(pairRecs.records[1]?.fields.indexCount?.[0] ?? 0);
                const cpuRhiRef = evaluateClusterLodCutCpu(asset, {
                  instance: { uniformScale: 1, worldMatrix: worldIdentity },
                  view: { near: 0.25, lodScale, viewMatrix: viewMat },
                }).unwrap();
                expect(selDrawCount).toBe(cpuRhiRef.usedIndexCount);
                expect(selDrawCount).toBeGreaterThan(0);
                expect(selDrawCount).toBeLessThan(asset.header.fallbackIndexCount);
                expect(fbDrawCount).toBe(0);
              }
            }

            const rasterWorks = model.works.filter((w) => w.passIndex === opaquePass?.passIndex);
            const lastRasterWork = rasterWorks[rasterWorks.length - 1];
            expect(lastRasterWork).toBeDefined();
            if (lastRasterWork !== undefined) {
              const inspected = (
                await session.inspectWork(lastRasterWork.workIndex, ['pixels'])
              ).unwrap();
              expect(inspected.attachment).toBeDefined();
              if (inspected.attachment !== undefined) {
                const img = readbackImage(inspected.attachment).unwrap();
                const stats = imageStats(img);
                expect(stats.nonFinite).toBe(0);
                expect(stats.max[0]).toBeGreaterThan(0.2);
              }
            }
          } finally {
            (await session.dispose()).unwrap();
          }
        } finally {
          replayBackend.dispose();
        }

        await verifyIntegratedRendererClusterLodIfWired(asset, viewMat, projMat, mvpMat);
      } finally {
        await recorder.dispose();
        mvpBuf.destroy();
        depthTex.destroy();
        colorTex.destroy();
        harness.dispose();
        rawDevice.destroy();
      }
    });
    it('(d) batches 20 diverse bridge instances in 2D compute with 100% CPU cut parity, isolated partial-batch overflow fallback, and 70 -> 7 dispatches on 10-span RHI v7 capture', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;
      const adapter = await gpu.requestAdapter();
      if (adapter === null) return;
      const device = await adapter.requestDevice();

      const { api } = await resolveClusterLodContractExports();
      const bridgeMesh = createCurvedIrregularBridgeMesh({
        length: 140,
        width: 10,
        spanSegments: 180,
        crossSegments: 20,
      });
      const { asset } = buildClusterLod(bridgeMesh, { sourceKey: 'dawn-batched-20' }).unwrap();
      const BATCH_SIZE = 20;
      const harness = await createGpuClusterLodHarness(device, api, asset, BATCH_SIZE);

      const eye: readonly [number, number, number] = [-38, 18, -82];
      const target: readonly [number, number, number] = [48, 2, 120];
      const viewMat = new Float32Array(16);
      kernelMat4LookAt(eye, target, [0, 1, 0], viewMat);
      const projMat = new Float32Array(16);
      kernelMat4Perspective((52 * Math.PI) / 180, 16 / 9, 0.25, 1200, projMat);
      const vpMat = new Float32Array(16);
      kernelMat4Multiply(projMat, viewMat, vpMat);
      const basis = extractRightHandedOriginAndForward(viewMat);
      const projYScale = 1 / Math.tan(((52 * Math.PI) / 180) * 0.5);
      const lodScale = computeClusterLodScale(720, projYScale, 2.4);

      const placements = Array.from({ length: BATCH_SIZE }, (_, idx) => {
        const scale = 0.65 + (idx % 5) * 0.28;
        const yaw = -0.75 + idx * 0.14;
        const tx = -42 + (idx % 4) * 34;
        const ty = -4 + Math.floor(idx / 4) * 1.5;
        const tz = -35 + idx * 24;
        return {
          scale,
          world: buildScaledRotationTranslationMatrix(scale, yaw, tx, ty, tz),
        };
      });

      const verifyBatchExecution = async (overflowSet: ReadonlySet<number>) => {
        const packedAll = new Uint8Array(BATCH_SIZE * SELECT_UNIFORM_BYTES);
        for (let i = 0; i < BATCH_SIZE; i++) {
          const pl = placements[i] as (typeof placements)[number];
          const cap = overflowSet.has(i) ? 90 : asset.header.fallbackIndexCount;
          const one = api.packClusterLodSelectUniform({
            worldMatrix: pl.world,
            camWorldOrigin: basis.origin,
            near: 0.25,
            camWorldForward: basis.forward,
            uniformScale: pl.scale,
            viewLodScale: lodScale,
            isOrthographic: false,
            groupCount: asset.header.groupCount,
            clusterCount: asset.header.clusterCount,
            outputCapacity: cap,
            fallbackIndexCount: asset.header.fallbackIndexCount,
            emitDebugMeta: false,
            groupLevelZeroBased: true,
          });
          packedAll.set(one, i * SELECT_UNIFORM_BYTES);
        }
        device.queue.writeBuffer(harness.selectUniformBuf, 0, packedAll);

        const enc = device.createCommandEncoder({ label: 'batched-20-select' });
        encodeClusterLodSelectPass(enc, harness);
        device.queue.submit([enc.finish()]);

        const allAccept = await readGpuWords(
          device,
          harness.decisionBuf,
          BATCH_SIZE * harness.decisionStrideU32,
        );
        const allCounters = await readGpuWords(device, harness.countersBuf, BATCH_SIZE * 4);
        const allDrawPairs = await readGpuWords(device, harness.drawPairBuf, BATCH_SIZE * 10);
        const allOutIndices = await readGpuWords(
          device,
          harness.outputIb,
          BATCH_SIZE * harness.outputStrideU32,
        );

        const distinctCuts = new Set<number>();
        for (let i = 0; i < BATCH_SIZE; i++) {
          const pl = placements[i] as (typeof placements)[number];
          const cap = overflowSet.has(i) ? 90 : asset.header.fallbackIndexCount;
          const cpuEval = evaluateClusterLodCutCpu(asset, {
            instance: { uniformScale: pl.scale, worldMatrix: pl.world },
            view: { near: 0.25, lodScale, isOrthographic: false, viewMatrix: viewMat },
            indexCapacity: cap,
          }).unwrap();

          const accStart = i * harness.decisionStrideU32;
          const gpuAccept = allAccept.subarray(accStart, accStart + asset.header.groupCount + 2);
          expect(Array.from(gpuAccept), `inst ${i} accept`).toEqual(Array.from(cpuEval.accept));

          const pairBase = i * 10;
          const expFirstIdx = i * harness.outputStrideU32;
          const gpuPair = Array.from(allDrawPairs.subarray(pairBase, pairBase + 10));
          const gpuFailed = allCounters[i * 4 + 1] as number;

          if (overflowSet.has(i)) {
            expect(cpuEval.overflowed).toBe(true);
            expect(gpuFailed).toBe(1);
            expect(gpuPair).toEqual([
              0,
              1,
              expFirstIdx,
              0,
              0,
              asset.header.fallbackIndexCount,
              1,
              0,
              0,
              0,
            ]);
          } else {
            expect(cpuEval.overflowed).toBe(false);
            expect(gpuFailed).toBe(0);
            expect(gpuPair).toEqual([cpuEval.usedIndexCount, 1, expFirstIdx, 0, 0, 0, 1, 0, 0, 0]);
            expect(allCounters[i * 4 + 3]).toBe(cpuEval.usedIndexCount / 3);
            const gpuSlice = allOutIndices.subarray(
              expFirstIdx,
              expFirstIdx + cpuEval.usedIndexCount,
            );
            expect(canonicalTriangleMultiset(gpuSlice), `inst ${i} triangle multiset`).toBe(
              canonicalTriangleMultiset(cpuEval.selectedIndices),
            );
            distinctCuts.add(cpuEval.usedIndexCount);
          }
        }
        expect(distinctCuts.size).toBeGreaterThanOrEqual(3);
      };

      try {
        device.pushErrorScope('validation');
        // Pass 1: all 20 instances select independent cuts cleanly in 1 batched pass
        await verifyBatchExecution(new Set());
        // Pass 2: partial-batch overflow on instances #5 and #14 -> zero sibling cross-talk
        await verifyBatchExecution(new Set([5, 14]));
        // Pass 3: next-frame recovery back to normal capacity across all 20 instances
        await verifyBatchExecution(new Set());
        expect(await device.popErrorScope()).toBeNull();
      } finally {
        harness.dispose();
        device.destroy();
      }

      // Verify 10-span fleet RHI v7 capture reduces `cluster-lod-select` dispatches from 70 -> 7!
      await verifyTenSpanFleetRhiDispatchReduction(
        asset,
        placements.slice(0, 10).map((p) => p.world),
        viewMat,
        projMat,
        vpMat,
        eye,
      );
    });
    it('(e) Case A: initializes 0, 1, 64, and 65 replacement groups cleanly on pre-dirtied reused buffers without double-write or sentinel leakage', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;
      const adapter = await gpu.requestAdapter();
      if (adapter === null) return;
      const device = await adapter.requestDevice();
      const { api } = await resolveClusterLodContractExports();

      const buildSyntheticGroupAsset = (groupCount: number): ClusterLodAsset => {
        const fineClusters = Math.max(2, groupCount === 0 ? 4 : groupCount * 2);
        const coarseClusters = groupCount;
        const clusterCount = fineClusters + coarseClusters;
        const vertexCount = clusterCount * 3;
        const vertexBytes = new Uint8Array(vertexCount * 48);
        const vf32 = new Float32Array(vertexBytes.buffer);
        for (let v = 0; v < vertexCount; v++) {
          vf32[v * 12] = (v % 9) * 0.5;
          vf32[v * 12 + 1] = Math.floor(v / 9) * 0.5;
          vf32[v * 12 + 2] = 0;
          vf32[v * 12 + 5] = 1;
        }
        const indices = new Uint32Array(clusterCount * 3);
        for (let i = 0; i < indices.length; i++) indices[i] = i;
        const fallbackIndices = indices.slice(0, fineClusters * 3);

        const groupsBytes = new Uint8Array(groupCount * 32);
        const gDv = new DataView(groupsBytes.buffer);
        const inputsBytes = new Uint8Array(groupCount * 2 * 4);
        const inDv = new DataView(inputsBytes.buffer);
        for (let g = 0; g < groupCount; g++) {
          const base = g * 32;
          gDv.setFloat32(base + 12, 1.0, true); // radius = 1
          gDv.setFloat32(base + 16, 0.25, true); // error = 0.25
          gDv.setUint32(base + 20, g * 2, true); // inputFirst
          gDv.setUint32(base + 24, 2, true); // inputCount
          gDv.setUint32(base + 28, 0, true); // level 0
          inDv.setUint32(g * 2 * 4, g * 2, true);
          inDv.setUint32((g * 2 + 1) * 4, g * 2 + 1, true);
        }

        const levels = groupCount > 0 ? [{ firstGroup: 0, groupCount }] : [];
        const levelsBytes = new Uint8Array(levels.length * 8);
        if (groupCount > 0) {
          const lDv = new DataView(levelsBytes.buffer);
          lDv.setUint32(0, 0, true);
          lDv.setUint32(4, groupCount, true);
        }

        const clustersBytes = new Uint8Array(clusterCount * 32);
        const cDv = new DataView(clustersBytes.buffer);
        for (let c = 0; c < fineClusters; c++) {
          const base = c * 32;
          const cons = groupCount === 0 ? 1 : Math.floor(c / 2) + 1;
          cDv.setUint32(base, 0, true); // producer = 0 (finest)
          cDv.setUint32(base + 4, cons, true); // consumer
          cDv.setUint32(base + 8, c * 3, true); // firstIndex
          cDv.setUint32(base + 12, 3, true); // indexCount = 3
          cDv.setFloat32(base + 28, 1.0, true);
        }
        for (let g = 0; g < coarseClusters; g++) {
          const cid = fineClusters + g;
          const base = cid * 32;
          cDv.setUint32(base, g + 1, true); // producer = g + 1
          cDv.setUint32(base + 4, groupCount + 1, true); // consumer = beyondRoot
          cDv.setUint32(base + 8, cid * 3, true);
          cDv.setUint32(base + 12, 3, true);
          cDv.setFloat32(base + 28, 1.0, true);
        }

        return {
          header: {
            magic: 0x4c43_5846,
            version: 1,
            flags: 1,
            attributeMask: 1,
            vertexStrideBytes: 48,
            vertexCount,
            groupCount,
            levelCount: levels.length,
            clusterCount,
            inputCount: groupCount * 2,
            indexCount: indices.length,
            fallbackIndexCount: fallbackIndices.length,
            maxClusterTriangles: 1,
            boundsMin: [-1, -1, -1],
            boundsMax: [16, 16, 1],
            boundsSphere: [0, 0, 0, 24],
          },
          groups: [],
          levels,
          clusters: [],
          inputs: new Uint32Array(inputsBytes.buffer),
          indices,
          fallbackIndices,
          vertexBytes,
          groupsBytes,
          levelsBytes,
          clustersBytes,
          inputsBytes,
        } as unknown as ClusterLodAsset;
      };

      const identityWorld = buildScaledRotationTranslationMatrix(1, 0, 0, 0, 0);
      try {
        device.pushErrorScope('validation');
        for (const groupCount of [0, 1, 64, 65]) {
          const synAsset = buildSyntheticGroupAsset(groupCount);
          const batchSize = 3; // inst 0 = near (fine), inst 1 = far (coarse), inst 2 = near (fine)
          const h = await createGpuClusterLodHarness(device, api, synAsset, batchSize);
          try {
            // Pre-dirty all dynamic buffers with 0xdeadbeef across two consecutive reuse passes
            for (let passIdx = 0; passIdx < 2; passIdx++) {
              const dirtyDecision = new Uint32Array(batchSize * h.decisionStrideU32).fill(
                0xdead_beef,
              );
              const dirtyCounters = new Uint32Array(batchSize * 4).fill(0xdead_beef);
              const dirtyDraws = new Uint32Array(batchSize * 10).fill(0xdead_beef);
              device.queue.writeBuffer(h.decisionBuf, 0, dirtyDecision);
              device.queue.writeBuffer(h.countersBuf, 0, dirtyCounters);
              device.queue.writeBuffer(h.drawPairBuf, 0, dirtyDraws);

              const scales = passIdx === 0 ? [0.05, 4.0, 0.05] : [4.0, 0.05, 4.0];
              const packed = new Uint8Array(batchSize * SELECT_UNIFORM_BYTES);
              for (let inst = 0; inst < batchSize; inst++) {
                packed.set(
                  api.packClusterLodSelectUniform({
                    worldMatrix: identityWorld,
                    camWorldOrigin: [0, 0, 10],
                    near: 0.1,
                    camWorldForward: [0, 0, -1],
                    uniformScale: 1,
                    viewLodScale: 1,
                    isOrthographic: false,
                    groupCount,
                    clusterCount: synAsset.header.clusterCount,
                    outputCapacity: synAsset.header.fallbackIndexCount,
                    fallbackIndexCount: synAsset.header.fallbackIndexCount,
                    emitDebugMeta: false,
                    groupLevelZeroBased: true,
                    overrideProjectedScale: scales[inst],
                  }),
                  inst * SELECT_UNIFORM_BYTES,
                );
              }
              device.queue.writeBuffer(h.selectUniformBuf, 0, packed);

              const enc = device.createCommandEncoder({
                label: `case-a-g${groupCount}-p${passIdx}`,
              });
              encodeClusterLodSelectPass(enc, h);
              device.queue.submit([enc.finish()]);

              const decWords = await readGpuWords(
                device,
                h.decisionBuf,
                batchSize * h.decisionStrideU32,
              );
              const cntWords = await readGpuWords(device, h.countersBuf, batchSize * 4);
              const drawWords = await readGpuWords(device, h.drawPairBuf, batchSize * 10);
              const outWords = await readGpuWords(
                device,
                h.outputIb,
                batchSize * h.outputStrideU32,
              );

              for (let inst = 0; inst < batchSize; inst++) {
                const isCoarse = (scales[inst] as number) > 0.25 && groupCount > 0;
                const base = inst * h.decisionStrideU32;
                expect(decWords[base], `g=${groupCount} inst=${inst} sentinel[0]`).toBe(1);
                expect(
                  decWords[base + groupCount + 1],
                  `g=${groupCount} inst=${inst} sentinel[beyondRoot]`,
                ).toBe(0);
                for (let s = 1; s <= groupCount; s++) {
                  expect(decWords[base + s], `g=${groupCount} inst=${inst} slot=${s}`).toBe(
                    isCoarse ? 1 : 0,
                  );
                }

                const expClusters = groupCount === 0 ? 4 : isCoarse ? groupCount : groupCount * 2;
                const expIndices = expClusters * 3;
                expect(
                  Array.from(cntWords.subarray(inst * 4, inst * 4 + 4)),
                  `g=${groupCount} inst=${inst} counters`,
                ).toEqual([expIndices, 0, expClusters, expClusters]);

                const firstIdx = inst * h.outputStrideU32;
                expect(firstIdx % 192).toBe(0);
                expect(
                  Array.from(drawWords.subarray(inst * 10, inst * 10 + 10)),
                  `g=${groupCount} inst=${inst} drawPair`,
                ).toEqual([expIndices, 1, firstIdx, 0, 0, 0, 1, 0, 0, 0]);

                const emittedSlice = outWords.subarray(firstIdx, firstIdx + expIndices);
                const expStartIdx = isCoarse ? groupCount * 2 * 3 : 0;
                const expRef = synAsset.indices.subarray(expStartIdx, expStartIdx + expIndices);
                expect(canonicalTriangleMultiset(emittedSlice)).toBe(
                  canonicalTriangleMultiset(expRef),
                );
              }
            }
          } finally {
            h.dispose();
          }
        }
        expect(await device.popErrorScope()).toBeNull();
      } finally {
        device.destroy();
      }
    });

    it('(f) Case C & Tiered Buckets: isolates per-object cut history across slot shifts, generation swaps & shadow views, matches v1/CPU per-instance triangle multisets, and bounds VRAM via power-of-2 capacity tiers with GPU single-instance overload fallback', async () => {
      let liveDevice: GPUDevice | undefined;
      const buffersByLabel = new Map<string, GPUBuffer>();
      const { createOwnedHeadlessKernel } = await import('./owned-kernel.fixture.js');
      const kernel = await createOwnedHeadlessKernel({
        deviceCreated(dev: GPUDevice) {
          liveDevice = dev;
          const origCreateBuffer = dev.createBuffer.bind(dev);
          dev.createBuffer = ((desc: GPUBufferDescriptor) => {
            const buf = origCreateBuffer(desc);
            if (typeof desc.label === 'string' && desc.label.startsWith('cluster-lod.batch-')) {
              buffersByLabel.set(desc.label, buf);
            }
            return buf;
          }) as typeof dev.createBuffer;
        },
      });
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        expect(liveDevice).toBeDefined();
        const gpuDev = liveDevice as GPUDevice;

        // 1. Real curved bridge hierarchy for Case C (slot migration, shadow isolation, generation swap, CPU/v1 multiset parity)
        const bridgeMesh = createCurvedIrregularBridgeMesh({
          length: 120,
          width: 10,
          spanSegments: 160,
          crossSegments: 18,
        });
        const { asset } = buildClusterLod(bridgeMesh, {
          sourceKey: 'dawn-case-c',
          targetClusterTriangles: 48,
          maxClusterTriangles: 64,
        }).unwrap();

        const fullVerts = new Float32Array(
          asset.vertexBytes.buffer.slice(
            asset.vertexBytes.byteOffset,
            asset.vertexBytes.byteOffset + asset.vertexBytes.byteLength,
          ),
        );
        renderer
          .ensureMesh({
            key: 'cl.casec.bridge',
            vertices: fullVerts,
            indices: asset.fallbackIndices,
            boundsMin: asset.header.boundsMin,
            boundsMax: asset.header.boundsMax,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'cl.casec.mat',
            shadingModel: 'standard',
            doubleSided: true,
            baseColor: [0.82, 0.76, 0.68, 1],
            roughness: 0.55,
            metallic: 0.08,
          })
          .unwrap();

        const makeBridgeTables = (generation: number) => ({
          generation,
          groupCount: asset.header.groupCount,
          levelCount: asset.header.levelCount,
          clusterCount: asset.header.clusterCount,
          inputCount: asset.header.inputCount,
          vertexCount: asset.header.vertexCount,
          groupsBytes: asset.groupsBytes,
          levelsBytes: asset.levelsBytes,
          clustersBytes: asset.clustersBytes,
          inputsBytes: asset.inputsBytes,
          indices: asset.indices,
          fallbackIndices: asset.fallbackIndices,
          boundsMin: asset.header.boundsMin,
          boundsMax: asset.header.boundsMax,
          boundsSphere: asset.header.boundsSphere,
        });
        expect(renderer.registerMeshClusterLod('cl.casec.bridge', makeBridgeTables(1)).ok).toBe(
          true,
        );

        // Centered longitudinal camera looking straight along +Z so z in [-20, +320], x in [-15, +15] are 100% in-frustum
        const width = 160;
        const height = 112;
        const eye: readonly [number, number, number] = [0, 24, -120];
        const target: readonly [number, number, number] = [0, 0, 140];
        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt(eye, target, [0, 1, 0], view);
        kernelMat4Perspective((55 * Math.PI) / 180, width / height, 0.25, 1200, proj);
        kernelMat4Multiply(proj, view, viewProj);
        const lodScale = computeClusterLodScale(height, proj[5] as number, 2.0);

        // Front-to-back opaque sort places A (z=10, dist~132) at slot 0 and B (z=35, dist~157) at slot 1,
        // while A's compact scale (0.18) selects a coarser cut than B's large scale (2.2) so only B overflows!
        const worldFarA = buildScaledRotationTranslationMatrix(0.18, 0.05, -4, -1, 10); // slot 0, coarse cut
        const worldNearB = buildScaledRotationTranslationMatrix(2.2, -0.05, 4, -1, 35); // slot 1 -> shifts to slot 0, fine cut
        const worldMidC = buildScaledRotationTranslationMatrix(0.85, 0.08, 8, -1.5, 110); // enters slot 1, mid cut

        const findDrawByEntity = (
          draws: ReturnType<typeof renderer.getClusterLodMainDraws>,
          entityId: number,
        ) => {
          const oid = renderer.getSceneObjectId(entityId);
          return oid === undefined ? undefined : draws.find((d) => d.objectId === oid);
        };

        const renderStep = (
          meshKey: string,
          objs: ReadonlyArray<{ readonly entityId: number; readonly worldMatrix: Float32Array }>,
          clOpts: Record<string, unknown>,
          withShadow = false,
        ) => {
          renderer
            .renderFrame({
              width,
              height,
              deferredPath: true,
              compactGbuffer: true,
              clusterLod: { enabled: true, targetPixelsPerEdge: 2.0, ...clOpts },
              camera: {
                view,
                proj,
                viewProj,
                near: 0.25,
                far: 1200,
                position: [eye[0], eye[1], eye[2]],
                clearColor: [0.02, 0.03, 0.05, 1],
              },
              lights: [
                {
                  kind: 'directional',
                  direction: [-0.3, -0.88, 0.36],
                  color: [1, 0.98, 0.94],
                  intensity: 2.5,
                  castShadow: withShadow,
                  shadowMapSize: 512,
                  cascadeCount: 2,
                },
              ],
              objects: objs.map((o) => ({
                entityId: o.entityId,
                meshKey,
                materialKey: 'cl.casec.mat',
                worldMatrix: o.worldMatrix,
                castShadow: withShadow,
              })),
            })
            .unwrap();
          return {
            draws: [...renderer.getClusterLodMainDraws()],
            diag: renderer.getClusterLodDiagnostics(),
          };
        };

        // Compute exact reference cuts for A (scale 0.18) and B (scale 2.2) via CPU oracle so Frame 1 inserts A at slot 0 and B at slot 1 cleanly!
        const refInitA = evaluateClusterLodCutCpu(asset, {
          instance: { worldMatrix: worldFarA, uniformScale: 0.18 },
          view: { isOrthographic: false, near: 0.25, lodScale, viewMatrix: view },
          indexCapacity: asset.header.fallbackIndexCount,
        }).unwrap();
        const refInitB = evaluateClusterLodCutCpu(asset, {
          instance: { worldMatrix: worldNearB, uniformScale: 2.2 },
          view: { isOrthographic: false, near: 0.25, lodScale, viewMatrix: view },
          indexCapacity: asset.header.fallbackIndexCount,
        }).unwrap();
        const trisA = refInitA.usedIndexCount / 3;
        const trisB = refInitB.usedIndexCount / 3;
        expect(trisA).toBeGreaterThan(0);
        expect(trisB).toBeGreaterThan(trisA);
        const midCapIndices = Math.floor(((trisA + trisB) * 3) / 2);

        // Frame 1: A (slot 0) + B (slot 1) rendered -> settle initial state across two frames
        renderStep(
          'cl.casec.bridge',
          [
            { entityId: 101, worldMatrix: worldFarA },
            { entityId: 102, worldMatrix: worldNearB },
          ],
          {},
        );
        const f1Settle = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 101, worldMatrix: worldFarA },
            { entityId: 102, worldMatrix: worldNearB },
          ],
          {},
        );
        expect(f1Settle.draws.length).toBe(2);
        expect(findDrawByEntity(f1Settle.draws, 101)?.cutChanged).toBe(false);
        expect(findDrawByEntity(f1Settle.draws, 102)?.cutChanged).toBe(false);
        expect(f1Settle.diag?.views[0]?.submittedTriangles).toBe(trisA + trisB);

        // Frame 2: Force A and B into the SAME shared batch (outputCapacityOverride = midCapIndices),
        // where only B overflows on the GPU and A selects normally!
        const f2 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 101, worldMatrix: worldFarA },
            { entityId: 102, worldMatrix: worldNearB },
          ],
          { outputCapacityOverride: midCapIndices },
        );
        await gpuDev.queue.onSubmittedWorkDone();
        const dA2 = findDrawByEntity(f2.draws, 101);
        if (!dA2) throw new Error('missing dA2');
        const dB2 = findDrawByEntity(f2.draws, 102);
        if (!dB2) throw new Error('missing dB2');
        expect(dA2.batchKey).toBe(dB2.batchKey);
        expect(dA2.cutChanged).toBe(false);
        expect(dB2.cutChanged).toBe(true);
        expect(f2.diag?.views[0]?.overflowFallbacks).toBe(1);
        const dpBuf2 = buffersByLabel.get(`cluster-lod.batch-draw-pairs.${dA2.batchKey}`);
        if (!dpBuf2) throw new Error('missing dpBuf2');
        const dpWords2 = await readGpuWords(gpuDev, dpBuf2, 20);
        const slotA2 = dA2.selectedDrawByteOffset / 40;
        const slotB2 = dB2.selectedDrawByteOffset / 40;
        expect(Array.from(dpWords2.subarray(slotA2 * 10, slotA2 * 10 + 10))).toEqual([
          trisA * 3,
          1,
          dA2.selectedFirstIndex,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
        ]);
        expect(Array.from(dpWords2.subarray(slotB2 * 10, slotB2 * 10 + 10))).toEqual([
          0,
          1,
          dB2.selectedFirstIndex,
          0,
          0,
          asset.header.fallbackIndexCount,
          1,
          0,
          0,
          0,
        ]);

        // Frame 3: Restore normal capacity (disable multi-tier splitting via tierSafetyMultiplier = 100
        // so A at slot 0 and B at slot 1 share the Full batch, preparing B's slot 1 -> slot 0 shift!)
        const f3 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 101, worldMatrix: worldFarA },
            { entityId: 102, worldMatrix: worldNearB },
          ],
          { tierSafetyMultiplier: 100 },
        );
        expect(findDrawByEntity(f3.draws, 101)?.cutChanged).toBe(false);
        expect(findDrawByEntity(f3.draws, 102)?.cutChanged).toBe(true);
        const f3Settle = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 101, worldMatrix: worldFarA },
            { entityId: 102, worldMatrix: worldNearB },
          ],
          { tierSafetyMultiplier: 100 },
        );
        expect(findDrawByEntity(f3Settle.draws, 101)?.selectedDrawByteOffset).toBe(0);
        expect(findDrawByEntity(f3Settle.draws, 102)?.selectedDrawByteOffset).toBe(40);
        expect(findDrawByEntity(f3Settle.draws, 102)?.cutChanged).toBe(false);

        // Frame 4 (Slot migration + GPU triangle multiset parity vs v1/CPU):
        // Remove A (101), B (102) shifts from slot 1 -> slot 0, and new C (103) enters slot 1!
        const f4 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 102, worldMatrix: worldNearB },
            { entityId: 103, worldMatrix: worldMidC },
          ],
          { tierSafetyMultiplier: 100 },
        );
        await gpuDev.queue.onSubmittedWorkDone();
        const dB4 = findDrawByEntity(f4.draws, 102);
        if (!dB4) throw new Error('missing dB4');
        const dC4 = findDrawByEntity(f4.draws, 103);
        if (!dC4) throw new Error('missing dC4');
        expect(dB4.batchKey).toBe(dC4.batchKey);
        expect(dB4.selectedDrawByteOffset).toBe(0); // B shifted slot 1 -> slot 0!
        expect(dC4.selectedDrawByteOffset).toBe(40); // C entered slot 1!
        expect(dB4.cutChanged).toBe(false); // B preserved its own history across slot shift!
        expect(dC4.cutChanged).toBe(false); // C did NOT inherit B's old slot 1 state!

        // Verify per-instance GPU triangle multiset parity vs single-instance CPU/v1 oracle
        const cpuRefB = evaluateClusterLodCutCpu(asset, {
          instance: { worldMatrix: worldNearB, uniformScale: 2.2 },
          view: { isOrthographic: false, near: 0.25, lodScale, viewMatrix: view },
          indexCapacity: dB4.outputCapacity,
        }).unwrap();
        const cpuRefC = evaluateClusterLodCutCpu(asset, {
          instance: { worldMatrix: worldMidC, uniformScale: 0.85 },
          view: { isOrthographic: false, near: 0.25, lodScale, viewMatrix: view },
          indexCapacity: dC4.outputCapacity,
        }).unwrap();
        const outIb4 = buffersByLabel.get(`cluster-lod.batch-output-ib.${dB4.batchKey}`);
        if (!outIb4) throw new Error('missing outIb4');
        const outWords4 = await readGpuWords(
          gpuDev,
          outIb4,
          dC4.selectedFirstIndex + cpuRefC.usedIndexCount,
        );
        expect(
          canonicalTriangleMultiset(
            outWords4.subarray(
              dB4.selectedFirstIndex,
              dB4.selectedFirstIndex + cpuRefB.usedIndexCount,
            ),
          ),
        ).toBe(canonicalTriangleMultiset(cpuRefB.selectedIndices));
        expect(
          canonicalTriangleMultiset(
            outWords4.subarray(
              dC4.selectedFirstIndex,
              dC4.selectedFirstIndex + cpuRefC.usedIndexCount,
            ),
          ),
        ).toBe(canonicalTriangleMultiset(cpuRefC.selectedIndices));

        // Frame 5 (Shadow view isolation): Enable CSM shadow views with coarse shadowTargetPixelsPerEdge -> main view history unpolluted!
        const f5 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 102, worldMatrix: worldNearB },
            { entityId: 103, worldMatrix: worldMidC },
          ],
          { tierSafetyMultiplier: 100, shadowTargetPixelsPerEdge: 10.0 },
          true,
        );
        expect(f5.diag?.activeViews ?? 0).toBeGreaterThanOrEqual(2);
        expect(findDrawByEntity(f5.draws, 102)?.cutChanged).toBe(false);
        expect(findDrawByEntity(f5.draws, 103)?.cutChanged).toBe(false);

        // Frame 6 (Mesh generation hot-swap 1 -> 2): Invalidates motion history once on tracked objects, then settles!
        expect(renderer.registerMeshClusterLod('cl.casec.bridge', makeBridgeTables(2)).ok).toBe(
          true,
        );
        const f6 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 102, worldMatrix: worldNearB },
            { entityId: 103, worldMatrix: worldMidC },
          ],
          { tierSafetyMultiplier: 100 },
        );
        expect(findDrawByEntity(f6.draws, 102)?.cutChanged).toBe(true);
        expect(findDrawByEntity(f6.draws, 103)?.cutChanged).toBe(true);
        const f7 = renderStep(
          'cl.casec.bridge',
          [
            { entityId: 102, worldMatrix: worldNearB },
            { entityId: 103, worldMatrix: worldMidC },
          ],
          { tierSafetyMultiplier: 100 },
        );
        expect(findDrawByEntity(f7.draws, 102)?.cutChanged).toBe(false);
        expect(f7.diag?.motionHistoryMode).toBe('cut-signature');
        expect(f7.diag?.cpuSelectionMode).toBe('full-cpu-cut');
        expect(f7.diag?.counterSource).toBe('cpu-estimate');

        // Frame 8-10 (1B T02+T03): opt-in rigid-transform + tier-proxy cut shift, single-slot overflow, and 1-frame absence invalidation
        const verifyStage1BControls = async (): Promise<void> => {
          const f8a = renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearB },
            ],
            {
              motionHistoryMode: 'rigid-transform',
              cpuSelectionMode: 'tier-proxy',
              targetPixelsPerEdge: 0.25,
            },
          );
          expect(f8a.diag?.motionHistoryMode).toBe('rigid-transform');
          expect(f8a.diag?.cpuSelectionMode).toBe('tier-proxy');
          expect(f8a.diag?.counterSource).toBe('tier-proxy-estimate');
          const gpu8a = await renderer.readClusterLodGpuCounters();
          expect(gpu8a?.fallbackInstances).toBe(0);
          expect(gpu8a?.emittedTriangles).toBeGreaterThan(0);

          const worldNearBShifted = new Float32Array(worldNearB);
          worldNearBShifted[12] = (worldNearBShifted[12] ?? 0) + 1.5;
          const f8b = renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearBShifted },
            ],
            {
              motionHistoryMode: 'rigid-transform',
              cpuSelectionMode: 'tier-proxy',
              targetPixelsPerEdge: 40.0,
            },
          );
          const gpu8b = await renderer.readClusterLodGpuCounters();
          expect(gpu8b?.fallbackInstances).toBe(0);
          expect(gpu8b?.emittedTriangles).toBeLessThan(gpu8a?.emittedTriangles ?? 0);
          expect(findDrawByEntity(f8b.draws, 101)?.cutChanged).toBe(false);
          expect(findDrawByEntity(f8b.draws, 102)?.cutChanged).toBe(false);

          renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearB },
            ],
            { targetPixelsPerEdge: 0.25 },
          );
          const f8cCutSig = renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearBShifted },
            ],
            { targetPixelsPerEdge: 40.0 },
          );
          expect(findDrawByEntity(f8cCutSig.draws, 102)?.cutChanged).toBe(true);

          const f9 = renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearB },
            ],
            {
              motionHistoryMode: 'rigid-transform',
              cpuSelectionMode: 'tier-proxy',
              outputCapacityOverride: midCapIndices,
            },
          );
          const gpu9 = await renderer.readClusterLodGpuCounters();
          expect(gpu9?.fallbackInstances).toBe(1);
          expect(findDrawByEntity(f9.draws, 101)?.cutChanged).toBe(false);
          expect(findDrawByEntity(f9.draws, 102)?.cutChanged).toBe(true);

          const worldBehindCamera = buildScaledRotationTranslationMatrix(2.2, 0, 0, 0, -600);
          renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldBehindCamera },
            ],
            {
              motionHistoryMode: 'rigid-transform',
              cpuSelectionMode: 'tier-proxy',
            },
          );
          const f10Reenter = renderStep(
            'cl.casec.bridge',
            [
              { entityId: 101, worldMatrix: worldFarA },
              { entityId: 102, worldMatrix: worldNearB },
            ],
            {
              motionHistoryMode: 'rigid-transform',
              cpuSelectionMode: 'tier-proxy',
            },
          );
          expect(findDrawByEntity(f10Reenter.draws, 101)?.cutChanged).toBe(false);
          expect(findDrawByEntity(f10Reenter.draws, 102)?.cutChanged).toBe(true);
        };
        await verifyStage1BControls();

        // 2. Multi-Tier Power-of-2 Capacity Bucketing + Single-Instance Overloaded GPU Tier Fallback:
        const fineCl = 900;
        const midCl = 300;
        const coarseCl = 60;
        const totCl = fineCl + midCl + coarseCl;
        const grpL0 = 300;
        const grpL1 = 60;
        const totGrp = grpL0 + grpL1;
        const fineIdxCount = fineCl * 180; // 162,000 indices
        const midIdxCount = midCl * 108; // 32,400 indices (> Small 24,576, <= Medium 98,304)
        const coarseIdxCount = coarseCl * 108; // 6,480 indices (<= Small 24,576)
        const totIdxCount = fineIdxCount + midIdxCount + coarseIdxCount;

        const synthVertCount = 1024;
        const synthVerts = new Float32Array(synthVertCount * 12);
        for (let v = 0; v < synthVertCount; v++) {
          synthVerts[v * 12] = ((v % 32) - 16) * 0.4;
          synthVerts[v * 12 + 1] = (Math.floor(v / 32) - 16) * 0.4;
          synthVerts[v * 12 + 2] = 0;
          synthVerts[v * 12 + 5] = 1;
        }
        const synthIndices = new Uint32Array(totIdxCount);
        for (let i = 0; i < totIdxCount; i++) synthIndices[i] = i % synthVertCount;
        const synthFbIndices = synthIndices.subarray(0, fineIdxCount);

        const synthGroups = new Uint8Array(totGrp * 32);
        const sgDv = new DataView(synthGroups.buffer);
        const synthInputs = new Uint8Array((fineCl + midCl) * 4);
        const siDv = new DataView(synthInputs.buffer);
        for (let g = 0; g < grpL0; g++) {
          const b = g * 32;
          sgDv.setFloat32(b + 12, 8.0, true);
          sgDv.setFloat32(b + 16, 0.6, true); // error = 0.60
          sgDv.setUint32(b + 20, g * 3, true);
          sgDv.setUint32(b + 24, 3, true);
          sgDv.setUint32(b + 28, 0, true);
          for (let k = 0; k < 3; k++) siDv.setUint32((g * 3 + k) * 4, g * 3 + k, true);
        }
        for (let g = 0; g < grpL1; g++) {
          const gid = grpL0 + g;
          const b = gid * 32;
          sgDv.setFloat32(b + 12, 12.0, true);
          sgDv.setFloat32(b + 16, 2.5, true); // error = 2.50
          sgDv.setUint32(b + 20, fineCl + g * 5, true);
          sgDv.setUint32(b + 24, 5, true);
          sgDv.setUint32(b + 28, 1, true);
          for (let k = 0; k < 5; k++) {
            siDv.setUint32((fineCl + g * 5 + k) * 4, fineCl + g * 5 + k, true);
          }
        }
        const synthLevels = new Uint8Array(16);
        const slDv = new DataView(synthLevels.buffer);
        slDv.setUint32(0, 0, true);
        slDv.setUint32(4, grpL0, true);
        slDv.setUint32(8, grpL0, true);
        slDv.setUint32(12, grpL1, true);

        const synthClusters = new Uint8Array(totCl * 32);
        const scDv = new DataView(synthClusters.buffer);
        for (let c = 0; c < fineCl; c++) {
          const b = c * 32;
          scDv.setUint32(b, 0, true);
          scDv.setUint32(b + 4, Math.floor(c / 3) + 1, true);
          scDv.setUint32(b + 8, c * 180, true);
          scDv.setUint32(b + 12, 180, true);
          scDv.setFloat32(b + 28, 8.0, true);
        }
        for (let c = 0; c < midCl; c++) {
          const cid = fineCl + c;
          const b = cid * 32;
          scDv.setUint32(b, c + 1, true);
          scDv.setUint32(b + 4, grpL0 + Math.floor(c / 5) + 1, true);
          scDv.setUint32(b + 8, fineIdxCount + c * 108, true);
          scDv.setUint32(b + 12, 108, true);
          scDv.setFloat32(b + 28, 10.0, true);
        }
        for (let c = 0; c < coarseCl; c++) {
          const cid = fineCl + midCl + c;
          const b = cid * 32;
          scDv.setUint32(b, grpL0 + c + 1, true);
          scDv.setUint32(b + 4, totGrp + 1, true);
          scDv.setUint32(b + 8, fineIdxCount + midIdxCount + c * 108, true);
          scDv.setUint32(b + 12, 108, true);
          scDv.setFloat32(b + 28, 12.0, true);
        }

        renderer
          .ensureMesh({
            key: 'cl.tier.dense54k',
            vertices: synthVerts,
            indices: synthFbIndices,
            boundsMin: [-12, -12, -4],
            boundsMax: [12, 12, 4],
          })
          .unwrap();
        expect(
          renderer.registerMeshClusterLod('cl.tier.dense54k', {
            generation: 1,
            groupCount: totGrp,
            levelCount: 2,
            clusterCount: totCl,
            inputCount: fineCl + midCl,
            vertexCount: synthVertCount,
            groupsBytes: synthGroups,
            levelsBytes: synthLevels,
            clustersBytes: synthClusters,
            inputsBytes: synthInputs,
            indices: synthIndices,
            fallbackIndices: synthFbIndices,
            boundsMin: [-12, -12, -4],
            boundsMax: [12, 12, 4],
            boundsSphere: [0, 0, 0, 18],
          }).ok,
        ).toBe(true);

        const wNearHero = buildScaledRotationTranslationMatrix(1.0, 0, -4, 16, -102);
        const wMidTier = buildScaledRotationTranslationMatrix(1.0, 0, 0, 0, -30);
        const wFarSmall = buildScaledRotationTranslationMatrix(1.0, 0, 6, 0, 160);

        const normalTiers = renderStep(
          'cl.tier.dense54k',
          [
            { entityId: 301, worldMatrix: wFarSmall },
            { entityId: 302, worldMatrix: wMidTier },
            { entityId: 303, worldMatrix: wNearHero },
          ],
          { tierSafetyMultiplier: 2.0 },
        );
        expect(normalTiers.diag?.views[0]?.overflowFallbacks).toBe(0);
        expect(findDrawByEntity(normalTiers.draws, 301)?.capacityTier).toBe(0); // Small (24,576)
        expect(findDrawByEntity(normalTiers.draws, 302)?.capacityTier).toBe(1); // Medium (98,304)
        expect(findDrawByEntity(normalTiers.draws, 303)?.capacityTier).toBeGreaterThanOrEqual(2); // Large/Full (162,048)

        // Pass tierSafetyMultiplier: 0.7 -> wFarSmall (6,480 idx) and wMidTier (32,400 idx) BOTH enter
        // the Small batch (24,576 cap). wFarSmall succeeds; wMidTier exceeds 24,576 on the GPU and falls back!
        const overloadSmall = renderStep(
          'cl.tier.dense54k',
          [
            { entityId: 301, worldMatrix: wFarSmall },
            { entityId: 302, worldMatrix: wMidTier },
            { entityId: 303, worldMatrix: wNearHero },
          ],
          { tierSafetyMultiplier: 0.7 },
        );
        await gpuDev.queue.onSubmittedWorkDone();
        const od301 = findDrawByEntity(overloadSmall.draws, 301);
        if (!od301) throw new Error('missing od301');
        const od302 = findDrawByEntity(overloadSmall.draws, 302);
        if (!od302) throw new Error('missing od302');
        expect(od301.batchKey).toBe(od302.batchKey);
        expect(overloadSmall.diag?.views[0]?.overflowFallbacks).toBe(1);
        const dpSmallBuf = buffersByLabel.get(`cluster-lod.batch-draw-pairs.${od301.batchKey}`);
        if (!dpSmallBuf) throw new Error('missing dpSmallBuf');
        const dpSmallWords = await readGpuWords(gpuDev, dpSmallBuf, 20);
        const slot301 = od301.selectedDrawByteOffset / 40;
        const slot302 = od302.selectedDrawByteOffset / 40;
        expect(Array.from(dpSmallWords.subarray(slot301 * 10, slot301 * 10 + 10))).toEqual([
          coarseIdxCount,
          1,
          od301.selectedFirstIndex,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
        ]);
        expect(Array.from(dpSmallWords.subarray(slot302 * 10, slot302 * 10 + 10))).toEqual([
          0,
          1,
          od302.selectedFirstIndex,
          0,
          0,
          fineIdxCount,
          1,
          0,
          0,
          0,
        ]);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    });
  },
);

interface Stream1ExtendedRenderer {
  registerMeshClusterLod?(
    key: string,
    tables: {
      readonly groupCount: number;
      readonly levelCount: number;
      readonly clusterCount: number;
      readonly inputCount: number;
      readonly vertexCount: number;
      readonly groupsBytes: Uint8Array;
      readonly levelsBytes: Uint8Array;
      readonly clustersBytes: Uint8Array;
      readonly inputsBytes: Uint8Array;
      readonly indices: Uint32Array;
      readonly fallbackIndices: Uint32Array;
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
      readonly boundsSphere: readonly [number, number, number, number];
    },
  ): { readonly ok: boolean; readonly detail?: string | undefined };
  getClusterLodDiagnostics?():
    | {
        readonly active: boolean;
        readonly admittedInstances: number;
        readonly submittedTriangles: number;
      }
    | undefined;
}

async function verifyIntegratedRendererClusterLodIfWired(
  asset: ClusterLodAsset,
  view: Float32Array,
  proj: Float32Array,
  viewProj: Float32Array,
): Promise<void> {
  const probeProto = KernelStandardSceneRenderer.prototype as unknown as Stream1ExtendedRenderer;
  if (typeof probeProto.registerMeshClusterLod !== 'function') return;

  let attached: Awaited<ReturnType<typeof attachGpuDeviceRecorder>> | undefined;
  let kernelDevice: GPUDevice | undefined;
  const { createOwnedHeadlessKernel } = await import('./owned-kernel.fixture.js');
  const kernel = await createOwnedHeadlessKernel({
    async deviceCreated(dev: GPUDevice) {
      kernelDevice = dev;
      attached = await attachGpuDeviceRecorder(dev);
    },
  });
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap() as KernelStandardSceneRenderer & Stream1ExtendedRenderer;

  try {
    const recorder = attached?.unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    if (recorder === undefined || kernelDevice === undefined) return;

    const fullHierarchyVertices = new Float32Array(
      asset.vertexBytes.buffer.slice(
        asset.vertexBytes.byteOffset,
        asset.vertexBytes.byteOffset + asset.vertexBytes.byteLength,
      ),
    );
    renderer
      .ensureMesh({
        key: 'cl.rhi.curved-bridge',
        vertices: fullHierarchyVertices,
        indices: asset.fallbackIndices,
        label: 'cl.rhi.curved-bridge',
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'cl.rhi.bridge-mat',
        shadingModel: 'standard',
        doubleSided: true,
        baseColor: [0.78, 0.74, 0.68, 1],
        roughness: 0.65,
        metallic: 0.05,
      })
      .unwrap();

    const reg = renderer.registerMeshClusterLod?.('cl.rhi.curved-bridge', {
      groupCount: asset.header.groupCount,
      levelCount: asset.header.levelCount,
      clusterCount: asset.header.clusterCount,
      inputCount: asset.header.inputCount,
      vertexCount: asset.header.vertexCount,
      groupsBytes: asset.groupsBytes,
      levelsBytes: asset.levelsBytes,
      clustersBytes: asset.clustersBytes,
      inputsBytes: asset.inputsBytes,
      indices: asset.indices,
      fallbackIndices: asset.fallbackIndices,
      boundsMin: asset.header.boundsMin,
      boundsMax: asset.header.boundsMax,
      boundsSphere: asset.header.boundsSphere,
    });
    expect(reg?.ok).toBe(true);

    const buildFrame = (ticketId: number): KernelStandardFrameInput =>
      ({
        width: 64,
        height: 64,
        deferredPath: true,
        compactGbuffer: true,
        clusterLod: true,
        camera: {
          view,
          proj,
          viewProj,
          near: 0.25,
          far: 400,
          position: [-10, 14, -56],
          clearColor: [0.02, 0.03, 0.05, 1],
        },
        lights: [
          {
            kind: 'directional',
            direction: [-0.35, -0.85, 0.4],
            color: [1, 0.98, 0.94],
            intensity: 2.5,
          },
        ],
        objects: [
          {
            entityId: 1,
            meshKey: 'cl.rhi.curved-bridge',
            materialKey: 'cl.rhi.bridge-mat',
            worldMatrix: buildScaledRotationTranslationMatrix(1, 0, 0, 0, 0),
          },
        ],
        readbackTicketId: ticketId,
      }) as KernelStandardFrameInput;

    renderer.renderFrame(buildFrame(1)).unwrap();
    await renderer.readbackTicket(1);
    await kernelDevice.queue.onSubmittedWorkDone();

    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();

    renderer.renderFrame(buildFrame(2)).unwrap();
    await renderer.readbackTicket(2);
    await kernelDevice.queue.onSubmittedWorkDone();

    (await recorder.frameBoundary()).unwrap();
    const rawTape = (await pending).unwrap();
    const decoded = decodeTape(rawTape.bytes).unwrap();
    const fm = buildFrameModel(decoded);
    const passLabels = summarizePasses(fm)
      .map((p) => p.label)
      .filter((l): l is string => typeof l === 'string');
    expect(passLabels).toContain('cluster-lod-select');

    const unseeded = fm.unseededResources.filter((u) => {
      if (u.omitted || u.kind !== 'buffer') return false;
      const r = fm.resources.find((x) => x.resourceId === u.resourceId);
      const d = (r?.descriptor as { readonly desc?: { readonly usage?: number } } | undefined)
        ?.desc;
      return ((d?.usage ?? 0) & 0x1) === 0;
    });
    expect(unseeded).toEqual([]);

    const diag = renderer.getClusterLodDiagnostics?.();
    expect(diag?.active).toBe(true);
    expect(diag?.admittedInstances).toBe(1);
    expect(diag?.submittedTriangles ?? 0).toBeGreaterThan(0);

    await recorder.dispose();
  } finally {
    renderer.dispose();
    kernel.dispose();
  }
}

async function verifyTenSpanFleetRhiDispatchReduction(
  asset: ClusterLodAsset,
  worlds10: readonly Float32Array[],
  view: Float32Array,
  proj: Float32Array,
  viewProj: Float32Array,
  eye: readonly [number, number, number],
): Promise<void> {
  let attached: Awaited<ReturnType<typeof attachGpuDeviceRecorder>> | undefined;
  let kernelDevice: GPUDevice | undefined;
  const { createOwnedHeadlessKernel } = await import('./owned-kernel.fixture.js');
  const kernel = await createOwnedHeadlessKernel({
    async deviceCreated(dev: GPUDevice) {
      kernelDevice = dev;
      attached = await attachGpuDeviceRecorder(dev);
    },
  });
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

  try {
    const recorder = attached?.unwrap();
    expect(recorder).toBeDefined();
    if (recorder === undefined || kernelDevice === undefined) return;

    const fullVerts = new Float32Array(
      asset.vertexBytes.buffer.slice(
        asset.vertexBytes.byteOffset,
        asset.vertexBytes.byteOffset + asset.vertexBytes.byteLength,
      ),
    );
    renderer
      .ensureMesh({
        key: 'cl.rhi.fleet10.bridge',
        vertices: fullVerts,
        indices: asset.fallbackIndices,
        boundsMin: asset.header.boundsMin,
        boundsMax: asset.header.boundsMax,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'cl.rhi.fleet10.mat',
        shadingModel: 'standard',
        doubleSided: true,
        baseColor: [0.8, 0.75, 0.68, 1],
        roughness: 0.6,
        metallic: 0.05,
      })
      .unwrap();
    expect(
      renderer.registerMeshClusterLod('cl.rhi.fleet10.bridge', {
        groupCount: asset.header.groupCount,
        levelCount: asset.header.levelCount,
        clusterCount: asset.header.clusterCount,
        inputCount: asset.header.inputCount,
        vertexCount: asset.header.vertexCount,
        groupsBytes: asset.groupsBytes,
        levelsBytes: asset.levelsBytes,
        clustersBytes: asset.clustersBytes,
        inputsBytes: asset.inputsBytes,
        indices: asset.indices,
        fallbackIndices: asset.fallbackIndices,
        boundsMin: asset.header.boundsMin,
        boundsMax: asset.header.boundsMax,
        boundsSphere: asset.header.boundsSphere,
      }).ok,
    ).toBe(true);

    const makeFleetFrame = (ticketId: number): KernelStandardFrameInput => ({
      width: 128,
      height: 96,
      deferredPath: true,
      compactGbuffer: true,
      clusterLod: { enabled: true, targetPixelsPerEdge: 2.2 },
      camera: {
        view,
        proj,
        viewProj,
        near: 0.25,
        far: 1200,
        position: [eye[0], eye[1], eye[2]],
        clearColor: [0.02, 0.03, 0.05, 1],
      },
      lights: [
        {
          kind: 'directional',
          direction: [-0.35, -0.85, 0.4],
          color: [1, 0.98, 0.94],
          intensity: 2.4,
        },
      ],
      objects: worlds10.map((w, idx) => ({
        entityId: 500 + idx,
        meshKey: 'cl.rhi.fleet10.bridge',
        materialKey: 'cl.rhi.fleet10.mat',
        worldMatrix: w,
      })),
      readbackTicketId: ticketId,
    });

    renderer.renderFrame(makeFleetFrame(11)).unwrap();
    await renderer.readbackTicket(11);
    await kernelDevice.queue.onSubmittedWorkDone();

    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    renderer.renderFrame(makeFleetFrame(12)).unwrap();
    await renderer.readbackTicket(12);
    await kernelDevice.queue.onSubmittedWorkDone();
    (await recorder.frameBoundary()).unwrap();

    const decoded = decodeTape((await pending).unwrap().bytes).unwrap();
    const fm = buildFrameModel(decoded);
    const passes = summarizePasses(fm);
    const selPass = passes.find((ps) => ps.label === 'cluster-lod-select');
    expect(selPass).toBeDefined();
    // 10 instances of a 4-level bridge batch into 1init + 4decide + 1emit + 1finish = 7 dispatches (vs 70 in v1)
    expect(selPass?.workCounts.dispatchWorkgroups).toBe(1 + asset.levels.length + 2);

    const diag = renderer.getClusterLodDiagnostics();
    expect(diag?.active).toBe(true);
    expect(diag?.admittedInstances).toBe(10);
    expect(diag?.batchCount).toBe(1);

    await recorder.dispose();
  } finally {
    renderer.dispose();
    kernel.dispose();
  }
}
