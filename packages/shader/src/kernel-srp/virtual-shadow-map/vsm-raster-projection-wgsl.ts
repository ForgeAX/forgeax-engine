// WGSL shaders, uniform packers, and explicit bind-group layouts for:
// 1. Multi-level dirty-window atomic-max depth rasterization (`vs_vsm_raster_opaque` / `fs_vsm_raster_opaque`
//    and alpha-cutout `vs_vsm_raster_masked` / `fs_vsm_raster_masked`)
// 2. Multi-level single-footprint directional shadow projection, level-scaled PCF/Vogel filtering,
//    and per-pixel target/sampled/cross-level-reason attribution (`fs_vsm_directional_projection`)
// 3. VSM viewport debug visualizations (`fs_vsm_debug_viewport`: pages, slots, invalidation, fallback,
//    wanted-level, sampled-level, cross-level-reason)

import {
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  STANDARD_GBUFFER_WGSL,
} from '../../kernel/shader-deps.js';
import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import {
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_VIEW_UNIFORM,
} from '../shared-shaders.js';
import { writeVsmRasterDrawUniform } from './vsm-caster-upload.js';
import {
  buildVsmReceiverWgsl,
  VSM_REFERENCE_VERTICES,
  WGSL_VSM_COMMON_STRUCTS,
  WGSL_VSM_LEVEL_HELPERS,
} from './vsm-page-wgsl.js';
import { VSM_SMRT_WGSL } from './vsm-smrt-wgsl.js';
import {
  VSM_COUNTER_REASON_CENTER_MISSING_PIXELS,
  VSM_COUNTER_REASON_EXACT_WANTED_PIXELS,
  VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS,
  VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS,
  VSM_COUNTER_REASON_UNMAPPED_CENTER_PIXELS,
  VSM_COUNTER_REASON_UNMAPPED_NEIGHBOR_PIXELS,
  VSM_COUNTER_SAMPLED_MIDDLE_PIXELS,
  VSM_COUNTER_SAMPLED_NEAR_PIXELS,
  VSM_COUNTER_SAMPLED_OUTER_PIXELS,
  VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS,
  VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS,
  VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS,
  VSM_COUNTER_WANTED_MIDDLE_PIXELS,
  VSM_COUNTER_WANTED_NEAR_PIXELS,
  VSM_COUNTER_WANTED_OUTER_PIXELS,
  VSM_FRAME_FLAG_ATTRIBUTION_STATS,
  VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_INVALIDATED,
  VSM_PAGE_FLAG_OVERFLOW_MISSING,
  VSM_PAGE_FLAG_REQ_ANY,
  VSM_PAGE_FLAG_STATIC_WRITABLE,
  VSM_PAGE_FLAG_WRITABLE,
  VSM_PAGE_REASON_SHIFT,
  VSM_PAGE_SIZE,
  VSM_PAGE_TABLE_DIM,
  VSM_PAGE_WORDS,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_VIRTUAL_RESOLUTION,
  VSM_WINDOW_PAGES,
} from './vsm-types.js';

const GPU_STAGE_VERTEX = 0x1;
const GPU_STAGE_FRAGMENT = 0x2;
const GPU_STAGE_COMPUTE = 0x4;
const GPU_STAGE_VF = GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT;

const DEFERRED_GBUFFER_DECODE_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

/** 64-byte per-draw VSM raster uniform (`16` words). */
export const VSM_RASTER_DRAW_UNIFORM_BYTES = 64;
/** 256-byte dynamic uniform alignment stride (`minUniformBufferOffsetAlignment = 256`). */
export const VSM_RASTER_DRAW_UNIFORM_STRIDE = 256;

export interface VsmRasterDrawUniformInput {
  readonly sceneRow: number;
  readonly positionStrideWords?: number;
  readonly positionOffsetWords?: number;
  /** First window ID in the indirect buffer for regular instanced draws. */
  readonly windowListOffset?: number;
  readonly alphaCutoff: number;
  readonly albedoAlpha: number;
  readonly flipY: boolean;
  readonly masked: boolean;
  readonly isStatic?: boolean | undefined;
  /** 2D affine UV matrix `[m00, m10, m01, m11, m20, m21]`. */
  readonly uvTransform?: readonly [number, number, number, number, number, number] | undefined;
}

export function packVsmRasterDrawUniform(
  input: VsmRasterDrawUniformInput,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= VSM_RASTER_DRAW_UNIFORM_BYTES
      ? out
      : new Uint8Array(VSM_RASTER_DRAW_UNIFORM_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 16);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, 16);
  writeVsmRasterDrawUniform(input, u32, f32);
  return bytes;
}

const WGSL_VSM_RASTER_COMMON = /* wgsl */ `
${KERNEL_SCENE_OBJECT}
${WGSL_VSM_COMMON_STRUCTS}
${DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL}

struct VsmRasterDrawUniform {
  metaU: vec4<u32>,
  alphaAndUvOffset: vec4<f32>,
  uvScaleAndRot: vec4<f32>,
  pad0: vec4<u32>,
}

@group(0) @binding(6) var<storage, read> s_regular_windows: array<u32>;
`;

const WGSL_VSM_RASTER_FUNCTIONS = /* wgsl */ `
${WGSL_VSM_LEVEL_HELPERS}

fn vsmProjectToWindowClip(
  win: VsmRasterWindow,
  world_pos: vec4<f32>,
) -> vec4<f32> {
  if (win.isActive == 0u) {
    return vec4<f32>(2.0, 2.0, 0.0, 1.0);
  }
  let lvl = vsmRowLevelIndex(win.originPageY);
  var clip = vsmLevelMatrix(lvl) * world_pos;
  let side = f32(vsmLevelSidePages(lvl));
  let row_off = vsmLevelRowOffset(lvl);
  // Orthographic Reverse-Z upstream near-plane pancaking (near -> 1.0).
  clip.z = min(clip.z, clip.w);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc = clip.xyz * inv_w;
  let full_uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let win_origin_pages = vec2<f32>(f32(win.originPageX), f32(win.originPageY - row_off));
  let win_uv = (full_uv * side - win_origin_pages) * (1.0 / f32(${VSM_WINDOW_PAGES}.0));
  let win_ndc = vec2<f32>(win_uv.x * 2.0 - 1.0, 1.0 - win_uv.y * 2.0);
  return vec4<f32>(win_ndc, ndc.z, 1.0);
}

fn vsmRasterCasterMetaForWindow(win_idx: u32) -> vec4<f32> {
  let clamped_idx = min(win_idx, max(1u, arrayLength(&s_windows)) - 1u);
  let lvl = vsmRowLevelIndex(s_windows[clamped_idx].originPageY);
  return vec4<f32>(
    vsmLevelWorldPerTexel(lvl),
    u_vsm.caster_meta.y,
    0.0,
    u_vsm.caster_meta.w,
  );
}

fn vsmApplyGeometricCasterBias(
  raw_z: f32,
  world_pos: vec3<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
) -> f32 {
  let dpx = dpdx(world_pos);
  let dpy = dpdy(world_pos);
  if (caster_meta.w >= 0.5) {
    return raw_z;
  }
  let face_n = cross(dpx, dpy);
  let fn_len_sq = dot(face_n, face_n);
  let l_unit = light_dir_pad.xyz * inverseSqrt(max(dot(light_dir_pad.xyz, light_dir_pad.xyz), 1e-12));
  let cosine = select(
    0.5,
    abs(dot(face_n * inverseSqrt(fn_len_sq), l_unit)),
    fn_len_sq > 1e-16,
  );
  let caster_bias = directionalShadowCasterBias(cosine, caster_meta.x, caster_meta.y);
  return max(0.0, raw_z - caster_bias);
}
`;

export const WGSL_VSM_RASTER_HEADER = `${WGSL_VSM_RASTER_COMMON}\n${WGSL_VSM_RASTER_FUNCTIONS}`;

export const WGSL_VSM_RASTER_EPILOGUE = /* wgsl */ `
  if (in.winIdx >= arrayLength(&s_windows)) {
    return vec4<f32>(0.0);
  }
  let win = s_windows[in.winIdx];
  if (win.isActive == 0u || !(biased_z > 0.0 && biased_z <= 1.0)) {
    return vec4<f32>(0.0);
  }
  let clean_z = biased_z;
  let vtex = vec2<u32>(win.originPageX * ${VSM_PAGE_SIZE}u, win.originPageY * ${VSM_PAGE_SIZE}u) + vec2<u32>(in.pos.xy);
  let max_vtex_y = (vsmOuterPageRow() + 16u) * ${VSM_PAGE_SIZE}u;
  if (vtex.x >= ${VSM_VIRTUAL_RESOLUTION}u || vtex.y >= max_vtex_y) {
    return vec4<f32>(0.0);
  }
  let page = vtex >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (p_idx >= arrayLength(&s_page_table) || p_idx >= arrayLength(&s_page_flags_ro)) {
    return vec4<f32>(0.0);
  }
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];
  let sep_st = (u32(max(u_vsm.coarse_meta.w, 0)) & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  let need_w = select(${VSM_PAGE_FLAG_WRITABLE}u, ${VSM_PAGE_FLAG_STATIC_WRITABLE}u, sep_st && (u_draw.metaU.z & 4u) != 0u);
  if (entry == 0u || (pf & need_w) == 0u) {
    return vec4<f32>(0.0);
  }
  let local = vtex & vec2<u32>(127u);
  let phys_idx = (entry - 1u) * ${VSM_PAGE_WORDS}u + local.y * ${VSM_PAGE_SIZE}u + local.x;
  if (phys_idx < arrayLength(&s_depth_pool)) {
    atomicMax(&s_depth_pool[phys_idx], bitcast<u32>(clean_z));
  }
  return vec4<f32>(0.0);
`;

const WGSL_VSM_SKIN_WORLD_POS = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      let blended_aff = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0), vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0), vec4<f32>(blended[3].xyz, 1.0));
      skin_mat = obj.world * blended_aff;
    } else {
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }
  let world_pos = skin_mat * vec4<f32>(pos, 1.0);
`;

export const VSM_RASTER_SHARED_GROUP0_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VF, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_VF, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const VSM_RASTER_OPAQUE_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_VF,
    buffer: {
      type: 'uniform',
      hasDynamicOffset: true,
      size: VSM_RASTER_DRAW_UNIFORM_BYTES,
    },
  },
];

export const VSM_RASTER_CLUSTER_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...VSM_RASTER_OPAQUE_GROUP1_BGL,
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const VSM_RASTER_REFERENCES_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...VSM_RASTER_CLUSTER_GROUP1_BGL,
  { binding: 2, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const VSM_RASTER_SKINNED_OPAQUE_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...VSM_RASTER_OPAQUE_GROUP1_BGL,
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const VSM_RASTER_MASKED_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_VF,
    buffer: {
      type: 'uniform',
      hasDynamicOffset: true,
      size: VSM_RASTER_DRAW_UNIFORM_BYTES,
    },
  },
  {
    binding: 1,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  { binding: 2, visibility: GPU_STAGE_FRAGMENT, sampler: { type: 'filtering' } },
];

export const VSM_RASTER_SKINNED_MASKED_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...VSM_RASTER_MASKED_GROUP1_BGL,
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export function buildVsmRasterOpaqueWgsl(
  cluster: boolean | 'references' = false,
  skinned = false,
): string {
  const references = cluster === 'references';
  const useSkin = skinned && !cluster;
  return /* wgsl */ `${WGSL_VSM_RASTER_COMMON}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@group(1) @binding(0) var<uniform> u_draw: VsmRasterDrawUniform;
${useSkin ? '@group(1) @binding(1) var<storage, read> s_skin_joints: array<mat4x4<f32>>;' : ''}

${WGSL_VSM_RASTER_FUNCTIONS}

struct VsmOpaqueVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) @interpolate(flat) winIdx: u32,
  ${references ? '@location(2) @interpolate(flat) pageRange: u32,' : ''}
}

${
  cluster
    ? /* wgsl */ `
@group(1) @binding(1) var<storage, read> s_positions: array<u32>;

${
  references
    ? /* wgsl */ `
@group(1) @binding(2) var<storage, read> s_references: array<u32>;
@group(1) @binding(3) var<storage, read> s_src_indices: array<u32>;

@vertex
fn vs_vsm_raster_opaque(@builtin(vertex_index) vid: u32, @builtin(instance_index) instance: u32) -> VsmOpaqueVsOut {
  let record = vid / ${VSM_REFERENCE_VERTICES}u + 2u * instance;
  let lane = vid % ${VSM_REFERENCE_VERTICES}u;
  let metadata = s_references[record + 1u];
  if (lane >= (metadata & 4095u)) {
    return VsmOpaqueVsOut(vec4<f32>(2.0, 2.0, 0.0, 1.0), vec3<f32>(0.0), 0u, 0u);
  }
  let win_idx = (metadata >> 12u) & 255u;
  let vertex = s_src_indices[s_references[record] + lane];
`
    : /* wgsl */ `
@vertex
fn vs_vsm_raster_opaque(@builtin(vertex_index) packed: u32) -> VsmOpaqueVsOut {
  let win_idx = packed >> 24u;
  let vertex = packed & 0xffffffu;
`
}
  let i = vertex * u_draw.metaU.y + u_draw.metaU.w;
  let pos = bitcast<vec3<f32>>(vec3<u32>(s_positions[i], s_positions[i+1u], s_positions[i+2u]));
`
    : /* wgsl */ `
@vertex
fn vs_vsm_raster_opaque(
  @builtin(instance_index) instance: u32,
  @location(0) pos: vec3<f32>,
${useSkin ? '  @location(4) joints: vec4<f32>,\n  @location(5) weights: vec4<f32>,' : ''}
) -> VsmOpaqueVsOut {
  let win_idx = s_regular_windows[u_draw.metaU.w + instance];
`
}
  var out: VsmOpaqueVsOut;
  let row = u_draw.metaU.x;
  out.winIdx = win_idx;
  ${references ? 'out.pageRange = metadata >> 20u;' : ''}
  out.worldPos = pos;
  if (row >= arrayLength(&s_objects) || win_idx >= arrayLength(&s_windows)) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    return out;
  }
  let obj = s_objects[row];
  let win = s_windows[win_idx];
  ${useSkin ? WGSL_VSM_SKIN_WORLD_POS : 'let world_pos = obj.world * vec4<f32>(pos, 1.0);'}
  out.worldPos = world_pos.xyz;
  out.pos = vsmProjectToWindowClip(win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_opaque(in: VsmOpaqueVsOut) -> @location(0) vec4<f32> {
  let biased_z = vsmApplyGeometricCasterBias(
    in.pos.z,
    in.worldPos,
    vsmRasterCasterMetaForWindow(in.winIdx),
    u_vsm.light_dir_pad,
  );
  if (in.winIdx >= arrayLength(&s_windows)) {
    return vec4<f32>(0.0);
  }
  let win = s_windows[in.winIdx];
  if (win.isActive == 0u || !(biased_z > 0.0 && biased_z <= 1.0)) {
    return vec4<f32>(0.0);
  }
  ${
    references
      ? /* wgsl */ `
  let local_page = vec2<u32>(in.pos.xy) / ${VSM_PAGE_SIZE}u;
  let lo = vec2<u32>(in.pageRange, in.pageRange >> 3u) & vec2<u32>(7u);
  let hi = vec2<u32>(in.pageRange >> 6u, in.pageRange >> 9u) & vec2<u32>(7u);
  if (any(local_page < lo) || any(local_page > hi)) { return vec4<f32>(0.0); }
`
      : ''
  }
  let clean_z = biased_z;
  let vtex = vec2<u32>(win.originPageX * ${VSM_PAGE_SIZE}u, win.originPageY * ${VSM_PAGE_SIZE}u) + vec2<u32>(in.pos.xy);
  let max_vtex_y = (vsmOuterPageRow() + 16u) * ${VSM_PAGE_SIZE}u;
  if (vtex.x >= ${VSM_VIRTUAL_RESOLUTION}u || vtex.y >= max_vtex_y) {
    return vec4<f32>(0.0);
  }
  let page = vtex >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (p_idx >= arrayLength(&s_page_table) || p_idx >= arrayLength(&s_page_flags_ro)) {
    return vec4<f32>(0.0);
  }
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];
  let sep_st = (u32(max(u_vsm.coarse_meta.w, 0)) & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  let need_w = select(${VSM_PAGE_FLAG_WRITABLE}u, ${VSM_PAGE_FLAG_STATIC_WRITABLE}u, sep_st && (u_draw.metaU.z & 4u) != 0u);
  if (entry == 0u || (pf & need_w) == 0u) {
    return vec4<f32>(0.0);
  }
  let local = vtex & vec2<u32>(127u);
  let phys_idx = (entry - 1u) * ${VSM_PAGE_WORDS}u + local.y * ${VSM_PAGE_SIZE}u + local.x;
  if (phys_idx < arrayLength(&s_depth_pool)) {
    atomicMax(&s_depth_pool[phys_idx], bitcast<u32>(clean_z));
  }
  return vec4<f32>(0.0);
}
`;
}

export function buildVsmRasterMaskedWgsl(skinned = false): string {
  return /* wgsl */ `${WGSL_VSM_RASTER_COMMON}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@group(1) @binding(0) var<uniform> u_draw: VsmRasterDrawUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
${skinned ? '@group(1) @binding(3) var<storage, read> s_skin_joints: array<mat4x4<f32>>;' : ''}

${WGSL_VSM_RASTER_FUNCTIONS}

struct VsmMaskedVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldPos: vec3<f32>,
  @location(2) @interpolate(flat) winIdx: u32,
  @location(3) @interpolate(flat) objAlphaMul: f32,
}

@vertex
fn vs_vsm_raster_masked(
  @builtin(instance_index) instance: u32,
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
${skinned ? '  @location(4) joints: vec4<f32>,\n  @location(5) weights: vec4<f32>,' : ''}
) -> VsmMaskedVsOut {
  var out: VsmMaskedVsOut;
  let row = u_draw.metaU.x;
  let win_idx = s_regular_windows[u_draw.metaU.w + instance];
  out.winIdx = win_idx;
  out.uv = uv;
  out.worldPos = pos;
  out.objAlphaMul = 1.0;
  if (row >= arrayLength(&s_objects) || win_idx >= arrayLength(&s_windows)) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    return out;
  }
  let obj = s_objects[row];
  let win = s_windows[win_idx];
  out.objAlphaMul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  ${skinned ? WGSL_VSM_SKIN_WORLD_POS : 'let world_pos = obj.world * vec4<f32>(pos, 1.0);'}
  out.worldPos = world_pos.xyz;
  out.pos = vsmProjectToWindowClip(win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_masked(in: VsmMaskedVsOut) -> @location(0) vec4<f32> {
  let biased_z = vsmApplyGeometricCasterBias(
    in.pos.z,
    in.worldPos,
    vsmRasterCasterMetaForWindow(in.winIdx),
    u_vsm.light_dir_pad,
  );
  let m = u_draw.uvScaleAndRot;
  let mat_uv = vec2<f32>(
    m.x * in.uv.x + m.z * in.uv.y + u_draw.alphaAndUvOffset.z,
    m.y * in.uv.x + m.w * in.uv.y + u_draw.alphaAndUvOffset.w,
  );
  let flip_y = (u_draw.metaU.z & 2u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha = saturate(tex_a * u_draw.alphaAndUvOffset.y * in.objAlphaMul);
  if ((u_draw.metaU.z & 1u) != 0u && alpha <= u_draw.alphaAndUvOffset.x) {
    return vec4<f32>(0.0);
  }
  if (in.winIdx >= arrayLength(&s_windows)) {
    return vec4<f32>(0.0);
  }
  let win = s_windows[in.winIdx];
  if (win.isActive == 0u || !(biased_z > 0.0 && biased_z <= 1.0)) {
    return vec4<f32>(0.0);
  }
  let clean_z = biased_z;
  let vtex = vec2<u32>(win.originPageX * ${VSM_PAGE_SIZE}u, win.originPageY * ${VSM_PAGE_SIZE}u) + vec2<u32>(in.pos.xy);
  let max_vtex_y = (vsmOuterPageRow() + 16u) * ${VSM_PAGE_SIZE}u;
  if (vtex.x >= ${VSM_VIRTUAL_RESOLUTION}u || vtex.y >= max_vtex_y) {
    return vec4<f32>(0.0);
  }
  let page = vtex >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (p_idx >= arrayLength(&s_page_table) || p_idx >= arrayLength(&s_page_flags_ro)) {
    return vec4<f32>(0.0);
  }
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];
  let sep_st = (u32(max(u_vsm.coarse_meta.w, 0)) & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  let need_w = select(${VSM_PAGE_FLAG_WRITABLE}u, ${VSM_PAGE_FLAG_STATIC_WRITABLE}u, sep_st && (u_draw.metaU.z & 4u) != 0u);
  if (entry == 0u || (pf & need_w) == 0u) {
    return vec4<f32>(0.0);
  }
  let local = vtex & vec2<u32>(127u);
  let phys_idx = (entry - 1u) * ${VSM_PAGE_WORDS}u + local.y * ${VSM_PAGE_SIZE}u + local.x;
  if (phys_idx < arrayLength(&s_depth_pool)) {
    atomicMax(&s_depth_pool[phys_idx], bitcast<u32>(clean_z));
  }
  return vec4<f32>(0.0);
}
`;
}

export const VSM_DIRECTIONAL_PROJECTION_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_FRAGMENT,
    buffer: { type: 'uniform' },
  },
  { binding: 1, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'uniform' } },
  {
    binding: 2,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
  {
    binding: 3,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 4,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 5,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 6,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 7,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  { binding: 8, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 9, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 10, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 11, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'storage' } },
];

const WGSL_VSM_LOAD_TEXEL = /* wgsl */ `
fn vsmLoadTexel(side: i32, row: u32, coord: vec2<i32>) -> vec2<f32> {
  let c = clamp(coord, vec2<i32>(0), vec2<i32>(side * 128 - 1));
  let uc = vec2<u32>(u32(c.x), u32(c.y));
  let page = (uc >> vec2<u32>(7u)) + vec2<u32>(0u, row);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (p_idx >= arrayLength(&s_page_table)) {
    return vec2<f32>(0.0, 0.0);
  }
  let entry = s_page_table[p_idx];
  if (entry == 0u) {
    return vec2<f32>(0.0, 0.0);
  }
  let local = uc & vec2<u32>(127u);
  let phys_idx = (entry - 1u) * ${VSM_PAGE_WORDS}u + local.y * ${VSM_PAGE_SIZE}u + local.x;
  if (phys_idx >= arrayLength(&s_depth_pool_ro)) {
    return vec2<f32>(0.0, 0.0);
  }
  return vec2<f32>(bitcast<f32>(s_depth_pool_ro[phys_idx]), 1.0);
}

`;

/** A froxel is a world-space receiver. Use a single virtual depth lookup,
 * preferring the requested level and falling back to marked outer pages.
 * Never read a retained slot that was invalidated but not requested. */
export function buildVsmVolumeSamplingWgsl(baseBinding = 9): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}
@group(0) @binding(${baseBinding}) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(${baseBinding + 1}) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(${baseBinding + 2}) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(${baseBinding + 3}) var<storage, read> s_depth_pool_ro: array<u32>;
${WGSL_VSM_LEVEL_HELPERS}
${WGSL_VSM_LOAD_TEXEL}

fn vsmVolumeVisibility(world_position: vec3<f32>) -> f32 {
  for (var level = vsmSelectWantedLevel(world_position); level <= 2u; level++) {
    if (level == 1u && !vsmHasMiddleLevel()) { continue; }
    let clip = vsmLevelMatrix(level) * vec4<f32>(world_position, 1.0);
    let ndc = clip.xyz / max(clip.w, 1e-5);
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0)) || ndc.z < 0.0 || ndc.z > 1.0) {
      continue;
    }
    let side = vsmLevelSidePages(level);
    let row = vsmLevelRowOffset(level);
    let coord = vec2<i32>(uv * f32(side * ${VSM_PAGE_SIZE}));
    let page = vec2<u32>(coord) / ${VSM_PAGE_SIZE}u;
    let index = (page.y + row) * ${VSM_PAGE_TABLE_DIM}u + page.x;
    if (index >= arrayLength(&s_page_flags_ro)) { continue; }
    let flags = s_page_flags_ro[index];
    if ((flags & ${VSM_PAGE_FLAG_CACHE_HIT | VSM_PAGE_FLAG_WRITABLE}u) == 0u) { continue; }
    let depth = vsmLoadTexel(side, row, coord);
    if (depth.y > 0.0) {
      return select(0.0, 1.0, ndc.z + max(u_vsm.depth_bias_params.x, 0.0) > depth.x || depth.x <= 0.0);
    }
  }
  return 1.0;
}
`;
}

export function buildVsmDirectionalProjectionWgsl(forward = false): string {
  return /* wgsl */ `${KERNEL_FULLSCREEN_TRIANGLE}
${KERNEL_STANDARD_VIEW_UNIFORM}
${DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL}
${WGSL_VSM_COMMON_STRUCTS}

const VSM_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0000000000),
  vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982),
  vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(2) var t_scene_depth: texture_depth_2d;
${buildVsmReceiverWgsl(forward)}
@group(0) @binding(7) var t_contact_mask: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(9) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(10) var<storage, read> s_depth_pool_ro: array<u32>;
@group(0) @binding(11) var<storage, read_write> s_counters: array<atomic<u32>>;

${WGSL_VSM_LEVEL_HELPERS}

struct VsmLevelSampleResult {
  ok: bool,
  vis: f32,
  centerCacheHit: bool,
  failReason: u32,
}

fn vsmVogelRotation(pixel: vec2<f32>) -> vec2<f32> {
  let noise = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715))));
  let angle = noise * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle));
}

fn vsmCalcReceiverPlaneGradient(m: mat4x4<f32>, n: vec3<f32>) -> vec2<f32> {
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

${WGSL_VSM_LOAD_TEXEL}
${VSM_SMRT_WGSL}
fn vsmEncodeOutputByte(contact: f32, vis: f32, meta_byte: u32) -> vec4<f32> {
  let q16 = u32(saturate(vis) * 65535.0 + 0.5);
  let hi = f32((q16 >> 8u) & 255u) * (1.0 / 255.0);
  let lo = f32(q16 & 255u) * (1.0 / 255.0);
  return vec4<f32>(${forward ? 'vis' : 'contact'}, hi, lo, f32(meta_byte & 255u) * (1.0 / 255.0));
}

fn vsmRecordPixelAttributionCounters(
  wanted: u32,
  resolved: bool,
  sampled: u32,
  reason: u32,
) {
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let c_len = arrayLength(&s_counters);
  if (
    (mode_flags & ${VSM_FRAME_FLAG_ATTRIBUTION_STATS}u) == 0u ||
    ${VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS}u >= c_len
  ) {
    return;
  }
  if (wanted == 0u) {
    atomicAdd(&s_counters[${VSM_COUNTER_WANTED_NEAR_PIXELS}u], 1u);
  } else if (wanted == 1u) {
    atomicAdd(&s_counters[${VSM_COUNTER_WANTED_MIDDLE_PIXELS}u], 1u);
  } else {
    atomicAdd(&s_counters[${VSM_COUNTER_WANTED_OUTER_PIXELS}u], 1u);
  }
  if (!resolved) {
    if (reason == 2u) {
      atomicAdd(&s_counters[${VSM_COUNTER_REASON_UNMAPPED_CENTER_PIXELS}u], 1u);
    } else if (reason == 3u) {
      atomicAdd(&s_counters[${VSM_COUNTER_REASON_UNMAPPED_NEIGHBOR_PIXELS}u], 1u);
    }
    return;
  }
  if (sampled == 0u) {
    atomicAdd(&s_counters[${VSM_COUNTER_SAMPLED_NEAR_PIXELS}u], 1u);
  } else if (sampled == 1u) {
    atomicAdd(&s_counters[${VSM_COUNTER_SAMPLED_MIDDLE_PIXELS}u], 1u);
  } else {
    atomicAdd(&s_counters[${VSM_COUNTER_SAMPLED_OUTER_PIXELS}u], 1u);
  }
  if (reason == 0u) {
    atomicAdd(&s_counters[${VSM_COUNTER_REASON_EXACT_WANTED_PIXELS}u], 1u);
  } else if (reason == 1u) {
    atomicAdd(&s_counters[${VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS}u], 1u);
  } else if (reason == 2u) {
    atomicAdd(&s_counters[${VSM_COUNTER_REASON_CENTER_MISSING_PIXELS}u], 1u);
  } else if (reason == 3u) {
    atomicAdd(&s_counters[${VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS}u], 1u);
  }
  if (wanted == 0u && sampled == 1u) {
    atomicAdd(&s_counters[${VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS}u], 1u);
  } else if (wanted == 0u && sampled == 2u) {
    atomicAdd(&s_counters[${VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS}u], 1u);
  } else if (wanted == 1u && sampled == 2u) {
    atomicAdd(&s_counters[${VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS}u], 1u);
  }
}

@fragment
fn fs_vsm_directional_projection(in: VsOut) -> @location(0) vec4<f32> {
  let px = vec2<i32>(in.pos.xy);
  var contact = 1.0;
  if (u_vsm.debug_meta.y != 0u) {
    let c_dims = vec2<i32>(textureDimensions(t_contact_mask, 0));
    contact = textureLoad(t_contact_mask, clamp(px, vec2<i32>(0), c_dims - vec2<i32>(1)), 0).r;
  }

  let sample_data = vsmLoadReceiver(px);
  if (!sample_data.valid) {
    return vsmEncodeOutputByte(contact, 1.0, sample_data.nonReceiverMeta);
  }
  atomicAdd(&s_counters[22], 1u);
  let filter_profile = u_vsm.debug_meta.z;
  let projected_receiver = sample_data.projected;
  let shadow_n = sample_data.normal;
  let receiver = sample_data.position;
  let has_middle = vsmHasMiddleLevel();
  var wanted = vsmSelectWantedLevel(receiver.xyz);
  if (!has_middle && wanted == 1u) {
    wanted = 2u;
  }

  var resolved = false;
  var vis = 1.0;
  var sampled_level = wanted;
  var center_hit = false;
  var wanted_fail_reason = 0u;
  var last_fail_reason = 2u;

  for (var step = 0u; step < 3u; step = step + 1u) {
    let lvl = wanted + step;
    if (lvl > 2u) {
      break;
    }
    if (lvl == 1u && !has_middle) {
      continue;
    }
    var attempt: VsmLevelSampleResult;
    if (u_vsm.smrt_meta.w != 0u) {
      attempt = vsmSmrtDirectionalFilter(
        lvl,
        receiver,
        shadow_n,
        projected_receiver,
        in.pos.xy,
      );
    } else {
      attempt = vsmFilterLevel(
        lvl,
        receiver,
        shadow_n,
        projected_receiver,
        filter_profile,
        in.pos.xy,
      );
    }
    if (attempt.ok) {
      resolved = true;
      vis = attempt.vis;
      sampled_level = lvl;
      center_hit = attempt.centerCacheHit;
      break;
    }
    if (lvl == wanted) {
      wanted_fail_reason = attempt.failReason;
    }
    last_fail_reason = attempt.failReason;
  }

  if (resolved) {
    atomicAdd(&s_counters[23], 1u);
    if (sampled_level == 2u) {
      atomicAdd(&s_counters[27], 1u);
    }
    let cross_reason = select(wanted_fail_reason, 0u, sampled_level == wanted);
    vsmRecordPixelAttributionCounters(wanted, true, sampled_level, cross_reason);
    let meta_byte =
      0x80u |
      select(0u, 0x40u, center_hit) |
      (wanted & 3u) |
      ((sampled_level & 3u) << 2u) |
      ((cross_reason & 3u) << 4u);
    return vsmEncodeOutputByte(contact, vis, meta_byte);
  }

  if (last_fail_reason == 1u) {
    atomicAdd(&s_counters[24], 1u);
  } else {
    atomicAdd(&s_counters[25], 1u);
  }
  vsmRecordPixelAttributionCounters(wanted, false, 2u, last_fail_reason);
  let unres_byte = 0x40u | (wanted & 3u) | ((last_fail_reason & 3u) << 4u);
  return vsmEncodeOutputByte(contact, 1.0, unres_byte);
}

// Every PCF footprint tap must resolve within one single complete valid level,
// scaling caster/receiver depth offset by that actual sampled level.
fn vsmFilterLevel(
  level_idx: u32,
  receiver: vec4<f32>,
  shadow_n: vec3<f32>,
  projected_receiver: bool,
  filter_profile: u32,
  screen_pos: vec2<f32>,
) -> VsmLevelSampleResult {
  let m_sh = vsmLevelMatrix(level_idx);
  let side = vsmLevelSidePages(level_idx);
  let row = vsmLevelRowOffset(level_idx);
  let world_texel = vsmLevelWorldPerTexel(level_idx);
  let is_outer = level_idx == 2u;

  let eff_normal_bias = select(u_vsm.depth_bias_params.y, 0.0, projected_receiver);
  let sh_clip = m_sh * receiver;
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let dims_px = vec2<f32>(f32(side * 128));
  let texel = vec2<f32>(1.0 / f32(side * 128));
  let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) * texel.x;
  let in_bounds =
    sh_uv.x >= margin_uv && sh_uv.x <= 1.0 - margin_uv &&
    sh_uv.y >= margin_uv && sh_uv.y <= 1.0 - margin_uv &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return VsmLevelSampleResult(false, 1.0, false, 1u);
  }

  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = max(length(r2_sh), 1e-6);
  let depth_span = u_vsm.caster_meta.y;
  let abs_nz_sh = abs(dot(r2_sh, shadow_n)) / sz_sh;
  let use_plane_grad = u_vsm.debug_meta.w == 0u && !projected_receiver;
  let grad = select(vec2<f32>(0.0), vsmCalcReceiverPlaneGradient(m_sh, shadow_n), use_plane_grad);
  let grad_px = grad / dims_px;
  let origin_px = sh_uv * dims_px;
  let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
  let normal_sep = select(
    0.0,
    eff_normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && eff_normal_bias > 0.0,
  );
  let bias_overlap = select(0.0, min(caster_bias, normal_sep), use_plane_grad);
  let depth_ref = sh_ndc.z + max(u_vsm.depth_bias_params.x, 0.0);
  let base_depth = saturate(depth_ref - bias_overlap);

  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, saturate(abs_nz_sh)) / transition, projected_receiver);
  let rot = vsmVogelRotation(screen_pos);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  // Evaluate the active filter kernel on all clipmap levels (including outer coverage),
  // degrading only when filter_profile explicitly requests 1-tap hard shadows.
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }

  let tile_min_uv = texel * 0.5;
  let tile_max_uv = vec2<f32>(1.0) - texel * 0.5;
  let max_px = dims_px - vec2<f32>(1.0);
  let center = vec2<u32>(clamp(origin_px, vec2<f32>(0.0), max_px));
  let page = center >> vec2<u32>(7u);
  let center_idx = (row + page.y) * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (center_idx >= arrayLength(&s_page_table) || center_idx >= arrayLength(&s_page_flags_ro)) {
    return VsmLevelSampleResult(false, 1.0, false, 1u);
  }
  let max_pool_pages = arrayLength(&s_depth_pool_ro) / ${VSM_PAGE_WORDS}u;
  let center_entry = s_page_table[center_idx];
  if (center_entry == 0u || center_entry > max_pool_pages) {
    return VsmLevelSampleResult(false, 1.0, false, 2u);
  }

  let local = center & vec2<u32>(127u);
  let single_page = all(local >= vec2<u32>(3u)) && all(local < vec2<u32>(125u));
  let physical_base = (center_entry - 1u) * ${VSM_PAGE_WORDS}u;
  var sum_t = 0.0;
  var valid_taps: u32 = 0u;
  var missing_neighbor = false;

  if (filter_profile == 1u && !use_plane_grad && smooth_scale <= 0.0) {
    let tc = vec2<i32>(clamp(floor(origin_px), vec2<f32>(0.0), max_px));
    let s0 = vsmLoadTexel(side, row, tc);
    if (s0.y < 0.5) {
      missing_neighbor = true;
    } else {
      sum_t = select(0.0, 1.0, (base_depth > s0.x) || (s0.x <= 0.0));
      valid_taps = 1u;
    }
  } else {
    for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
      var off = vec2<f32>(0.0);
      if (grid_side > 0u) {
        let gx = i32(ti % grid_side) - grid_half;
        let gy = i32(ti / grid_side) - grid_half;
        off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
      } else if (tap_count > 1u) {
        let pt = VSM_VOGEL_OFFSETS[ti];
        off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
      }
      let tap_uv = clamp(sh_uv + off, tile_min_uv, tile_max_uv);
      let pos = tap_uv * dims_px - vec2<f32>(0.5);
      let base_p = floor(pos);
      let phase_p = fract(pos);
      let lo_p = clamp(base_p, vec2<f32>(0.0), max_px);
      let hi_p = clamp(base_p + vec2<f32>(1.0), vec2<f32>(0.0), max_px);

      var stored: vec4<f32>;
      if (single_page) {
        let xy = vec2<u32>(lo_p) & vec2<u32>(127u);
        let a = physical_base + xy.y * ${VSM_PAGE_SIZE}u + xy.x;
        let b = a + ${VSM_PAGE_SIZE}u;
        stored = bitcast<vec4<f32>>(vec4<u32>(
          s_depth_pool_ro[a], s_depth_pool_ro[a + 1u],
          s_depth_pool_ro[b], s_depth_pool_ro[b + 1u]));
      } else {
        let t00 = vsmLoadTexel(side, row, vec2<i32>(lo_p));
        let t10 = vsmLoadTexel(side, row, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)));
        let t01 = vsmLoadTexel(side, row, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)));
        let t11 = vsmLoadTexel(side, row, vec2<i32>(hi_p));
        if (t00.y < 0.5 || t10.y < 0.5 || t01.y < 0.5 || t11.y < 0.5) {
          if (is_outer) {
            continue;
          }
          missing_neighbor = true;
          break;
        }
        stored = vec4<f32>(t00.x, t10.x, t01.x, t11.x);
      }
      let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
      let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
      let plane = select(
        vec4<f32>(0.0),
        grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y)),
        use_plane_grad,
      );
      let reference = saturate(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane));
      let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
      let lit_proj = select(
        saturate(vec4<f32>(1.0) + (reference - stored) * smooth_scale),
        vec4<f32>(1.0),
        stored <= vec4<f32>(0.0),
      );
      let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
      let weights = vec4<f32>(
        (1.0 - phase_p.x) * (1.0 - phase_p.y),
        phase_p.x * (1.0 - phase_p.y),
        (1.0 - phase_p.x) * phase_p.y,
        phase_p.x * phase_p.y,
      );
      sum_t = sum_t + dot(lit_v, weights);
      valid_taps = valid_taps + 1u;
    }
    if (is_outer && valid_taps == 0u) {
      let c_xy = center & vec2<u32>(127u);
      let c_depth = bitcast<f32>(s_depth_pool_ro[physical_base + c_xy.y * ${VSM_PAGE_SIZE}u + c_xy.x]);
      sum_t = select(0.0, 1.0, (base_depth > c_depth) || (c_depth <= 0.0));
      valid_taps = 1u;
    }
  }

  if (missing_neighbor || valid_taps == 0u) {
    return VsmLevelSampleResult(false, 1.0, false, 3u);
  }

  let vis = saturate(sum_t / f32(valid_taps));
  let center_pf = s_page_flags_ro[center_idx];
  let center_hit = (center_pf & ${VSM_PAGE_FLAG_CACHE_HIT}u) != 0u;
  return VsmLevelSampleResult(true, vis, center_hit, 0u);
}
`;
}

export const VSM_DEBUG_VIEWPORT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_FRAGMENT,
    buffer: { type: 'uniform' },
  },
  { binding: 1, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'uniform' } },
  {
    binding: 2,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
  {
    binding: 3,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 4,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  { binding: 5, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 7, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
];

export function buildVsmDebugViewportWgsl(): string {
  return /* wgsl */ `${KERNEL_FULLSCREEN_TRIANGLE}
${KERNEL_STANDARD_VIEW_UNIFORM}
${DEFERRED_GBUFFER_DECODE_WGSL}
${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(2) var t_scene_depth: texture_depth_2d;
@group(0) @binding(3) var t_gbuf_normal: texture_2d<u32>;
@group(0) @binding(4) var t_vsm_projected: texture_2d<f32>;
@group(0) @binding(5) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(6) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(7) var<storage, read> s_slot_meta: array<VsmSlotMeta>;

${WGSL_VSM_LEVEL_HELPERS}

fn vsmHashColor(seed_in: u32) -> vec3<f32> {
  var x = seed_in * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  let r = f32((x >> 0u) & 255u) / 255.0;
  let g = f32((x >> 8u) & 255u) / 255.0;
  let b = f32((x >> 16u) & 255u) / 255.0;
  return mix(vec3<f32>(0.18), vec3<f32>(r, g, b), 0.82);
}

fn vsmLevelDebugPalette(level_idx: u32) -> vec3<f32> {
  if (level_idx == 0u) {
    return vec3<f32>(0.10, 0.72, 0.96);
  }
  if (level_idx == 1u) {
    return vec3<f32>(0.18, 0.86, 0.42);
  }
  return vec3<f32>(0.96, 0.56, 0.14);
}

@fragment
fn fs_vsm_debug_viewport(in: VsOut) -> @location(0) vec4<f32> {
  let px = vec2<i32>(in.pos.xy);
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return vec4<f32>(0.03, 0.04, 0.06, 1.0);
  }
  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_n = textureLoad(t_gbuf_normal, px, 0).rg;
  let n = select(
    decodeStandardGBufferNormal(packed_n).xyz,
    decodeStandardGBufferNormal(vec2<u32>(packed_n.x, 0u)).xyz,
    is_compact,
  );
  let l_dir = normalize(select(vec3<f32>(0.3, 0.9, 0.2), -u_vsm.light_dir_pad.xyz, length(u_vsm.light_dir_pad.xyz) > 1e-5));
  let ndotl = 0.35 + 0.65 * saturate(dot(n, l_dir));

  let p_dims = vec2<i32>(textureDimensions(t_vsm_projected, 0));
  let proj = textureLoad(t_vsm_projected, clamp(px, vec2<i32>(0), p_dims - vec2<i32>(1)), 0);
  let q_vis = (round(proj.g * 255.0) * 256.0 + round(proj.b * 255.0)) * (1.0 / 65535.0);
  let meta_byte = u32(round(proj.a * 255.0));
  let is_receiver = (meta_byte & 0xc0u) != 0u;
  let is_resolved = (meta_byte & 0x80u) != 0u;
  let center_hit = (meta_byte & 0x40u) != 0u;
  let wanted_lvl = meta_byte & 3u;
  let sampled_lvl = (meta_byte >> 2u) & 3u;
  let reason_code = (meta_byte >> 4u) & 3u;
  let shadow_shade = ndotl * (0.42 + 0.58 * select(1.0, q_vis, is_resolved));

  let mode = u_vsm.debug_meta.x;
  if (!is_receiver) {
    return vec4<f32>(vec3<f32>(0.24, 0.25, 0.28) * shadow_shade, 1.0);
  }

  if (mode == 4u) {
    var col = vec3<f32>(0.35);
    if (is_resolved) {
      if (sampled_lvl == 2u) {
        col = vec3<f32>(0.94, 0.54, 0.16);
      } else if (center_hit) {
        col = vec3<f32>(0.14, 0.82, 0.34);
      } else {
        col = vec3<f32>(0.08, 0.72, 0.92);
      }
    } else if (reason_code == 1u) {
      col = vec3<f32>(0.92, 0.62, 0.12);
    } else {
      col = vec3<f32>(0.95, 0.16, 0.52);
    }
    return vec4<f32>(col * shadow_shade, 1.0);
  }

  if (mode == 5u) {
    return vec4<f32>(vsmLevelDebugPalette(wanted_lvl) * shadow_shade, 1.0);
  }

  if (mode == 6u) {
    var col = vec3<f32>(1.0, 0.08, 0.18);
    if (is_resolved) {
      col = vsmLevelDebugPalette(sampled_lvl);
    } else if (reason_code == 1u) {
      col = vec3<f32>(0.42, 0.44, 0.48);
    }
    return vec4<f32>(col * shadow_shade, 1.0);
  }

  if (mode == 7u) {
    var col = vec3<f32>(1.0, 0.06, 0.12);
    if (is_resolved) {
      if (reason_code == 0u) {
        col = vec3<f32>(0.14, 0.76, 0.36);
      } else if (reason_code == 1u) {
        col = vec3<f32>(0.94, 0.68, 0.12);
      } else if (reason_code == 2u) {
        col = vec3<f32>(0.94, 0.18, 0.34);
      } else {
        col = vec3<f32>(0.68, 0.24, 0.96);
      }
    } else if (reason_code == 1u) {
      col = vec3<f32>(0.42, 0.44, 0.48);
    }
    return vec4<f32>(col * shadow_shade, 1.0);
  }

  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let inspect_lvl = select(wanted_lvl, sampled_lvl, is_resolved);
  let m_dbg = vsmLevelMatrix(inspect_lvl);
  let side_dbg = u32(max(1, vsmLevelSidePages(inspect_lvl)));
  let row_dbg = vsmLevelRowOffset(inspect_lvl);
  let res_dbg = side_dbg * ${VSM_PAGE_SIZE}u;

  let sh_clip = m_dbg * vec4<f32>(world_pos, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_vsm = sh_uv.x >= 0.0 && sh_uv.x < 1.0 && sh_uv.y >= 0.0 && sh_uv.y < 1.0 && sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;

  if (!in_vsm) {
    return vec4<f32>(vec3<f32>(0.26, 0.22, 0.14) * shadow_shade, 1.0);
  }
  let vtex = clamp(vec2<u32>(sh_uv * f32(res_dbg)), vec2<u32>(0u), vec2<u32>(res_dbg - 1u));
  let page = vtex >> vec2<u32>(7u);
  let local = vtex & vec2<u32>(127u);
  let border = local.x <= 1u || local.x >= 126u || local.y <= 1u || local.y >= 126u;
  let p_idx = (row_dbg + page.y) * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (p_idx >= arrayLength(&s_page_table) || p_idx >= arrayLength(&s_page_flags_ro)) {
    return vec4<f32>(vec3<f32>(0.26, 0.22, 0.14) * shadow_shade, 1.0);
  }
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];

  if (mode == 2u) {
    if (entry == 0u) {
      return vec4<f32>(vec3<f32>(0.85, 0.12, 0.25) * shadow_shade, 1.0);
    }
    let slot = entry - 1u;
    var col = vsmHashColor(slot + 1u);
    if (slot < arrayLength(&s_slot_meta) && (s_slot_meta[slot].stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) != 0u) {
      let age = u_vsm.grid_meta.z - min(s_slot_meta[slot].lastRequestedFrame, u_vsm.grid_meta.z);
      col = mix(col, vec3<f32>(0.2, 0.3, 0.4), clamp(f32(age) * 0.08, 0.0, 0.5));
    }
    return vec4<f32>(select(col, col * 0.38, border) * shadow_shade, 1.0);
  }

  if (mode == 3u) {
    let reason = (pf >> ${VSM_PAGE_REASON_SHIFT}u) & 0xfu;
    var col = vec3<f32>(0.14, 0.30, 0.22);
    if ((pf & ${VSM_PAGE_FLAG_INVALIDATED}u) != 0u) {
      if (reason == 4u) {
        col = vec3<f32>(0.95, 0.36, 0.10);
      } else if (reason == 5u) {
        col = vec3<f32>(0.95, 0.10, 0.72);
      } else {
        col = vec3<f32>(0.88, 0.75, 0.15);
      }
    } else if ((pf & ${VSM_PAGE_FLAG_CACHE_HIT}u) != 0u) {
      col = vec3<f32>(0.12, 0.72, 0.35);
    }
    return vec4<f32>(select(col, col * 0.4, border) * shadow_shade, 1.0);
  }

  var page_col = vec3<f32>(0.18, 0.20, 0.25);
  if ((pf & ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u) != 0u) {
    page_col = vec3<f32>(0.96, 0.15, 0.38);
  } else if ((pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
    page_col = vec3<f32>(0.10, 0.76, 0.95);
  } else if ((pf & ${VSM_PAGE_FLAG_CACHE_HIT}u) != 0u) {
    page_col = vec3<f32>(0.16, 0.84, 0.36);
  } else if ((pf & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u) {
    page_col = vec3<f32>(0.90, 0.78, 0.18);
  }
  return vec4<f32>(select(page_col, vec3<f32>(0.95, 0.98, 1.0), border) * shadow_shade, 1.0);
}
`;
}

export const VSM_COPY_PROJECTED_SHADOW_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  {
    binding: 1,
    visibility: GPU_STAGE_COMPUTE,
    buffer: { type: 'storage' },
  },
];

export function buildVsmCopyProjectedShadowWgsl(): string {
  return /* wgsl */ `@group(0) @binding(0) var t_vsm_projected: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> s_projected_rgba: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_vsm_copy_projected(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = textureDimensions(t_vsm_projected, 0);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let idx = gid.y * dims.x + gid.x;
  if (idx >= arrayLength(&s_projected_rgba)) {
    return;
  }
  let raw = clamp(
    round(textureLoad(t_vsm_projected, vec2<i32>(gid.xy), 0) * 255.0),
    vec4<f32>(0.0),
    vec4<f32>(255.0),
  );
  let c = vec4<u32>(raw);
  s_projected_rgba[idx] =
    (c.r & 255u) | ((c.g & 255u) << 8u) | ((c.b & 255u) << 16u) | ((c.a & 255u) << 24u);
}
`;
}
