// Stage 1C GPU traversal, two-pass Reverse-Z HZB occlusion + same-frame retest,
// and direct visible-cluster vertex-pulling WGSL shaders.
// Every compute stage stays strictly <= 8 storage buffers (WebGPU default limit).

import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import {
  CLUSTER_LOD_WGSL_COMMON_HELPERS,
  WGSL_CLUSTER_MATERIAL_SPAN_HELPER,
  WGSL_DEBUG_TRIANGLE_WRITER,
} from './cluster-lod-wgsl.js';

const GPU_STAGE_COMPUTE = 0x4;

/** 112 bytes: 6 frustum planes (6 x vec4<f32>) + meta vec4<u32>([enableFrustum, nodeCount, visibleStride, optional source index count]). */
export const CLUSTER_LOD_FRUSTUM_UNIFORM_BYTES = 112;
/** 16 bytes per instance: [visitedNodes, candidateClusters, failedOrOverflow, visibleRecords]. */
export const CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES = 16;
/** 96 bytes: mat4 prevOrCurrViewProj (64 B) + vec4<f32> pyramidDims (16 B) + vec4<u32> params (16 B). */
export const CLUSTER_LOD_HZB_UNIFORM_BYTES = 96;

export function packClusterLodFrustumUniform(
  frustumPlanes: Float32Array,
  enableFrustum: boolean,
  nodeCount: number,
  visibleRecordStride: number,
  out?: Uint8Array,
  sourceLength = 0,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= CLUSTER_LOD_FRUSTUM_UNIFORM_BYTES
      ? out
      : new Uint8Array(CLUSTER_LOD_FRUSTUM_UNIFORM_BYTES);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, 28);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 28);
  for (let i = 0; i < 24; i++) {
    f32[i] = frustumPlanes[i] ?? 0;
  }
  u32[24] = enableFrustum ? 1 : 0;
  u32[25] = Math.max(0, nodeCount | 0) >>> 0;
  u32[26] = Math.max(1, visibleRecordStride | 0) >>> 0;
  // Pooled rows validate the full cut before either cold emission or HZB.
  u32[27] = sourceLength;
  return bytes;
}

export function packClusterLodHzbUniform(args: {
  readonly viewProj: Float32Array;
  readonly pyramidWidth: number;
  readonly pyramidHeight: number;
  readonly mipCount: number;
  readonly nearPlane: number;
  readonly batchSize: number;
  readonly visibleRecordStride: number;
  readonly outputStrideU32: number;
  readonly bypassOcclusion?: boolean | undefined;
}): Uint8Array {
  const bytes = new Uint8Array(CLUSTER_LOD_HZB_UNIFORM_BYTES);
  const f32 = new Float32Array(bytes.buffer, 0, 24);
  const u32 = new Uint32Array(bytes.buffer, 0, 24);
  for (let i = 0; i < 16; i++) f32[i] = args.viewProj[i] ?? 0;
  f32[16] = Math.max(1, args.pyramidWidth);
  f32[17] = Math.max(1, args.pyramidHeight);
  f32[18] = Math.max(1, args.mipCount);
  f32[19] = Math.max(1e-5, args.nearPlane);
  u32[20] = Math.max(0, args.batchSize | 0) >>> 0;
  u32[21] = Math.max(1, args.visibleRecordStride | 0) >>> 0;
  u32[22] = Math.max(4, args.outputStrideU32 | 0) >>> 0;
  u32[23] = args.bypassOcclusion ? 1 : 0;
  return bytes;
}

const WGSL_TRAVERSAL_STRUCTS = /* wgsl */ `
struct ClusterLodFrustumUniform {
  planes: array<vec4<f32>, 6>,
  metaU: vec4<u32>, // x = enableFrustum, y = nodeCount, z = visibleRecordStride, w = pad
}

struct ClusterLodHierarchyNode {
  lodSphere: vec4<f32>,
  boundsMinAndMinErr: vec4<f32>,
  boundsMaxAndMaxErr: vec4<f32>,
  childMeta: vec4<u32>, // x = firstChildOrCluster, y = rightChildOrCount, z = isLeaf, w = pad
}

struct ClusterLodVisibleRecord {
  cid: u32,
  producerAndFlags: u32,
  firstIndex: u32,
  indexCount: u32,
}

struct ClusterLodTraverseCountersAtomic {
  visitedNodes: atomic<u32>,
  candidateClusters: atomic<u32>,
  failedOrOverflow: atomic<u32>,
  visibleRecords: atomic<u32>,
}

struct ClusterLodTraverseCountersRead {
  visitedNodes: u32,
  candidateClusters: u32,
  failedOrOverflow: u32,
  visibleRecords: u32,
}

fn testLocalAabbFrustum(
  bmin: vec3<f32>,
  bmax: vec3<f32>,
  world: mat4x4<f32>,
  planes: array<vec4<f32>, 6>,
) -> bool {
  let lc = (bmin + bmax) * 0.5;
  let lh = (bmax - bmin) * 0.5;
  let wc = (world * vec4<f32>(lc, 1.0)).xyz;
  let ex = abs(world[0].x) * lh.x + abs(world[1].x) * lh.y + abs(world[2].x) * lh.z;
  let ey = abs(world[0].y) * lh.x + abs(world[1].y) * lh.y + abs(world[2].y) * lh.z;
  let ez = abs(world[0].z) * lh.x + abs(world[1].z) * lh.y + abs(world[2].z) * lh.z;
  let we = vec3<f32>(ex, ey, ez);
  for (var p = 0u; p < 6u; p = p + 1u) {
    let pl = planes[p];
    let dist = dot(pl.xyz, wc) + pl.w;
    let r = dot(abs(pl.xyz), we);
    if (dist + r < 0.0) {
      return false;
    }
  }
  return true;
}

fn testLocalSphereFrustum(
  center: vec3<f32>,
  radius: f32,
  world: mat4x4<f32>,
  uniformScale: f32,
  planes: array<vec4<f32>, 6>,
) -> bool {
  let wc = (world * vec4<f32>(center, 1.0)).xyz;
  let wr = max(0.0, radius * uniformScale);
  for (var p = 0u; p < 6u; p = p + 1u) {
    let pl = planes[p];
    if (dot(pl.xyz, wc) + pl.w + wr < 0.0) {
      return false;
    }
  }
  return true;
}
`;

/** 7 storage buffers (<= WebGPU 8 limit). */
export const CLUSTER_LOD_TRAVERSE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildClusterLodTraverseWgsl(compact = false): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
${WGSL_TRAVERSAL_STRUCTS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<uniform> u_frustum: ClusterLodFrustumUniform;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(3) var<storage, read> s_nodes: array<ClusterLodHierarchyNode>;
@group(0) @binding(4) var<storage, read> s_leaf_ids: array<u32>;
@group(0) @binding(5) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(6) var<storage, read> s_accept: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_trav_counters: array<ClusterLodTraverseCountersAtomic>;
@group(0) @binding(8) var<storage, read_write> s_visible_records: array<${compact ? 'u32' : 'ClusterLodVisibleRecord'}>;

${compact ? '@group(0) @binding(9) var<storage,read_write> cut:array<ClusterLodCountersAtomic>;' : ''}

// Pop one wave at a time. The median-split binary tree has at most 32
// splits for u32 cluster counts. Each split can defer at most 64 siblings.
const STACK_CAPACITY = 64u * 33u;
var<workgroup> wg_stack: array<u32, STACK_CAPACITY>;
var<workgroup> wg_curr_count: u32;
var<workgroup> wg_next_count: atomic<u32>;
var<workgroup> wg_overflow: atomic<u32>;
var<workgroup> wg_overflow_uniform: u32;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_traverse(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) local_id: vec3<u32>,
) {
  let inst = wid.x;
  let lid = local_id.x;
  let valid_inst =
    inst < u_batch.batchSize &&
    inst < arrayLength(&s_select_params) &&
    inst < arrayLength(&s_trav_counters);

  let node_count = min(u_frustum.metaU.y, arrayLength(&s_nodes));
  if (lid == 0u) {
    if (valid_inst) {
      atomicStore(&s_trav_counters[inst].visitedNodes, 0u);
      atomicStore(&s_trav_counters[inst].candidateClusters, 0u);
      atomicStore(&s_trav_counters[inst].failedOrOverflow, 0u);
      atomicStore(&s_trav_counters[inst].visibleRecords, 0u);
    }
    wg_stack[0] = 0u;
    wg_curr_count = select(0u, 1u, valid_inst && node_count > 0u);
    atomicStore(&wg_overflow, 0u);
    wg_overflow_uniform = 0u;
  }
  workgroupBarrier();

  if (workgroupUniformLoad(&wg_curr_count) == 0u) {
    return;
  }

  let sel = s_select_params[inst];
  let mode_bits = sel.lodParamsU.y;
  let is_ortho = (mode_bits & 1u) != 0u;
  let override_scale = bitcast<f32>(sel.drawParamsU.w);
  let enable_frustum = u_frustum.metaU.x != 0u && override_scale <= 0.0;
  let k = select(
    bitcast<f32>(sel.lodParamsU.x) * sel.camForwardAndScale.w,
    1.0,
    override_scale > 0.0,
  );
  let leader = select(inst, (mode_bits >> 19u) & 0x1FFFu, (mode_bits & 4u) != 0u);
  let base = leader * u_batch.decisionStrideU32;
  let decision_limit = min(base + u_batch.decisionStrideU32, arrayLength(&s_accept));
  let max_slot = u_batch.groupCount + 1u;
  let vis_stride = u_frustum.metaU.z;
  let vis_base = inst * vis_stride;
  ${compact ? 'var localIndices = 0u; var localRecords = 0u;' : ''}

  loop {
    let cur_cnt = workgroupUniformLoad(&wg_curr_count);
    if (cur_cnt == 0u) {
      break;
    }
    let retained = cur_cnt - min(cur_cnt, 64u);
    let node_idx = wg_stack[min(retained + lid, cur_cnt - 1u)];
    if (lid == 0u) {
      atomicStore(&wg_next_count, retained);
    }
    // All lanes must finish reading the popped slots before children reuse them.
    workgroupBarrier();

    var local_visited: u32 = 0u;
    var local_candidates: u32 = 0u;
    for (var q_idx = retained + lid; q_idx < cur_cnt; q_idx = q_idx + 64u) {
      if (node_idx >= node_count) {
        continue;
      }
      // Count every fetched/tested node BEFORE frustum/error pruning (root pruned => visitedNodes == 1).
      local_visited = local_visited + 1u;
      let node = s_nodes[node_idx];
      if (enable_frustum) {
        if (!testLocalAabbFrustum(
          node.boundsMinAndMinErr.xyz,
          node.boundsMaxAndMaxErr.xyz,
          sel.worldMatrix,
          u_frustum.planes,
        )) {
          continue;
        }
      }

      let scales = projectClusterLodSphere(
        node.lodSphere.xyz,
        node.lodSphere.w,
        sel.worldMatrix,
        sel.camOriginAndNear.xyz,
        sel.camForwardAndScale.xyz,
        sel.camForwardAndScale.w,
        sel.camOriginAndNear.w,
        is_ortho,
        override_scale,
      );
      // Exact design.md predicates: sMin <= k * maxParentErr AND sMax >= k * minLodErr (equality descends!)
      if (scales.x > k * node.boundsMaxAndMaxErr.w || scales.y < k * node.boundsMinAndMinErr.w) {
        continue;
      }

      if (node.childMeta.z == 0u) {
        if (node.childMeta.x < node_count) {
          let dst_l = atomicAdd(&wg_next_count, 1u);
          if (dst_l < STACK_CAPACITY) {
            wg_stack[dst_l] = node.childMeta.x;
          } else {
            atomicStore(&wg_overflow, 1u);
          }
        }
        if (node.childMeta.y < node_count) {
          let dst_r = atomicAdd(&wg_next_count, 1u);
          if (dst_r < STACK_CAPACITY) {
            wg_stack[dst_r] = node.childMeta.y;
          } else {
            atomicStore(&wg_overflow, 1u);
          }
        }
        continue;
      }

      let first_leaf = node.childMeta.x;
      let leaf_cnt = node.childMeta.y;
      for (var i = 0u; i < leaf_cnt; i = i + 1u) {
        let lid_idx = first_leaf + i;
        if (lid_idx >= arrayLength(&s_leaf_ids)) {
          atomicStore(&wg_overflow, 1u);
          break;
        }
        let cid = s_leaf_ids[lid_idx];
        if (cid >= arrayLength(&s_clusters)) {
          atomicStore(&wg_overflow, 1u);
          break;
        }
        local_candidates = local_candidates + 1u;
        let c = s_clusters[cid];
        if (
          c.producer > max_slot ||
          c.consumer > max_slot ||
          base + c.producer >= decision_limit ||
          base + c.consumer >= decision_limit
        ) {
          atomicStore(&wg_overflow, 1u);
          break;
        }
        if (s_accept[base + c.producer] == 0u || s_accept[base + c.consumer] != 0u) {
          continue;
        }
        if (enable_frustum) {
          if (!testLocalSphereFrustum(
            c.bounds.xyz,
            c.bounds.w,
            sel.worldMatrix,
            sel.camForwardAndScale.w,
            u_frustum.planes,
          )) {
            continue;
          }
        }
        ${
          compact
            ? `let sourceLength = u_frustum.metaU.w;
        if (sourceLength != 0u) {
          let cap = min(sel.drawParamsU.x, u_batch.outputStrideU32);
          if (c.firstIndex > sourceLength || c.indexCount > sourceLength - c.firstIndex ||
              c.indexCount > cap - min(cap, localIndices)) {
            atomicStore(&cut[inst].failed, 1u);
          } else {
            localIndices += c.indexCount;
            localRecords++;
          }
        }`
            : ''
        }
        let out_idx = atomicAdd(&s_trav_counters[inst].visibleRecords, 1u);
        if (out_idx >= vis_stride || vis_base + out_idx >= arrayLength(&s_visible_records)) {
          atomicStore(&wg_overflow, 1u);
          break;
        }
        s_visible_records[vis_base + out_idx] = ${
          compact
            ? 'cid'
            : `ClusterLodVisibleRecord(
          cid,
          c.producer,
          c.firstIndex,
          c.indexCount,
        )`
        };
      }
    }
    if (local_visited > 0u) {
      atomicAdd(&s_trav_counters[inst].visitedNodes, local_visited);
    }
    if (local_candidates > 0u) {
      atomicAdd(&s_trav_counters[inst].candidateClusters, local_candidates);
    }
    workgroupBarrier();

    if (lid == 0u) {
      let ov = atomicLoad(&wg_overflow);
      wg_overflow_uniform = ov;
      if (ov != 0u) {
        atomicStore(&s_trav_counters[inst].failedOrOverflow, 1u);
        atomicStore(&s_trav_counters[inst].visibleRecords, 0u);
        wg_curr_count = 0u;
      } else {
        wg_curr_count = min(atomicLoad(&wg_next_count), STACK_CAPACITY);
      }
    }
    let ov_u = workgroupUniformLoad(&wg_overflow_uniform);
    if (ov_u != 0u) {
      break;
    }
  }
  ${
    compact
      ? `if (u_frustum.metaU.w != 0u) {
    if (atomicLoad(&wg_overflow) != 0u) {
      atomicStore(&cut[inst].failed, 1u);
    } else if (localRecords != 0u) {
      let cap = min(sel.drawParamsU.x, u_batch.outputStrideU32);
      let before = atomicAdd(&cut[inst].used, localIndices);
      if (localIndices > cap - min(cap, before)) { atomicStore(&cut[inst].failed, 1u); }
      atomicAdd(&cut[inst].emittedClusters, localRecords);
      atomicAdd(&cut[inst].emittedTris, localIndices / 3u);
    }
  }`
      : ''
  }
}
`;
}

/** Exactly 8 storage buffers (within WebGPU 8 storage buffer per shader stage limit). */
export const CLUSTER_LOD_EMIT_VISIBLE_BGL: readonly KernelBindGroupLayoutEntry[] = [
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

const debugVisibleTriangles = /* wgsl */ `  if (u_batch.emitDebugMeta != 0u && (sel.drawParamsU.z & 1u) != 0u) {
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
    let producer = rec.producerAndFlags;
    if (producer > 0u && producer - 1u < arrayLength(&s_groups)) {
      let gp = s_groups[producer - 1u];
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
    }
    writeDebugSpan(inst, local_first / 3u, count / 3u, (src_first - rec.firstIndex) / 3u, rec.cid, lod_level, err_ratio);
  }`;

// One ordered scan of bounded row counts, never of clusters or indices.
// The second half of the counter binding keeps (firstIndex, _, granted, _)
// across both HZB phases. The original readback prefix is unchanged.
export const CLUSTER_LOD_INDEX_POOL_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export const CLUSTER_LOD_INDEX_POOL_WGSL = /* wgsl */ `
struct Pool { rows: u32, capacity: u32, deferred: u32, reserved: u32 }
@group(0) @binding(0) var<uniform> pool: Pool;
@group(0) @binding(1) var<storage, read_write> counts: array<vec4u>;

@compute @workgroup_size(1)
fn reserveIndexRanges() {
  var next = 0u;
  for(var row = 0u; row < pool.rows; row++) {
    let cut = counts[row];
    var failed = cut.y;
    var length = 0u;
    if (failed == 0u) {
      if (cut.x <= pool.capacity - next) {
        length = cut.x;
      } else {
        failed = 2u;
      }
    }
    counts[pool.rows + row] = vec4u(select(0u, next, length != 0u), 0u, length, 0u);
    next += length;
    // Non-deferred rows are counted again by the ordinary emission dispatch.
    if (pool.deferred == 0u || failed != 0u) {
      counts[row] = vec4u(0u, failed, 0u, 0u);
    }
  }
}
`;

export function buildClusterLodEmitVisibleWgsl(compact = false): string {
  return /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
${WGSL_TRAVERSAL_STRUCTS}

@group(0) @binding(0) var<uniform> u_batch: ClusterLodBatchUniform;
@group(0) @binding(1) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(2) var<storage, read> ${compact ? 's_clusters: array<ClusterLodCluster>' : 's_groups: array<ClusterLodGroup>'};
@group(0) @binding(3) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(4) var<storage, read> s_visible_records: array<${compact ? 'u32' : 'ClusterLodVisibleRecord'}>;
@group(0) @binding(5) var<storage, read> s_trav_counters: array<ClusterLodTraverseCountersRead>;
@group(0) @binding(6) var<storage, read_write> s_counters: array<ClusterLodCountersAtomic>;
@group(0) @binding(7) var<storage, read_write> s_dst_indices: array<u32>;
${WGSL_DEBUG_TRIANGLE_WRITER}
${WGSL_CLUSTER_MATERIAL_SPAN_HELPER}

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_emit_visible(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let inst = wid.y;
  let rec_local = gid.x;
  if (
    inst >= u_batch.batchSize ||
    inst >= arrayLength(&s_select_params) ||
    inst >= arrayLength(&s_trav_counters) ||
    inst >= arrayLength(&s_counters)
  ) {
    return;
  }
  let tc = s_trav_counters[inst];
  if (tc.failedOrOverflow != 0u) {
    if (rec_local == 0u) {
      atomicStore(&s_counters[inst].failed, 1u);
    }
    return;
  }
  if (rec_local >= tc.visibleRecords) {
    return;
  }
  let vis_stride = max(1u, u_batch.pad0 & 0x7fffffffu);
  let rec_idx = inst * vis_stride + rec_local;
  if (rec_idx >= arrayLength(&s_visible_records)) {
    atomicStore(&s_counters[inst].failed, 1u);
    return;
  }
  ${
    compact
      ? `let cid = s_visible_records[rec_idx];
  if (cid >= arrayLength(&s_clusters)) {
    atomicStore(&s_counters[inst].failed, 1u);
    return;
  }
  let c = s_clusters[cid];
  let rec = ClusterLodVisibleRecord(cid, c.producer, c.firstIndex, c.indexCount);`
      : 'let rec = s_visible_records[rec_idx];'
  }
  let sel = s_select_params[inst];
  let span = resolveClusterMaterialSpan(rec.cid, sel.lodParamsU.y, rec.firstIndex, rec.indexCount);
  let src_first = span.x;
  let count = span.y;
  if (count == 0u) {
    return;
  }
  var cap = min(sel.drawParamsU.x, u_batch.outputStrideU32);
  var out_base = inst * u_batch.outputStrideU32;
  ${
    compact
      ? `if ((u_batch.pad0 & 0x80000000u) != 0u) {
    if (atomicLoad(&s_counters[inst].failed) != 0u) { return; }
    out_base = atomicLoad(&s_counters[u_batch.batchSize + inst].used);
    cap = atomicLoad(&s_counters[u_batch.batchSize + inst].emittedClusters);
  }`
      : ''
  }
  let local_first = atomicAdd(&s_counters[inst].used, count);
  if (
    local_first > cap ||
    count > cap - local_first ||
    out_base + local_first + count > arrayLength(&s_dst_indices) ||
    src_first + count > arrayLength(&s_src_indices)
  ) {
    atomicStore(&s_counters[inst].failed, 1u);
    return;
  }
  atomicAdd(&s_counters[inst].emittedClusters, 1u);
  atomicAdd(&s_counters[inst].emittedTris, count / 3u);
  for (var i = 0u; i < count; i = i + 1u) {
    s_dst_indices[out_base + local_first + i] = s_src_indices[src_first + i];
  }

${compact ? '' : debugVisibleTriangles}
}
`;
}

/**
 * Two-pass Reverse-Z HZB cluster occlusion (Pass 1 historical prediction & Pass 2 same-frame retest).
 * Uses 6 storage buffers + 1 sampled r32float depth pyramid texture (<= WebGPU 8 storage limit).
 */
export const CLUSTER_LOD_HZB_PASS_WGSL = /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
${WGSL_TRAVERSAL_STRUCTS}

struct ClusterLodHzbUniform {
  viewProj: mat4x4<f32>,
  pyramidInfo: vec4<f32>, // x = width, y = height, z = mipCount, w = nearPlane
  paramsU: vec4<u32>,     // x = batchSize, y = visibleStride, z = outputStrideU32, w = bypassOcclusion
}

struct ClusterLodHzbCountersAtomic {
  pass1Visible: atomic<u32>,
  occludedCount: atomic<u32>,
  retestVisible: atomic<u32>,
  retestIndices: atomic<u32>,
}

struct ClusterLodHzbCountersRead {
  pass1Visible: u32,
  occludedCount: u32,
  retestVisible: u32,
  retestIndices: u32,
}

fn isClusterOccludedByReverseZHzb(
  localCenter: vec3<f32>,
  localRadius: f32,
  world: mat4x4<f32>,
  uniformScale: f32,
  vp: mat4x4<f32>,
  pyrW: f32,
  pyrH: f32,
  mipCount: u32,
  hzb: texture_2d<f32>,
) -> bool {
  let wc = (world * vec4<f32>(localCenter, 1.0)).xyz;
  let r = max(0.0, localRadius * uniformScale);
  // Conservative 8-corner world AABB around cluster bounding sphere
  var minNdc = vec2<f32>(1.0, 1.0);
  var maxNdc = vec2<f32>(-1.0, -1.0);
  var nearestZ: f32 = 0.0; // Reverse-Z: larger Z is nearer to camera (1.0 = near, 0.0 = far)
  for (var i = 0u; i < 8u; i = i + 1u) {
    let sx = select(-r, r, (i & 1u) != 0u);
    let sy = select(-r, r, (i & 2u) != 0u);
    let sz = select(-r, r, (i & 4u) != 0u);
    let clip = vp * vec4<f32>(wc + vec3<f32>(sx, sy, sz), 1.0);
    // Straddles or behind near plane -> conservatively visible
    if (clip.w <= 1e-5 || clip.z > clip.w) {
      return false;
    }
    let ndc = clip.xyz / clip.w;
    minNdc = min(minNdc, ndc.xy);
    maxNdc = max(maxNdc, ndc.xy);
    nearestZ = max(nearestZ, ndc.z);
  }
  if (maxNdc.x < -1.0 || minNdc.x > 1.0 || maxNdc.y < -1.0 || minNdc.y > 1.0) {
    return false;
  }
  let uvMin = saturate(vec2<f32>(minNdc.x * 0.5 + 0.5, 0.5 - maxNdc.y * 0.5));
  let uvMax = saturate(vec2<f32>(maxNdc.x * 0.5 + 0.5, 0.5 - minNdc.y * 0.5));
  let rectPx = max((uvMax - uvMin) * vec2<f32>(pyrW, pyrH), vec2<f32>(1.0));
  let maxDim = max(rectPx.x, rectPx.y);
  let mipF = ceil(log2(maxDim));
  let mip = min(u32(max(mipF, 0.0)), max(1u, mipCount) - 1u);
  let mipDims = vec2<i32>(textureDimensions(hzb, i32(mip)));
  let pMin = clamp(vec2<i32>(floor(uvMin * vec2<f32>(mipDims))), vec2<i32>(0), mipDims - vec2<i32>(1));
  let pMax = clamp(vec2<i32>(floor(uvMax * vec2<f32>(mipDims))), vec2<i32>(0), mipDims - vec2<i32>(1));

  // Reverse-Z farthest depth pyramid stores MIN depth across footprints; occluded iff nearestZ < min(samples)
  let d00 = textureLoad(hzb, vec2<i32>(pMin.x, pMin.y), i32(mip)).x;
  let d10 = textureLoad(hzb, vec2<i32>(pMax.x, pMin.y), i32(mip)).x;
  let d01 = textureLoad(hzb, vec2<i32>(pMin.x, pMax.y), i32(mip)).x;
  let d11 = textureLoad(hzb, vec2<i32>(pMax.x, pMax.y), i32(mip)).x;
  let farthestOccZ = min(min(d00, d10), min(d01, d11));
  return nearestZ < farthestOccZ;
}
`;

export function buildClusterLodHzbCullWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_HZB_PASS_WGSL}

@group(0) @binding(0) var<uniform> u_hzb: ClusterLodHzbUniform;
@group(0) @binding(1) var t_prev_hzb: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(4) var<storage, read> s_in_records: array<ClusterLodVisibleRecord>;
@group(0) @binding(5) var<storage, read> s_trav_counters: array<ClusterLodTraverseCountersRead>;
@group(0) @binding(6) var<storage, read_write> s_pass1_records: array<ClusterLodVisibleRecord>;
@group(0) @binding(7) var<storage, read_write> s_occluded_records: array<ClusterLodVisibleRecord>;
@group(0) @binding(8) var<storage, read_write> s_hzb_counters: array<ClusterLodHzbCountersAtomic>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_hzb_cull(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let inst = wid.y;
  let local_idx = gid.x;
  if (inst >= u_hzb.paramsU.x || inst >= arrayLength(&s_trav_counters) || inst >= arrayLength(&s_hzb_counters)) {
    return;
  }
  let tc = s_trav_counters[inst];
  if (local_idx >= tc.visibleRecords) {
    return;
  }
  let stride = u_hzb.paramsU.y;
  let rec = s_in_records[inst * stride + local_idx];
  var occluded = false;
  if (u_hzb.paramsU.w == 0u && rec.cid < arrayLength(&s_clusters)) {
    let sel = s_select_params[inst];
    let c = s_clusters[rec.cid];
    occluded = isClusterOccludedByReverseZHzb(
      c.bounds.xyz,
      c.bounds.w,
      sel.worldMatrix,
      sel.camForwardAndScale.w,
      u_hzb.viewProj,
      u_hzb.pyramidInfo.x,
      u_hzb.pyramidInfo.y,
      u32(u_hzb.pyramidInfo.z),
      t_prev_hzb,
    );
  }
  if (occluded) {
    let dst = atomicAdd(&s_hzb_counters[inst].occludedCount, 1u);
    if (dst < stride && inst * stride + dst < arrayLength(&s_occluded_records)) {
      s_occluded_records[inst * stride + dst] = rec;
    }
  } else {
    let dst = atomicAdd(&s_hzb_counters[inst].pass1Visible, 1u);
    if (dst < stride && inst * stride + dst < arrayLength(&s_pass1_records)) {
      s_pass1_records[inst * stride + dst] = rec;
    }
  }
}
`;
}

export function buildClusterLodHzbRetestWgsl(): string {
  return /* wgsl */ `${CLUSTER_LOD_HZB_PASS_WGSL}

@group(0) @binding(0) var<uniform> u_hzb: ClusterLodHzbUniform;
@group(0) @binding(1) var t_curr_hzb: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterLodSelectUniform>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterLodCluster>;
@group(0) @binding(4) var<storage, read> s_occluded_records: array<ClusterLodVisibleRecord>;
@group(0) @binding(5) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_hzb_counters: array<ClusterLodHzbCountersAtomic>;
@group(0) @binding(7) var<storage, read_write> s_retest_indices: array<u32>;
@group(0) @binding(8) var<storage, read_write> s_retest_draws: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_hzb_retest(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let inst = wid.y;
  let local_idx = gid.x;
  if (inst >= u_hzb.paramsU.x || inst >= arrayLength(&s_hzb_counters)) {
    return;
  }
  let occ_cnt = atomicLoad(&s_hzb_counters[inst].occludedCount);
  if (local_idx >= occ_cnt) {
    return;
  }
  let stride = u_hzb.paramsU.y;
  let rec = s_occluded_records[inst * stride + local_idx];
  if (rec.cid >= arrayLength(&s_clusters)) {
    return;
  }
  let sel = s_select_params[inst];
  let c = s_clusters[rec.cid];
  let still_occluded = isClusterOccludedByReverseZHzb(
    c.bounds.xyz,
    c.bounds.w,
    sel.worldMatrix,
    sel.camForwardAndScale.w,
    u_hzb.viewProj,
    u_hzb.pyramidInfo.x,
    u_hzb.pyramidInfo.y,
    u32(u_hzb.pyramidInfo.z),
    t_curr_hzb,
  );
  if (still_occluded) {
    return;
  }
  // Disoccluded in current frame -> immediately emit for same-frame Pass 2 draw!
  atomicAdd(&s_hzb_counters[inst].retestVisible, 1u);
  let out_stride = u_hzb.paramsU.z;
  let local_first = atomicAdd(&s_hzb_counters[inst].retestIndices, rec.indexCount);
  let out_base = inst * out_stride;
  if (local_first + rec.indexCount <= out_stride && out_base + local_first + rec.indexCount <= arrayLength(&s_retest_indices)) {
    for (var i = 0u; i < rec.indexCount; i = i + 1u) {
      s_retest_indices[out_base + local_first + i] = s_src_indices[rec.firstIndex + i];
    }
    let draw_word = inst * 5u;
    if (draw_word + 4u < arrayLength(&s_retest_draws)) {
      atomicMax(&s_retest_draws[draw_word], local_first + rec.indexCount);
      atomicStore(&s_retest_draws[draw_word + 1u], 1u);
      atomicStore(&s_retest_draws[draw_word + 2u], out_base);
      atomicStore(&s_retest_draws[draw_word + 3u], 0u);
      atomicStore(&s_retest_draws[draw_word + 4u], 0u);
    }
  }
}
`;
}

/**
 * Direct visible-cluster vertex-pulling raster shader (zero 32-bit index copy).
 * Draws with `drawIndirect(maxClusterIndices, visibleClusterCount, 0, 0)`.
 * Empty lanes (`vertex_index >= rec.indexCount`) emit degenerate off-screen triangles.
 */
export function buildClusterLodDirectPullWgsl(): string {
  return /* wgsl */ `
struct DirectPullViewUniform {
  viewProj: mat4x4<f32>,
  world: mat4x4<f32>,
  paramsU: vec4<u32>, // x = vertexStrideWords, y = visibleBaseOffset, z = pad, w = pad
}

struct ClusterLodVisibleRecord {
  cid: u32,
  producerAndFlags: u32,
  firstIndex: u32,
  indexCount: u32,
}

@group(0) @binding(0) var<uniform> u_view: DirectPullViewUniform;
@group(0) @binding(1) var<storage, read> s_visible_records: array<ClusterLodVisibleRecord>;
@group(0) @binding(2) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(3) var<storage, read> s_vertices: array<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
}

@vertex
fn vs_direct_pull(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> VsOut {
  var out: VsOut;
  let rec_idx = u_view.paramsU.y + iid;
  if (rec_idx >= arrayLength(&s_visible_records)) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.color = vec3<f32>(0.0);
    return out;
  }
  let rec = s_visible_records[rec_idx];
  if (vid >= rec.indexCount || rec.firstIndex + vid >= arrayLength(&s_src_indices)) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.color = vec3<f32>(0.0);
    return out;
  }
  let v_idx = s_src_indices[rec.firstIndex + vid];
  let stride = max(3u, u_view.paramsU.x);
  let base = v_idx * stride;
  if (base + 2u >= arrayLength(&s_vertices)) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.color = vec3<f32>(0.0);
    return out;
  }
  let p = vec3<f32>(s_vertices[base], s_vertices[base + 1u], s_vertices[base + 2u]);
  let wp = u_view.world * vec4<f32>(p, 1.0);
  out.pos = u_view.viewProj * wp;
  let n = select(
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(s_vertices[base + 3u], s_vertices[base + 4u], s_vertices[base + 5u]),
    stride >= 6u && base + 5u < arrayLength(&s_vertices),
  );
  let shade = clamp(dot(normalize(n), normalize(vec3<f32>(0.35, 0.85, 0.4))) * 0.65 + 0.35, 0.1, 1.0);
  out.color = vec3<f32>(shade, shade * 0.95, shade * 0.9);
  return out;
}

@fragment
fn fs_direct_pull(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color, 1.0);
}
`;
}
