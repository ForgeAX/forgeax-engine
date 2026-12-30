// WGSL 2D-batched compute and debug-ID shaders, explicit bind-group layouts, and CPU reference
// sphere projection / uniform packers for GPU-Driven Cluster LOD v2.

import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import { KERNEL_SCENE_OBJECT, KERNEL_STANDARD_VIEW_UNIFORM } from '../shared-shaders.js';

const GPU_STAGE_VERTEX = 0x1;
const GPU_STAGE_FRAGMENT = 0x2;
const GPU_STAGE_COMPUTE = 0x4;

/** 128-byte per-instance selection parameter stride (`32` x `u32`/`f32` words). */
export const CLUSTER_LOD_SELECT_UNIFORM_BYTES = 128;
/** 32-byte per-batch dispatch metadata uniform (`8` x `u32` words). */
export const CLUSTER_LOD_BATCH_UNIFORM_BYTES = 32;
/** 16-byte per-level dispatch uniform (`[firstGroup, levelGroupCount, 0, 0]`). */
export const CLUSTER_LOD_LEVEL_UNIFORM_BYTES = 16;
/** 32-byte per-draw debug-raster uniform (`8` x `u32` words). */
export const CLUSTER_LOD_DEBUG_RASTER_UNIFORM_BYTES = 32;

export interface ClusterLodSelectUniformInput {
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
  readonly fallbackFirstIndex?: number | undefined;
  readonly fallbackIndexCount: number;
  readonly emitDebugMeta: boolean;
  readonly groupLevelZeroBased?: boolean | undefined;
  readonly overrideProjectedScale?: number | undefined;
  readonly hasMaterialFilter?: boolean | undefined;
  readonly materialSectionIndex?: number | undefined;
  readonly materialSectionCount?: number | undefined;
  readonly leaderBatchSlot?: number | undefined;
}

export interface ClusterLodBatchUniformInput {
  readonly batchSize: number;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly debugTriStride: number;
  readonly emitDebugMeta: boolean;
  readonly pooledIndices?: boolean | undefined;
  readonly visibleRecordStride?: number | undefined;
}

export function packClusterLodSelectUniform(
  input: ClusterLodSelectUniformInput,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= CLUSTER_LOD_SELECT_UNIFORM_BYTES
      ? out
      : new Uint8Array(CLUSTER_LOD_SELECT_UNIFORM_BYTES);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, 32);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 32);
  const off = input.worldOffset ?? 0;
  for (let i = 0; i < 16; i++) {
    f32[i] = input.worldMatrix[off + i] ?? 0;
  }
  f32[16] = input.camWorldOrigin[0];
  f32[17] = input.camWorldOrigin[1];
  f32[18] = input.camWorldOrigin[2];
  f32[19] = input.near;

  f32[20] = input.camWorldForward[0];
  f32[21] = input.camWorldForward[1];
  f32[22] = input.camWorldForward[2];
  f32[23] = input.uniformScale;

  const hasMat = input.hasMaterialFilter === true;
  const matIdx = hasMat ? Math.max(0, Math.min(255, (input.materialSectionIndex ?? 0) | 0)) : 0;
  const matCnt = hasMat ? Math.max(1, Math.min(255, (input.materialSectionCount ?? 1) | 0)) : 1;
  const leaderSlot = hasMat ? Math.max(0, Math.min(8191, (input.leaderBatchSlot ?? 0) | 0)) : 0;
  f32[24] = input.viewLodScale;
  u32[25] =
    ((input.isOrthographic ? 1 : 0) |
      (input.groupLevelZeroBased ? 2 : 0) |
      (hasMat ? 4 : 0) |
      (matIdx << 3) |
      (matCnt << 11) |
      (leaderSlot << 19)) >>>
    0;
  u32[26] = Math.max(0, input.groupCount | 0) >>> 0;
  u32[27] = Math.max(0, input.clusterCount | 0) >>> 0;

  const fbFirst = Math.max(0, (input.fallbackFirstIndex ?? 0) | 0) >>> 0;
  u32[28] = Math.max(0, input.outputCapacity | 0) >>> 0;
  u32[29] = Math.max(0, input.fallbackIndexCount | 0) >>> 0;
  u32[30] = ((fbFirst << 1) | (input.emitDebugMeta ? 1 : 0)) >>> 0;
  f32[31] = input.overrideProjectedScale ?? 0;
  return bytes;
}

export function packClusterLodBatchUniform(
  input: ClusterLodBatchUniformInput,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= CLUSTER_LOD_BATCH_UNIFORM_BYTES
      ? out
      : new Uint8Array(CLUSTER_LOD_BATCH_UNIFORM_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 8);
  u32[0] = Math.max(0, input.batchSize | 0) >>> 0;
  u32[1] = Math.max(0, input.groupCount | 0) >>> 0;
  u32[2] = Math.max(0, input.clusterCount | 0) >>> 0;
  u32[3] = Math.max(2, input.decisionStrideU32 | 0) >>> 0;
  u32[4] = Math.max(4, input.outputStrideU32 | 0) >>> 0;
  u32[5] = Math.max(0, input.debugTriStride | 0) >>> 0;
  u32[6] = input.emitDebugMeta ? 1 : 0;
  // Bit 31 is free: the binding must fit at least four bytes per visible record.
  u32[7] = (input.visibleRecordStride ?? 0) | (input.pooledIndices ? 0x80000000 : 0);
  return bytes;
}

export function packClusterLodLevelUniform(
  firstGroup: number,
  levelGroupCount: number,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= CLUSTER_LOD_LEVEL_UNIFORM_BYTES
      ? out
      : new Uint8Array(CLUSTER_LOD_LEVEL_UNIFORM_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 4);
  u32[0] = Math.max(0, firstGroup | 0) >>> 0;
  u32[1] = Math.max(0, levelGroupCount | 0) >>> 0;
  u32[2] = 0;
  u32[3] = 0;
  return bytes;
}

/**
 * Exact Section 05 off-axis perspective sphere projection matching GPU `projectClusterLodSphere`.
 * Returns `[sMin, sMax]` where `sMin = max(z - r, n) * minCos` and `sMax = max(z + r, n) * maxCos`.
 */
export function projectClusterLodSphereCpu(
  localCenter: readonly [number, number, number],
  localRadius: number,
  worldMatrix: Float32Array,
  worldOffset: number,
  camWorldOrigin: readonly [number, number, number],
  camWorldForward: readonly [number, number, number],
  uniformScale: number,
  zNear: number,
  isOrthographic: boolean,
  overrideProjectedScale = 0,
): readonly [number, number] {
  if (overrideProjectedScale > 0) {
    return [overrideProjectedScale, overrideProjectedScale];
  }
  if (isOrthographic) {
    return [1.0, 1.0];
  }
  const lx = localCenter[0];
  const ly = localCenter[1];
  const lz = localCenter[2];
  const wx =
    (worldMatrix[worldOffset] as number) * lx +
    (worldMatrix[worldOffset + 4] as number) * ly +
    (worldMatrix[worldOffset + 8] as number) * lz +
    (worldMatrix[worldOffset + 12] as number);
  const wy =
    (worldMatrix[worldOffset + 1] as number) * lx +
    (worldMatrix[worldOffset + 5] as number) * ly +
    (worldMatrix[worldOffset + 9] as number) * lz +
    (worldMatrix[worldOffset + 13] as number);
  const wz =
    (worldMatrix[worldOffset + 2] as number) * lx +
    (worldMatrix[worldOffset + 6] as number) * ly +
    (worldMatrix[worldOffset + 10] as number) * lz +
    (worldMatrix[worldOffset + 14] as number);

  const cx = wx - camWorldOrigin[0];
  const cy = wy - camWorldOrigin[1];
  const cz = wz - camWorldOrigin[2];
  const distSq = cx * cx + cy * cy + cz * cz;
  const radius = Math.max(0, localRadius * uniformScale);
  const z = cx * camWorldForward[0] + cy * camWorldForward[1] + cz * camWorldForward[2];
  if (z + radius <= zNear) {
    return [0.0, 0.0];
  }

  const px = cx - camWorldForward[0] * z;
  const py = cy - camWorldForward[1] * z;
  const pz = cz - camWorldForward[2] * z;
  const xSq = px * px + py * py + pz * pz;
  const x = Math.sqrt(xSq);
  const distTSq = distSq - radius * radius;
  const distT = Math.sqrt(Math.max(0.0, distTSq));
  const denom = Math.max(distSq, 1e-20);
  let by = (radius * x + distT * z) / denom;
  let ty = (-radius * x + distT * z) / denom;
  const h = zNear - z;

  if (distTSq < 0.0 || by * distT < zNear) {
    const bx = Math.max(x - Math.sqrt(Math.max(0.0, radius * radius - h * h)), 0.0);
    by = zNear / Math.sqrt(bx * bx + zNear * zNear);
  }
  if (distTSq < 0.0 || ty * distT < zNear) {
    const tx = x + Math.sqrt(Math.max(0.0, radius * radius - h * h));
    ty = zNear / Math.sqrt(tx * tx + zNear * zNear);
  }

  const hPos = Math.max(h, 0.0);
  const spansZero = radius * radius - xSq >= hPos * hPos;
  const minZ = Math.max(z - radius, zNear);
  const maxZ = Math.max(z + radius, zNear);
  const sMin = minZ * ty;
  const sMax = maxZ * (spansZero ? 1.0 : by);
  return [sMin, sMax];
}

const WGSL_CLUSTER_RECORD = /* wgsl */ `
struct ClusterLodCluster {
  producer: u32,
  consumer: u32,
  firstIndex: u32,
  indexCount: u32,
  bounds: vec4<f32>,
}
`;

// Scalar fields give array elements a 12-byte stride. A vec3 would still stride by 16.
const WGSL_DEBUG_TRIANGLE = /* wgsl */ `
struct DebugTriangle {
  clusterPlusOne: u32,
  localAndLevel: u32,
  errorBits: u32,
}
`;

export const WGSL_DEBUG_TRIANGLE_WRITER = /* wgsl */ `
${WGSL_DEBUG_TRIANGLE}
@group(0) @binding(8) var<storage, read_write> s_debug_tris: array<DebugTriangle>;

fn writeDebugSpan(inst: u32, tri_base: u32, count: u32, first_tri: u32, cid: u32, level: u32, ratio: f32) {
  let base = inst * u_batch.debugTriStride;
  for (var t = 0u; t < count; t++) {
    let local = tri_base + t;
    if (local < u_batch.debugTriStride && base + local < arrayLength(&s_debug_tris)) {
      let packed = ((first_tri + t) << 16u) | (level & 0xFFFFu);
      s_debug_tris[base + local] = DebugTriangle(cid + 1u, packed, bitcast<u32>(ratio));
    }
  }
}
`;

export const CLUSTER_LOD_WGSL_COMMON_HELPERS = /* wgsl */ `
struct ClusterLodSelectUniform {
  worldMatrix: mat4x4<f32>,
  camOriginAndNear: vec4<f32>,
  camForwardAndScale: vec4<f32>,
  lodParamsU: vec4<u32>,
  drawParamsU: vec4<u32>,
}

struct ClusterLodBatchUniform {
  batchSize: u32,
  groupCount: u32,
  clusterCount: u32,
  decisionStrideU32: u32,
  outputStrideU32: u32,
  debugTriStride: u32,
  emitDebugMeta: u32,
  pad0: u32,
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

${WGSL_CLUSTER_RECORD}

struct ClusterLodCountersAtomic {
  used: atomic<u32>,
  failed: atomic<u32>,
  emittedClusters: atomic<u32>,
  emittedTris: atomic<u32>,
}

struct ClusterLodCountersRead {
  used: u32,
  failed: u32,
  emittedClusters: u32,
  emittedTris: u32,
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
  let z = dot(center, camForward);
  if (z + radius <= zNear) {
    return vec2<f32>(0.0, 0.0);
  }
  let perp = center - camForward * z;
  let xSq = dot(perp, perp);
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

export const CLUSTER_LOD_INIT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildClusterLodInitWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<storage, read_write> s_accept: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_counters: array<ClusterLodCountersAtomic>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_init(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let inst = wid.y;
  if (inst >= u_batch.batchSize) {
    return;
  }
  let base = inst * u_batch.decisionStrideU32;
  let group_count = u_batch.groupCount;
  let accept_len = arrayLength(&s_accept);
  if (gid.x == 0u) {
    if (base < accept_len) {
      s_accept[base] = 1u;
    }
    let beyond_root = base + group_count + 1u;
    if (beyond_root < accept_len) {
      s_accept[beyond_root] = 0u;
    }
    if (inst < arrayLength(&s_counters)) {
      atomicStore(&s_counters[inst].used, 0u);
      atomicStore(&s_counters[inst].failed, 0u);
      atomicStore(&s_counters[inst].emittedClusters, 0u);
      atomicStore(&s_counters[inst].emittedTris, 0u);
    }
  }
  let slot = gid.x + 1u;
  if (slot <= group_count) {
    let dst = base + slot;
    if (dst < accept_len) {
      s_accept[dst] = 0u;
    }
  }
}
`;
}

export const CLUSTER_LOD_DECIDE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildClusterLodDecideWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<uniform> u_level: ClusterLodLevelUniform;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(3) var<storage, read> s_groups: array<ClusterLodGroup>;
@group(0) @binding(4) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(5) var<storage, read> s_inputs: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_accept: array<u32>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_decide(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let inst = wid.y;
  if (
    inst >= u_batch.batchSize ||
    inst >= arrayLength(&s_select_params) ||
    gid.x >= u_level.levelGroupCount
  ) {
    return;
  }
  let group_count = u_batch.groupCount;
  let g_idx = u_level.firstGroup + gid.x;
  if (g_idx >= group_count || g_idx >= arrayLength(&s_groups)) {
    return;
  }
  let base = inst * u_batch.decisionStrideU32;
  let decision_limit = min(base + u_batch.decisionStrideU32, arrayLength(&s_accept));
  let slot = base + g_idx + 1u;
  if (slot >= decision_limit) {
    return;
  }
  let g = s_groups[g_idx];
  var prior_ok = (g.flags & 0x10000u) == 0u;
  if (prior_ok) {
    for (var i = 0u; i < g.inputCount; i = i + 1u) {
      let in_idx = g.inputFirst + i;
      if (in_idx >= arrayLength(&s_inputs)) {
        prior_ok = false;
        break;
      }
      let cid = s_inputs[in_idx];
      if (cid >= arrayLength(&s_clusters)) {
        prior_ok = false;
        break;
      }
      let prod = s_clusters[cid].producer;
      if (prod > group_count + 1u || base + prod >= decision_limit || s_accept[base + prod] == 0u) {
        prior_ok = false;
        break;
      }
    }
  }
  if (!prior_ok) {
    s_accept[slot] = 0u;
    return;
  }

  let sel = s_select_params[inst];
  let mode_bits = sel.lodParamsU.y;
  let is_ortho = (mode_bits & 1u) != 0u;
  let override_scale = bitcast<f32>(sel.drawParamsU.w);
  let scales = projectClusterLodSphere(
    g.sphere.xyz,
    g.sphere.w,
    sel.worldMatrix,
    sel.camOriginAndNear.xyz,
    sel.camForwardAndScale.xyz,
    sel.camForwardAndScale.w,
    sel.camOriginAndNear.w,
    is_ortho,
    override_scale,
  );
  let k = select(
    bitcast<f32>(sel.lodParamsU.x) * sel.camForwardAndScale.w,
    1.0,
    override_scale > 0.0,
  );
  s_accept[slot] = select(0u, 1u, scales.x > k * g.error);
}
`;
}

export const CLUSTER_LOD_EMIT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export const WGSL_CLUSTER_MATERIAL_SPAN_HELPER = /* wgsl */ `
fn resolveClusterMaterialSpan(
  cid: u32,
  mode_bits: u32,
  default_first: u32,
  default_count: u32,
) -> vec2<u32> {
  if ((mode_bits & 4u) == 0u) {
    return vec2<u32>(default_first, default_count);
  }
  let src_len = arrayLength(&s_src_indices);
  if (src_len < 1u) {
    return vec2<u32>(0u, 0u);
  }
  let table_base = s_src_indices[src_len - 1u];
  let dir_off = table_base + cid * 2u;
  if (dir_off + 1u >= src_len - 1u) {
    return vec2<u32>(0u, 0u);
  }
  let rel_off = s_src_indices[dir_off];
  let rng_cnt = s_src_indices[dir_off + 1u];
  let target_mat = (mode_bits >> 3u) & 0xFFu;
  for (var r = 0u; r < rng_cnt; r = r + 1u) {
    let r_off = table_base + rel_off + r * 2u;
    if (r_off + 1u >= src_len - 1u) {
      break;
    }
    if (s_src_indices[r_off] == target_mat) {
      let packed = s_src_indices[r_off + 1u];
      let first_tri = packed & 0xFFFFu;
      let tri_cnt = (packed >> 16u) & 0xFFFFu;
      return vec2<u32>(default_first + first_tri * 3u, tri_cnt * 3u);
    }
  }
  return vec2<u32>(default_first, 0u);
}
`;

export function buildClusterLodEmitWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(2) var<storage, read> s_groups: array<ClusterLodGroup>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(4) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(5) var<storage, read> s_accept: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_counters: array<ClusterLodCountersAtomic>;
@group(0) @binding(7) var<storage, read_write> s_dst_indices: array<u32>;
${WGSL_DEBUG_TRIANGLE_WRITER}
${WGSL_CLUSTER_MATERIAL_SPAN_HELPER}

// Each of the four leaders owns one reservation and its optional debug metadata.
// A rejected or failed reservation publishes an empty span to its copy lanes.
var<workgroup> copySpans: array<vec3<u32>, 4>;
fn reserveClusterSpan(inst: u32, cid: u32) -> vec3<u32> {
  if (
    inst >= u_batch.batchSize ||
    inst >= arrayLength(&s_select_params) ||
    inst >= arrayLength(&s_counters) ||
    cid >= u_batch.clusterCount ||
    cid >= arrayLength(&s_clusters)
  ) {
    return vec3<u32>(0u);
  }
  let sel = s_select_params[inst];
  let mode_bits = sel.lodParamsU.y;
  let leader = select(inst, (mode_bits >> 19u) & 0x1FFFu, (mode_bits & 4u) != 0u);
  let base = leader * u_batch.decisionStrideU32;
  let decision_limit = min(base + u_batch.decisionStrideU32, arrayLength(&s_accept));
  let max_slot = u_batch.groupCount + 1u;
  let c = s_clusters[cid];
  if (
    c.producer > max_slot ||
    c.consumer > max_slot ||
    base + c.producer >= decision_limit ||
    base + c.consumer >= decision_limit
  ) {
    atomicStore(&s_counters[inst].failed, 1u);
    return vec3<u32>(0u);
  }
  if (s_accept[base + c.producer] == 0u || s_accept[base + c.consumer] != 0u) {
    return vec3<u32>(0u);
  }

  let span = resolveClusterMaterialSpan(cid, mode_bits, c.firstIndex, c.indexCount);
  let src_first = span.x;
  let count = span.y;
  if (count == 0u) {
    return vec3<u32>(0u);
  }
  let local_first = atomicAdd(&s_counters[inst].used, count);
  let cap = min(sel.drawParamsU.x, u_batch.outputStrideU32);
  let out_base = inst * u_batch.outputStrideU32;
  if (
    local_first > cap ||
    count > cap - local_first ||
    out_base + local_first + count > arrayLength(&s_dst_indices)
  ) {
    atomicStore(&s_counters[inst].failed, 1u);
    return vec3<u32>(0u);
  }
  if (src_first + count > arrayLength(&s_src_indices)) {
    atomicStore(&s_counters[inst].failed, 1u);
    return vec3<u32>(0u);
  }
  atomicAdd(&s_counters[inst].emittedClusters, 1u);
  atomicAdd(&s_counters[inst].emittedTris, count / 3u);
  if (u_batch.emitDebugMeta != 0u && (sel.drawParamsU.z & 1u) != 0u) {
    let mode_bits = sel.lodParamsU.y;
    let is_ortho = (mode_bits & 1u) != 0u;
    let zero_based_lvl = (mode_bits & 2u) != 0u;
    let override_scale = bitcast<f32>(sel.drawParamsU.w);
    let k = select(
      bitcast<f32>(sel.lodParamsU.x) * sel.camForwardAndScale.w,
      1.0,
      override_scale > 0.0,
    );

    var lod_level = 0u;
    var err_ratio = 0.0;
    if (c.producer > 0u && c.producer - 1u < arrayLength(&s_groups)) {
      let gp = s_groups[c.producer - 1u];
      let raw_lvl = gp.flags & 0xFFFFu;
      lod_level = select(raw_lvl, raw_lvl + 1u, zero_based_lvl);
      let sc = projectClusterLodSphere(
        gp.sphere.xyz,
        gp.sphere.w,
        sel.worldMatrix,
        sel.camOriginAndNear.xyz,
        sel.camForwardAndScale.xyz,
        sel.camForwardAndScale.w,
        sel.camOriginAndNear.w,
        is_ortho,
        override_scale,
      );
      let raw_ratio = select(
        1.0,
        saturate((k * gp.error) / max(sc.x, 1e-12)),
        sc.x > 1e-12,
      );
      err_ratio = 0.22 + 0.78 * raw_ratio;
    } else {
      if (c.consumer > 0u && c.consumer - 1u < arrayLength(&s_groups)) {
        let gc = s_groups[c.consumer - 1u];
        let sc_c = projectClusterLodSphere(
          gc.sphere.xyz,
          gc.sphere.w,
          sel.worldMatrix,
          sel.camOriginAndNear.xyz,
          sel.camForwardAndScale.xyz,
          sel.camForwardAndScale.w,
          sel.camOriginAndNear.w,
          is_ortho,
          override_scale,
        );
        if (gc.error > 0.0 && sc_c.x > 1e-12) {
          err_ratio = 0.20 * saturate(sc_c.x / max(k * gc.error, 1e-12));
        }
      }
    }
    writeDebugSpan(inst, local_first / 3u, count / 3u, (src_first - c.firstIndex) / 3u, cid, lod_level, err_ratio);
  }
  return vec3<u32>(src_first, out_base + local_first, count);
}

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_emit(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(num_workgroups) grid: vec3<u32>,
) {
  // Stride only when the device dispatch limit is smaller than the number of tiles.
  // All lanes (including padding at the end of the last tile) reach both barriers.
  let stride = grid.x * 4u;
  for (var base = wid.x * 4u; base < u_batch.clusterCount; base += stride) {
    if (lane < 4u) {
      copySpans[lane] = reserveClusterSpan(wid.y, base + lane);
    }
    workgroupBarrier();
    let span = copySpans[lane / 16u];
    for (var i = lane % 16u; i < span.z; i += 16u) {
      s_dst_indices[span.y + i] = s_src_indices[span.x + i];
    }
    if (stride < u_batch.clusterCount) {
      workgroupBarrier();
    }
  }
}
`;
}

export const CLUSTER_LOD_FINISH_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildClusterLodFinishWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(2) var<storage, read> s_counters: array<ClusterLodCountersRead>;
@group(0) @binding(3) var<storage, read_write> s_draws: array<ClusterLodIndirectDraw>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_finish(@builtin(global_invocation_id) gid: vec3<u32>) {
  let inst = gid.x;
  if (
    inst >= u_batch.batchSize ||
    inst >= arrayLength(&s_select_params) ||
    inst >= arrayLength(&s_counters) ||
    inst * 2u + 1u >= arrayLength(&s_draws)
  ) {
    return;
  }
  let cnt = s_counters[inst];
  let sel = s_select_params[inst];
  let mode_bits = sel.lodParamsU.y;
  let is_multi = (mode_bits & 4u) != 0u;
  let leader = select(inst, (mode_bits >> 19u) & 0x1FFFu, is_multi);
  let sec_cnt = select(1u, max(1u, (mode_bits >> 11u) & 0xFFu), is_multi);
  let cap = min(sel.drawParamsU.x, u_batch.outputStrideU32);
  var total_used = 0u;
  var any_failed = false;
  for (var k = 0u; k < sec_cnt; k = k + 1u) {
    let s_idx = leader + k;
    if (s_idx >= arrayLength(&s_counters)) {
      any_failed = true;
      break;
    }
    let ck = s_counters[s_idx];
    if (ck.failed != 0u || ck.used > cap - min(total_used, cap)) {
      any_failed = true;
    }
    total_used = total_used + ck.used;
  }
  let ok = !any_failed && total_used <= cap;
  let sel_count = select(0u, cnt.used, ok);
  let fb_count = select(sel.drawParamsU.y, 0u, ok);
  let fb_first = sel.drawParamsU.z >> 1u;
  var first_idx = inst * u_batch.outputStrideU32;
  if ((u_batch.pad0 & 0x80000000u) != 0u) {
    first_idx = s_counters[u_batch.batchSize + inst].used;
  }
  s_draws[inst * 2u] = ClusterLodIndirectDraw(sel_count, 1u, first_idx, 0, 0u);
  s_draws[inst * 2u + 1u] = ClusterLodIndirectDraw(fb_count, 1u, fb_first, 0, 0u);
}
`;
}

/**
 * Auxiliary debug-ID raster shader for `cluster-lod-*` viewport output modes.
 * Uses manual index + vertex pulling via `drawIndirect(batchDrawPairs, instIdx * 40 + 0 / 20)`:
 * `selectedDraw.firstIndex` aliases WebGPU `DrawIndirectArgs.firstVertex`, so `vid` starts at
 * `u_draw.firstIndex` and `local_tri = (vid - u_draw.firstIndex) / 3u`.
 */
export const CLUSTER_LOD_DEBUG_RASTER_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  {
    binding: 5,
    visibility: GPU_STAGE_VERTEX,
    buffer: { type: 'read-only-storage' },
  },
  { binding: 6, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const CLUSTER_LOD_DEBUG_HIT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...CLUSTER_LOD_DEBUG_RASTER_BGL,
  { binding: 7, visibility: GPU_STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
];

export function buildClusterLodDebugRasterWgsl(checkHit = false): string {
  return /* wgsl */ `${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}

struct ClusterLodDebugRasterUniform {
  sceneRow: u32,
  vertexStrideWords: u32,
  isFallbackDraw: u32,
  maxLodLevel: u32,
  firstIndex: u32,
  firstDebugTri: u32,
  hitRow: u32,
  hierarchy: u32,
}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_draw: ClusterLodDebugRasterUniform;
@group(0) @binding(2) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(3) var<storage, read> s_vertex_words: array<u32>;
@group(0) @binding(4) var<storage, read> s_index_words: array<u32>;
${WGSL_DEBUG_TRIANGLE}
${WGSL_CLUSTER_RECORD}
@group(0) @binding(5) var<storage, read> s_debug_tris: array<DebugTriangle>;
@group(0) @binding(6) var<storage, read> s_source_clusters: array<ClusterLodCluster>;

${checkHit ? '@group(0) @binding(7) var t_hit: texture_2d<u32>;' : ''}

struct VsOut {
  ${checkHit ? '@location(1) @interpolate(flat) hit: vec2<u32>,' : ''}
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) tri_meta: vec4<u32>,
}

@vertex
fn vs_cluster_lod_debug(@builtin(vertex_index) vid: u32) -> VsOut {
  var out: VsOut;
  if (
    vid < u_draw.firstIndex ||
    vid >= arrayLength(&s_index_words) ||
    u_draw.sceneRow >= arrayLength(&s_objects)
  ) {
    out.clipPos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.tri_meta = vec4<u32>(0u);
    return out;
  }
  let v_idx = s_index_words[vid];
  let stride = max(u_draw.vertexStrideWords, 3u);
  let base = v_idx * stride;
  if (base + 2u >= arrayLength(&s_vertex_words)) {
    out.clipPos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.tri_meta = vec4<u32>(0u);
    return out;
  }
  let pos = vec3<f32>(
    bitcast<f32>(s_vertex_words[base + 0u]),
    bitcast<f32>(s_vertex_words[base + 1u]),
    bitcast<f32>(s_vertex_words[base + 2u]),
  );
  let world = s_objects[u_draw.sceneRow].world;
  out.clipPos = u_view.view_proj * (world * vec4<f32>(pos, 1.0));

  let local_tri = (vid - u_draw.firstIndex) / 3u;
  ${checkHit ? 'out.hit = vec2<u32>(u_draw.hitRow, local_tri);' : ''}
  let dbg_idx = u_draw.firstDebugTri + local_tri;
  if (u_draw.isFallbackDraw != 0u) {
    out.tri_meta = vec4<u32>(0xFFFF0000u | (local_tri & 0xFFFFu), 0u, 0u, bitcast<u32>(1.25));
  } else if (dbg_idx < arrayLength(&s_debug_tris)) {
    let m = s_debug_tris[dbg_idx];
    let source = s_source_clusters[m.clusterPlusOne - 1u];
    // Flat selection tags leaf clusters by consumer. Hierarchy records carry producer zero.
    let group_id = select(source.producer, (source.consumer & 0x7FFFFu) | 0x80000u,
      source.producer == 0u && u_draw.hierarchy == 0u);
    let row_tag = (u_draw.sceneRow & 0xFFFu) << 20u;
    out.tri_meta = vec4<u32>(
      // Keep the full asset-local cluster ordinal. The group word carries
      // the scene tag for instance contours only.
      m.clusterPlusOne,
      row_tag | (group_id & 0xFFFFFu),
      (m.localAndLevel & 0xFFFFu) | ((u_draw.maxLodLevel & 0xFFFFu) << 16u),
      m.errorBits,
    );
  } else {
    out.tri_meta = vec4<u32>(1u, 0u, 0u, 0u);
  }
  return out;
}

@fragment
fn fs_cluster_lod_debug(in: VsOut) -> @location(0) vec4<u32> {
  ${
    checkHit
      ? `
  // Depth bias may admit another surface. Only the actual raster winner owns this ID.
  let hit = textureLoad(t_hit, vec2<i32>(in.clipPos.xy), 0).xy;
  if (hit.x == 0u || any(hit != in.hit)) { discard; }`
      : ''
  }
  return in.tri_meta;
}
`;
}

/**
 * Fullscreen Cluster LOD & Visibility Buffer debug visualizer WGSL supporting all 9 technical modes:
 *   0 = visibility-triangles
 *   1 = visibility-material-bins
 *   2 = visibility-draw-rows
 *   3 = visibility-overview (2x2: lit | triangles / bins | draw-rows)
 *   4 = cluster-lod-clusters
 *   5 = cluster-lod-groups
 *   6 = cluster-lod-levels
 *   7 = cluster-lod-error
 *   8 = cluster-lod-overview (2x2: lit | clusters / levels | error)
 */
export function buildClusterVisibilityViewportWgsl(clusterTriangles = false): string {
  return /* wgsl */ `
struct ClusterVisUniform {
  mode: u32,
  width: u32,
  height: u32,
  exposure: f32,
  ${clusterTriangles ? 'firstHit: u32, rowCount: u32, firstMeta: u32, stride: u32, overlay: u32,' : ''}
}

@group(0) @binding(0) var<uniform> u_cv: ClusterVisUniform;
@group(0) @binding(1) var t_scene: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_vis_hit: texture_2d<u32>;
@group(0) @binding(4) var t_vis_mask: texture_2d<u32>;
@group(0) @binding(5) var t_cluster_vis: texture_2d<u32>;
@group(0) @binding(6) var t_routing_id: texture_2d<u32>;
${clusterTriangles ? `${WGSL_DEBUG_TRIANGLE}@group(0) @binding(7) var<storage, read> s_triangles: array<DebugTriangle>;` : ''}

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var out: VsOut;
  out.pos = vec4<f32>(pos[vid], 0.0, 1.0);
  out.uv = pos[vid] * vec2<f32>(0.5, -0.5) + 0.5;
  return out;
}

fn pcg_hash(v_in: u32) -> u32 {
  let state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn srgb_like_to_linear_vis(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}

fn aces_preview_vis(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return saturate((x * (a * x + b)) / (x * (c * x + d) + e));
}

fn hash_id_color(seed: u32) -> vec3<f32> {
  let h0 = pcg_hash(seed);
  let h1 = pcg_hash(h0 ^ 0x9e3779b9u);
  let hue = f32(h0 & 0xFFFFu) / 65535.0;
  let sat = 0.62 + 0.24 * (f32((h0 >> 16u) & 0xFFu) / 255.0);
  let val = 0.72 + 0.22 * (f32(h1 & 0xFFu) / 255.0);
  let k = vec3<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0);
  let p = abs(fract(vec3<f32>(hue) + k) * 6.0 - vec3<f32>(3.0));
  let srgb = val * mix(vec3<f32>(1.0), saturate(p - vec3<f32>(1.0)), sat);
  return srgb_like_to_linear_vis(srgb);
}

// The draw row is a per-view lookup, not part of the local primitive identity.
// MurmurHash3 fmix32 distributes consecutive indices across the RGB bytes.
fn id_display_color(primitive: u32) -> vec3<f32> {
  let a = (primitive ^ (primitive >> 16u)) * 0x85ebca6bu;
  let b = (a ^ (a >> 13u)) * 0xc2b2ae35u;
  return unpack4x8unorm(b ^ (b >> 16u)).rgb;
}

fn geometry_color(id: u32, shade: f32) -> vec3<f32> {
  let display = mix(vec3<f32>(0.2), vec3<f32>(1.0), id_display_color(id)) * shade;
  return pow((display + 0.055) / 1.055, vec3<f32>(2.4));
}

fn level_ramp_color(level: u32, max_level: u32) -> vec3<f32> {
  let denom = f32(max(max_level, 1u));
  let t = saturate(f32(level) / denom);
  let c0 = vec3<f32>(0.10, 0.72, 0.92);
  let c1 = vec3<f32>(0.16, 0.84, 0.46);
  let c2 = vec3<f32>(0.94, 0.82, 0.18);
  let c3 = vec3<f32>(0.96, 0.48, 0.14);
  let c4 = vec3<f32>(0.94, 0.20, 0.22);
  var srgb: vec3<f32>;
  if (t < 0.25) {
    srgb = mix(c0, c1, t * 4.0);
  } else if (t < 0.5) {
    srgb = mix(c1, c2, (t - 0.25) * 4.0);
  } else if (t < 0.75) {
    srgb = mix(c2, c3, (t - 0.5) * 4.0);
  } else {
    srgb = mix(c3, c4, (t - 0.75) * 4.0);
  }
  return srgb_like_to_linear_vis(srgb);
}

fn error_ramp_color(ratio: f32) -> vec3<f32> {
  let t = clamp(ratio, 0.0, 1.25);
  let g0 = vec3<f32>(0.07, 0.68, 0.34);
  let g1 = vec3<f32>(0.56, 0.88, 0.20);
  let g2 = vec3<f32>(0.98, 0.76, 0.12);
  let g3 = vec3<f32>(0.94, 0.16, 0.18);
  let g4 = vec3<f32>(0.88, 0.12, 0.76);
  var srgb: vec3<f32>;
  if (t < 0.45) {
    srgb = mix(g0, g1, t / 0.45);
  } else if (t < 0.85) {
    srgb = mix(g1, g2, (t - 0.45) / 0.40);
  } else if (t <= 1.0) {
    srgb = mix(g2, g3, (t - 0.85) / 0.15);
  } else {
    srgb = mix(g3, g4, saturate((t - 1.0) / 0.25));
  }
  return srgb_like_to_linear_vis(srgb);
}

fn load_scene_safe(px: vec2<i32>) -> vec3<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_scene, 0)), vec2<i32>(1));
  let c = clamp(px, vec2<i32>(0), dims - vec2<i32>(1));
  return max(textureLoad(t_scene, c, 0).rgb, vec3<f32>(0.0));
}

fn load_depth_shade(px: vec2<i32>, step_px: i32) -> f32 {
  let dims = max(vec2<i32>(textureDimensions(t_depth, 0)), vec2<i32>(1));
  let c = clamp(px, vec2<i32>(0), dims - vec2<i32>(1));
  let cr = clamp(px + vec2<i32>(step_px, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let cd = clamp(px + vec2<i32>(0, step_px), vec2<i32>(0), dims - vec2<i32>(1));
  let z0 = textureLoad(t_depth, c, 0);
  let zr = textureLoad(t_depth, cr, 0);
  let zd = textureLoad(t_depth, cd, 0);
  let grad = (abs(z0 - zr) + abs(z0 - zd)) / max(z0, 1e-4);
  return 1.0 - 0.24 * saturate(grad * 24.0);
}

fn load_vis_hit_safe(px: vec2<i32>) -> vec2<u32> {
  let dims = max(vec2<i32>(textureDimensions(t_vis_hit, 0)), vec2<i32>(1));
  if (dims.x <= 1 && dims.y <= 1) {
    return textureLoad(t_vis_hit, vec2<i32>(0), 0).xy;
  }
  return textureLoad(t_vis_hit, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0).xy;
}

fn load_vis_mask_safe(px: vec2<i32>) -> u32 {
  let dims = max(vec2<i32>(textureDimensions(t_vis_mask, 0)), vec2<i32>(1));
  if (dims.x <= 1 && dims.y <= 1) {
    return textureLoad(t_vis_mask, vec2<i32>(0), 0).x;
  }
  return textureLoad(t_vis_mask, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0).x;
}

fn load_cluster_vis_safe(px: vec2<i32>) -> vec4<u32> {
  let dims = max(vec2<i32>(textureDimensions(t_cluster_vis, 0)), vec2<i32>(1));
  if (dims.x <= 1 && dims.y <= 1) {
    return textureLoad(t_cluster_vis, vec2<i32>(0), 0);
  }
  return textureLoad(t_cluster_vis, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0);
}

fn load_routing_id_safe(px: vec2<i32>) -> vec2<u32> {
  let dims = max(vec2<i32>(textureDimensions(t_routing_id, 0)), vec2<i32>(1));
  if (dims.x <= 1 && dims.y <= 1) {
    return textureLoad(t_routing_id, vec2<i32>(0), 0).xy;
  }
  return textureLoad(t_routing_id, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0).xy;
}

fn eval_routing_mode(px: vec2<i32>, step_px: i32, h: i32) -> vec3<f32> {
  let rid = load_routing_id_safe(px);
  if (rid.x == 0u) {
    let v_grad = 1.0 - clamp(f32(px.y) / f32(max(h, 1)), 0.0, 1.0);
    return srgb_like_to_linear_vis(vec3<f32>(0.11, 0.17, 0.27) + vec3<f32>(0.03, 0.05, 0.08) * v_grad);
  }
  let rid_r = load_routing_id_safe(px + vec2<i32>(step_px, 0));
  let rid_d = load_routing_id_safe(px + vec2<i32>(0, step_px));
  let path_code = rid.y & 0xFu;
  let slot_id = (rid.y >> 4u) & 0xFFu;
  let obj_edge = (rid.x != rid_r.x || rid.x != rid_d.x);
  let slot_edge = (slot_id != ((rid_r.y >> 4u) & 0xFFu) || slot_id != ((rid_d.y >> 4u) & 0xFFu));
  let shade = load_depth_shade(px, step_px);
  let id_tint = 0.86 + 0.22 * (f32(pcg_hash(rid.x) & 0xFFu) / 255.0);
  var base_srgb = vec3<f32>(0.94, 0.63, 0.18);
  if (path_code == 1u || path_code == 6u) {
    base_srgb = vec3<f32>(0.15, 0.80, 0.54);
  } else if (path_code == 2u) {
    base_srgb = vec3<f32>(0.14, 0.78, 0.94);
  } else if (path_code == 4u) {
    base_srgb = vec3<f32>(0.96, 0.79, 0.24);
  } else if (path_code == 5u) {
    let stripe = select(1.0, 0.74, (((px.x + px.y) >> 2) & 1) != 0);
    base_srgb = vec3<f32>(0.96, 0.20, 0.68) * stripe;
  }
  var col = srgb_like_to_linear_vis(base_srgb) * shade * id_tint;
  if (obj_edge) {
    col = col * 0.42;
  } else if (slot_edge) {
    col = mix(col, vec3<f32>(0.95, 0.97, 1.0), 0.35);
  }
  return col;
}

fn eval_single_mode(sub_mode: u32, px: vec2<i32>, step_px: i32) -> vec3<f32> {
  ${
    clusterTriangles
      ? `
  // The first batch draws the entire view. Later batches replace only their
  // selected rows, after the overview has mapped viewport to source pixels.
  if (u_cv.overlay != 0u) {
    if (sub_mode != 0u || load_vis_hit_safe(px).x - u_cv.firstHit >= u_cv.rowCount) {
      discard;
    }
  }`
      : ''
  }
  let scene_px = vec2<i32>((vec2<f32>(px) + 0.5) * vec2<f32>(textureDimensions(t_scene, 0)) / vec2<f32>(textureDimensions(t_depth, 0)));
  let lit_hdr = load_scene_safe(scene_px) * max(u_cv.exposure, 1e-4);
  let lit_mapped = aces_preview_vis(lit_hdr);
  if (sub_mode == 99u) {
    return lit_mapped;
  }
  if (sub_mode == 9u) {
    return eval_routing_mode(px, step_px, max(i32(u_cv.height), 1));
  }
  let bg = lit_mapped * 0.18 + vec3<f32>(0.010, 0.013, 0.020);
  let shade = load_depth_shade(px, step_px);

  if (sub_mode <= 2u) {
    let hit = load_vis_hit_safe(px);
    if (hit.x == 0u) {
      return bg;
    }
    if (sub_mode == 0u) {
      var tri_index = hit.y;
      ${
        clusterTriangles
          ? `
      // Look up the actual VB winner. A selected draw's output index is only
      // meaningful within its own emission slot, never as a palette key.
      let row = hit.x - u_cv.firstHit;
      if (row < u_cv.rowCount && hit.y < u_cv.stride) {
        let idx = u_cv.firstMeta + row * u_cv.stride + hit.y;
        if (idx < arrayLength(&s_triangles)) {
          tri_index = s_triangles[idx].localAndLevel >> 16u;
        }
      }`
          : ''
      }
      // The palette and depth attenuation are display values. Standard grade
      // encodes linear input to sRGB. Even the darkest channel (0.2 * 0.76)
      // stays above the sRGB breakpoint, so only the power branch is needed.
      return geometry_color(tri_index, shade);
    }
    if (sub_mode == 1u) {
      let bin_plus1 = load_vis_mask_safe(px);
      if (bin_plus1 == 0u) {
        return bg;
      }
      let bin_r = load_vis_mask_safe(px + vec2<i32>(step_px, 0));
      let bin_d = load_vis_mask_safe(px + vec2<i32>(0, step_px));
      let edge = (bin_plus1 != bin_r || bin_plus1 != bin_d);
      let base_col = hash_id_color(bin_plus1 * 2654435761u + 17u) * shade;
      return select(base_col, mix(base_col, vec3<f32>(0.95, 0.97, 1.0), 0.55), edge);
    }
    let hit_r = load_vis_hit_safe(px + vec2<i32>(step_px, 0));
    let hit_d = load_vis_hit_safe(px + vec2<i32>(0, step_px));
    let edge = (hit.x != hit_r.x || hit.x != hit_d.x);
    let row_col = hash_id_color(hit.x * 2246822519u + 53u) * shade;
    return select(row_col, row_col * 0.45, edge);
  }

  let cv = load_cluster_vis_safe(px);
  if (cv.x == 0u) {
    return bg;
  }
  let cv_r = load_cluster_vis_safe(px + vec2<i32>(step_px, 0));
  let cv_d = load_cluster_vis_safe(px + vec2<i32>(0, step_px));
  let row_edge = (((cv.y ^ cv_r.y) | (cv.y ^ cv_d.y)) >> 20u) != 0u;
  let cluster_edge = row_edge || cv.x != cv_r.x || cv.x != cv_d.x;

  if (sub_mode == 4u) {
    let is_fb = (cv.x & 0xFFFF0000u) == 0xFFFF0000u;
    // The flat asset table has no physical page address. Use its zero-based
    // cluster ordinal, shared by instances of the same asset.
    let base_col = select(
      geometry_color(cv.x - 1u, shade),
      srgb_like_to_linear_vis(vec3<f32>(0.95, 0.18, 0.78)) * shade,
      is_fb,
    );
    return base_col * select(1.0, 0.50, cluster_edge);
  }
  if (sub_mode == 5u) {
    let is_fb = (cv.x & 0xFFFF0000u) == 0xFFFF0000u;
    if (is_fb) {
      return srgb_like_to_linear_vis(vec3<f32>(0.95, 0.18, 0.78)) * shade;
    }
    let group_edge = (cv.y != cv_r.y || cv.y != cv_d.y);
    let g_col = hash_id_color((cv.y & 0xFFFFFu) * 2654435761u + 97u);
    let contour = select(select(1.0, 0.82, cluster_edge), 0.42, group_edge);
    return g_col * shade * contour;
  }
  if (sub_mode == 6u) {
    let lvl = cv.z & 0xFFFFu;
    let max_lvl = max(cv.z >> 16u, 1u);
    let lvl_r = cv_r.z & 0xFFFFu;
    let lvl_d = cv_d.z & 0xFFFFu;
    let lvl_edge = (cv_r.x == 0u || cv_d.x == 0u || lvl != lvl_r || lvl != lvl_d);
    let l_col = level_ramp_color(lvl, max_lvl) * shade;
    if (lvl_edge) {
      return mix(l_col * 0.45, vec3<f32>(0.96, 0.98, 1.0), 0.32);
    }
    return l_col * select(1.0, 0.78, cluster_edge);
  }
  let ratio = bitcast<f32>(cv.w);
  return error_ramp_color(ratio) * shade * select(1.0, 0.68, cluster_edge);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  // Integer IDs and depth share the raster grid, even after TemporalUpscaler resized scene color.
  let extent = vec2<i32>(textureDimensions(t_depth, 0));
  let w = extent.x;
  let h = extent.y;
  let px = min(vec2<i32>(in.uv * vec2<f32>(extent)), extent - 1);
  let m = u_cv.mode;

  if (m == 3u || m == 8u) {
    let half_w = max(w / 2, 1);
    let half_h = max(h / 2, 1);
    if (abs(px.x - half_w) <= 0 || abs(px.y - half_h) <= 0) {
      return vec4<f32>(0.72, 0.76, 0.82, 1.0);
    }
    let right = px.x >= half_w;
    let bottom = px.y >= half_h;
    let local_x = select(px.x, px.x - half_w, right);
    let local_y = select(px.y, px.y - half_h, bottom);
    let sample_px = clamp(
      vec2<i32>(local_x * 2, local_y * 2),
      vec2<i32>(0),
      vec2<i32>(w - 1, h - 1),
    );
    var sub_mode = 99u;
    if (m == 3u) {
      if (!bottom && right) {
        sub_mode = 0u;
      } else if (bottom && !right) {
        sub_mode = 1u;
      } else if (bottom && right) {
        sub_mode = 2u;
      }
    } else {
      if (!bottom && right) {
        sub_mode = 4u;
      } else if (bottom && !right) {
        sub_mode = 6u;
      } else if (bottom && right) {
        sub_mode = 7u;
      }
    }
    return vec4<f32>(eval_single_mode(sub_mode, sample_px, 2), 1.0);
  }

  return vec4<f32>(eval_single_mode(m, px, 1), 1.0);
}
`;
}
