// Camera-reprojection + moving-object velocity Motion Blur pass on KernelRenderGraph.
// Executes in linear HDR immediately after TAA/TSR resolve and before post-scene-color-half / Bloom / Tonemap,
// using per-frame uniform ring writes so steady-state frames allocate zero GPU resources.
// Compute tile-summary + reconstruct is gated strictly on `supportsCompute && supportsStorageTexture`;
// WebGL2 / non-compute runs the 3-pass raster fragment tile-max -> neighbor-max -> gather pipeline.

import { MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL } from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../handles.js';
import {
  SCENE_VELOCITY_DEPTH_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
} from './features/scene-velocity-feature.js';
import { kernelMat4Invert } from './math.js';
import type {
  KernelStandardCameraInput,
  KernelStandardMotionBlurInput,
  KernelStandardPipelineFrame,
} from './types.js';

export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;
// inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4) + obj_bounds(32*4) + obj_vel_depth(32*4) + tile_masks(64*4 u32) + depth_params(4)
const MOTION_BLUR_TILE_MASKS_OFFSET_U32 = 40 + MOTION_BLUR_MAX_OBJECTS * 8;
export const MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 =
  MOTION_BLUR_TILE_MASKS_OFFSET_U32 + MOTION_BLUR_TILE_COUNT;
export const MOTION_BLUR_UBO_FLOATS = MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 4;
export const MOTION_BLUR_UBO_BYTES = MOTION_BLUR_UBO_FLOATS * 4;

const RASTER_TILE_SCALE = 1 / 16;

export interface MotionBlurCapabilityOptions {
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
}

const MOTION_BLUR_UNIFORM_HEADER_WGSL = /* wgsl */ `
struct MotionBlurUniform {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: velocityScale, y: maxRadiusPx, z: sampleCount, w: cameraMoving (0.0 or 1.0)
  params: vec4<f32>,
  // xy: size, zw: invSize
  screen: vec4<f32>,
  // (minU, minV, maxU, maxV) in [0..1] screen UV
  obj_bounds: array<vec4<f32>, ${MOTION_BLUR_MAX_OBJECTS}>,
  // (velU, velV, depthMin, depthMax)
  obj_vel_depth: array<vec4<f32>, ${MOTION_BLUR_MAX_OBJECTS}>,
  // 16x16 screen tile classification bitmasks (1 bit per dynamic object, 64 x vec4<u32> = 256 tiles)
  tile_masks: array<vec4<u32>, ${MOTION_BLUR_TILE_COUNT / 4}>,
  // Perspective Reverse-Z (finite & infinite): x = p14, y = p10, z = 0.0
  // Orthographic Reverse-Z: x = near, y = far, z = 1.0
  depth_params: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
`;

function buildMotionBlurHelpersWgsl(): string {
  return /* wgsl */ `
fn read_tile_mask(uv: vec2<f32>) -> u32 {
  let tile_xy = clamp(
    vec2<u32>(uv * ${MOTION_BLUR_TILE_GRID_DIM}.0),
    vec2<u32>(0u),
    vec2<u32>(${MOTION_BLUR_TILE_GRID_DIM - 1}u),
  );
  let tile_idx = tile_xy.y * ${MOTION_BLUR_TILE_GRID_DIM}u + tile_xy.x;
  let packed = u_mb.tile_masks[tile_idx >> 2u];
  let lane = tile_idx & 3u;
  return select(select(packed.x, packed.y, lane == 1u), select(packed.z, packed.w, lane == 3u), lane >= 2u);
}

// Portable u32 trailing-zero count: WGSL countTrailingZeros lowers to GLSL ES 3.10 findLSB,
// which is unavailable on WebGL2 (GLSL ES 3.00).
fn ctz_u32(v: u32) -> u32 {
  var x = v;
  var n = 0u;
  if ((x & 0x0000ffffu) == 0u) { n = n + 16u; x = x >> 16u; }
  if ((x & 0x000000ffu) == 0u) { n = n + 8u; x = x >> 8u; }
  if ((x & 0x0000000fu) == 0u) { n = n + 4u; x = x >> 4u; }
  if ((x & 0x00000003u) == 0u) { n = n + 2u; x = x >> 2u; }
  if ((x & 0x00000001u) == 0u) { n = n + 1u; }
  return n;
}

// Universal Reverse-Z depth linearization supporting finite Reverse-Z, infinite Reverse-Z
// (p10 == 0, p14 == near -> linear = near / device_z), and orthographic Reverse-Z.
fn linearize_reverse_z(device_z: f32) -> f32 {
  if (device_z <= 0.0) {
    return 1e6;
  }
  if (u_mb.depth_params.z > 0.5) {
    return mix(u_mb.depth_params.y, u_mb.depth_params.x, clamp(device_z, 0.0, 1.0));
  }
  return u_mb.depth_params.x / max(device_z + u_mb.depth_params.y, 1e-6);
}

fn load_depth(uv: vec2<f32>, d_dims: vec2<i32>) -> f32 {
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  return textureLoad(t_depth, dp, 0);
}

fn compute_pixel_velocity(
  uv: vec2<f32>,
  center_depth: f32,
  center_lin: f32,
  camera_moving: bool,
  initial_mask: u32,
) -> vec2<f32> {
  var vel_uv = vec2<f32>(0.0);
  if (camera_moving && center_depth > 0.0) {
    let ndc_curr = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, center_depth, 1.0);
    let wp_h = u_mb.inv_curr_vp * ndc_curr;
    let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
    let prev_clip = u_mb.prev_vp * vec4<f32>(wp, 1.0);
    let prev_ndc = prev_clip.xy / max(abs(prev_clip.w), 1e-5);
    let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
    vel_uv = uv - prev_uv;
  }
  var best_speed = length(vel_uv * u_mb.screen.xy);
  var tile_mask = initial_mask;
  while (tile_mask != 0u) {
    let i = ctz_u32(tile_mask);
    tile_mask = tile_mask & (tile_mask - 1u);
    let b = u_mb.obj_bounds[i];
    if (uv.x >= b.x && uv.x <= b.z && uv.y >= b.y && uv.y <= b.w) {
      let vd = u_mb.obj_vel_depth[i];
      // Accept pixels on the moving surface or farther background in its swept wake;
      // reject strictly closer foreground occluders using linearized Reverse-Z depth.
      let obj_near_lin = linearize_reverse_z(vd.w);
      let occ_tol = max(0.05, obj_near_lin * 0.05);
      if (center_lin >= obj_near_lin - occ_tol) {
        let obj_vel = vd.xy;
        let spd = length(obj_vel * u_mb.screen.xy);
        if (spd > best_speed) {
          best_speed = spd;
          vel_uv = obj_vel;
        }
      }
    }
  }
  return vel_uv;
}
`;
}

function buildMotionBlurTileMaxWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
${MOTION_BLUR_UNIFORM_HEADER_WGSL}
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_depth: ${depthType};
${buildMotionBlurHelpersWgsl()}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let camera_moving = u_mb.params.w > 0.5;
  let span_uv = vec2<f32>(16.0) * u_mb.screen.zw;
  let half_span = span_uv * 0.5;
  let uv_min = clamp(in.uv - half_span, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_max = clamp(in.uv + half_span, vec2<f32>(0.0), vec2<f32>(1.0));
  let corner_mask =
    read_tile_mask(uv_min) |
    read_tile_mask(vec2<f32>(uv_max.x, uv_min.y)) |
    read_tile_mask(vec2<f32>(uv_min.x, uv_max.y)) |
    read_tile_mask(uv_max);
  if (corner_mask == 0u && !camera_moving) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let d_dims = ${depthDims};
  var best_vel = vec2<f32>(0.0);
  var best_speed = 0.0;
  let step_uv = span_uv * 0.25;
  let origin_uv = in.uv - half_span + step_uv * 0.5;
  for (var sy: i32 = 0; sy < 4; sy = sy + 1) {
    for (var sx: i32 = 0; sx < 4; sx = sx + 1) {
      let suv = clamp(
        origin_uv + vec2<f32>(f32(sx), f32(sy)) * step_uv,
        vec2<f32>(0.0),
        vec2<f32>(1.0),
      );
      let s_mask = read_tile_mask(suv);
      if (s_mask == 0u && !camera_moving) {
        continue;
      }
      let s_depth = load_depth(suv, d_dims);
      let s_lin = linearize_reverse_z(s_depth);
      let v = compute_pixel_velocity(suv, s_depth, s_lin, camera_moving, s_mask);
      let spd = length(v * u_mb.screen.xy);
      if (spd > best_speed) {
        best_speed = spd;
        best_vel = v;
      }
    }
  }
  return vec4<f32>(best_vel.x, best_vel.y, 0.0, 1.0);
}
`;
}

function buildMotionBlurNeighborMaxWgsl(): string {
  return /* wgsl */ `
${MOTION_BLUR_UNIFORM_HEADER_WGSL}
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_tile_max: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_tile_max, 0));
  let max_coord = max(dims - vec2<i32>(1), vec2<i32>(0));
  let tile_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max_coord);
  var best_vel = vec2<f32>(0.0);
  var best_speed = 0.0;
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let np = clamp(tile_px + vec2<i32>(dx, dy), vec2<i32>(0), max_coord);
      let v = textureLoad(t_tile_max, np, 0).xy;
      let spd = length(v * u_mb.screen.xy);
      if (spd > best_speed) {
        best_speed = spd;
        best_vel = v;
      }
    }
  }
  return vec4<f32>(best_vel.x, best_vel.y, 0.0, 1.0);
}
`;
}

function buildMotionBlurGatherWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
${MOTION_BLUR_UNIFORM_HEADER_WGSL}
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var s_lin: sampler;
@group(0) @binding(4) var t_neighbor_max: texture_2d<f32>;
${buildMotionBlurHelpersWgsl()}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_color, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let center = textureLoad(t_color, px, 0);

  let tile_dims = vec2<i32>(textureDimensions(t_neighbor_max, 0));
  let tile_px = clamp(vec2<i32>(in.uv * vec2<f32>(tile_dims)), vec2<i32>(0), max(tile_dims - vec2<i32>(1), vec2<i32>(0)));
  let neighbor_vel = textureLoad(t_neighbor_max, tile_px, 0).xy;
  let neighbor_speed = length(neighbor_vel * u_mb.screen.xy);

  let tile_mask = read_tile_mask(in.uv);
  let camera_moving = u_mb.params.w > 0.5;
  if (neighbor_speed < 1e-4 && tile_mask == 0u && !camera_moving) {
    return center;
  }

  let d_dims = ${depthDims};
  let center_depth = load_depth(in.uv, d_dims);
  let center_lin = linearize_reverse_z(center_depth);
  let own_vel = compute_pixel_velocity(in.uv, center_depth, center_lin, camera_moving, tile_mask);
  let own_speed = length(own_vel * u_mb.screen.xy);
  let vel_uv = select(own_vel, neighbor_vel, neighbor_speed > own_speed);

  let scaled_uv = vel_uv * u_mb.params.x;
  let scaled_px = scaled_uv * u_mb.screen.xy;
  let speed_px = length(scaled_px);
  if (speed_px < 1e-4) {
    return center;
  }
  let max_px = max(u_mb.params.y, 1.0);
  let effective_px = min(speed_px + 0.75, max_px);
  let clamped_uv = scaled_uv * (effective_px / speed_px);

  let taps = clamp(i32(u_mb.params.z + 0.5), 4, 16);
  let half_taps = max(f32(taps - 1), 1.0);
  let fg_tol = max(0.01, center_lin * 0.05);
  let bg_weight = select(0.15, 0.45, own_speed > 0.5);
  var accum = center.rgb;
  var weight_sum = 1.0;
  for (var s: i32 = 0; s < taps; s = s + 1) {
    let t = (f32(s) / half_taps) - 0.5;
    let suv = clamp(in.uv + clamped_uv * t, vec2<f32>(0.0), vec2<f32>(1.0));
    let s_depth = load_depth(suv, d_dims);
    let sample_lin = linearize_reverse_z(s_depth);
    let same_or_fg = sample_lin <= center_lin + fg_tol;
    let w = select(bg_weight, 1.0, same_or_fg);
    accum = accum + textureSampleLevel(t_color, s_lin, suv, 0.0).rgb * w;
    weight_sum = weight_sum + w;
  }
  return vec4<f32>(accum / max(weight_sum, 1e-4), center.a);
}
`;
}

export interface MotionBlurFrameHandles {
  readonly shader: ShaderProgramId | 0;
  readonly msaaShader: ShaderProgramId | 0;
  readonly rasterTileMaxShader: ShaderProgramId | 0;
  readonly rasterTileMaxMsaaShader: ShaderProgramId | 0;
  readonly rasterNeighborMaxShader: ShaderProgramId | 0;
  readonly uboBytes: Uint8Array;
  readonly computeTileShader: ShaderProgramId | 0;
  readonly computeReconstructShader: ShaderProgramId | 0;
  readonly computeTileBuf: BufferId | 0;
  readonly computeParamsBytes: Uint8Array;
  readonly velocityViewBytes: Uint8Array | undefined;
}

const EMPTY_UBO_BYTES = new Uint8Array(MOTION_BLUR_UBO_BYTES);
const EMPTY_COMPUTE_PARAMS_BYTES = new Uint8Array(48);

export const EMPTY_MOTION_BLUR_HANDLES: MotionBlurFrameHandles = Object.freeze({
  shader: 0,
  msaaShader: 0,
  rasterTileMaxShader: 0,
  rasterTileMaxMsaaShader: 0,
  rasterNeighborMaxShader: 0,
  uboBytes: EMPTY_UBO_BYTES,
  computeTileShader: 0,
  computeReconstructShader: 0,
  computeTileBuf: 0,
  computeParamsBytes: EMPTY_COMPUTE_PARAMS_BYTES,
  velocityViewBytes: undefined,
});

/**
 * Packs Reverse-Z linearization coefficients for finite Reverse-Z, infinite Reverse-Z
 * (`far === Infinity` or `far <= near` -> `p14 = near, p10 = 0`), and orthographic Reverse-Z.
 */
export function packMotionBlurDepthParams(
  camera: KernelStandardCameraInput,
  outF32: Float32Array,
  offset = MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32,
): void {
  if (outF32.length < offset + 4) return;
  const near =
    camera.near !== undefined && Number.isFinite(camera.near) && camera.near > 0
      ? Math.max(1e-4, camera.near)
      : 0.1;
  if (camera.projection === 'orthographic') {
    const safeFar =
      camera.far !== undefined && Number.isFinite(camera.far) && camera.far > near
        ? camera.far
        : near + 1000;
    outF32[offset] = near;
    outF32[offset + 1] = safeFar;
    outF32[offset + 2] = 1.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const proj = camera.proj;
  if (
    proj !== undefined &&
    proj.length >= 16 &&
    Math.abs(proj[11] ?? 0) > 0.5 &&
    Number.isFinite(proj[10]) &&
    Number.isFinite(proj[14]) &&
    (proj[14] as number) > 0
  ) {
    outF32[offset] = proj[14] as number;
    outF32[offset + 1] = Math.max(0, proj[10] as number);
    outF32[offset + 2] = 0.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const far = camera.far;
  if (far === undefined || !Number.isFinite(far) || far <= near) {
    // Infinite Reverse-Z: deviceZ = near / viewZ -> viewZ = near / deviceZ.
    outF32[offset] = near;
    outF32[offset + 1] = 0.0;
    outF32[offset + 2] = 0.0;
    outF32[offset + 3] = 0.0;
    return;
  }
  const invSpan = 1 / (far - near);
  outF32[offset] = far * near * invSpan;
  outF32[offset + 1] = near * invSpan;
  outF32[offset + 2] = 0.0;
  outF32[offset + 3] = 0.0;
}

/** CPU mirror of WGSL `linearize_reverse_z` for deterministic testing of finite/infinite Reverse-Z. */
export function linearizeMotionBlurReverseZ(
  deviceZ: number,
  depthParams: readonly [number, number, number, number],
): number {
  if (deviceZ <= 0) return 1e6;
  if (depthParams[2] > 0.5) {
    const t = deviceZ < 0 ? 0 : deviceZ > 1 ? 1 : deviceZ;
    return depthParams[1] + (depthParams[0] - depthParams[1]) * t;
  }
  return depthParams[0] / Math.max(deviceZ + depthParams[1], 1e-6);
}

function hasViewProjChanged(currVp: Float32Array, prevVp: Float32Array): boolean {
  if (prevVp === currVp) return false;
  for (let i = 0; i < 16; i++) {
    if (Math.abs((prevVp[i] as number) - (currVp[i] as number)) > 1e-6) return true;
  }
  return false;
}

function classifyMovingObjectTiles(
  outF32: Float32Array,
  tileMasks: Uint32Array,
  objs: NonNullable<KernelStandardMotionBlurInput['movingObjects']>,
  safeW: number,
  safeH: number,
  maxRadiusPx: number,
  velocityScale: number,
): void {
  const count = Math.min(objs.length, MOTION_BLUR_MAX_OBJECTS);
  const boundsBase = 40;
  const velBase = boundsBase + MOTION_BLUR_MAX_OBJECTS * 4;
  const padU = maxRadiusPx / safeW;
  const padV = maxRadiusPx / safeH;
  const maxTile = MOTION_BLUR_TILE_GRID_DIM - 1;
  const clampTile = (u: number): number =>
    Math.max(0, Math.min(maxTile, Math.floor(u * MOTION_BLUR_TILE_GRID_DIM)));
  for (let i = 0; i < count; i++) {
    const o = objs[i];
    if (o === undefined) continue;
    const [minU, minV, maxU, maxV] = o.boundsUv;
    const bOff = boundsBase + i * 4;
    outF32[bOff] = minU;
    outF32[bOff + 1] = minV;
    outF32[bOff + 2] = maxU;
    outF32[bOff + 3] = maxV;
    const vOff = velBase + i * 4;
    outF32[vOff] = o.velUv[0];
    outF32[vOff + 1] = o.velUv[1];
    outF32[vOff + 2] = o.depthRange[0];
    outF32[vOff + 3] = o.depthRange[1];
    if (maxU < 0 || maxV < 0 || minU > 1 || minV > 1) continue;
    const speedPx = Math.hypot(o.velUv[0] * safeW, o.velUv[1] * safeH) * velocityScale;
    if (speedPx < 1e-4) continue;
    const tx0 = clampTile(minU - padU);
    const ty0 = clampTile(minV - padV);
    const tx1 = clampTile(maxU + padU);
    const ty1 = clampTile(maxV + padV);
    const bit = (1 << i) >>> 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      const rowOff = ty * MOTION_BLUR_TILE_GRID_DIM;
      for (let tx = tx0; tx <= tx1; tx++) {
        tileMasks[rowOff + tx] = ((tileMasks[rowOff + tx] ?? 0) | bit) >>> 0;
      }
    }
  }
}

export function packMotionBlurUniform(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  width: number,
  height: number,
  outF32: Float32Array,
  outTileMasksU32?: Uint32Array,
): void {
  outF32.fill(0);
  const currVp = camera.unjitteredViewProj ?? camera.viewProj;
  kernelMat4Invert(currVp, outF32);
  const prevVp =
    mb.prevViewProj !== undefined && mb.prevViewProj.length >= 16 ? mb.prevViewProj : currVp;
  outF32.set(prevVp, 16);
  const cameraMoving = hasViewProjChanged(currVp, prevVp);
  const shutterFrac = Math.max(0, mb.shutterAngle) / 360;
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const velocityScale = Math.min(4, shutterFrac * (1 / Math.max(dt * targetFps, 0.25)));
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const maxRadiusPx = Math.max(1, mb.maxRadiusPixels);
  outF32[32] = velocityScale;
  outF32[33] = maxRadiusPx;
  outF32[34] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
  outF32[35] = cameraMoving ? 1 : 0;
  outF32[36] = safeW;
  outF32[37] = safeH;
  outF32[38] = 1 / safeW;
  outF32[39] = 1 / safeH;
  const tileMasks =
    outTileMasksU32 ??
    new Uint32Array(
      outF32.buffer,
      outF32.byteOffset + MOTION_BLUR_TILE_MASKS_OFFSET_U32 * 4,
      MOTION_BLUR_TILE_COUNT,
    );
  const objs = mb.movingObjects;
  if (objs !== undefined && objs.length > 0) {
    classifyMovingObjectTiles(outF32, tileMasks, objs, safeW, safeH, maxRadiusPx, velocityScale);
  }
  packMotionBlurDepthParams(camera, outF32, MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32);
}

function packComputeMotionBlurParams(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  outU32: Uint32Array,
  outF32: Float32Array,
): void {
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const exposureScale = Math.min(4, 1 / Math.max(dt * targetFps, 0.25));
  outU32.fill(0);
  outF32[0] = mb.shutterAngle;
  outF32[1] = Math.max(1, mb.maxRadiusPixels);
  outU32[2] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
  outU32[3] = 0; // reset
  outF32[4] = targetFps;
  outF32[5] = exposureScale;
  outF32[6] = dt;
  outU32[7] = 0; // flags
  const jNdc = camera.jitterNdc;
  outF32[8] = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
  outF32[9] = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
}

export class MotionBlurResources {
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private supportsCompute: boolean;
  private supportsStorageTexture: boolean;
  private rg16floatRenderable: boolean;
  private shader: ShaderProgramId | 0 = 0;
  private msaaShader: ShaderProgramId | 0 = 0;
  private rasterTileMaxShader: ShaderProgramId | 0 = 0;
  private rasterTileMaxMsaaShader: ShaderProgramId | 0 = 0;
  private rasterNeighborMaxShader: ShaderProgramId | 0 = 0;
  private rasterTileFormat: GPUTextureFormat | undefined;
  private computeTileShader: ShaderProgramId | 0 = 0;
  private computeReconstructShader: ShaderProgramId | 0 = 0;
  private computeTileBuf: BufferId | 0 = 0;
  private computeTileCapBytes = 0;
  private velocityViewProvider: (() => Uint8Array | undefined) | undefined;
  private readonly uboF32 = new Float32Array(MOTION_BLUR_UBO_FLOATS);
  private readonly uboTileMasksU32 = new Uint32Array(
    this.uboF32.buffer,
    this.uboF32.byteOffset + MOTION_BLUR_TILE_MASKS_OFFSET_U32 * 4,
    MOTION_BLUR_TILE_COUNT,
  );
  private readonly uboBytes = new Uint8Array(this.uboF32.buffer);
  private readonly computeParamsU32 = new Uint32Array(12); // 48 bytes
  private readonly computeParamsF32 = new Float32Array(this.computeParamsU32.buffer);
  private readonly computeParamsBytes = new Uint8Array(this.computeParamsU32.buffer);
  private readonly reusableFrameHandles: {
    shader: ShaderProgramId | 0;
    msaaShader: ShaderProgramId | 0;
    rasterTileMaxShader: ShaderProgramId | 0;
    rasterTileMaxMsaaShader: ShaderProgramId | 0;
    rasterNeighborMaxShader: ShaderProgramId | 0;
    uboBytes: Uint8Array;
    computeTileShader: ShaderProgramId | 0;
    computeReconstructShader: ShaderProgramId | 0;
    computeTileBuf: BufferId | 0;
    computeParamsBytes: Uint8Array;
    velocityViewBytes: Uint8Array | undefined;
  } = {
    shader: 0,
    msaaShader: 0,
    rasterTileMaxShader: 0,
    rasterTileMaxMsaaShader: 0,
    rasterNeighborMaxShader: 0,
    uboBytes: this.uboBytes,
    computeTileShader: 0,
    computeReconstructShader: 0,
    computeTileBuf: 0,
    computeParamsBytes: this.computeParamsBytes,
    velocityViewBytes: undefined,
  };

  constructor(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    capabilities?: MotionBlurCapabilityOptions,
  ) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.supportsCompute = capabilities?.supportsCompute ?? true;
    this.supportsStorageTexture = capabilities?.supportsStorageTexture ?? this.supportsCompute;
    this.rg16floatRenderable = capabilities?.rg16floatRenderable ?? true;
  }

  setCapabilities(capabilities: MotionBlurCapabilityOptions): void {
    if (capabilities.supportsCompute !== undefined) {
      this.supportsCompute = capabilities.supportsCompute;
    }
    if (capabilities.supportsStorageTexture !== undefined) {
      this.supportsStorageTexture = capabilities.supportsStorageTexture;
    }
    if (capabilities.rg16floatRenderable !== undefined) {
      this.rg16floatRenderable = capabilities.rg16floatRenderable;
    }
  }

  setVelocityViewProvider(provider: (() => Uint8Array | undefined) | undefined): void {
    this.velocityViewProvider = provider;
  }

  private ensureComputeShaders(): void {
    if (this.computeTileShader === 0) {
      const r1 = this.assets.registerShaderProgram({
        code: MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL,
        computeEntryPoint: 'tile_summary',
        layoutFamilyId: 0,
        label: 'standard.motion-blur.tile-summary',
      });
      if (r1.ok) this.computeTileShader = r1.value;
    }
    if (this.computeReconstructShader === 0) {
      const r2 = this.assets.registerShaderProgram({
        code: MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL,
        computeEntryPoint: 'reconstruct',
        layoutFamilyId: 0,
        label: 'standard.motion-blur.reconstruct',
      });
      if (r2.ok) this.computeReconstructShader = r2.value;
    }
  }

  private ensureTileBuffer(width: number, height: number): BufferId | 0 {
    const groupsX = Math.max(1, Math.ceil(width / 16));
    const groupsY = Math.max(1, Math.ceil(height / 16));
    const needed = Math.max(32, groupsX * groupsY * 32);
    if (this.computeTileBuf !== 0 && this.computeTileCapBytes >= needed) {
      return this.computeTileBuf;
    }
    if (this.computeTileBuf !== 0) {
      this.assets.destroyBuffer(this.computeTileBuf);
      this.computeTileBuf = 0;
      this.computeTileCapBytes = 0;
    }
    const res = this.assets.createBuffer({
      size: needed,
      usage: 0x80 | 0x08, // STORAGE | COPY_DST
      label: 'motion-blur-tile-summary',
    });
    if (!res.ok) return 0;
    this.computeTileBuf = res.value;
    this.computeTileCapBytes = needed;
    return res.value;
  }

  private ensureShader(msaa: boolean): ShaderProgramId | 0 {
    if (msaa && this.msaaShader !== 0) return this.msaaShader;
    if (!msaa && this.shader !== 0) return this.shader;
    const res = this.assets.registerShaderProgram({
      code: buildMotionBlurGatherWgsl(msaa),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: msaa ? 'standard.motion-blur.gather.msaa' : 'standard.motion-blur.gather',
    });
    if (!res.ok) return 0;
    if (msaa) this.msaaShader = res.value;
    else this.shader = res.value;
    return res.value;
  }

  private destroyRasterTileShaders(): void {
    if (this.rasterTileMaxShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterTileMaxShader);
      this.rasterTileMaxShader = 0;
    }
    if (this.rasterTileMaxMsaaShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterTileMaxMsaaShader);
      this.rasterTileMaxMsaaShader = 0;
    }
    if (this.rasterNeighborMaxShader !== 0) {
      this.assets.destroyShaderProgram(this.rasterNeighborMaxShader);
      this.rasterNeighborMaxShader = 0;
    }
  }

  private ensureRasterTileShaders(msaa: boolean, tileFormat: GPUTextureFormat): void {
    if (this.rasterTileFormat !== undefined && this.rasterTileFormat !== tileFormat) {
      this.destroyRasterTileShaders();
    }
    this.rasterTileFormat = tileFormat;
    if (msaa && this.rasterTileMaxMsaaShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurTileMaxWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.tile-max-raster.msaa',
      });
      if (r.ok) this.rasterTileMaxMsaaShader = r.value;
    } else if (!msaa && this.rasterTileMaxShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurTileMaxWgsl(false),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.tile-max-raster',
      });
      if (r.ok) this.rasterTileMaxShader = r.value;
    }
    if (this.rasterNeighborMaxShader === 0) {
      const r = this.assets.registerShaderProgram({
        code: buildMotionBlurNeighborMaxWgsl(),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [tileFormat],
        label: 'standard.motion-blur.neighbor-max-raster',
      });
      if (r.ok) this.rasterNeighborMaxShader = r.value;
    }
  }

  prepareFrame(
    camera: KernelStandardCameraInput,
    width: number,
    height: number,
    msaa: boolean,
    capabilities?: MotionBlurCapabilityOptions,
  ): MotionBlurFrameHandles {
    const mb = camera.motionBlur;
    if (mb === undefined || mb.shutterAngle <= 0 || mb.maxRadiusPixels <= 0) {
      return EMPTY_MOTION_BLUR_HANDLES;
    }
    const allowCompute =
      (capabilities?.supportsCompute ?? this.supportsCompute) &&
      (capabilities?.supportsStorageTexture ?? this.supportsStorageTexture);
    const tileFormat: GPUTextureFormat =
      (capabilities?.rg16floatRenderable ?? this.rg16floatRenderable) ? 'rg16float' : 'rgba16float';

    const shader = this.ensureShader(msaa);
    this.ensureRasterTileShaders(msaa, tileFormat);
    packMotionBlurUniform(camera, mb, width, height, this.uboF32, this.uboTileMasksU32);

    let computeTileBuf: BufferId | 0 = 0;
    const velocityViewBytes = this.velocityViewProvider?.();
    // Strictly gate compute shader compilation and STORAGE tile buffer allocation on
    // `supportsCompute && supportsStorageTexture` so WebGL2 never allocates storage buffers.
    if (allowCompute && velocityViewBytes !== undefined) {
      this.ensureComputeShaders();
      computeTileBuf = this.ensureTileBuffer(width, height);
      packComputeMotionBlurParams(camera, mb, this.computeParamsU32, this.computeParamsF32);
    }

    const handles = this.reusableFrameHandles;
    handles.shader = msaa ? this.shader : shader;
    handles.msaaShader = msaa ? shader : this.msaaShader;
    handles.rasterTileMaxShader = this.rasterTileMaxShader;
    handles.rasterTileMaxMsaaShader = this.rasterTileMaxMsaaShader;
    handles.rasterNeighborMaxShader = this.rasterNeighborMaxShader;
    handles.computeTileShader = allowCompute ? this.computeTileShader : 0;
    handles.computeReconstructShader = allowCompute ? this.computeReconstructShader : 0;
    handles.computeTileBuf = allowCompute ? computeTileBuf : 0;
    handles.velocityViewBytes = velocityViewBytes;
    return handles;
  }

  trim(): void {
    if (this.computeTileBuf !== 0) {
      this.assets.destroyBuffer(this.computeTileBuf);
      this.computeTileBuf = 0;
      this.computeTileCapBytes = 0;
    }
  }

  resetForRecovery(): void {
    this.shader = 0;
    this.msaaShader = 0;
    this.rasterTileMaxShader = 0;
    this.rasterTileMaxMsaaShader = 0;
    this.rasterNeighborMaxShader = 0;
    this.rasterTileFormat = undefined;
    this.computeTileShader = 0;
    this.computeReconstructShader = 0;
    this.computeTileBuf = 0;
    this.computeTileCapBytes = 0;
  }

  dispose(): void {
    if (this.shader !== 0) this.assets.destroyShaderProgram(this.shader);
    if (this.msaaShader !== 0) this.assets.destroyShaderProgram(this.msaaShader);
    this.destroyRasterTileShaders();
    if (this.computeTileShader !== 0) this.assets.destroyShaderProgram(this.computeTileShader);
    if (this.computeReconstructShader !== 0) {
      this.assets.destroyShaderProgram(this.computeReconstructShader);
    }
    if (this.computeTileBuf !== 0) this.assets.destroyBuffer(this.computeTileBuf);
    this.resetForRecovery();
  }
}

function addComputeMotionBlurPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  sceneVelTex: KernelGraphTextureHandle,
  computeDepthView: KernelGraphTextureRef,
): Result<void, KernelError> {
  let tileBg: BindingSetId | 0 = 0;
  let reconBg: BindingSetId | 0 = 0;
  const tilePass = builder.addComputePass('motion-blur-tile-summary', {
    textureReads: [src, sceneVelTex, computeDepthView],
    prepare(frame, res) {
      tileBg = 0;
      const mb = frame.motionBlur;
      if (
        mb.computeTileShader === 0 ||
        mb.computeTileBuf === 0 ||
        mb.velocityViewBytes === undefined
      ) {
        return;
      }
      const pSlice = res.writeUniform(mb.computeParamsBytes);
      const vSlice = res.writeUniform(mb.velocityViewBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      res.bindTexture(b, 1, sceneVelTex);
      b.bindBuffer(2, mb.computeTileBuf, 0);
      b.bindUniformSlice(4, pSlice.offset, pSlice.length);
      res.bindTexture(b, 5, computeDepthView);
      b.bindUniformSlice(6, vSlice.offset, vSlice.length);
      tileBg = b.finish();
    },
    encode(pass, frame) {
      const mb = frame.motionBlur;
      if (tileBg === 0 || mb.computeTileShader === 0) return;
      pass.dispatch(
        mb.computeTileShader,
        tileBg,
        0,
        0,
        Math.max(1, Math.ceil(frame.width / 16)),
        Math.max(1, Math.ceil(frame.height / 16)),
        1,
      );
    },
  });
  if (!tilePass.ok) return tilePass;

  return builder.addComputePass('motion-blur', {
    textureReads: [src, sceneVelTex, computeDepthView],
    textureWrites: [dst],
    prepare(frame, res) {
      reconBg = 0;
      const mb = frame.motionBlur;
      if (
        mb.computeReconstructShader === 0 ||
        mb.computeTileBuf === 0 ||
        mb.velocityViewBytes === undefined
      ) {
        return;
      }
      const pSlice = res.writeUniform(mb.computeParamsBytes);
      const vSlice = res.writeUniform(mb.velocityViewBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      res.bindTexture(b, 1, sceneVelTex);
      b.bindBuffer(2, mb.computeTileBuf, 0);
      res.bindTexture(b, 3, dst);
      b.bindUniformSlice(4, pSlice.offset, pSlice.length);
      res.bindTexture(b, 5, computeDepthView);
      b.bindUniformSlice(6, vSlice.offset, vSlice.length);
      reconBg = b.finish();
    },
    encode(pass, frame) {
      const mb = frame.motionBlur;
      if (reconBg === 0 || mb.computeReconstructShader === 0) return;
      pass.dispatch(
        mb.computeReconstructShader,
        reconBg,
        0,
        0,
        Math.max(1, Math.ceil(frame.width / 8)),
        Math.max(1, Math.ceil(frame.height / 8)),
        1,
      );
    },
  });
}

function addRasterMotionBlurPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  depthView: KernelGraphTextureRef,
  tileFormat: GPUTextureFormat,
  useMsaaDepth: boolean | undefined,
  gatherPassName: string,
): Result<void, KernelError> {
  const tileMaxRes = builder.createTexture('motion-blur-tile-max', {
    format: tileFormat,
    scale: RASTER_TILE_SCALE,
  });
  if (!tileMaxRes.ok) return tileMaxRes;
  const neighborMaxRes = builder.createTexture('motion-blur-neighbor-max', {
    format: tileFormat,
    scale: RASTER_TILE_SCALE,
  });
  if (!neighborMaxRes.ok) return neighborMaxRes;

  let tileMaxBg: BindingSetId | 0 = 0;
  let uboSlice = { offset: 0, length: 0 };
  const tileMaxPass = builder.addRasterPass('motion-blur-tile-max-raster', {
    reads: [depthView],
    colorAttachments: [
      { target: tileMaxRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      uboSlice = res.writeUniform(frame.motionBlur.uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, depthView);
      tileMaxBg = b.finish();
    },
    encode(pass, frame) {
      const isMsaa = useMsaaDepth ?? frame.sampleCount === 4;
      const shader = isMsaa
        ? frame.motionBlur.rasterTileMaxMsaaShader
        : frame.motionBlur.rasterTileMaxShader;
      if (tileMaxBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, tileMaxBg);
    },
  });
  if (!tileMaxPass.ok) return tileMaxPass;

  let neighborMaxBg: BindingSetId | 0 = 0;
  const neighborMaxPass = builder.addRasterPass('motion-blur-neighbor-max-raster', {
    reads: [tileMaxRes.value],
    colorAttachments: [
      { target: neighborMaxRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, tileMaxRes.value);
      neighborMaxBg = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.motionBlur.rasterNeighborMaxShader;
      if (neighborMaxBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, neighborMaxBg);
    },
  });
  if (!neighborMaxPass.ok) return neighborMaxPass;

  let gatherBg: BindingSetId | 0 = 0;
  return builder.addRasterPass(gatherPassName, {
    reads: [src, depthView, neighborMaxRes.value],
    colorAttachments: [
      { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, src);
      res.bindTexture(b, 2, depthView);
      b.bindSampler(3, frame.postSampler);
      res.bindTexture(b, 4, neighborMaxRes.value);
      gatherBg = b.finish();
    },
    encode(pass, frame) {
      const isMsaa = useMsaaDepth ?? frame.sampleCount === 4;
      const shader = isMsaa ? frame.motionBlur.msaaShader : frame.motionBlur.shader;
      if (gatherBg === 0 || shader === 0) return;
      pass.drawFullscreen(shader, gatherBg);
    },
  });
}

export function addMotionBlurPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  useMsaaDepth?: boolean,
  supportsCompute = true,
  capabilities?: {
    readonly supportsStorageTexture?: boolean | undefined;
    readonly rg16floatRenderable?: boolean | undefined;
  },
): Result<void, KernelError> {
  const src = targets.currentColor;
  // Compute motion blur writes `texture_storage_2d<rgba16float, write>` and the raster fallback
  // targets `MotionBlurResources.hdrFormat` (`rgba16float` on WebGPU), while `src` may be
  // `rg11b10ufloat` on Forward scenes without TAA/TSR.
  const outFormat: GPUTextureFormat = hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : hdrFormat;
  const dstRes = builder.createTexture('standard-motion-blur-out', {
    format: outFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;

  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const sceneVelTex = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
  const sceneVelDepthTex = targets.extras?.[SCENE_VELOCITY_DEPTH_EXTRA_KEY];
  const computeDepthView =
    sceneVelDepthTex !== undefined
      ? builder.view(sceneVelDepthTex, { aspect: 'depth-only' })
      : depthView;
  const canCompute = supportsCompute && (capabilities?.supportsStorageTexture ?? supportsCompute);
  const canUseComputeMotionBlur =
    canCompute &&
    sceneVelTex !== undefined &&
    outFormat === 'rgba16float' &&
    (targets.extras?.msaaColor === undefined || sceneVelDepthTex !== undefined);

  if (canUseComputeMotionBlur) {
    const computeRes = addComputeMotionBlurPasses(
      builder,
      src,
      dstRes.value,
      sceneVelTex,
      computeDepthView,
    );
    if (!computeRes.ok) return computeRes;
    targets.setCurrentColor(dstRes.value);
    return ok(undefined);
  }

  const tileFormat: GPUTextureFormat =
    (capabilities?.rg16floatRenderable ?? true) ? 'rg16float' : 'rgba16float';
  const gatherPassName = canCompute ? 'standard-motion-blur' : 'motion-blur-gather-raster';
  const rasterRes = addRasterMotionBlurPasses(
    builder,
    src,
    dstRes.value,
    depthView,
    tileFormat,
    useMsaaDepth,
    gatherPassName,
  );
  if (!rasterRes.ok) return rasterRes;
  targets.setCurrentColor(dstRes.value);
  return ok(undefined);
}
