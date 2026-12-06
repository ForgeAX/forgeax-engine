// Advanced Water KernelRenderFeature on KernelRenderGraph (R3–R8 parity):
//   - Single-Layer Water (SLW) Beer-Lambert depth absorption & underwater scattering
//   - Waterline meniscus transition band when camera straddles the water surface
//   - Projected dual-layer animated Gerstner/interference caustics on submerged geometry
//   - Shoreline depth-contact & crest foam overlay with wave spectrum modulation
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildWaterAdvancedWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct WaterAdvUniforms {
  inv_view_proj: mat4x4<f32>,
  // xyz: camera world pos, w: waterLevelY
  cam_water: vec4<f32>,
  // xyz: Beer-Lambert absorption rgb, w: elapsedTime
  abs_time: vec4<f32>,
  // xyz: underwater/deep scatter color, w: causticsIntensity
  scatter_caustics: vec4<f32>,
  // x: foamIntensity, y: waveAmplitude, z: waveFrequency, w: meniscusBand
  wave_foam: vec4<f32>,
  // xy: boundsMinXZ, zw: boundsMaxXZ
  bounds_xz: vec4<f32>,
  // xyz: toward-sun dir, w: enabled (1 or 0)
  sun_enabled: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_water: WaterAdvUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};

fn eval_wave_height(xz: vec2<f32>, t: f32, amp: f32, freq: f32) -> f32 {
  let p = xz * freq;
  let w1 = sin(dot(p, vec2<f32>(0.85, 0.52)) * 1.4 + t * 1.6);
  let w2 = sin(dot(p, vec2<f32>(-0.46, 0.89)) * 2.3 - t * 2.1);
  let w3 = sin(dot(p, vec2<f32>(0.29, -0.96)) * 3.7 + t * 2.8);
  return (w1 * 0.5 + w2 * 0.32 + w3 * 0.18) * amp;
}

fn eval_caustics(wp: vec3<f32>, sun_dir: vec3<f32>, t: f32) -> f32 {
  let proj = wp.xz - sun_dir.xz * (wp.y / max(abs(sun_dir.y), 0.25));
  let a = sin(proj.x * 2.7 + t * 1.9 + sin(proj.y * 2.1 - t * 1.3));
  let b = cos(proj.y * 2.9 - t * 1.7 + cos(proj.x * 2.3 + t * 1.5));
  return pow(clamp(0.5 + 0.5 * a * b, 0.0, 1.0), 4.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_water.sun_enabled.w < 0.5) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  let is_sky = depth >= 0.9999;

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, select(depth, 0.999, is_sky), 1.0);
  let wp_h = u_water.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);

  let cam_pos = u_water.cam_water.xyz;
  let water_y = u_water.cam_water.w;
  let t = u_water.abs_time.w;
  let wave_amp = u_water.wave_foam.y;
  let wave_freq = max(u_water.wave_foam.z, 0.01);
  let local_surface_y = water_y + eval_wave_height(wp.xz, t, wave_amp, wave_freq);
  let cam_surface_y = water_y + eval_wave_height(cam_pos.xz, t, wave_amp, wave_freq);

  let inside_bounds =
    wp.x >= u_water.bounds_xz.x && wp.x <= u_water.bounds_xz.z &&
    wp.z >= u_water.bounds_xz.y && wp.z <= u_water.bounds_xz.w;
  let cam_in_bounds =
    cam_pos.x >= u_water.bounds_xz.x && cam_pos.x <= u_water.bounds_xz.z &&
    cam_pos.z >= u_water.bounds_xz.y && cam_pos.z <= u_water.bounds_xz.w;

  var col = base_col.rgb;
  let cam_underwater = cam_in_bounds && (cam_pos.y < cam_surface_y);

  let meniscus_half = max(u_water.wave_foam.w, 0.001);
  let meniscus_dist = abs(cam_pos.y - cam_surface_y);
  let meniscus_uv_y = clamp(0.5 + (cam_pos.y - cam_surface_y) / max(meniscus_half * 2.0, 0.02), 0.0, 1.0);
  if (cam_in_bounds && meniscus_dist < meniscus_half) {
    let band = exp(-pow((in.uv.y - meniscus_uv_y) * 28.0, 2.0));
    col = mix(col, u_water.scatter_caustics.rgb * 1.6 + vec3<f32>(0.25), band * 0.45);
  }

  if (cam_underwater) {
    let ray_dist = select(length(wp - cam_pos), 45.0, is_sky);
    let absorption = max(u_water.abs_time.xyz, vec3<f32>(0.01));
    let trans = exp(-absorption * min(ray_dist, 80.0));
    if (!is_sky && wp.y < local_surface_y && u_water.scatter_caustics.w > 0.001) {
      let depth_below = max(local_surface_y - wp.y, 0.0);
      let caustics = eval_caustics(wp, u_water.sun_enabled.xyz, t);
      let c_atten = exp(-depth_below * 0.14) * u_water.scatter_caustics.w;
      col = col + vec3<f32>(0.65, 0.92, 1.0) * caustics * c_atten;
    }
    col = col * trans + u_water.scatter_caustics.rgb * (vec3<f32>(1.0) - trans);
    return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
  }

  if (!is_sky && inside_bounds && u_water.sun_enabled.w < 1.5) {
    let sub_depth = local_surface_y - wp.y;
    if (sub_depth > 0.0 && sub_depth < 18.0) {
      let trans = exp(-max(u_water.abs_time.xyz, vec3<f32>(0.01)) * sub_depth * 0.65);
      if (u_water.scatter_caustics.w > 0.001) {
        let caustics = eval_caustics(wp, u_water.sun_enabled.xyz, t);
        let c_atten = exp(-sub_depth * 0.25) * u_water.scatter_caustics.w * 0.55;
        col = col + vec3<f32>(0.6, 0.9, 1.0) * caustics * c_atten;
      }
      col = mix(u_water.scatter_caustics.rgb, col, trans);
    }
    if (u_water.wave_foam.x > 0.001) {
      let shore = 1.0 - smoothstep(0.0, 0.35 + wave_amp * 0.8, abs(sub_depth));
      let foam_noise = 0.5 + 0.5 * sin(wp.x * 6.5 + t * 2.2) * cos(wp.z * 6.1 - t * 1.8);
      let foam_w = clamp(shore * (0.45 + 0.55 * foam_noise) * u_water.wave_foam.x, 0.0, 0.85);
      col = mix(col, vec3<f32>(0.92, 0.96, 0.98), foam_w);
    }
  }

  return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
}
`;
}

export interface WaterAdvancedKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface WaterAdvancedRuntimeParams {
  readonly active: boolean;
  readonly waterLevel: number;
  readonly absorptionRgb?: readonly [number, number, number] | undefined;
  readonly scatterColor?: readonly [number, number, number] | undefined;
  readonly causticsIntensity?: number | undefined;
  readonly foamIntensity?: number | undefined;
  readonly waveAmplitude?: number | undefined;
  readonly waveFrequency?: number | undefined;
  readonly meniscusBand?: number | undefined;
  readonly boundsMinXZ?: readonly [number, number] | undefined;
  readonly boundsMaxXZ?: readonly [number, number] | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  /** When true, above-water Beer-Lambert optics and foam are rendered by the SLW water surface mesh, so this pass applies only underwater view attenuation, caustics, and waterline meniscus. */
  readonly aboveWaterSurfaceHandled?: boolean | undefined;
}

export interface WaterAdvancedKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: WaterAdvancedRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates the Advanced Water (SLW underwater absorption, waterline meniscus, animated caustics,
 * and shoreline/crest foam) `KernelRenderFeature` on `KernelRenderGraph`.
 */
export function createWaterAdvancedKernelFeature(
  assets: KernelAssetApi,
  options: WaterAdvancedKernelFeatureOptions = {},
): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.water-advanced';

  const shaderRes = assets.registerShaderProgram({
    code: buildWaterAdvancedWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildWaterAdvancedWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass.msaa`,
  });

  const passShader: ShaderProgramId = shaderRes.value;
  const passMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : passShader;

  const uboF32 = new Float32Array(40);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  let params: WaterAdvancedRuntimeParams = { active: false, waterLevel: 0 };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.optics`, {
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
          uboF32[19] = params.waterLevel;
          const absRgb = params.absorptionRgb ?? [0.42, 0.14, 0.08];
          uboF32[20] = absRgb[0];
          uboF32[21] = absRgb[1];
          uboF32[22] = absRgb[2];
          uboF32[23] = frame.elapsedSeconds ?? 0;
          const scat = params.scatterColor ?? [0.03, 0.16, 0.24];
          uboF32[24] = scat[0];
          uboF32[25] = scat[1];
          uboF32[26] = scat[2];
          uboF32[27] = params.causticsIntensity ?? 0.65;
          uboF32[28] = params.foamIntensity ?? 0.55;
          uboF32[29] = params.waveAmplitude ?? 0.18;
          uboF32[30] = params.waveFrequency ?? 0.35;
          uboF32[31] = params.meniscusBand ?? 0.12;
          const minXZ = params.boundsMinXZ ?? [-1e5, -1e5];
          const maxXZ = params.boundsMaxXZ ?? [1e5, 1e5];
          uboF32[32] = minXZ[0];
          uboF32[33] = minXZ[1];
          uboF32[34] = maxXZ[0];
          uboF32[35] = maxXZ[1];
          const sun = params.sunDirection ?? [0.35, 0.8, 0.45];
          const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
          uboF32[36] = sun[0] / sLen;
          uboF32[37] = sun[1] / sLen;
          uboF32[38] = sun[2] / sLen;
          uboF32[39] = !params.active ? 0.0 : params.aboveWaterSurfaceHandled === true ? 2.0 : 1.0;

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
      params = { active: false, waterLevel: 0 };
    },
  });
}
