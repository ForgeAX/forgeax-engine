// Volumetric Cloud Layer KernelRenderFeature on KernelRenderGraph:
//   - Raymarches a planetary altitude shell [bottomMeters, bottomMeters + thicknessMeters]
//   - Dual-lobe Henyey-Greenstein phase function + multi-scattering Beer-Powder lighting
//   - Respects scene depth occlusion, windOffsetMeters, coverageBias, and extinction
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildVolumetricCloudWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
const CLOUD_PI: f32 = 3.14159265359;

struct CloudUniforms {
  inv_view_proj: mat4x4<f32>,
  // xyz: camera pos, w: bottomMeters
  cam_bottom: vec4<f32>,
  // x: thicknessMeters, y: extinction, z: coverageBias, w: stopTransmittance
  shell_params: vec4<f32>,
  // xyz: windOffsetMeters, w: enabled
  wind_enabled: vec4<f32>,
  // xyz: toward-sun dir, w: sunIntensity
  sun_dir_int: vec4<f32>,
  // xyz: sunColor, w: phaseG
  sun_col_g: vec4<f32>,
  // x: phaseG2, y: phaseBlend, z: msContribution, w: msOcclusion
  phase_ms: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_cloud: CloudUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};

fn hash31(p: vec3<f32>) -> f32 {
  let q = fract(p * vec3<f32>(0.1031, 0.1030, 0.0973));
  let r = q + dot(q, q.yzx + 33.33);
  return fract((r.x + r.y) * r.z);
}

fn value_noise(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n000 = hash31(i + vec3<f32>(0.0, 0.0, 0.0));
  let n100 = hash31(i + vec3<f32>(1.0, 0.0, 0.0));
  let n010 = hash31(i + vec3<f32>(0.0, 1.0, 0.0));
  let n110 = hash31(i + vec3<f32>(1.0, 1.0, 0.0));
  let n001 = hash31(i + vec3<f32>(0.0, 0.0, 1.0));
  let n101 = hash31(i + vec3<f32>(1.0, 0.0, 1.0));
  let n011 = hash31(i + vec3<f32>(0.0, 1.0, 1.0));
  let n111 = hash31(i + vec3<f32>(1.0, 1.0, 1.0));
  let x00 = mix(n000, n100, u.x);
  let x10 = mix(n010, n110, u.x);
  let x01 = mix(n001, n101, u.x);
  let x11 = mix(n011, n111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn fbm_cloud(p: vec3<f32>) -> f32 {
  var sum = 0.0;
  var amp = 0.52;
  var freq = 1.0;
  for (var i: u32 = 0u; i < 4u; i = i + 1u) {
    sum = sum + value_noise(p * freq) * amp;
    freq = freq * 2.04;
    amp = amp * 0.48;
  }
  return sum;
}

fn hg_phase(cos_t: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_t, 1e-3);
  return (1.0 - g2) / (4.0 * CLOUD_PI * denom * sqrt(denom));
}

fn cloud_density(pos: vec3<f32>) -> f32 {
  let bottom = u_cloud.cam_bottom.w;
  let thick = max(u_cloud.shell_params.x, 1.0);
  let h = (pos.y - bottom) / thick;
  if (h <= 0.0 || h >= 1.0) {
    return 0.0;
  }
  let height_grad = smoothstep(0.0, 0.2, h) * (1.0 - smoothstep(0.65, 1.0, h));
  let scale = 1.0 / max(thick * 0.45, 50.0);
  let sample_p = (pos + u_cloud.wind_enabled.xyz) * scale;
  let base_n = fbm_cloud(sample_p);
  let threshold = clamp(0.46 - u_cloud.shell_params.z * 0.35, 0.05, 0.85);
  let cov = smoothstep(threshold, min(threshold + 0.32, 0.99), base_n);
  return cov * height_grad;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_cloud.wind_enabled.w < 0.5) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth < 0.9999) {
    return base_col;
  }

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, 1.0, 1.0);
  let wp_h = u_cloud.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
  let ro = u_cloud.cam_bottom.xyz;
  let rd = normalize(wp - ro);
  if (rd.y <= 0.015) {
    return base_col;
  }

  let bottom = u_cloud.cam_bottom.w;
  let thick = max(u_cloud.shell_params.x, 1.0);
  let top = bottom + thick;
  let t0 = max((bottom - ro.y) / rd.y, 0.0);
  let t1 = max((top - ro.y) / rd.y, t0);
  let march_len = min(t1 - t0, 120000.0);
  if (march_len <= 1.0) {
    return base_col;
  }

  let steps: u32 = 16u;
  let dt = march_len / f32(steps);
  let sigma = max(u_cloud.shell_params.y, 1e-5);
  let stop_t = clamp(u_cloud.shell_params.w, 0.001, 0.25);

  let sun_dir = normalize(u_cloud.sun_dir_int.xyz);
  let cos_t = dot(rd, sun_dir);
  let phase = mix(
    hg_phase(cos_t, u_cloud.sun_col_g.w),
    hg_phase(cos_t, u_cloud.phase_ms.x),
    clamp(u_cloud.phase_ms.y, 0.0, 1.0),
  );
  let sun_rad = u_cloud.sun_col_g.rgb * u_cloud.sun_dir_int.w;
  let sky_ambient = vec3<f32>(0.32, 0.42, 0.58) * max(u_cloud.sun_dir_int.w * 0.22, 0.15);

  var transmittance = 1.0;
  var scattered = vec3<f32>(0.0);
  for (var s: u32 = 0u; s < steps; s = s + 1u) {
    let t = t0 + (f32(s) + 0.5) * dt;
    let p = ro + rd * t;
    let dens = cloud_density(p);
    if (dens > 1e-4) {
      let ext = dens * sigma;
      // 2-tap sun self-shadow along sun_dir.
      let shadow_d =
        cloud_density(p + sun_dir * (thick * 0.12)) * 0.5 +
        cloud_density(p + sun_dir * (thick * 0.28)) * 0.5;
      let od_sun = shadow_d * sigma * (thick * 0.28);
      let beer = exp(-od_sun);
      let ms_beer = exp(-od_sun * max(u_cloud.phase_ms.w, 0.15)) * u_cloud.phase_ms.z;
      let light = sun_rad * (beer * phase + ms_beer * 0.25) + sky_ambient;
      let step_t = exp(-ext * dt);
      let integ = (1.0 - step_t) * light;
      scattered = scattered + transmittance * integ;
      transmittance = transmittance * step_t;
      if (transmittance < stop_t) {
        break;
      }
    }
  }

  let out_rgb = base_col.rgb * transmittance + scattered;
  return vec4<f32>(max(out_rgb, vec3<f32>(0.0)), base_col.a);
}
`;
}

export interface VolumetricCloudKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface VolumetricCloudRuntimeParams {
  readonly active: boolean;
  readonly bottomMeters?: number | undefined;
  readonly thicknessMeters?: number | undefined;
  readonly extinction?: number | undefined;
  readonly coverageBias?: number | undefined;
  readonly stopTransmittance?: number | undefined;
  readonly windOffsetMeters?: readonly [number, number, number] | undefined;
  readonly phaseG?: number | undefined;
  readonly phaseG2?: number | undefined;
  readonly phaseBlend?: number | undefined;
  readonly msContribution?: number | undefined;
  readonly msOcclusion?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
}

export interface VolumetricCloudKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: VolumetricCloudRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates a Volumetric Cloud Layer `KernelRenderFeature` over `KernelRenderGraph` matching
 * ECS `VolumetricCloudLayer` parameters.
 */
export function createVolumetricCloudKernelFeature(
  assets: KernelAssetApi,
  options: VolumetricCloudKernelFeatureOptions = {},
): Result<VolumetricCloudKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.volumetric-cloud';

  const shaderRes = assets.registerShaderProgram({
    code: buildVolumetricCloudWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.march`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildVolumetricCloudWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.march.msaa`,
  });

  const passShader: ShaderProgramId = shaderRes.value;
  const passMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : passShader;

  const uboF32 = new Float32Array(40);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  let params: VolumetricCloudRuntimeParams = { active: false };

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
      const passRes = builder.addRasterPass(`${featureName}.march`, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          uboF32.set(invVpScratch, 0);
          uboF32[16] = frame.camera.position[0];
          uboF32[17] = frame.camera.position[1];
          uboF32[18] = frame.camera.position[2];
          uboF32[19] = params.bottomMeters ?? 1500;
          uboF32[20] = params.thicknessMeters ?? 4000;
          uboF32[21] = params.extinction ?? 0.0012;
          uboF32[22] = params.coverageBias ?? 0.15;
          uboF32[23] = params.stopTransmittance ?? 0.005;
          const wind = params.windOffsetMeters ?? [0, 0, 0];
          uboF32[24] = wind[0];
          uboF32[25] = wind[1];
          uboF32[26] = wind[2];
          uboF32[27] = params.active ? 1.0 : 0.0;
          const sun = params.sunDirection ?? [0.4, 0.75, -0.5];
          const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
          uboF32[28] = sun[0] / sLen;
          uboF32[29] = sun[1] / sLen;
          uboF32[30] = sun[2] / sLen;
          uboF32[31] = params.sunIntensity ?? 2.5;
          const sc = params.sunColor ?? [1, 0.97, 0.92];
          uboF32[32] = sc[0];
          uboF32[33] = sc[1];
          uboF32[34] = sc[2];
          uboF32[35] = params.phaseG ?? 0.35;
          uboF32[36] = params.phaseG2 ?? -0.2;
          uboF32[37] = params.phaseBlend ?? 0.25;
          uboF32[38] = params.msContribution ?? 0.5;
          uboF32[39] = params.msOcclusion ?? 0.5;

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
