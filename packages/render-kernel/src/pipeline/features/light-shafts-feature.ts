// Screen-Space Sun Light Shafts (God Rays) KernelRenderFeature on KernelRenderGraph:
//   - Projects the primary directional light sun into screen UV space.
//   - Leaves pixels beyond `falloffRadius` (in screen-height units) strictly unchanged.
//   - Inside `falloffRadius`, performs radial occlusion-weighted sky marching toward the
//     projected sun using Forward-Z [0, 1] `sceneDepth` (`sampleCount: 1` or `4`) and
//     adds quadratic-falloff linear HDR shaft radiance before tonemap/bloom.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildLightShaftsWgsl(msaa: boolean): string {
  const depthDecl = msaa
    ? '@group(0) @binding(2) var t_depth: texture_depth_multisampled_2d;'
    : '@group(0) @binding(2) var t_depth: texture_depth_2d;';
  const loadDepth = msaa ? 'textureLoad(t_depth, px, 0)' : 'textureLoad(t_depth, px, 0)';

  return /* wgsl */ `
struct LightShaftsUniforms {
  inv_view_proj: mat4x4<f32>,
  // x: sunU, y: sunV, z: aspect (w/h), w: active_and_visible (0|1)
  sun_uv: vec4<f32>,
  // x: intensity, y: threshold, z: maxBrightness, w: falloffRadius
  params0: vec4<f32>,
  // x: occlusionDepthRange, y: samples, z: width, w: height
  params1: vec4<f32>,
  // xyz: tint, w: pad
  tint: vec4<f32>,
  // xyz: camPos, w: pad
  cam_pos: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u: LightShaftsUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
${depthDecl}

fn is_unoccluded(uv: vec2<f32>, dim: vec2<i32>) -> bool {
  let px = clamp(vec2<i32>(uv * vec2<f32>(dim)), vec2<i32>(0), dim - vec2<i32>(1));
  let d = ${loadDepth};
  if (d >= 0.9995) {
    return true;
  }
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let wp = u.inv_view_proj * ndc;
  if (abs(wp.w) <= 1e-6) {
    return true;
  }
  let dist = length(wp.xyz / wp.w - u.cam_pos.xyz);
  return dist >= u.params1.x;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dim = vec2<i32>(textureDimensions(t_color));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dim)), vec2<i32>(0), dim - vec2<i32>(1));
  let base = textureLoad(t_color, px, 0);
  if (u.sun_uv.w < 0.5 || u.params0.x <= 0.0 || u.params0.z <= 0.0) {
    return base;
  }

  let delta = vec2<f32>((in.uv.x - u.sun_uv.x) * u.sun_uv.z, in.uv.y - u.sun_uv.y);
  let dist = length(delta);
  let radius = max(u.params0.w, 0.05);
  if (dist >= radius) {
    return base;
  }

  let taps = clamp(i32(u.params1.y + 0.5), 4, 64);
  let inv_taps = 1.0 / f32(taps);
  var accum = vec3<f32>(0.0);
  var weight_sum = 0.0;
  var decay = 1.0;

  for (var i = 0; i < 64; i = i + 1) {
    if (i >= taps) {
      break;
    }
    let t = (f32(i) + 0.5) * inv_taps;
    let tap_uv = mix(in.uv, u.sun_uv.xy, t * 0.85);
    if (tap_uv.x >= 0.0 && tap_uv.x <= 1.0 && tap_uv.y >= 0.0 && tap_uv.y <= 1.0) {
      if (is_unoccluded(tap_uv, dim)) {
        let tap_px = clamp(vec2<i32>(tap_uv * vec2<f32>(dim)), vec2<i32>(0), dim - vec2<i32>(1));
        let tap_col = textureLoad(t_color, tap_px, 0).rgb;
        let lum = dot(tap_col, vec3<f32>(0.2126, 0.7152, 0.0722));
        let excess = min(max(lum - u.params0.y, 0.0), u.params0.z);
        let scale = select(0.0, excess / max(lum, 1e-4), lum > 1e-4);
        accum = accum + tap_col * scale * decay;
      }
      weight_sum = weight_sum + decay;
    }
    decay = decay * 0.94;
  }

  let falloff_t = 1.0 - dist / radius;
  let radial = falloff_t * falloff_t;
  let shaft = (accum / max(weight_sum, 1e-4)) * radial * u.params0.x * u.tint.rgb;
  return vec4<f32>(base.rgb + shaft, base.a);
}
`;
}

export interface LightShaftsKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface LightShaftsRuntimeParams {
  readonly active: boolean;
  /** Normalized direction TOWARD the sun (`-DirectionalLight.direction`). */
  readonly towardSun?: readonly [number, number, number] | undefined;
  readonly intensity?: number | undefined;
  readonly threshold?: number | undefined;
  readonly maxBrightness?: number | undefined;
  readonly falloffRadius?: number | undefined;
  readonly occlusionDepthRange?: number | undefined;
  readonly samples?: number | undefined;
  readonly tint?: readonly [number, number, number] | undefined;
}

export interface LightShaftsKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: LightShaftsRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates a Screen-Space Sun Light Shafts `KernelRenderFeature` over `KernelRenderGraph`.
 * Defaults to feature/pass name `'standard-light-shafts'` for runtime contract parity.
 */
export function createLightShaftsKernelFeature(
  assets: KernelAssetApi,
  options: LightShaftsKernelFeatureOptions = {},
): Result<LightShaftsKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'standard-light-shafts';

  const shaderRes = assets.registerShaderProgram({
    code: buildLightShaftsWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass`,
  });
  if (!shaderRes.ok) return shaderRes;

  const msaaShaderRes = assets.registerShaderProgram({
    code: buildLightShaftsWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass.msaa`,
  });
  if (!msaaShaderRes.ok) {
    assets.destroyShaderProgram(shaderRes.value);
    return msaaShaderRes;
  }

  const passShader: ShaderProgramId = shaderRes.value;
  const passMsaaShader: ShaderProgramId = msaaShaderRes.value;

  const state = {
    active: options.enabled ?? true,
    towardSun: [-0.35, 0.3, -0.89] as [number, number, number],
    intensity: 2.0,
    threshold: 0.1,
    maxBrightness: 1.0,
    falloffRadius: 0.6,
    occlusionDepthRange: 1000.0,
    samples: 16,
    tint: [1, 1, 1] as [number, number, number],
  };

  // 16 (invViewProj) + 5 * 4 = 36 floats = 144 bytes (16-byte aligned).
  const uboF32 = new Float32Array(36);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const depthView = targets.sceneDepth;
      if (depthView === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(featureName, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const vp = frame.camera.viewProj;
          kernelMat4Invert(vp, invVpScratch);
          uboF32.set(invVpScratch, 0);

          const cx = frame.camera.position[0];
          const cy = frame.camera.position[1];
          const cz = frame.camera.position[2];
          const sx = cx + state.towardSun[0] * 1000;
          const sy = cy + state.towardSun[1] * 1000;
          const sz = cz + state.towardSun[2] * 1000;
          const clipX =
            Number(vp[0]) * sx + Number(vp[4]) * sy + Number(vp[8]) * sz + Number(vp[12]);
          const clipY =
            Number(vp[1]) * sx + Number(vp[5]) * sy + Number(vp[9]) * sz + Number(vp[13]);
          const clipW =
            Number(vp[3]) * sx + Number(vp[7]) * sy + Number(vp[11]) * sz + Number(vp[15]);
          const visible = state.active && clipW > 1e-4;
          const sunU = visible ? 0.5 + 0.5 * (clipX / clipW) : -10;
          const sunV = visible ? 0.5 - 0.5 * (clipY / clipW) : -10;
          const aspect = Math.max(frame.width, 1) / Math.max(frame.height, 1);

          uboF32[16] = sunU;
          uboF32[17] = sunV;
          uboF32[18] = aspect;
          uboF32[19] = visible ? 1.0 : 0.0;
          uboF32[20] = state.intensity;
          uboF32[21] = state.threshold;
          uboF32[22] = state.maxBrightness;
          uboF32[23] = state.falloffRadius;
          uboF32[24] = state.occlusionDepthRange;
          uboF32[25] = state.samples;
          uboF32[26] = frame.width;
          uboF32[27] = frame.height;
          uboF32[28] = state.tint[0];
          uboF32[29] = state.tint[1];
          uboF32[30] = state.tint[2];
          uboF32[31] = 0;
          uboF32[32] = cx;
          uboF32[33] = cy;
          uboF32[34] = cz;
          uboF32[35] = 0;

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            frame.sampleCount === 4 ? passMsaaShader : passShader,
            bgId as BindingSetId,
          );
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(params) {
      state.active = params.active;
      if (params.towardSun !== undefined) {
        const len = Math.hypot(params.towardSun[0], params.towardSun[1], params.towardSun[2]) || 1;
        state.towardSun = [
          params.towardSun[0] / len,
          params.towardSun[1] / len,
          params.towardSun[2] / len,
        ];
      }
      if (params.intensity !== undefined) state.intensity = params.intensity;
      if (params.threshold !== undefined) state.threshold = params.threshold;
      if (params.maxBrightness !== undefined) state.maxBrightness = params.maxBrightness;
      if (params.falloffRadius !== undefined) state.falloffRadius = params.falloffRadius;
      if (params.occlusionDepthRange !== undefined) {
        state.occlusionDepthRange = params.occlusionDepthRange;
      }
      if (params.samples !== undefined) state.samples = params.samples;
      if (params.tint !== undefined) {
        state.tint = [params.tint[0], params.tint[1], params.tint[2]];
      }
    },
    dispose() {
      assets.destroyShaderProgram(passShader);
      assets.destroyShaderProgram(passMsaaShader);
    },
  });
}
