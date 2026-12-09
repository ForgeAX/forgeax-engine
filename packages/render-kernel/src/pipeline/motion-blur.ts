// Camera-reprojection + moving-object velocity Motion Blur pass on KernelRenderGraph.
// Executes in linear HDR immediately after TAA resolve and before Bloom / Tonemap,
// using per-frame uniform ring writes so steady-state frames allocate zero GPU resources.

import { MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL } from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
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
// inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4) + obj_bounds(32*4) + obj_vel_depth(32*4) + tile_masks(64*4 u32)
export const MOTION_BLUR_UBO_FLOATS =
  16 + 16 + 4 + 4 + MOTION_BLUR_MAX_OBJECTS * 8 + MOTION_BLUR_TILE_COUNT;
export const MOTION_BLUR_UBO_BYTES = MOTION_BLUR_UBO_FLOATS * 4;
const MOTION_BLUR_TILE_MASKS_OFFSET_U32 = 40 + MOTION_BLUR_MAX_OBJECTS * 8;

function buildMotionBlurWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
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

@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var s_lin: sampler;

fn load_depth(uv: vec2<f32>, d_dims: vec2<i32>) -> f32 {
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  return textureLoad(t_depth, dp, 0);
}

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

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_color, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let center = textureLoad(t_color, px, 0);

  // Tile-classification culling (#5410): static tiles with a stationary camera fast-bypass
  // with zero depth reads, zero matrix multiplies, zero object loops, and zero blur taps.
  var tile_mask = read_tile_mask(in.uv);
  let camera_moving = u_mb.params.w > 0.5;
  if (tile_mask == 0u && !camera_moving) {
    return center;
  }

  let d_dims = ${depthDims};
  let center_depth = load_depth(in.uv, d_dims);

  // Camera reprojection velocity in UV space (skipped when camera is stationary).
  var vel_uv = vec2<f32>(0.0);
  if (camera_moving && center_depth > 0.0) {
    let ndc_curr = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, center_depth, 1.0);
    let wp_h = u_mb.inv_curr_vp * ndc_curr;
    let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
    let prev_clip = u_mb.prev_vp * vec4<f32>(wp, 1.0);
    let prev_ndc = prev_clip.xy / max(abs(prev_clip.w), 1e-5);
    let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
    vel_uv = in.uv - prev_uv;
  }

  // Visit ONLY dynamic objects classified as overlapping this screen tile via bit-scan.
  var best_speed = length(vel_uv * u_mb.screen.xy);
  while (tile_mask != 0u) {
    let i = ctz_u32(tile_mask);
    tile_mask = tile_mask & (tile_mask - 1u);
    let b = u_mb.obj_bounds[i];
    if (in.uv.x >= b.x && in.uv.x <= b.z && in.uv.y >= b.y && in.uv.y <= b.w) {
      let vd = u_mb.obj_vel_depth[i];
      // Reverse-Z (1 = near, 0 = far, vd.w = nearest object NDC Z): accept pixels on the
      // moving surface or background pixels inside its swept wake; reject foreground occluders
      // strictly closer (center_depth > vd.w + 0.015) than the moving object.
      if (center_depth <= vd.w + 0.015) {
        let obj_vel = vd.xy;
        let spd = length(obj_vel * u_mb.screen.xy);
        if (spd > best_speed) {
          best_speed = spd;
          vel_uv = obj_vel;
        }
      }
    }
  }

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
  var accum = center.rgb;
  var weight_sum = 1.0;
  for (var s: i32 = 0; s < taps; s = s + 1) {
    let t = (f32(s) / half_taps) - 0.5;
    let suv = clamp(in.uv + clamped_uv * t, vec2<f32>(0.0), vec2<f32>(1.0));
    let s_depth = load_depth(suv, d_dims);
    let same_or_fg = s_depth >= center_depth - 0.02 || center_depth <= 0.0 || s_depth <= 0.0;
    let w = select(0.65, 1.0, same_or_fg);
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
  uboBytes: EMPTY_UBO_BYTES,
  computeTileShader: 0,
  computeReconstructShader: 0,
  computeTileBuf: 0,
  computeParamsBytes: EMPTY_COMPUTE_PARAMS_BYTES,
  velocityViewBytes: undefined,
});

export function packMotionBlurUniform(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  width: number,
  height: number,
  outF32: Float32Array,
  outTileMasksU32?: Uint32Array,
): void {
  outF32.fill(0);
  kernelMat4Invert(camera.viewProj, outF32);
  const prevVp =
    mb.prevViewProj !== undefined && mb.prevViewProj.length >= 16
      ? mb.prevViewProj
      : camera.viewProj;
  outF32.set(prevVp, 16);
  let cameraMoving = false;
  if (prevVp !== camera.viewProj) {
    for (let i = 0; i < 16; i++) {
      if (Math.abs((prevVp[i] as number) - (camera.viewProj[i] as number)) > 1e-6) {
        cameraMoving = true;
        break;
      }
    }
  }
  const shutterFrac = Math.max(0, mb.shutterAngle) / 360;
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const velocityScale = Math.min(4, shutterFrac * (1 / Math.max(dt * targetFps, 0.25)));
  const objs = mb.movingObjects ?? [];
  const count = Math.min(objs.length, MOTION_BLUR_MAX_OBJECTS);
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
  const boundsBase = 40;
  const velBase = boundsBase + MOTION_BLUR_MAX_OBJECTS * 4;
  const tileMasks =
    outTileMasksU32 ??
    new Uint32Array(
      outF32.buffer,
      outF32.byteOffset + MOTION_BLUR_TILE_MASKS_OFFSET_U32 * 4,
      MOTION_BLUR_TILE_COUNT,
    );
  const padU = maxRadiusPx / safeW;
  const padV = maxRadiusPx / safeH;
  for (let i = 0; i < count; i++) {
    const o = objs[i];
    if (o === undefined) continue;
    const minU = o.boundsUv[0];
    const minV = o.boundsUv[1];
    const maxU = o.boundsUv[2];
    const maxV = o.boundsUv[3];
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
    // Classify overlapping 16x16 screen tiles conservatively including blur support radius.
    if (maxU < 0 || maxV < 0 || minU > 1 || minV > 1) continue;
    const speedPx = Math.hypot(o.velUv[0] * safeW, o.velUv[1] * safeH) * velocityScale;
    if (speedPx < 1e-4) continue;
    const tx0 = Math.max(
      0,
      Math.min(
        MOTION_BLUR_TILE_GRID_DIM - 1,
        Math.floor((minU - padU) * MOTION_BLUR_TILE_GRID_DIM),
      ),
    );
    const ty0 = Math.max(
      0,
      Math.min(
        MOTION_BLUR_TILE_GRID_DIM - 1,
        Math.floor((minV - padV) * MOTION_BLUR_TILE_GRID_DIM),
      ),
    );
    const tx1 = Math.max(
      0,
      Math.min(
        MOTION_BLUR_TILE_GRID_DIM - 1,
        Math.floor((maxU + padU) * MOTION_BLUR_TILE_GRID_DIM),
      ),
    );
    const ty1 = Math.max(
      0,
      Math.min(
        MOTION_BLUR_TILE_GRID_DIM - 1,
        Math.floor((maxV + padV) * MOTION_BLUR_TILE_GRID_DIM),
      ),
    );
    const bit = (1 << i) >>> 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      const rowOff = ty * MOTION_BLUR_TILE_GRID_DIM;
      for (let tx = tx0; tx <= tx1; tx++) {
        tileMasks[rowOff + tx] = ((tileMasks[rowOff + tx] ?? 0) | bit) >>> 0;
      }
    }
  }
}

export class MotionBlurResources {
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private shader: ShaderProgramId | 0 = 0;
  private msaaShader: ShaderProgramId | 0 = 0;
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
    uboBytes: Uint8Array;
    computeTileShader: ShaderProgramId | 0;
    computeReconstructShader: ShaderProgramId | 0;
    computeTileBuf: BufferId | 0;
    computeParamsBytes: Uint8Array;
    velocityViewBytes: Uint8Array | undefined;
  } = {
    shader: 0,
    msaaShader: 0,
    uboBytes: this.uboBytes,
    computeTileShader: 0,
    computeReconstructShader: 0,
    computeTileBuf: 0,
    computeParamsBytes: this.computeParamsBytes,
    velocityViewBytes: undefined,
  };

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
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
      code: buildMotionBlurWgsl(msaa),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: msaa ? 'standard.motion-blur.msaa' : 'standard.motion-blur',
    });
    if (!res.ok) return 0;
    if (msaa) this.msaaShader = res.value;
    else this.shader = res.value;
    return res.value;
  }

  prepareFrame(
    camera: KernelStandardCameraInput,
    width: number,
    height: number,
    msaa: boolean,
  ): MotionBlurFrameHandles {
    const mb = camera.motionBlur;
    if (mb === undefined || mb.shutterAngle <= 0 || mb.maxRadiusPixels <= 0) {
      return EMPTY_MOTION_BLUR_HANDLES;
    }
    const shader = msaa ? this.ensureShader(true) : this.ensureShader(false);
    packMotionBlurUniform(camera, mb, width, height, this.uboF32, this.uboTileMasksU32);
    let computeTileBuf: BufferId | 0 = 0;
    const velocityViewBytes = this.velocityViewProvider?.();
    if (velocityViewBytes !== undefined) {
      this.ensureComputeShaders();
      computeTileBuf = this.ensureTileBuffer(width, height);
      const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
      const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
      const exposureScale = Math.min(4, 1 / Math.max(dt * targetFps, 0.25));
      this.computeParamsU32.fill(0);
      this.computeParamsF32[0] = mb.shutterAngle;
      this.computeParamsF32[1] = Math.max(1, mb.maxRadiusPixels);
      this.computeParamsU32[2] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
      this.computeParamsU32[3] = 0; // reset
      this.computeParamsF32[4] = targetFps;
      this.computeParamsF32[5] = exposureScale;
      this.computeParamsF32[6] = dt;
      this.computeParamsU32[7] = 0; // flags
      const jNdc = camera.jitterNdc;
      this.computeParamsF32[8] = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
      this.computeParamsF32[9] = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
    }
    const handles = this.reusableFrameHandles;
    handles.shader = msaa ? this.shader : shader;
    handles.msaaShader = msaa ? shader : this.msaaShader;
    handles.computeTileShader = this.computeTileShader;
    handles.computeReconstructShader = this.computeReconstructShader;
    handles.computeTileBuf = computeTileBuf;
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
    this.computeTileShader = 0;
    this.computeReconstructShader = 0;
    this.computeTileBuf = 0;
    this.computeTileCapBytes = 0;
  }

  dispose(): void {
    if (this.shader !== 0) this.assets.destroyShaderProgram(this.shader);
    if (this.msaaShader !== 0) this.assets.destroyShaderProgram(this.msaaShader);
    if (this.computeTileShader !== 0) this.assets.destroyShaderProgram(this.computeTileShader);
    if (this.computeReconstructShader !== 0) {
      this.assets.destroyShaderProgram(this.computeReconstructShader);
    }
    if (this.computeTileBuf !== 0) this.assets.destroyBuffer(this.computeTileBuf);
    this.shader = 0;
    this.msaaShader = 0;
    this.computeTileShader = 0;
    this.computeReconstructShader = 0;
    this.computeTileBuf = 0;
    this.computeTileCapBytes = 0;
  }
}

export function addMotionBlurPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  useMsaaDepth?: boolean,
  supportsCompute = true,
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
  const canUseComputeMotionBlur =
    supportsCompute &&
    sceneVelTex !== undefined &&
    outFormat === 'rgba16float' &&
    (targets.extras?.msaaColor === undefined || sceneVelDepthTex !== undefined);

  if (canUseComputeMotionBlur) {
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

    const reconPass = builder.addComputePass('motion-blur', {
      textureReads: [src, sceneVelTex, computeDepthView],
      textureWrites: [dstRes.value],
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
        res.bindTexture(b, 3, dstRes.value);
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
    if (!reconPass.ok) return reconPass;
    targets.setCurrentColor(dstRes.value);
    return ok(undefined);
  }

  let bg0 = 0;
  const passRes = builder.addRasterPass('standard-motion-blur', {
    reads: [src, depthView],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.motionBlur.uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, src);
      res.bindTexture(b, 2, depthView);
      b.bindSampler(3, frame.postSampler);
      bg0 = b.finish();
    },
    encode(pass, frame) {
      const isMsaa = useMsaaDepth ?? frame.sampleCount === 4;
      const shader = isMsaa ? frame.motionBlur.msaaShader : frame.motionBlur.shader;
      if (bg0 === 0 || shader === 0) return;
      pass.drawFullscreen(shader, bg0 as BindingSetId);
    },
  });
  if (!passRes.ok) return passRes;
  targets.setCurrentColor(dstRes.value);
  return ok(undefined);
}
