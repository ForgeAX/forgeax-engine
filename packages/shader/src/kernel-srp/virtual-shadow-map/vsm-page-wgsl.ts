// WGSL compute kernels and uniform packers for Virtual Shadow Map page lifecycle
// (every stage strictly `<= 8` storage buffers per shader stage for baseline WebGPU limits):
// 1. Reset & Old+New AABB invalidation (`cs_vsm_reset_pages`, `cs_vsm_apply_invalidations`, `cs_vsm_shift_slots`)
// 2. Receiver depth page marking (`cs_vsm_mark_pages`)
// 3. GPU page allocation, reuse & LRU eviction (`cs_vsm_classify_resident`, `cs_vsm_collect_missing`,
//    `cs_vsm_pair_missing`, `cs_vsm_finalize_windows`)
// 4. Indirect dirty-only physical slot clear (`cs_vsm_clear_dirty_slots`)
// 5. Regular caster & Cluster LOD dirty-page window culling (`cs_vsm_cull_regular_casters`,
//    `cs_vsm_init_cluster_windows`, `cs_vsm_cull_clusters_window`, `cs_vsm_finish_clusters_window`)

import { STANDARD_GBUFFER_WGSL } from '../../kernel/shader-deps.js';
import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import { KERNEL_STANDARD_VIEW_UNIFORM } from '../shared-shaders.js';
import type { VsmPageRect } from './vsm-math.js';
import {
  VSM_COUNTERS_WORDS,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_INVALIDATED,
  VSM_PAGE_FLAG_OVERFLOW_MISSING,
  VSM_PAGE_FLAG_REQ_ANY,
  VSM_PAGE_FLAG_REQ_NEIGHBOR,
  VSM_PAGE_FLAG_REQ_PRIMARY,
  VSM_PAGE_FLAG_WRITABLE,
  VSM_PAGE_REASON_SHIFT,
  VSM_PAGE_SIZE,
  VSM_PAGE_TABLE_COUNT,
  VSM_PAGE_TABLE_DIM,
  VSM_PAGE_WORDS,
  VSM_SLOT_FLAG_DIRTY,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_VIRTUAL_RESOLUTION,
  VSM_WINDOW_PAGES,
} from './vsm-types.js';

const GPU_STAGE_COMPUTE = 0x4;

const DEFERRED_GBUFFER_DECODE_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

/** 256-byte frame uniform for all VSM compute, raster, and projection stages (`64` words). */
export const VSM_FRAME_UNIFORM_BYTES = 256;
/** 48-byte per-regular-caster descriptor (`12` words: `boundsMin`, `boundsMax`, `drawArgs`). */
export const VSM_REGULAR_CASTER_STRIDE_BYTES = 48;
/** 32-byte per-window descriptor (`8` words). */
export const VSM_WINDOW_STRIDE_BYTES = 32;
/** 32-byte per-cluster-batch window culling uniform (`8` words). */
export const VSM_CLUSTER_CULL_UNIFORM_BYTES = 32;

/** Computes `u32` word count of packed `s_work_lists` (`empty | evictable | dirty | missing`). */
export function computeVsmWorkListsWords(maxPhysicalPages: number): number {
  return Math.max(1, maxPhysicalPages) * 3 + VSM_PAGE_TABLE_COUNT;
}

export interface VsmFrameUniformInput {
  readonly lightVp: Float32Array;
  readonly worldPerTexel: number;
  readonly depthSpan: number;
  readonly constantBias: boolean;
  readonly lightDir: readonly [number, number, number];
  readonly depthBias: number;
  readonly normalBias: number;
  readonly filterMarginTexels: number;
  readonly maxPhysicalPages: number;
  readonly maxRasterWindows: number;
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  readonly projectionReset: boolean;
  readonly fullInvalidationReasonCode: number;
  readonly invalidRectCount: number;
  readonly regularCasterCount: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly debugModeCode: number;
  readonly hasContactShadow: boolean;
  readonly filterProfile: number;
}

export function packVsmFrameUniform(input: VsmFrameUniformInput, out?: Uint8Array): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= VSM_FRAME_UNIFORM_BYTES
      ? out
      : new Uint8Array(VSM_FRAME_UNIFORM_BYTES);
  bytes.fill(0, 0, VSM_FRAME_UNIFORM_BYTES);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, 64);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 64);
  const i32 = new Int32Array(bytes.buffer, bytes.byteOffset, 64);

  for (let i = 0; i < 16; i++) f32[i] = input.lightVp[i] ?? 0;

  f32[16] = input.worldPerTexel;
  f32[17] = input.depthSpan;
  f32[18] = 1.0;
  f32[19] = input.constantBias ? 1.0 : 0.0;

  f32[20] = input.lightDir[0];
  f32[21] = input.lightDir[1];
  f32[22] = input.lightDir[2];
  f32[23] = input.normalBias;

  f32[24] = input.depthBias;
  f32[25] = input.normalBias;
  f32[26] = input.filterMarginTexels;
  f32[27] = 0.0;

  u32[28] = Math.max(1, input.maxPhysicalPages | 0) >>> 0;
  u32[29] = Math.max(1, input.maxRasterWindows | 0) >>> 0;
  u32[30] = (input.frameIndex | 0) >>> 0;
  u32[31] = (input.projectionGeneration | 0) >>> 0;

  i32[32] = input.deltaPageX | 0;
  i32[33] = input.deltaPageY | 0;
  i32[34] = input.projectionReset ? 1 : 0;
  i32[35] = input.fullInvalidationReasonCode | 0;

  u32[36] = Math.min(VSM_MAX_INVALID_RECTS, Math.max(0, input.invalidRectCount | 0)) >>> 0;
  u32[37] = Math.max(0, input.regularCasterCount | 0) >>> 0;
  u32[38] = Math.max(1, input.viewWidth | 0) >>> 0;
  u32[39] = Math.max(1, input.viewHeight | 0) >>> 0;

  u32[40] = (input.debugModeCode | 0) >>> 0;
  u32[41] = input.hasContactShadow ? 1 : 0;
  u32[42] = (input.filterProfile | 0) >>> 0;
  u32[43] = input.constantBias ? 1 : 0;
  return bytes;
}

export function packVsmInvalidRects(rects: readonly VsmPageRect[], out?: Uint8Array): Uint8Array {
  const capBytes = VSM_MAX_INVALID_RECTS * 16;
  const bytes = out !== undefined && out.byteLength >= capBytes ? out : new Uint8Array(capBytes);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, VSM_MAX_INVALID_RECTS * 4);
  u32.fill(0);
  const count = Math.min(VSM_MAX_INVALID_RECTS, rects.length);
  for (let i = 0; i < count; i++) {
    const r = rects[i] as VsmPageRect;
    const base = i * 4;
    u32[base] = r.minPageX >>> 0;
    u32[base + 1] = r.minPageY >>> 0;
    u32[base + 2] = r.maxPageX >>> 0;
    u32[base + 3] = r.maxPageY >>> 0;
  }
  return bytes;
}

export interface VsmClusterWindowCullUniformInput {
  readonly batchSize: number;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly decisionStrideU32: number;
  readonly windowIndexCapacityU32: number;
  readonly maxRasterWindows: number;
  readonly baseDrawOffsetU32: number;
}

export function packVsmClusterWindowCullUniform(
  input: VsmClusterWindowCullUniformInput,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= VSM_CLUSTER_CULL_UNIFORM_BYTES
      ? out
      : new Uint8Array(VSM_CLUSTER_CULL_UNIFORM_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 8);
  u32[0] = (input.batchSize | 0) >>> 0;
  u32[1] = (input.groupCount | 0) >>> 0;
  u32[2] = (input.clusterCount | 0) >>> 0;
  u32[3] = (input.decisionStrideU32 | 0) >>> 0;
  u32[4] = (input.windowIndexCapacityU32 | 0) >>> 0;
  u32[5] = (input.maxRasterWindows | 0) >>> 0;
  u32[6] = (input.baseDrawOffsetU32 | 0) >>> 0;
  u32[7] = 0;
  return bytes;
}

export const WGSL_VSM_COMMON_STRUCTS = /* wgsl */ `
struct VsmFrameUniform {
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  depth_bias_params: vec4<f32>,
  grid_meta: vec4<u32>,
  delta_and_reset: vec4<i32>,
  counts_meta: vec4<u32>,
  debug_meta: vec4<u32>,
  pad0: vec4<u32>,
  pad1: vec4<u32>,
  pad2: vec4<u32>,
  pad3: vec4<u32>,
  pad4: vec4<u32>,
}

struct VsmSlotMeta {
  stateFlags: u32,
  packedPageXY: u32,
  lastRequestedFrame: u32,
  allocGeneration: u32,
}

struct VsmRasterWindow {
  originPageX: u32,
  originPageY: u32,
  minWritablePageX: u32,
  minWritablePageY: u32,
  maxWritablePageX: u32,
  maxWritablePageY: u32,
  isActive: u32,
  pad0: u32,
}

fn vsmPackPageXY(px: u32, py: u32) -> u32 {
  return (px & 0xffffu) | ((py & 0xffffu) << 16u);
}

fn vsmUnpackPageXY(packed: u32) -> vec2<u32> {
  return vec2<u32>(packed & 0xffffu, (packed >> 16u) & 0xffffu);
}
`;

// 1 uniform + 6 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_PREPARE_INVALIDATE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmPrepareAndInvalidateWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_invalid_rects: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(5) var<storage, read_write> s_counters: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_windows: array<VsmRasterWindow>;

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_reset_pages(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx < ${VSM_COUNTERS_WORDS}u && idx < arrayLength(&s_counters)) {
    atomicStore(&s_counters[idx], 0u);
  }
  if (idx < u_vsm.grid_meta.y && idx < arrayLength(&s_windows)) {
    s_windows[idx] = VsmRasterWindow(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
  }
  if (idx >= ${VSM_PAGE_TABLE_COUNT}u) {
    return;
  }
  s_page_table[idx] = 0u;
  let full_reason = u32(max(u_vsm.delta_and_reset.w, 0));
  let init_flags = select(
    0u,
    ${VSM_PAGE_FLAG_INVALIDATED}u | ((full_reason & 0xfu) << ${VSM_PAGE_REASON_SHIFT}u),
    full_reason != 0u,
  );
  atomicStore(&s_page_flags[idx], init_flags);
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_apply_invalidations(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = gid.x;
  if (p >= ${VSM_PAGE_TABLE_COUNT}u) {
    return;
  }
  let rect_count = min(u_vsm.counts_meta.x, arrayLength(&s_invalid_rects));
  if (rect_count == 0u) {
    return;
  }
  let px = p & 127u;
  let py = p >> 7u;
  for (var i = 0u; i < rect_count; i = i + 1u) {
    let r = s_invalid_rects[i];
    if (px >= r.x && px <= r.z && py >= r.y && py <= r.w) {
      atomicOr(
        &s_page_flags[p],
        ${VSM_PAGE_FLAG_INVALIDATED}u | (4u << ${VSM_PAGE_REASON_SHIFT}u),
      );
      break;
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_shift_slots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  if (slot >= max_slots) {
    return;
  }
  var slot_rec = s_slot_meta[slot];
  if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
    return;
  }
  let proj_gen = u_vsm.grid_meta.w;
  if (u_vsm.delta_and_reset.z != 0 || slot_rec.allocGeneration != proj_gen) {
    slot_rec.stateFlags = 0u;
    s_slot_meta[slot] = slot_rec;
    return;
  }
  let prev_xy = vsmUnpackPageXY(slot_rec.packedPageXY);
  let nx = i32(prev_xy.x) + u_vsm.delta_and_reset.x;
  let ny = i32(prev_xy.y) + u_vsm.delta_and_reset.y;
  if (nx < 0 || nx >= ${VSM_PAGE_TABLE_DIM} || ny < 0 || ny >= ${VSM_PAGE_TABLE_DIM}) {
    slot_rec.stateFlags = 0u;
    s_slot_meta[slot] = slot_rec;
    return;
  }
  let ux = u32(nx);
  let uy = u32(ny);
  slot_rec.packedPageXY = vsmPackPageXY(ux, uy);
  let p_idx = uy * ${VSM_PAGE_TABLE_DIM}u + ux;
  let p_flags = atomicLoad(&s_page_flags[p_idx]);
  if ((p_flags & ${VSM_PAGE_FLAG_INVALIDATED}u) != 0u) {
    slot_rec.stateFlags = slot_rec.stateFlags | ${VSM_SLOT_FLAG_DIRTY}u;
  }
  s_slot_meta[slot] = slot_rec;
}
`;
}

// 2 uniform + 5 textures + 1 storage buffer (<= 8 baseline WebGPU limit)
export const VSM_MARK_PAGES_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_COMPUTE,
    buffer: { type: 'uniform' },
  },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  {
    binding: 2,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
  {
    binding: 3,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 4,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 5,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 6,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmMarkPagesWgsl(): string {
  return /* wgsl */ `${KERNEL_STANDARD_VIEW_UNIFORM}
${DEFERRED_GBUFFER_DECODE_WGSL}
${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(2) var t_scene_depth: texture_depth_2d;
@group(0) @binding(3) var t_gbuf_normal: texture_2d<u32>;
@group(0) @binding(4) var t_gbuf_specular: texture_2d<u32>;
@group(0) @binding(5) var t_gbuf_context: texture_2d<u32>;
@group(0) @binding(6) var t_gbuf_receiver: texture_2d<u32>;
@group(0) @binding(7) var<storage, read_write> s_page_flags: array<atomic<u32>>;

@compute @workgroup_size(8, 8, 1)
fn cs_vsm_mark_pages(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = u_vsm.counts_meta.z;
  let h = u_vsm.counts_meta.w;
  if (gid.x >= w || gid.y >= h) {
    return;
  }
  let px = vec2<i32>(i32(gid.x), i32(gid.y));
  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  let b_word = textureLoad(t_gbuf_specular, px, 0).r;
  if (is_compact) {
    if (!compactGBufferLit(b_word)) {
      return;
    }
  } else if (!standardGBufferValid(packed_normal) || fullGBufferSingleLayerWater(packed_normal)) {
    return;
  }
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return;
  }
  var recv_shadow = true;
  var n: vec3<f32>;
  var geom_n: vec3<f32>;
  var transmits = false;
  if (is_compact) {
    let a_word = packed_normal.x;
    n = decodeStandardGBufferNormal(vec2<u32>(a_word, 0u)).xyz;
    geom_n = n;
    let obj_flags = (a_word >> 30u) & 3u;
    recv_shadow = (obj_flags & 1u) != 0u;
    let compact_shading_model = (b_word >> 24u) & 15u;
    transmits = compact_shading_model == COMPACT_TWO_SIDED_FOLIAGE;
  } else {
    n = decodeStandardGBufferNormal(packed_normal).xyz;
    let ctx = textureLoad(t_gbuf_context, px, 0).r;
    recv_shadow = (ctx & STANDARD_GBUFFER_NO_RECEIVE_BIT) == 0u;
    let recv_raw = textureLoad(t_gbuf_receiver, px, 0).rg;
    geom_n = decodeStandardReceiverNormal(recv_raw.x);
    transmits = (packed_normal.y & STANDARD_GBUFFER_SUBSURFACE_BIT) != 0u;
  }
  if (!recv_shadow) {
    return;
  }

  let uv_px = (vec2<f32>(f32(gid.x), f32(gid.y)) + vec2<f32>(0.5)) / vec2<f32>(f32(w), f32(h));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let l_dir = -u_vsm.light_dir_pad.xyz;
  let dir_recv_n = select(geom_n, -geom_n, transmits && dot(geom_n, l_dir) < 0.0);
  let surf_n = select(n, -n, transmits && dot(n, l_dir) < 0.0);
  let projected_receiver = (u_view.view_flags.x & 2048u) != 0u && u_vsm.debug_meta.z == 6u;
  let shadow_n = select(dir_recv_n, surf_n, projected_receiver);
  let eff_normal_bias = select(u_vsm.depth_bias_params.y, 0.0, projected_receiver);

  let sh_clip = u_vsm.light_vp * vec4<f32>(world_pos + shadow_n * eff_normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) / f32(${VSM_VIRTUAL_RESOLUTION}.0);
  if (
    sh_uv.x < margin_uv || sh_uv.x > 1.0 - margin_uv ||
    sh_uv.y < margin_uv || sh_uv.y > 1.0 - margin_uv ||
    sh_ndc.z < 0.0 || sh_ndc.z > 1.0
  ) {
    return;
  }

  let vtex = sh_uv * f32(${VSM_VIRTUAL_RESOLUTION}.0);
  let cpx = clamp(i32(floor(vtex.x)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  let cpy = clamp(i32(floor(vtex.y)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  atomicOr(&s_page_flags[u32(cpy) * ${VSM_PAGE_TABLE_DIM}u + u32(cpx)], ${VSM_PAGE_FLAG_REQ_PRIMARY}u);

  let radius = max(u_vsm.depth_bias_params.z, 1.5);
  let min_px = clamp(i32(floor(vtex.x - radius)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  let max_px = clamp(i32(floor(vtex.x + radius)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  let min_py = clamp(i32(floor(vtex.y - radius)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  let max_py = clamp(i32(floor(vtex.y + radius)) >> 7, 0, ${VSM_PAGE_TABLE_DIM - 1});
  for (var py = min_py; py <= max_py; py = py + 1) {
    for (var px_i = min_px; px_i <= max_px; px_i = px_i + 1) {
      if (px_i != cpx || py != cpy) {
        atomicOr(
          &s_page_flags[u32(py) * ${VSM_PAGE_TABLE_DIM}u + u32(px_i)],
          ${VSM_PAGE_FLAG_REQ_NEIGHBOR}u,
        );
      }
    }
  }
}
`;
}

// 1 uniform + 7 storage buffers (<= 8 baseline WebGPU limit)
// `s_work_lists` layout:
// - `[0 .. maxSlots)`: `emptySlots`
// - `[maxSlots .. 2*maxSlots)`: `evictableSlots`
// - `[2*maxSlots .. 3*maxSlots)`: `dirtySlots`
// - `[3*maxSlots .. 3*maxSlots + 16384)`: `missingPages`
export const VSM_ALLOCATE_PAGES_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmAllocatePagesWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(4) var<storage, read_write> s_counters: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> s_work_lists: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_windows: array<VsmRasterWindow>;
@group(0) @binding(7) var<storage, read_write> s_clear_indirect: array<u32>;

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_classify_resident(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  if (slot >= max_slots) {
    return;
  }
  let dirty_base = max_slots * 2u;
  var slot_rec = s_slot_meta[slot];
  if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
    return;
  }
  let xy = vsmUnpackPageXY(slot_rec.packedPageXY);
  let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
  let p_flags = atomicLoad(&s_page_flags[p_idx]);
  if ((p_flags & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u) {
    s_page_table[p_idx] = slot + 1u;
    slot_rec.lastRequestedFrame = u_vsm.grid_meta.z;
    if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_DIRTY}u) != 0u) {
      slot_rec.stateFlags = slot_rec.stateFlags & ~${VSM_SLOT_FLAG_DIRTY}u;
      atomicOr(&s_page_flags[p_idx], ${VSM_PAGE_FLAG_WRITABLE}u);
      let d_idx = atomicAdd(&s_counters[7], 1u);
      if (d_idx < max_slots && dirty_base + d_idx < arrayLength(&s_work_lists)) {
        s_work_lists[dirty_base + d_idx] = slot;
      }
      atomicAdd(&s_counters[3], 1u);
    } else {
      atomicOr(&s_page_flags[p_idx], ${VSM_PAGE_FLAG_CACHE_HIT}u);
      atomicAdd(&s_counters[1], 1u);
    }
    s_slot_meta[slot] = slot_rec;
  }
}

var<workgroup> wg_prefix: array<u32, 256>;
var<workgroup> wg_scan_sum: u32;
var<workgroup> wg_sort_slot: array<u32, 2048>;

fn vsmWgExclusiveScanOffset256(tid: u32, val: u32) -> u32 {
  wg_prefix[tid] = val;
  workgroupBarrier();
  for (var step = 1u; step < 256u; step = step << 1u) {
    let add_v = select(0u, wg_prefix[tid - step], tid >= step);
    workgroupBarrier();
    wg_prefix[tid] = wg_prefix[tid] + add_v;
    workgroupBarrier();
  }
  let incl = wg_prefix[tid];
  if (tid == 255u) {
    wg_scan_sum = incl;
  }
  return incl - val;
}

fn vsmSlotEvictLess(a: u32, b: u32) -> bool {
  if (b == 0xffffffffu) {
    return a != 0xffffffffu;
  }
  if (a == 0xffffffffu) {
    return false;
  }
  let age_a = s_slot_meta[a].lastRequestedFrame;
  let age_b = s_slot_meta[b].lastRequestedFrame;
  return age_a < age_b || (age_a == age_b && a < b);
}

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_pair_missing(@builtin(local_invocation_index) tid: u32) {
  let max_slots = min(2048u, min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta)));
  let evict_base = max_slots;
  let dirty_base = max_slots * 2u;
  let missing_base = max_slots * 3u;
  let wl_len = arrayLength(&s_work_lists);
  let slot_tiles = (max_slots + 255u) >> 8u;

  // 1. Deterministic O(max_slots / 256) ordered scan of empty & evictable physical slots.
  var empty_count = 0u;
  var evict_count = 0u;
  for (var t = 0u; t < slot_tiles; t = t + 1u) {
    let s = t * 256u + tid;
    var is_empty = 0u;
    var is_evict = 0u;
    if (s < max_slots) {
      let sr = s_slot_meta[s];
      if ((sr.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
        is_empty = 1u;
      } else {
        let xy = vsmUnpackPageXY(sr.packedPageXY);
        let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
        if ((atomicLoad(&s_page_flags[p_idx]) & ${VSM_PAGE_FLAG_REQ_ANY}u) == 0u) {
          is_evict = 1u;
        }
      }
    }
    let e_off = vsmWgExclusiveScanOffset256(tid, is_empty);
    let e_sum = workgroupUniformLoad(&wg_scan_sum);
    if (is_empty != 0u && empty_count + e_off < wl_len) {
      s_work_lists[empty_count + e_off] = s;
    }
    empty_count = empty_count + e_sum;

    let v_off = vsmWgExclusiveScanOffset256(tid, is_evict);
    let v_sum = workgroupUniformLoad(&wg_scan_sum);
    if (is_evict != 0u && evict_count + v_off < 2048u) {
      wg_sort_slot[evict_count + v_off] = s;
    }
    evict_count = evict_count + v_sum;
  }

  // 2. Deterministic O(16384 / 256) two-pass ordered compaction of missing pages:
  //    Pass A: primary-requested missing pages in ascending pageIdx (plus total requested count).
  //    Pass B: neighbor-only missing pages in ascending pageIdx.
  var req_total = 0u;
  var missing_count = 0u;
  let page_tiles = ${VSM_PAGE_TABLE_COUNT / 256}u;
  for (var t = 0u; t < page_tiles; t = t + 1u) {
    let p = t * 256u + tid;
    let pf = atomicLoad(&s_page_flags[p]);
    let is_req = select(0u, 1u, (pf & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u);
    let _r_off = vsmWgExclusiveScanOffset256(tid, is_req);
    req_total = req_total + workgroupUniformLoad(&wg_scan_sum);

    let is_prim_miss = select(
      0u,
      1u,
      (pf & ${VSM_PAGE_FLAG_REQ_PRIMARY}u) != 0u && s_page_table[p] == 0u,
    );
    let m_off = vsmWgExclusiveScanOffset256(tid, is_prim_miss);
    let m_sum = workgroupUniformLoad(&wg_scan_sum);
    if (is_prim_miss != 0u && missing_base + missing_count + m_off < wl_len) {
      s_work_lists[missing_base + missing_count + m_off] = p;
    }
    missing_count = missing_count + m_sum;
  }

  for (var t = 0u; t < page_tiles; t = t + 1u) {
    let p = t * 256u + tid;
    let pf = atomicLoad(&s_page_flags[p]);
    let is_nbr_miss = select(
      0u,
      1u,
      (pf & ${VSM_PAGE_FLAG_REQ_PRIMARY}u) == 0u &&
        (pf & ${VSM_PAGE_FLAG_REQ_NEIGHBOR}u) != 0u &&
        s_page_table[p] == 0u,
    );
    let m_off = vsmWgExclusiveScanOffset256(tid, is_nbr_miss);
    let m_sum = workgroupUniformLoad(&wg_scan_sum);
    if (is_nbr_miss != 0u && missing_base + missing_count + m_off < wl_len) {
      s_work_lists[missing_base + missing_count + m_off] = p;
    }
    missing_count = missing_count + m_sum;
  }

  // 3. Workgroup-SRAM bitonic LRU sort of evictable slots (only when eviction is needed).
  if (missing_count > empty_count && evict_count > 1u) {
    var sort_n = 2u;
    loop {
      if (sort_n >= evict_count || sort_n >= 2048u) {
        break;
      }
      sort_n = sort_n << 1u;
    }
    for (var pad_i = evict_count + tid; pad_i < sort_n; pad_i = pad_i + 256u) {
      wg_sort_slot[pad_i] = 0xffffffffu;
    }
    workgroupBarrier();

    let num_pairs = sort_n >> 1u;
    for (var k = 2u; k <= sort_n; k = k << 1u) {
      for (var j = k >> 1u; j > 0u; j = j >> 1u) {
        let low_mask = j - 1u;
        for (var pair = tid; pair < num_pairs; pair = pair + 256u) {
          let ix0 = ((pair & ~low_mask) << 1u) | (pair & low_mask);
          let ix1 = ix0 | j;
          let s0 = wg_sort_slot[ix0];
          let s1 = wg_sort_slot[ix1];
          let ascending = (ix0 & k) == 0u;
          let swap_needed = select(vsmSlotEvictLess(s0, s1), vsmSlotEvictLess(s1, s0), ascending);
          if (swap_needed) {
            wg_sort_slot[ix0] = s1;
            wg_sort_slot[ix1] = s0;
          }
        }
        workgroupBarrier();
      }
    }
  }

  for (var vi = tid; vi < evict_count; vi = vi + 256u) {
    if (evict_base + vi < wl_len) {
      s_work_lists[evict_base + vi] = wg_sort_slot[vi];
    }
  }
  storageBarrier();

  // 4. Parallel disjoint slot-to-missing-page binding.
  let available = empty_count + evict_count;
  let alloc_count = min(missing_count, available);
  let unserved_missing = missing_count - alloc_count;
  let evicted = select(0u, alloc_count - empty_count, alloc_count > empty_count);
  let prev_dirty = min(atomicLoad(&s_counters[7]), max_slots);

  for (var i = tid; i < alloc_count; i = i + 256u) {
    if (missing_base + i >= wl_len) {
      continue;
    }
    let p = s_work_lists[missing_base + i];
    let slot = select(wg_sort_slot[i - empty_count], s_work_lists[i], i < empty_count);
    let px = p & 127u;
    let py = p >> 7u;
    s_slot_meta[slot] = VsmSlotMeta(
      ${VSM_SLOT_FLAG_OCCUPIED}u,
      vsmPackPageXY(px, py),
      u_vsm.grid_meta.z,
      u_vsm.grid_meta.w,
    );
    s_page_table[p] = slot + 1u;
    atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_WRITABLE}u);
    let d_pos = prev_dirty + i;
    if (d_pos < max_slots && dirty_base + d_pos < wl_len) {
      s_work_lists[dirty_base + d_pos] = slot;
    }
  }
  for (var i = alloc_count + tid; i < missing_count; i = i + 256u) {
    if (missing_base + i < wl_len) {
      atomicOr(&s_page_flags[s_work_lists[missing_base + i]], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
    }
  }
  workgroupBarrier();

  if (tid == 0u) {
    atomicStore(&s_counters[0], req_total);
    atomicStore(&s_counters[2], alloc_count);
    atomicStore(&s_counters[4], select(0u, evict_count - evicted, evict_count > evicted));
    atomicStore(&s_counters[5], evicted);
    if (unserved_missing > 0u) {
      atomicAdd(&s_counters[6], unserved_missing);
    }
    atomicStore(&s_counters[7], min(prev_dirty + alloc_count, max_slots));
    atomicStore(&s_counters[8], empty_count);
    atomicStore(&s_counters[9], evict_count);
    atomicStore(&s_counters[10], missing_count);
  }
}

var<workgroup> wg_tile_active: array<u32, 256>;

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_finalize_windows(@builtin(local_invocation_index) tid: u32) {
  let tile_x = (tid & 15u) * ${VSM_WINDOW_PAGES}u;
  let tile_y = (tid >> 4u) * ${VSM_WINDOW_PAGES}u;
  var has_writable = 0u;
  var min_x = 999u;
  var min_y = 999u;
  var max_x = 0u;
  var max_y = 0u;
  var bi_err = 0u;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));

  for (var ly = 0u; ly < ${VSM_WINDOW_PAGES}u; ly = ly + 1u) {
    let py = tile_y + ly;
    for (var lx = 0u; lx < ${VSM_WINDOW_PAGES}u; lx = lx + 1u) {
      let px = tile_x + lx;
      let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
      let entry = s_page_table[p];
      if (entry != 0u) {
        let slot = entry - 1u;
        if (slot >= max_slots) {
          bi_err = bi_err + 1u;
        } else {
          let slot_rec = s_slot_meta[slot];
          let mxy = vsmUnpackPageXY(slot_rec.packedPageXY);
          if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u || mxy.x != px || mxy.y != py) {
            bi_err = bi_err + 1u;
          }
        }
      }
      let p_flags = atomicLoad(&s_page_flags[p]);
      if ((p_flags & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
        has_writable = 1u;
        min_x = min(min_x, px);
        min_y = min(min_y, py);
        max_x = max(max_x, px);
        max_y = max(max_y, py);
      }
    }
  }
  if (bi_err > 0u) {
    atomicAdd(&s_counters[26], bi_err);
  }
  wg_tile_active[tid] = has_writable;
  workgroupBarrier();

  let max_windows = min(u_vsm.grid_meta.y, arrayLength(&s_windows));
  if (has_writable != 0u) {
    var rank = 0u;
    for (var k = 0u; k < tid; k = k + 1u) {
      rank = rank + wg_tile_active[k];
    }
    if (rank < max_windows) {
      s_windows[rank] = VsmRasterWindow(
        tile_x,
        tile_y,
        min_x,
        min_y,
        max_x,
        max_y,
        1u,
        0u,
      );
    } else {
      atomicAdd(&s_counters[12], 1u);
      for (var ly = 0u; ly < ${VSM_WINDOW_PAGES}u; ly = ly + 1u) {
        let py = tile_y + ly;
        for (var lx = 0u; lx < ${VSM_WINDOW_PAGES}u; lx = lx + 1u) {
          let px = tile_x + lx;
          let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
          let prev_pf = atomicAnd(&s_page_flags[p], ~${VSM_PAGE_FLAG_WRITABLE}u);
          if ((prev_pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
            let entry = s_page_table[p];
            s_page_table[p] = 0u;
            atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
            if (entry != 0u && entry - 1u < max_slots) {
              s_slot_meta[entry - 1u].stateFlags =
                s_slot_meta[entry - 1u].stateFlags | ${VSM_SLOT_FLAG_DIRTY}u;
            }
            atomicAdd(&s_counters[6], 1u);
          }
        }
      }
    }
  }

  if (tid == 0u) {
    var total_active = 0u;
    for (var k = 0u; k < 256u; k = k + 1u) {
      total_active = total_active + wg_tile_active[k];
    }
    atomicStore(&s_counters[11], min(total_active, max_windows));
    let dirty_slots = min(atomicLoad(&s_counters[7]), max_slots);
    let wg_per_page = ${VSM_PAGE_WORDS / 256}u;
    s_clear_indirect[0] = dirty_slots * wg_per_page;
    s_clear_indirect[1] = 1u;
    s_clear_indirect[2] = 1u;
  }
}
`;
}

// 1 uniform + 3 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_CLEAR_DIRTY_SLOTS_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmClearDirtySlotsWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_counters_ro: array<u32>;
@group(0) @binding(2) var<storage, read> s_work_lists_ro: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_clear_dirty_slots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let max_slots = u_vsm.grid_meta.x;
  let dirty_base = max_slots * 2u;
  let dirty_count = min(s_counters_ro[7], max_slots);
  let list_idx = gid.x / ${VSM_PAGE_WORDS}u;
  if (list_idx >= dirty_count || dirty_base + list_idx >= arrayLength(&s_work_lists_ro)) {
    return;
  }
  let texel_in_page = gid.x & ${VSM_PAGE_WORDS - 1}u;
  let slot = s_work_lists_ro[dirty_base + list_idx];
  let pool_idx = slot * ${VSM_PAGE_WORDS}u + texel_in_page;
  if (pool_idx < arrayLength(&s_depth_pool)) {
    atomicStore(&s_depth_pool[pool_idx], 0u);
  }
}
`;
}

const WGSL_VSM_PAGE_RECT_HELPER = /* wgsl */ `
struct VsmPageRectCheck {
  valid: u32,
  minX: u32,
  minY: u32,
  maxX: u32,
  maxY: u32,
}

fn vsmProjectAabbToPageRect(
  bmin: vec3<f32>,
  bmax: vec3<f32>,
  light_vp: mat4x4<f32>,
) -> VsmPageRectCheck {
  let center = 0.5 * (bmin + bmax);
  let extent = 0.5 * abs(bmax - bmin);
  let ndc_c = (light_vp * vec4<f32>(center, 1.0)).xyz;
  let r0 = vec3<f32>(abs(light_vp[0].x), abs(light_vp[1].x), abs(light_vp[2].x));
  let r1 = vec3<f32>(abs(light_vp[0].y), abs(light_vp[1].y), abs(light_vp[2].y));
  let r2 = vec3<f32>(abs(light_vp[0].z), abs(light_vp[1].z), abs(light_vp[2].z));
  let ndc_e = vec3<f32>(dot(r0, extent), dot(r1, extent), dot(r2, extent));
  if (ndc_c.z + ndc_e.z < -1e-4) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  let uv_min_x = (ndc_c.x - ndc_e.x) * 0.5 + 0.5;
  let uv_max_x = (ndc_c.x + ndc_e.x) * 0.5 + 0.5;
  let uv_min_y = 0.5 - (ndc_c.y + ndc_e.y) * 0.5;
  let uv_max_y = 0.5 - (ndc_c.y - ndc_e.y) * 0.5;
  let tex_min_x = uv_min_x * f32(${VSM_VIRTUAL_RESOLUTION}.0) - 2.0;
  let tex_max_x = uv_max_x * f32(${VSM_VIRTUAL_RESOLUTION}.0) + 2.0;
  let tex_min_y = uv_min_y * f32(${VSM_VIRTUAL_RESOLUTION}.0) - 2.0;
  let tex_max_y = uv_max_y * f32(${VSM_VIRTUAL_RESOLUTION}.0) + 2.0;
  if (
    tex_max_x < 0.0 || tex_min_x >= f32(${VSM_VIRTUAL_RESOLUTION}.0) ||
    tex_max_y < 0.0 || tex_min_y >= f32(${VSM_VIRTUAL_RESOLUTION}.0)
  ) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  let px0 = u32(clamp(i32(floor(tex_min_x / f32(${VSM_PAGE_SIZE}.0))), 0, ${VSM_PAGE_TABLE_DIM - 1}));
  let px1 = u32(clamp(i32(floor(tex_max_x / f32(${VSM_PAGE_SIZE}.0))), 0, ${VSM_PAGE_TABLE_DIM - 1}));
  let py0 = u32(clamp(i32(floor(tex_min_y / f32(${VSM_PAGE_SIZE}.0))), 0, ${VSM_PAGE_TABLE_DIM - 1}));
  let py1 = u32(clamp(i32(floor(tex_max_y / f32(${VSM_PAGE_SIZE}.0))), 0, ${VSM_PAGE_TABLE_DIM - 1}));
  return VsmPageRectCheck(1u, px0, py0, px1, py1);
}
`;

// 1 uniform + 5 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_CULL_REGULAR_CASTERS_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmCullRegularCastersWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}
${WGSL_VSM_PAGE_RECT_HELPER}

struct VsmRegularCasterInput {
  boundsMin: vec4<f32>,
  boundsMax: vec4<f32>,
  drawArgs: vec4<u32>,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_casters: array<VsmRegularCasterInput>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_indirect_args: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_counters: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_cull_regular_casters(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let caster_idx = gid.x;
  let win_idx = wid.y;
  let caster_count = min(u_vsm.counts_meta.y, arrayLength(&s_casters));
  let max_windows = min(u_vsm.grid_meta.y, arrayLength(&s_windows));
  if (caster_idx >= caster_count || win_idx >= max_windows) {
    return;
  }
  if (win_idx == 0u) {
    atomicAdd(&s_counters[13], 1u);
  }
  let arg_base = (win_idx * caster_count + caster_idx) * 5u;
  if (arg_base + 4u >= arrayLength(&s_indirect_args)) {
    return;
  }
  let caster = s_casters[caster_idx];
  let idx_count = caster.drawArgs.x;
  let first_index = caster.drawArgs.y;
  let base_vertex = caster.drawArgs.z;
  let vert_count = caster.drawArgs.w;

  let win = s_windows[win_idx];
  var emit = false;
  if (win.isActive != 0u && idx_count > 0u) {
    let rect = vsmProjectAabbToPageRect(caster.boundsMin.xyz, caster.boundsMax.xyz, u_vsm.light_vp);
    if (rect.valid != 0u) {
      let ix0 = max(rect.minX, win.minWritablePageX);
      let iy0 = max(rect.minY, win.minWritablePageY);
      let ix1 = min(rect.maxX, win.maxWritablePageX);
      let iy1 = min(rect.maxY, win.maxWritablePageY);
      if (ix0 <= ix1 && iy0 <= iy1) {
        for (var py = iy0; py <= iy1; py = py + 1u) {
          for (var px = ix0; px <= ix1; px = px + 1u) {
            let pf = s_page_flags_ro[py * ${VSM_PAGE_TABLE_DIM}u + px];
            if ((pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
              emit = true;
              break;
            }
          }
          if (emit) {
            break;
          }
        }
      }
    }
  }

  s_indirect_args[arg_base] = select(0u, idx_count, emit);
  s_indirect_args[arg_base + 1u] = select(0u, 1u, emit);
  s_indirect_args[arg_base + 2u] = first_index;
  s_indirect_args[arg_base + 3u] = base_vertex;
  s_indirect_args[arg_base + 4u] = 0u;

  if (emit) {
    atomicAdd(&s_counters[14], 1u);
    atomicAdd(&s_counters[15], vert_count);
    atomicAdd(&s_counters[16], idx_count / 3u);
  }
}
`;
}

// 2 uniform + 8 storage buffers (== 8 baseline WebGPU limit!)
// `s_win_counters` word layout (header = 8 words, stride = 3 words per `(inst, win)` slot):
// - `[0..3]`: global telemetry (`clusterInput`, `clusterOutput`, `dupVertices`, `dupTriangles`)
// - `[4]`: shared flat global index pool cursor (`globalPoolCursorU32`)
// - `[5..7]`: reserved `0`
// - `[8 + slot_idx * 3]`: `usedIndices` (during count) / `writeCursor` (during scatter)
// - `[8 + slot_idx * 3 + 1]`: `firstIndex` in shared `s_dst_indices` pool
// - `[8 + slot_idx * 3 + 2]`: `failed` (`1u` on per-window cap or shared pool overflow)
export const VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS = 8;
export const VSM_CLUSTER_WIN_COUNTERS_SLOT_WORDS = 3;

export const VSM_CULL_CLUSTERS_EMIT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 9, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmCullClustersEmitWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}
${WGSL_VSM_PAGE_RECT_HELPER}

struct VsmClusterCullUniform {
  batchSize: u32,
  groupCount: u32,
  clusterCount: u32,
  decisionStrideU32: u32,
  windowIndexCapacityU32: u32,
  maxRasterWindows: u32,
  baseDrawOffsetU32: u32,
  pad0: u32,
}

struct ClusterSelectParam {
  worldMatrix: mat4x4<f32>,
  camOriginAndNear: vec4<f32>,
  camForwardAndScale: vec4<f32>,
  lodParamsU: vec4<u32>,
  drawParamsU: vec4<u32>,
}

struct ClusterRecord {
  producer: u32,
  consumer: u32,
  firstIndex: u32,
  indexCount: u32,
  bounds: vec4<f32>,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<uniform> u_cull: VsmClusterCullUniform;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterSelectParam>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterRecord>;
@group(0) @binding(4) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(5) var<storage, read> s_accept: array<u32>;
@group(0) @binding(6) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(7) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(8) var<storage, read_write> s_win_counters: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> s_dst_indices: array<u32>;

fn vsmIsClusterAcceptedForInstance(c: ClusterRecord, inst: u32) -> bool {
  let group_count = u_cull.groupCount;
  let base = inst * u_cull.decisionStrideU32;
  let acc_len = arrayLength(&s_accept);
  if (
    c.producer > group_count + 1u ||
    c.consumer > group_count + 1u ||
    base + c.producer >= acc_len ||
    base + c.consumer >= acc_len
  ) {
    return false;
  }
  return s_accept[base + c.producer] != 0u && s_accept[base + c.consumer] == 0u;
}

fn vsmClusterHitsWindowWritablePages(c: ClusterRecord, inst: u32, win: VsmRasterWindow) -> bool {
  if (win.isActive == 0u || c.indexCount == 0u) {
    return false;
  }
  let sel = s_select_params[inst];
  let world_center = (sel.worldMatrix * vec4<f32>(c.bounds.xyz, 1.0)).xyz;
  let radius = max(0.0, c.bounds.w * sel.camForwardAndScale.w);
  let rect = vsmProjectAabbToPageRect(
    world_center - vec3<f32>(radius),
    world_center + vec3<f32>(radius),
    u_vsm.light_vp,
  );
  if (rect.valid == 0u) {
    return false;
  }
  let ix0 = max(rect.minX, win.minWritablePageX);
  let iy0 = max(rect.minY, win.minWritablePageY);
  let ix1 = min(rect.maxX, win.maxWritablePageX);
  let iy1 = min(rect.maxY, win.maxWritablePageY);
  if (ix0 > ix1 || iy0 > iy1) {
    return false;
  }
  for (var py = iy0; py <= iy1; py = py + 1u) {
    for (var px = ix0; px <= ix1; px = px + 1u) {
      let pf = s_page_flags_ro[py * ${VSM_PAGE_TABLE_DIM}u + px];
      if ((pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
        return true;
      }
    }
  }
  return false;
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_init_cluster_windows(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx = gid.x;
  if (u_cull.baseDrawOffsetU32 == 0u && pair_idx < 8u && pair_idx < arrayLength(&s_win_counters)) {
    atomicStore(&s_win_counters[pair_idx], 0u);
  }
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (pair_idx >= total_pairs) {
    return;
  }
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = 8u + slot_idx * 3u;
  if (word_base + 2u < arrayLength(&s_win_counters)) {
    atomicStore(&s_win_counters[word_base], 0u);
    atomicStore(&s_win_counters[word_base + 1u], 0u);
    atomicStore(&s_win_counters[word_base + 2u], 0u);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_count_clusters_window(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let cid = gid.x;
  let pair_idx = wid.y;
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (
    u_cull.batchSize == 0u ||
    pair_idx >= total_pairs ||
    cid >= u_cull.clusterCount ||
    cid >= arrayLength(&s_clusters)
  ) {
    return;
  }
  let win_idx = pair_idx / u_cull.batchSize;
  let inst = pair_idx - win_idx * u_cull.batchSize;
  if (inst >= arrayLength(&s_select_params) || win_idx >= arrayLength(&s_windows)) {
    return;
  }
  let c = s_clusters[cid];
  if (!vsmIsClusterAcceptedForInstance(c, inst)) {
    return;
  }
  if (win_idx == 0u) {
    atomicAdd(&s_win_counters[0], 1u);
  }
  if (!vsmClusterHitsWindowWritablePages(c, inst, s_windows[win_idx])) {
    return;
  }
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = 8u + slot_idx * 3u;
  if (word_base + 2u >= arrayLength(&s_win_counters)) {
    return;
  }
  let prev = atomicAdd(&s_win_counters[word_base], c.indexCount);
  if (
    prev + c.indexCount > u_cull.windowIndexCapacityU32 ||
    c.firstIndex + c.indexCount > arrayLength(&s_src_indices)
  ) {
    atomicStore(&s_win_counters[word_base + 2u], 1u);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_reserve_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx = gid.x;
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (pair_idx >= total_pairs) {
    return;
  }
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = 8u + slot_idx * 3u;
  if (word_base + 2u >= arrayLength(&s_win_counters)) {
    return;
  }
  let used = atomicLoad(&s_win_counters[word_base]);
  let failed = atomicLoad(&s_win_counters[word_base + 2u]);
  if (failed != 0u || used == 0u) {
    return;
  }
  if (used > u_cull.windowIndexCapacityU32) {
    atomicStore(&s_win_counters[word_base + 2u], 1u);
    return;
  }
  let first_idx = atomicAdd(&s_win_counters[4], used);
  if (first_idx + used > arrayLength(&s_dst_indices)) {
    atomicStore(&s_win_counters[word_base + 2u], 1u);
    return;
  }
  atomicStore(&s_win_counters[word_base + 1u], first_idx);
  atomicStore(&s_win_counters[word_base], 0u);
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_cull_clusters_window(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let cid = gid.x;
  let pair_idx = wid.y;
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (
    u_cull.batchSize == 0u ||
    pair_idx >= total_pairs ||
    cid >= u_cull.clusterCount ||
    cid >= arrayLength(&s_clusters)
  ) {
    return;
  }
  let win_idx = pair_idx / u_cull.batchSize;
  let inst = pair_idx - win_idx * u_cull.batchSize;
  if (inst >= arrayLength(&s_select_params) || win_idx >= arrayLength(&s_windows)) {
    return;
  }
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = 8u + slot_idx * 3u;
  if (word_base + 2u >= arrayLength(&s_win_counters)) {
    return;
  }
  if (atomicLoad(&s_win_counters[word_base + 2u]) != 0u) {
    return;
  }
  let c = s_clusters[cid];
  if (!vsmIsClusterAcceptedForInstance(c, inst)) {
    return;
  }
  if (!vsmClusterHitsWindowWritablePages(c, inst, s_windows[win_idx])) {
    return;
  }
  let local_start = atomicAdd(&s_win_counters[word_base], c.indexCount);
  let first_idx = atomicLoad(&s_win_counters[word_base + 1u]);
  let dst_start = first_idx + local_start;
  if (
    local_start + c.indexCount > u_cull.windowIndexCapacityU32 ||
    dst_start + c.indexCount > arrayLength(&s_dst_indices) ||
    c.firstIndex + c.indexCount > arrayLength(&s_src_indices)
  ) {
    atomicStore(&s_win_counters[word_base + 2u], 1u);
    return;
  }
  for (var k = 0u; k < c.indexCount; k = k + 1u) {
    s_dst_indices[dst_start + k] = s_src_indices[c.firstIndex + k];
  }
  atomicAdd(&s_win_counters[1], 1u);
  atomicAdd(&s_win_counters[2], c.indexCount);
  atomicAdd(&s_win_counters[3], c.indexCount / 3u);
}
`;
}

// 2 uniform + 7 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_FINISH_CLUSTERS_WINDOW_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmFinishClustersWindowWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

struct VsmClusterCullUniform {
  batchSize: u32,
  groupCount: u32,
  clusterCount: u32,
  decisionStrideU32: u32,
  windowIndexCapacityU32: u32,
  maxRasterWindows: u32,
  baseDrawOffsetU32: u32,
  pad0: u32,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<uniform> u_cull: VsmClusterCullUniform;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_win_counters_ro: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_indirect_args: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(8) var<storage, read_write> s_counters: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_finish_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx = gid.x;
  if (u_cull.baseDrawOffsetU32 == 0u && pair_idx == 0u && arrayLength(&s_win_counters_ro) >= 4u) {
    atomicStore(&s_counters[17], s_win_counters_ro[0]);
    atomicStore(&s_counters[18], s_win_counters_ro[1]);
    atomicStore(&s_counters[19], s_win_counters_ro[2]);
    atomicStore(&s_counters[20], s_win_counters_ro[3]);
  }
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (pair_idx >= total_pairs || u_cull.batchSize == 0u) {
    return;
  }
  let win_idx = pair_idx / u_cull.batchSize;
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = 8u + slot_idx * 3u;
  let arg_base = slot_idx * 5u;
  if (
    word_base + 2u >= arrayLength(&s_win_counters_ro) ||
    arg_base + 4u >= arrayLength(&s_indirect_args)
  ) {
    return;
  }
  let used = s_win_counters_ro[word_base];
  let first_idx = s_win_counters_ro[word_base + 1u];
  let failed = s_win_counters_ro[word_base + 2u];
  let cap = u_cull.windowIndexCapacityU32;
  let ok_draw = failed == 0u && used > 0u && used <= cap;

  if (failed != 0u && win_idx < arrayLength(&s_windows)) {
    atomicAdd(&s_counters[21], 1u);
    let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
    let win = s_windows[win_idx];
    if (win.isActive != 0u) {
      for (var py = win.minWritablePageY; py <= win.maxWritablePageY; py = py + 1u) {
        for (var px = win.minWritablePageX; px <= win.maxWritablePageX; px = px + 1u) {
          let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
          // Atomic single-winner page claim prevents concurrent TOCTOU races & double-counting.
          let prev_pf = atomicAnd(&s_page_flags[p], ~${VSM_PAGE_FLAG_WRITABLE}u);
          if ((prev_pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
            let entry = s_page_table[p];
            s_page_table[p] = 0u;
            atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
            if (entry != 0u && entry - 1u < max_slots) {
              s_slot_meta[entry - 1u].stateFlags =
                s_slot_meta[entry - 1u].stateFlags | ${VSM_SLOT_FLAG_DIRTY}u;
            }
            atomicAdd(&s_counters[6], 1u);
          }
        }
      }
    }
  }

  s_indirect_args[arg_base] = select(0u, used, ok_draw);
  s_indirect_args[arg_base + 1u] = select(0u, 1u, ok_draw);
  s_indirect_args[arg_base + 2u] = select(0u, first_idx, ok_draw);
  s_indirect_args[arg_base + 3u] = 0u;
  s_indirect_args[arg_base + 4u] = 0u;
}
`;
}
