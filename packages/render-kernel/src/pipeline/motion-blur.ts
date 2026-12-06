// Camera-reprojection + moving-object velocity Motion Blur pass on KernelRenderGraph.
// Executes in linear HDR immediately after TAA resolve and before Bloom / Tonemap,
// using per-frame uniform ring writes so steady-state frames allocate zero GPU resources.

import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
import { kernelMat4Invert } from './math.js';
import type {
  KernelStandardCameraInput,
  KernelStandardMotionBlurInput,
  KernelStandardPipelineFrame,
} from './types.js';

export const MOTION_BLUR_MAX_OBJECTS = 32;
// inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4) + obj_bounds(32*4) + obj_vel_depth(32*4)
export const MOTION_BLUR_UBO_FLOATS = 16 + 16 + 4 + 4 + MOTION_BLUR_MAX_OBJECTS * 8;
export const MOTION_BLUR_UBO_BYTES = MOTION_BLUR_UBO_FLOATS * 4;

function buildMotionBlurWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct MotionBlurUniform {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: velocityScale, y: maxRadiusPx, z: sampleCount, w: objectCount
  params: vec4<f32>,
  // xy: size, zw: invSize
  screen: vec4<f32>,
  // (minU, minV, maxU, maxV) in [0..1] screen UV
  obj_bounds: array<vec4<f32>, ${MOTION_BLUR_MAX_OBJECTS}>,
  // (velU, velV, depthMin, depthMax)
  obj_vel_depth: array<vec4<f32>, ${MOTION_BLUR_MAX_OBJECTS}>,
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

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_color, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let center = textureLoad(t_color, px, 0);
  let d_dims = ${depthDims};
  let center_depth = load_depth(in.uv, d_dims);

  // Camera reprojection velocity in UV space.
  let ndc_curr = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, center_depth, 1.0);
  let wp_h = u_mb.inv_curr_vp * ndc_curr;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
  let prev_clip = u_mb.prev_vp * vec4<f32>(wp, 1.0);
  let prev_ndc = prev_clip.xy / max(abs(prev_clip.w), 1e-5);
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  var vel_uv = select(vec2<f32>(0.0), in.uv - prev_uv, center_depth < 0.99999);

  // Override with moving rigid object screen-space velocity when inside a swept silhouette.
  let obj_count = min(u32(u_mb.params.w + 0.5), ${MOTION_BLUR_MAX_OBJECTS}u);
  var best_speed = length(vel_uv * u_mb.screen.xy);
  for (var i = 0u; i < obj_count; i = i + 1u) {
    let b = u_mb.obj_bounds[i];
    if (in.uv.x >= b.x && in.uv.x <= b.z && in.uv.y >= b.y && in.uv.y <= b.w) {
      let vd = u_mb.obj_vel_depth[i];
      // Accept pixels on the moving surface or background pixels inside its swept wake;
      // reject foreground occluders strictly closer than the moving object.
      if (center_depth >= vd.z - 0.015) {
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
    let same_or_fg = s_depth <= center_depth + 0.02 || center_depth >= 0.9999 || s_depth >= 0.9999;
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
}

const EMPTY_UBO_BYTES = new Uint8Array(MOTION_BLUR_UBO_BYTES);

export const EMPTY_MOTION_BLUR_HANDLES: MotionBlurFrameHandles = Object.freeze({
  shader: 0,
  msaaShader: 0,
  uboBytes: EMPTY_UBO_BYTES,
});

export function packMotionBlurUniform(
  camera: KernelStandardCameraInput,
  mb: KernelStandardMotionBlurInput,
  width: number,
  height: number,
  outF32: Float32Array,
): void {
  outF32.fill(0);
  kernelMat4Invert(camera.viewProj, outF32);
  outF32.set(
    mb.prevViewProj !== undefined && mb.prevViewProj.length >= 16
      ? mb.prevViewProj
      : camera.viewProj,
    16,
  );
  const shutterFrac = Math.max(0, mb.shutterAngle) / 360;
  const targetFps = Math.max(1, mb.targetFps > 0 ? mb.targetFps : 60);
  const dt = Math.max(1 / 240, Math.min(0.1, mb.deltaSeconds > 0 ? mb.deltaSeconds : 1 / 60));
  const velocityScale = Math.min(4, shutterFrac * (1 / Math.max(dt * targetFps, 0.25)));
  const objs = mb.movingObjects ?? [];
  const count = Math.min(objs.length, MOTION_BLUR_MAX_OBJECTS);
  outF32[32] = velocityScale;
  outF32[33] = Math.max(1, mb.maxRadiusPixels);
  outF32[34] = Math.max(4, Math.min(16, Math.round(mb.sampleCount)));
  outF32[35] = count;
  outF32[36] = Math.max(1, width);
  outF32[37] = Math.max(1, height);
  outF32[38] = 1 / Math.max(1, width);
  outF32[39] = 1 / Math.max(1, height);
  const boundsBase = 40;
  const velBase = boundsBase + MOTION_BLUR_MAX_OBJECTS * 4;
  for (let i = 0; i < count; i++) {
    const o = objs[i];
    if (o === undefined) continue;
    const bOff = boundsBase + i * 4;
    outF32[bOff] = o.boundsUv[0];
    outF32[bOff + 1] = o.boundsUv[1];
    outF32[bOff + 2] = o.boundsUv[2];
    outF32[bOff + 3] = o.boundsUv[3];
    const vOff = velBase + i * 4;
    outF32[vOff] = o.velUv[0];
    outF32[vOff + 1] = o.velUv[1];
    outF32[vOff + 2] = o.depthRange[0];
    outF32[vOff + 3] = o.depthRange[1];
  }
}

export class MotionBlurResources {
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private shader: ShaderProgramId | 0 = 0;
  private msaaShader: ShaderProgramId | 0 = 0;
  private readonly uboF32 = new Float32Array(MOTION_BLUR_UBO_FLOATS);
  private readonly uboBytes = new Uint8Array(this.uboF32.buffer);

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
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
    packMotionBlurUniform(camera, mb, width, height, this.uboF32);
    return {
      shader: msaa ? this.shader : shader,
      msaaShader: msaa ? shader : this.msaaShader,
      uboBytes: this.uboBytes,
    };
  }

  resetForRecovery(): void {
    this.shader = 0;
    this.msaaShader = 0;
  }

  dispose(): void {
    if (this.shader !== 0) this.assets.destroyShaderProgram(this.shader);
    if (this.msaaShader !== 0) this.assets.destroyShaderProgram(this.msaaShader);
    this.shader = 0;
    this.msaaShader = 0;
  }
}

export function addMotionBlurPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
): Result<void, KernelError> {
  const src = targets.currentColor;
  const dstRes = builder.createTexture('standard-motion-blur-out', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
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
      const shader =
        frame.sampleCount === 4 ? frame.motionBlur.msaaShader : frame.motionBlur.shader;
      if (bg0 === 0 || shader === 0) return;
      pass.drawFullscreen(shader, bg0 as BindingSetId);
    },
  });
  if (!passRes.ok) return passRes;
  targets.setCurrentColor(dstRes.value);
  return ok(undefined);
}
