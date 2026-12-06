// Procedural Physical Atmosphere Sky KernelRenderFeature on KernelRenderGraph:
//   - Single-scattering Rayleigh + Henyey-Greenstein Mie sky + solar disk + ground hemisphere
//   - Composites strictly onto background pixels (`sceneDepth >= 0.9999`) in linear HDR space
//   - Automatically follows the primary directional light unless `sunDirection` is explicitly set
// Executes identically across Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildAtmosphereSkyWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

struct AtmoUniforms {
  inv_vp: mat4x4<f32>,
  // xyz: camPos, w: turbidity
  cam_turb: vec4<f32>,
  // xyz: sunDir (toward sun), w: sunIntensity
  sun_dir_int: vec4<f32>,
  // rgb: sunColor, w: mieAnisotropy
  sun_col_g: vec4<f32>,
  // rgb: groundColor, w: exposureScale
  ground_exp: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_atmo: AtmoUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};

fn hg_phase(cos_t: f32, g: f32) -> f32 {
  let g2 = g * g;
  let d = max(1.0 + g2 - 2.0 * g * cos_t, 1e-4);
  return (1.0 - g2) / (4.0 * PI * d * sqrt(d));
}

fn eval_atmosphere(rd: vec3<f32>) -> vec3<f32> {
  let sun_dir = normalize(u_atmo.sun_dir_int.xyz);
  let sun_int = max(u_atmo.sun_dir_int.w, 0.0);
  let sun_col = u_atmo.sun_col_g.rgb;
  let turb = clamp(u_atmo.cam_turb.w, 1.0, 10.0);

  let up = clamp(rd.y, -1.0, 1.0);
  let elev = max(up, 0.0);
  let sun_elev = clamp(sun_dir.y, -0.15, 1.0);

  // Optical depth approximation (Chapman-like zenith-to-horizon ramp)
  let air_mass = 1.0 / (elev + 0.14);
  let rayleigh_beta = vec3<f32>(0.055, 0.135, 0.331);
  let mie_beta = vec3<f32>(0.022) * turb;

  let cos_theta = dot(rd, sun_dir);
  let rayleigh_phase = (3.0 / (16.0 * PI)) * (1.0 + cos_theta * cos_theta);
  let mie_phase = hg_phase(cos_theta, clamp(u_atmo.sun_col_g.w, 0.0, 0.96));

  let sun_trans = exp(-rayleigh_beta * (1.0 / (max(sun_elev, 0.05) + 0.18)) * 1.4);
  let horizon_t = pow(1.0 - elev, 3.2);
  let zenith_sky = vec3<f32>(0.10, 0.28, 0.68);
  let horizon_sky = mix(vec3<f32>(0.55, 0.72, 0.90), vec3<f32>(0.92, 0.62, 0.42), clamp(1.0 - sun_elev * 2.0, 0.0, 1.0));
  let base_sky = mix(zenith_sky, horizon_sky, horizon_t) * clamp(sun_elev * 1.8 + 0.25, 0.08, 1.0);

  let scatter = (rayleigh_beta * rayleigh_phase + mie_beta * mie_phase) * min(air_mass, 6.0) * sun_trans * sun_col * sun_int;
  let sun_disk = smoothstep(0.9992, 0.99985, cos_theta) * sun_col * sun_int * 8.0 * sun_trans;

  var sky = (base_sky + scatter + sun_disk) * u_atmo.ground_exp.w;
  if (up < 0.0) {
    let ground_t = smoothstep(0.0, -0.25, up);
    let ground_col = u_atmo.ground_exp.rgb * clamp(sun_elev + 0.25, 0.1, 1.0) * u_atmo.ground_exp.w;
    sky = mix(sky, ground_col, ground_t);
  }
  return max(sky, vec3<f32>(0.0));
}

@fragment
fn atmosphere_background_fs(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let scene_col = textureLoad(t_color, cp, 0);

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth < 0.9999) {
    return scene_col;
  }

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, 1.0, 1.0);
  let wp_h = u_atmo.inv_vp * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
  let rd = normalize(wp - u_atmo.cam_turb.xyz);
  return vec4<f32>(eval_atmosphere(rd), 1.0);
}
`;
}

export interface AtmosphereSkyKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Direction pointing TOWARD the sun. Defaults to the primary directional light in `frame.lights`. */
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
  readonly turbidity?: number | undefined;
  readonly mieAnisotropy?: number | undefined;
  readonly groundColor?: readonly [number, number, number] | undefined;
  readonly exposureScale?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export interface AtmosphereSkyKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setSunDirection(dir: readonly [number, number, number]): void;
  dispose(): void;
}

function resolveSunFromFrame(
  frame: KernelStandardPipelineFrame,
  explicitDir: readonly [number, number, number] | undefined,
  outDir: [number, number, number],
): void {
  if (explicitDir !== undefined) {
    outDir[0] = explicitDir[0];
    outDir[1] = explicitDir[1];
    outDir[2] = explicitDir[2];
    return;
  }
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l?.kind === 'directional' && l.direction !== undefined) {
        outDir[0] = -l.direction[0];
        outDir[1] = -l.direction[1];
        outDir[2] = -l.direction[2];
        return;
      }
    }
  }
  outDir[0] = 0.45;
  outDir[1] = 0.65;
  outDir[2] = 0.6;
}

/**
 * Creates a procedural Rayleigh + Mie physical atmosphere sky `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createAtmosphereSkyKernelFeature(
  assets: KernelAssetApi,
  options: AtmosphereSkyKernelFeatureOptions = {},
): Result<AtmosphereSkyKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.atmosphere-sky';

  const shaderRes = assets.registerShaderProgram({
    code: buildAtmosphereSkyWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'atmosphere_background_fs',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.sky`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildAtmosphereSkyWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'atmosphere_background_fs',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.sky.msaa`,
  });

  const skyShader: ShaderProgramId = shaderRes.value;
  const skyMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : skyShader;

  const uboF32 = new Float32Array(32); // inv_vp(16) + 4*vec4(16)
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const sunDirScratch: [number, number, number] = [0.45, 0.65, 0.6];
  let explicitSunDir = options.sunDirection;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${prefix}.output`, {
        format: hdrFormat,
        ...(targets.sceneScale !== undefined && targets.sceneScale < 0.999
          ? { scale: targets.sceneScale }
          : {}),
      });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${prefix}.sky`, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          resolveSunFromFrame(frame, explicitSunDir, sunDirScratch);
          uboF32.set(invVpScratch, 0);
          uboF32[16] = frame.camera.position[0];
          uboF32[17] = frame.camera.position[1];
          uboF32[18] = frame.camera.position[2];
          uboF32[19] = options.turbidity ?? 2.2;
          uboF32[20] = sunDirScratch[0];
          uboF32[21] = sunDirScratch[1];
          uboF32[22] = sunDirScratch[2];
          uboF32[23] = options.sunIntensity ?? 1.8;
          const sc = options.sunColor ?? [1.0, 0.94, 0.86];
          uboF32[24] = sc[0];
          uboF32[25] = sc[1];
          uboF32[26] = sc[2];
          uboF32[27] = options.mieAnisotropy ?? 0.76;
          const gc = options.groundColor ?? [0.18, 0.16, 0.14];
          uboF32[28] = gc[0];
          uboF32[29] = gc[1];
          uboF32[30] = gc[2];
          uboF32[31] = options.exposureScale ?? 1.0;
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          if (bgId === 0) return;
          pass.drawFullscreen(
            frame.sampleCount === 4 ? skyMsaaShader : skyShader,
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
    setSunDirection(dir) {
      explicitSunDir = dir;
    },
    dispose() {},
  });
}
