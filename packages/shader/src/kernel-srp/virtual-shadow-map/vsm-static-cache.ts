// UE 5.9 Static/Dynamic separate VSM physical depth caching (`StaticCachedArrayIndex`):
// - `cs_vsm_init_dirty_slots`: copies cached static depth into the dynamic/final depth pool on
//   dynamic-only invalidations, or clears both pools when static geometry is dirty/newly allocated.
// - `cs_vsm_merge_static_slots`: merges freshly rasterized static depth into the final depth pool
//   via `atomicMax` (matching UE 5.9 `MergePhysicalPixel`), early-returning for dynamic-only slots.
// Both shaders use 6 storage buffers (strictly `<= 8` baseline WebGPU limit) and zero writes to
// `s_slot_meta`, eliminating cross-workgroup races.

import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import { WGSL_VSM_COMMON_STRUCTS } from './vsm-page-wgsl.js';
import {
  VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE,
  VSM_PAGE_FLAG_STATIC_WRITABLE,
  VSM_PAGE_TABLE_DIM,
  VSM_PAGE_WORDS,
} from './vsm-types.js';

const GPU_STAGE_COMPUTE = 0x4;

// 1 uniform + 6 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_INIT_DIRTY_SLOTS_SEPARATE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

// 1 uniform + 6 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_MERGE_STATIC_SLOTS_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmInitDirtySlotsSeparateWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_counters_ro: array<u32>;
@group(0) @binding(2) var<storage, read> s_work_lists_ro: array<u32>;
@group(0) @binding(3) var<storage, read> s_slot_meta_ro: array<VsmSlotMeta>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_static_depth_pool: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_init_dirty_slots_separate(@builtin(global_invocation_id) gid: vec3<u32>) {
  let max_slots = u_vsm.grid_meta.x;
  let dirty_base = max_slots;
  let dirty_count = min(s_counters_ro[7], max_slots);
  let list_idx = gid.y;
  if (list_idx >= dirty_count || dirty_base + list_idx >= arrayLength(&s_work_lists_ro)) {
    return;
  }
  let slot = s_work_lists_ro[dirty_base + list_idx];
  let pool_idx = slot * ${VSM_PAGE_WORDS}u + gid.x;
  if (pool_idx >= arrayLength(&s_depth_pool)) {
    return;
  }
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let separate = (mode_flags & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  if (!separate) {
    atomicStore(&s_depth_pool[pool_idx], 0u);
    return;
  }
  var static_writable = true;
  if (slot < arrayLength(&s_slot_meta_ro)) {
    let xy = vsmUnpackPageXY(s_slot_meta_ro[slot].packedPageXY);
    let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
    if (p_idx < arrayLength(&s_page_flags_ro)) {
      static_writable = (s_page_flags_ro[p_idx] & ${VSM_PAGE_FLAG_STATIC_WRITABLE}u) != 0u;
    }
  }
  if (static_writable) {
    atomicStore(&s_depth_pool[pool_idx], 0u);
    if (pool_idx < arrayLength(&s_static_depth_pool)) {
      atomicStore(&s_static_depth_pool[pool_idx], 0u);
    }
  } else if (pool_idx < arrayLength(&s_static_depth_pool)) {
    // Dynamic-only invalidation (UE 5.9 InitializePhysicalPagesIndirectCS):
    // preserve cached static depth by copying static slice -> dynamic/final slice.
    let cached_static = atomicLoad(&s_static_depth_pool[pool_idx]);
    atomicStore(&s_depth_pool[pool_idx], cached_static);
  } else {
    atomicStore(&s_depth_pool[pool_idx], 0u);
  }
}
`;
}

export function buildVsmMergeStaticSlotsWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_counters_ro: array<u32>;
@group(0) @binding(2) var<storage, read> s_work_lists_ro: array<u32>;
@group(0) @binding(3) var<storage, read> s_slot_meta_ro: array<VsmSlotMeta>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read> s_static_depth_pool_ro: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_merge_static_slots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let max_slots = u_vsm.grid_meta.x;
  let dirty_base = max_slots;
  let dirty_count = min(s_counters_ro[7], max_slots);
  let list_idx = gid.y;
  if (list_idx >= dirty_count || dirty_base + list_idx >= arrayLength(&s_work_lists_ro)) {
    return;
  }
  let slot = s_work_lists_ro[dirty_base + list_idx];
  if (slot >= arrayLength(&s_slot_meta_ro)) {
    return;
  }
  let xy = vsmUnpackPageXY(s_slot_meta_ro[slot].packedPageXY);
  let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
  if (p_idx >= arrayLength(&s_page_flags_ro)) {
    return;
  }
  if ((s_page_flags_ro[p_idx] & ${VSM_PAGE_FLAG_STATIC_WRITABLE}u) == 0u) {
    return;
  }
  let pool_idx = slot * ${VSM_PAGE_WORDS}u + gid.x;
  if (pool_idx < arrayLength(&s_static_depth_pool_ro) && pool_idx < arrayLength(&s_depth_pool)) {
    let static_d = s_static_depth_pool_ro[pool_idx];
    if (static_d > 0u) {
      atomicMax(&s_depth_pool[pool_idx], static_d);
    }
  }
}
`;
}
