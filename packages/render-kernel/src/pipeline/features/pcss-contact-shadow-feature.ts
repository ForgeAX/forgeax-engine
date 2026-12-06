// PCSS Contact Penumbra Shadow KernelRenderFeature on KernelRenderGraph:
//   - Activates when a DirectionalLight selects `pcssMedium` or `pcssHigh` shadow filtering
//   - Marches a depth-space blocker search along the sun direction scaled by `sunSourceRadius`
//     (sin(sourceAngle / 2)) to apply blocker-distance-dependent soft contact penumbra shadowing.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildPcssContactWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct PcssUniforms {
  view_proj: mat4x4<f32>,
  inv_view_proj: mat4x4<f32>,
  // xyz: toward-sun dir, w: sunSourceRadius
  sun_radius: vec4<f32>,
  // x: rayLength, y: thickness, z: intensity, w: enabled (0|1)
  params: vec4<f32>,
  // x: sampleCount, y: penumbraScale, z: 0, w: 0
  quality: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_pcss: PcssUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_pcss.params.w < 0.5 || u_pcss.params.z <= 1e-4) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth >= 0.9999) {
    return base_col;
  }

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_pcss.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);

  let sun_dir = normalize(u_pcss.sun_radius.xyz);
  let ray_len = max(u_pcss.params.x, 0.1);
  let thickness = max(u_pcss.params.y, 0.002);
  let steps = u32(clamp(u_pcss.quality.x, 4.0, 12.0));
  let sun_rad = max(u_pcss.sun_radius.w, 0.002);

  var occluded = 0.0;
  for (var s: u32 = 1u; s <= steps; s = s + 1u) {
    let frac = f32(s) / f32(steps);
    let sample_wp = wp + sun_dir * (frac * ray_len);
    let clip = u_pcss.view_proj * vec4<f32>(sample_wp, 1.0);
    if (clip.w <= 1e-4) {
      break;
    }
    let s_ndc = clip.xyz / clip.w;
    let s_uv = vec2<f32>(s_ndc.x * 0.5 + 0.5, 0.5 - s_ndc.y * 0.5);
    if (s_uv.x < 0.0 || s_uv.x > 1.0 || s_uv.y < 0.0 || s_uv.y > 1.0) {
      break;
    }
    let s_dp = clamp(vec2<i32>(s_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let scene_d = textureLoad(t_depth, s_dp, 0);
    let diff = s_ndc.z - scene_d;
    if (diff > 0.0005 && diff < thickness) {
      // Soft penumbra widens smoothly with blocker distance * sunSourceRadius.
      let penumbra = clamp(1.0 - frac * sun_rad * u_pcss.quality.y, 0.25, 1.0);
      occluded = max(occluded, penumbra * (1.0 - frac * 0.65));
    }
  }

  let atten = 1.0 - clamp(occluded * u_pcss.params.z, 0.0, 0.72);
  return vec4<f32>(base_col.rgb * atten, base_col.a);
}
`;
}

export interface PcssContactShadowKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface PcssContactShadowRuntimeParams {
  readonly active: boolean;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunSourceRadius?: number | undefined;
  readonly rayLength?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly qualityPreset?: 'medium' | 'high' | undefined;
}

export interface PcssContactShadowKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: PcssContactShadowRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates a PCSS blocker-distance contact shadow `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createPcssContactShadowKernelFeature(
  assets: KernelAssetApi,
  options: PcssContactShadowKernelFeatureOptions = {},
): Result<PcssContactShadowKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.pcss-contact';

  const shaderRes = assets.registerShaderProgram({
    code: buildPcssContactWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildPcssContactWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass.msaa`,
  });

  const passShader: ShaderProgramId = shaderRes.value;
  const passMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : passShader;

  const uboF32 = new Float32Array(44);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  let params: PcssContactShadowRuntimeParams = { active: false };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.trace`, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          uboF32.set(frame.camera.viewProj, 0);
          uboF32.set(invVpScratch, 16);
          const sun = params.sunDirection ?? [0.4, 0.8, 0.45];
          const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
          uboF32[32] = sun[0] / sLen;
          uboF32[33] = sun[1] / sLen;
          uboF32[34] = sun[2] / sLen;
          uboF32[35] = params.sunSourceRadius ?? 0.005;
          uboF32[36] = params.rayLength ?? 1.25;
          uboF32[37] = params.thickness ?? 0.025;
          uboF32[38] = params.intensity ?? 0.55;
          uboF32[39] = params.active ? 1.0 : 0.0;
          const isHigh = params.qualityPreset === 'high';
          uboF32[40] = isHigh ? 10.0 : 6.0;
          uboF32[41] = isHigh ? 32.0 : 20.0;
          uboF32[42] = 0;
          uboF32[43] = 0;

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
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false };
    },
  });
}
