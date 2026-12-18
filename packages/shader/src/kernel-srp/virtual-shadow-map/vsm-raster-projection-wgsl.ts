// WGSL shaders, uniform packers, and explicit bind-group layouts for:
// 1. Dirty-window atomic-max depth rasterization (`vs_vsm_raster_opaque` / `fs_vsm_raster_opaque`
//    and alpha-cutout `vs_vsm_raster_masked` / `fs_vsm_raster_masked`, compatible with both
//    split-stream 24B/40B and interleaved 48B meshes via `@location(0) pos` + `@location(2) uv`)
// 2. Cross-page directional shadow projection & PCF/Vogel filtering (`fs_vsm_directional_projection`)
// 3. VSM viewport debug visualizations (`fs_vsm_debug_viewport`: pages, slots, invalidation, fallback)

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
import { WGSL_VSM_COMMON_STRUCTS } from './vsm-page-wgsl.js';
import {
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_INVALIDATED,
  VSM_PAGE_FLAG_OVERFLOW_MISSING,
  VSM_PAGE_FLAG_REQ_ANY,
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
  readonly windowIndex: number;
  readonly alphaCutoff: number;
  readonly albedoAlpha: number;
  readonly flipY: boolean;
  readonly masked: boolean;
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
  const uv = input.uvTransform;
  u32[0] = (input.sceneRow | 0) >>> 0;
  u32[1] = (input.windowIndex | 0) >>> 0;
  u32[2] = ((input.masked ? 1 : 0) | (input.flipY ? 2 : 0)) >>> 0;
  u32[3] = 0;

  f32[4] = input.alphaCutoff;
  f32[5] = input.albedoAlpha;
  f32[6] = uv?.[4] ?? 0; // m20 (tx)
  f32[7] = uv?.[5] ?? 0; // m21 (ty)

  f32[8] = uv?.[0] ?? 1; // m00
  f32[9] = uv?.[1] ?? 0; // m10
  f32[10] = uv?.[2] ?? 0; // m01
  f32[11] = uv?.[3] ?? 1; // m11

  u32[12] = 0;
  u32[13] = 0;
  u32[14] = 0;
  u32[15] = 0;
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

fn vsmProjectToWindowClip(
  light_vp: mat4x4<f32>,
  win: VsmRasterWindow,
  world_pos: vec4<f32>,
) -> vec4<f32> {
  if (win.isActive == 0u) {
    return vec4<f32>(2.0, 2.0, 0.0, 1.0);
  }
  var clip = light_vp * world_pos;
  // Orthographic Reverse-Z upstream near-plane pancaking (near -> 1.0).
  clip.z = min(clip.z, clip.w);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc = clip.xyz * inv_w;
  let full_uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let win_origin_pages = vec2<f32>(f32(win.originPageX), f32(win.originPageY));
  let win_uv = (full_uv * f32(${VSM_PAGE_TABLE_DIM}.0) - win_origin_pages) * (1.0 / f32(${VSM_WINDOW_PAGES}.0));
  let win_ndc = vec2<f32>(win_uv.x * 2.0 - 1.0, 1.0 - win_uv.y * 2.0);
  return vec4<f32>(win_ndc, ndc.z, 1.0);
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

export const VSM_RASTER_SHARED_GROUP0_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VF, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_VF, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_FRAGMENT, buffer: { type: 'storage' } },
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

export function buildVsmRasterOpaqueWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_RASTER_COMMON}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@group(1) @binding(0) var<uniform> u_draw: VsmRasterDrawUniform;

struct VsmOpaqueVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) @interpolate(flat) winIdx: u32,
}

@vertex
fn vs_vsm_raster_opaque(@location(0) pos: vec3<f32>) -> VsmOpaqueVsOut {
  var out: VsmOpaqueVsOut;
  let row = u_draw.metaU.x;
  let win_idx = u_draw.metaU.y;
  out.winIdx = win_idx;
  out.worldPos = pos;
  if (row >= arrayLength(&s_objects) || win_idx >= arrayLength(&s_windows)) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    return out;
  }
  let obj = s_objects[row];
  let win = s_windows[win_idx];
  let world_pos = obj.world * vec4<f32>(pos, 1.0);
  out.worldPos = world_pos.xyz;
  out.pos = vsmProjectToWindowClip(u_vsm.light_vp, win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_opaque(in: VsmOpaqueVsOut) -> @location(0) vec4<f32> {
  let biased_z = vsmApplyGeometricCasterBias(
    in.pos.z,
    in.worldPos,
    u_vsm.caster_meta,
    u_vsm.light_dir_pad,
  );
  if (in.winIdx >= arrayLength(&s_windows)) {
    return vec4<f32>(0.0);
  }
  let win = s_windows[in.winIdx];
  // Reverse-Z depth pool clears to 0u (+0.0 far plane); strictly > 0.0 skips no-op far-plane
  // writes and guarantees -0.0 (0x80000000u) never reaches bitcast<u32> even under fast-math.
  if (win.isActive == 0u || !(biased_z > 0.0 && biased_z <= 1.0)) {
    return vec4<f32>(0.0);
  }
  let clean_z = biased_z;
  let vtex = vec2<u32>(win.originPageX * ${VSM_PAGE_SIZE}u, win.originPageY * ${VSM_PAGE_SIZE}u) + vec2<u32>(in.pos.xy);
  if (vtex.x >= ${VSM_VIRTUAL_RESOLUTION}u || vtex.y >= ${VSM_VIRTUAL_RESOLUTION}u) {
    return vec4<f32>(0.0);
  }
  let page = vtex >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];
  if (entry == 0u || (pf & ${VSM_PAGE_FLAG_WRITABLE}u) == 0u) {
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

export function buildVsmRasterMaskedWgsl(): string {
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

struct VsmMaskedVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldPos: vec3<f32>,
  @location(2) @interpolate(flat) winIdx: u32,
  @location(3) @interpolate(flat) objAlphaMul: f32,
}

@vertex
fn vs_vsm_raster_masked(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
) -> VsmMaskedVsOut {
  var out: VsmMaskedVsOut;
  let row = u_draw.metaU.x;
  let win_idx = u_draw.metaU.y;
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
  let world_pos = obj.world * vec4<f32>(pos, 1.0);
  out.worldPos = world_pos.xyz;
  out.pos = vsmProjectToWindowClip(u_vsm.light_vp, win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_masked(in: VsmMaskedVsOut) -> @location(0) vec4<f32> {
  // Sample texture and derivatives in uniform control flow before any non-uniform early return.
  let biased_z = vsmApplyGeometricCasterBias(
    in.pos.z,
    in.worldPos,
    u_vsm.caster_meta,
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
  let alpha = clamp(tex_a * u_draw.alphaAndUvOffset.y * in.objAlphaMul, 0.0, 1.0);
  if ((u_draw.metaU.z & 1u) != 0u && alpha <= u_draw.alphaAndUvOffset.x) {
    return vec4<f32>(0.0);
  }
  if (in.winIdx >= arrayLength(&s_windows)) {
    return vec4<f32>(0.0);
  }
  let win = s_windows[in.winIdx];
  // Reverse-Z depth pool clears to 0u (+0.0 far plane); strictly > 0.0 skips no-op far-plane
  // writes and guarantees -0.0 (0x80000000u) never reaches bitcast<u32> even under fast-math.
  if (win.isActive == 0u || !(biased_z > 0.0 && biased_z <= 1.0)) {
    return vec4<f32>(0.0);
  }
  let clean_z = biased_z;
  let vtex = vec2<u32>(win.originPageX * ${VSM_PAGE_SIZE}u, win.originPageY * ${VSM_PAGE_SIZE}u) + vec2<u32>(in.pos.xy);
  if (vtex.x >= ${VSM_VIRTUAL_RESOLUTION}u || vtex.y >= ${VSM_VIRTUAL_RESOLUTION}u) {
    return vec4<f32>(0.0);
  }
  let page = vtex >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
  let entry = s_page_table[p_idx];
  let pf = s_page_flags_ro[p_idx];
  if (entry == 0u || (pf & ${VSM_PAGE_FLAG_WRITABLE}u) == 0u) {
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

export function buildVsmDirectionalProjectionWgsl(): string {
  return /* wgsl */ `${KERNEL_FULLSCREEN_TRIANGLE}
${KERNEL_STANDARD_VIEW_UNIFORM}
${DEFERRED_GBUFFER_DECODE_WGSL}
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
@group(0) @binding(3) var t_gbuf_normal: texture_2d<u32>;
@group(0) @binding(4) var t_gbuf_specular: texture_2d<u32>;
@group(0) @binding(5) var t_gbuf_context: texture_2d<u32>;
@group(0) @binding(6) var t_gbuf_receiver: texture_2d<u32>;
@group(0) @binding(7) var t_contact_mask: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(9) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(10) var<storage, read> s_depth_pool_ro: array<u32>;
@group(0) @binding(11) var<storage, read_write> s_counters: array<atomic<u32>>;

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

fn vsmLoadTexel(coord: vec2<i32>) -> vec2<f32> {
  let c = clamp(coord, vec2<i32>(0), vec2<i32>(${VSM_VIRTUAL_RESOLUTION - 1}));
  let uc = vec2<u32>(u32(c.x), u32(c.y));
  let page = uc >> vec2<u32>(7u);
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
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

fn vsmEncodeOutput(contact: f32, vis: f32, tag: f32) -> vec4<f32> {
  let q16 = u32(clamp(vis, 0.0, 1.0) * 65535.0 + 0.5);
  let hi = f32((q16 >> 8u) & 255u) * (1.0 / 255.0);
  let lo = f32(q16 & 255u) * (1.0 / 255.0);
  return vec4<f32>(contact, hi, lo, tag);
}

@fragment
fn fs_vsm_directional_projection(in: VsOut) -> @location(0) vec4<f32> {
  let px = vec2<i32>(in.pos.xy);
  var contact = 1.0;
  if (u_vsm.debug_meta.y != 0u) {
    let c_dims = vec2<i32>(textureDimensions(t_contact_mask, 0));
    contact = textureLoad(t_contact_mask, clamp(px, vec2<i32>(0), c_dims - vec2<i32>(1)), 0).r;
  }

  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  let b_word = textureLoad(t_gbuf_specular, px, 0).r;
  if (is_compact) {
    if (!compactGBufferLit(b_word)) {
      return vsmEncodeOutput(contact, 1.0, 0.125);
    }
  } else if (!standardGBufferValid(packed_normal) || fullGBufferSingleLayerWater(packed_normal)) {
    return vsmEncodeOutput(contact, 1.0, 0.125);
  }
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return vsmEncodeOutput(contact, 1.0, 0.125);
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
    return vsmEncodeOutput(contact, 1.0, 0.125);
  }
  atomicAdd(&s_counters[22], 1u);

  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let render_flags = u_view.view_flags.x;
  let filter_profile = u_vsm.debug_meta.z;
  let projected_receiver = (render_flags & 2048u) != 0u && filter_profile == 6u;
  let l_dir = -u_vsm.light_dir_pad.xyz;
  let dir_recv_n = select(geom_n, -geom_n, transmits && dot(geom_n, l_dir) < 0.0);
  let surf_n = select(n, -n, transmits && dot(n, l_dir) < 0.0);
  let shadow_n = select(dir_recv_n, surf_n, projected_receiver);
  let eff_normal_bias = select(u_vsm.depth_bias_params.y, 0.0, projected_receiver);

  let sh_clip = u_vsm.light_vp * vec4<f32>(world_pos + shadow_n * eff_normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let dims_px = vec2<f32>(f32(${VSM_VIRTUAL_RESOLUTION}.0));
  let texel = vec2<f32>(1.0 / f32(${VSM_VIRTUAL_RESOLUTION}.0));
  let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) * texel.x;
  let in_bounds =
    sh_uv.x >= margin_uv && sh_uv.x <= 1.0 - margin_uv &&
    sh_uv.y >= margin_uv && sh_uv.y <= 1.0 - margin_uv &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    atomicAdd(&s_counters[24], 1u);
    return vsmEncodeOutput(contact, 1.0, 0.25);
  }

  let m_sh = u_vsm.light_vp;
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = max(length(r2_sh), 1e-6);
  let world_texel = u_vsm.caster_meta.x;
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
  let base_depth = clamp(depth_ref - bias_overlap, 0.0, 1.0);

  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = vsmVogelRotation(in.pos.xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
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
  var sum_t = 0.0;
  var missing_page = false;

  if (filter_profile == 1u && !use_plane_grad && smooth_scale <= 0.0) {
    let tc = vec2<i32>(clamp(floor(origin_px), vec2<f32>(0.0), max_px));
    let s0 = vsmLoadTexel(tc);
    if (s0.y < 0.5) {
      missing_page = true;
    } else {
      sum_t = select(0.0, 1.0, (base_depth > s0.x) || (s0.x <= 0.0));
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

      let t00 = vsmLoadTexel(vec2<i32>(lo_p));
      let t10 = vsmLoadTexel(vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)));
      let t01 = vsmLoadTexel(vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)));
      let t11 = vsmLoadTexel(vec2<i32>(hi_p));
      if (t00.y < 0.5 || t10.y < 0.5 || t01.y < 0.5 || t11.y < 0.5) {
        missing_page = true;
        break;
      }
      let stored = vec4<f32>(t00.x, t10.x, t01.x, t11.x);
      let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
      let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
      let plane = select(
        vec4<f32>(0.0),
        grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y)),
        use_plane_grad,
      );
      let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
      let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
      let lit_proj = select(
        clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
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
    }
  }

  if (missing_page) {
    atomicAdd(&s_counters[25], 1u);
    return vsmEncodeOutput(contact, 1.0, 0.375);
  }

  atomicAdd(&s_counters[23], 1u);
  let vis = clamp(sum_t / f32(tap_count), 0.0, 1.0);
  let center_page = vec2<u32>(clamp(origin_px, vec2<f32>(0.0), max_px)) >> vec2<u32>(7u);
  let center_pf = s_page_flags_ro[center_page.y * ${VSM_PAGE_TABLE_DIM}u + center_page.x];
  let tag = select(1.0, 0.75, (center_pf & ${VSM_PAGE_FLAG_CACHE_HIT}u) != 0u);
  return vsmEncodeOutput(contact, vis, tag);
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

fn vsmHashColor(seed_in: u32) -> vec3<f32> {
  var x = seed_in * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  let r = f32((x >> 0u) & 255u) / 255.0;
  let g = f32((x >> 8u) & 255u) / 255.0;
  let b = f32((x >> 16u) & 255u) / 255.0;
  return mix(vec3<f32>(0.18), vec3<f32>(r, g, b), 0.82);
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
  let ndotl = 0.35 + 0.65 * clamp(dot(n, l_dir), 0.0, 1.0);

  let p_dims = vec2<i32>(textureDimensions(t_vsm_projected, 0));
  let proj = textureLoad(t_vsm_projected, clamp(px, vec2<i32>(0), p_dims - vec2<i32>(1)), 0);
  let q_vis = (round(proj.g * 255.0) * 256.0 + round(proj.b * 255.0)) * (1.0 / 65535.0);
  let tag = proj.a;
  let shadow_shade = ndotl * (0.42 + 0.58 * select(1.0, q_vis, tag > 0.5));

  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let sh_clip = u_vsm.light_vp * vec4<f32>(world_pos, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_vsm = sh_uv.x >= 0.0 && sh_uv.x < 1.0 && sh_uv.y >= 0.0 && sh_uv.y < 1.0 && sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;

  let mode = u_vsm.debug_meta.x;
  if (mode == 4u) {
    var col = vec3<f32>(0.35);
    if (tag > 0.88) {
      col = vec3<f32>(0.08, 0.72, 0.92);
    } else if (tag > 0.60) {
      col = vec3<f32>(0.14, 0.82, 0.34);
    } else if (tag > 0.31) {
      col = vec3<f32>(0.95, 0.16, 0.52);
    } else if (tag > 0.18) {
      col = vec3<f32>(0.92, 0.62, 0.12);
    }
    return vec4<f32>(col * shadow_shade, 1.0);
  }

  if (!in_vsm) {
    return vec4<f32>(vec3<f32>(0.26, 0.22, 0.14) * shadow_shade, 1.0);
  }
  let vtex = clamp(vec2<u32>(sh_uv * f32(${VSM_VIRTUAL_RESOLUTION}.0)), vec2<u32>(0u), vec2<u32>(${VSM_VIRTUAL_RESOLUTION - 1}u));
  let page = vtex >> vec2<u32>(7u);
  let local = vtex & vec2<u32>(127u);
  let border = local.x <= 1u || local.x >= 126u || local.y <= 1u || local.y >= 126u;
  let p_idx = page.y * ${VSM_PAGE_TABLE_DIM}u + page.x;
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
