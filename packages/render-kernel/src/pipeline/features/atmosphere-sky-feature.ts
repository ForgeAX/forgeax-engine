// Procedural & Physical Spherical Atmosphere Sky KernelRenderFeature on KernelRenderGraph:
//   - Supports both normalized procedural Preetham-like sky and SI spherical Rayleigh/Mie/Ozone sky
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
const PI: f32 = 3.141592653589793;
const SUN_DISC_PEAK: f32 = 100.0;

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
  // x: sunAngularRadius, y: isPhysical (0|1), z: bottomRadiusKm, w: atmosphereHeightKm
  sun_disk_params: vec4<f32>,
  // rgb: rayleighScattering (km^-1), w: rayleighScaleHeightKm
  rayleigh_params: vec4<f32>,
  // x: mieScattering (km^-1), y: mieAbsorption (km^-1), z: mieScaleHeightKm, w: multipleScattering
  mie_params: vec4<f32>,
  // rgb: ozoneAbsorption (km^-1), w: absorptionPeakHeightKm
  ozone_params: vec4<f32>,
  // x: absorptionHalfWidthKm, yzw: reserved
  ozone_extra: vec4<f32>,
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

fn rayleigh_phase_fn(mu: f32) -> f32 {
  return 3.0 * (1.0 + mu * mu) / (16.0 * PI);
}

fn atmo_sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2<f32>(-1.0);
  }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}

struct MediumSample {
  extinction: vec3<f32>,
  rayleigh: vec3<f32>,
  mie: vec3<f32>,
};

fn sample_physical_medium(p: vec3<f32>) -> MediumSample {
  let bottom_r = max(u_atmo.sun_disk_params.z, 1.0);
  let h = max(length(p) - bottom_r, 0.0);
  let hr = max(u_atmo.rayleigh_params.w, 1e-3);
  let hm = max(u_atmo.mie_params.z, 1e-3);
  let r = u_atmo.rayleigh_params.xyz * exp(-h / hr);
  let dm = exp(-h / hm);
  let s = vec3<f32>(u_atmo.mie_params.x * dm);
  let hw = max(u_atmo.ozone_extra.x, 1e-3);
  let oz = u_atmo.ozone_params.xyz * max(0.0, 1.0 - abs(h - u_atmo.ozone_params.w) / hw);
  let ext = r + s + vec3<f32>(u_atmo.mie_params.y * dm) + oz;
  return MediumSample(ext, r, s);
}

fn eval_segment_integral(ext: vec3<f32>, dist: f32) -> vec3<f32> {
  let x = ext * dist;
  let reg = (vec3<f32>(1.0) - exp(-x)) / max(ext, vec3<f32>(1e-20));
  return select(reg, dist * (vec3<f32>(1.0) - x * 0.5 + x * x / 6.0), x < vec3<f32>(0.001));
}

fn eval_solar_transmittance(p: vec3<f32>, sun_dir: vec3<f32>) -> vec3<f32> {
  let bottom_r = max(u_atmo.sun_disk_params.z, 1.0);
  let top_r = bottom_r + max(u_atmo.sun_disk_params.w, 0.1);
  let g_hit = atmo_sphere_hit(p, sun_dir, bottom_r);
  if (g_hit.x > 0.0 && g_hit.y > 0.0) {
    return vec3<f32>(0.0);
  }
  let t_hit = atmo_sphere_hit(p, sun_dir, top_r);
  if (t_hit.y <= 0.0) {
    return vec3<f32>(1.0);
  }
  let seg_len = max(t_hit.y - max(t_hit.x, 0.0), 0.0);
  let start_t = max(t_hit.x, 0.0);
  let steps: u32 = 6u;
  let ds = seg_len / f32(steps);
  var tau = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < steps; i = i + 1u) {
    let sp = p + sun_dir * (start_t + (f32(i) + 0.5) * ds);
    tau = tau + sample_physical_medium(sp).extinction * ds;
  }
  return exp(-tau);
}

fn sun_luminance_vec(light: vec3<f32>) -> vec3<f32> {
  if (light.r == light.g && light.g == light.b) {
    return light;
  }
  return vec3<f32>(dot(light, vec3<f32>(0.2126, 0.7152, 0.0722)));
}

fn eval_physical_atmosphere(rd: vec3<f32>) -> vec3<f32> {
  let sun_dir = normalize(u_atmo.sun_dir_int.xyz);
  let sun_int = max(u_atmo.sun_dir_int.w, 0.0);
  let light_color = u_atmo.sun_col_g.rgb * sun_int;
  let sky_irradiance = sun_luminance_vec(light_color);

  let bottom_r = max(u_atmo.sun_disk_params.z, 1.0);
  let atm_h = max(u_atmo.sun_disk_params.w, 0.1);
  let top_r = bottom_r + atm_h;

  var origin = u_atmo.cam_turb.xyz * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(vec3<f32>(0.0, bottom_r + 0.001, 0.0), origin * ((bottom_r + 0.001) / orig_len), orig_len > 1e-4);
  }

  let top = atmo_sphere_hit(origin, rd, top_r);
  var radiance = vec3<f32>(0.0);
  if (top.y > 0.0) {
    let t_start = max(top.x, 0.0);
    var t_end = min(top.y, 1e7);
    let ground = atmo_sphere_hit(origin, rd, bottom_r);
    if (ground.x >= 0.0) {
      t_end = min(t_end, ground.x);
    }
    let seg_len = max(t_end - t_start, 0.0);
    if (seg_len > 0.0) {
      let mu = dot(rd, sun_dir);
      let phase_r = rayleigh_phase_fn(mu);
      let phase_m = hg_phase(mu, clamp(u_atmo.sun_col_g.w, -0.95, 0.99));
      let ms_scale = max(u_atmo.mie_params.w, 0.0);
      let ground_alb = u_atmo.ground_exp.rgb;
      let count: u32 = 24u;
      var tr = vec3<f32>(1.0);
      for (var i: u32 = 0u; i < count; i = i + 1u) {
        let f0 = f32(i) / f32(count);
        let f1 = f32(i + 1u) / f32(count);
        let b0 = f0 * f0 * seg_len;
        let b1 = f1 * f1 * seg_len;
        let step = b1 - b0;
        let p = origin + rd * (t_start + b0 + step * 0.5);
        let med = sample_physical_medium(p);
        let solar = eval_solar_transmittance(p, sun_dir);
        let sun_zenith = dot(normalize(p), sun_dir);
        let ms_approx = ms_scale * solar * (vec3<f32>(0.06) + ground_alb * max(sun_zenith, 0.0) / PI) * (1.0 / (4.0 * PI));
        let source = sky_irradiance * (solar * (med.rayleigh * phase_r + med.mie * phase_m) + ms_approx * (med.rayleigh + med.mie));
        radiance = radiance + tr * source * eval_segment_integral(med.extinction, step);
        tr = tr * exp(-med.extinction * step);
      }
    }
  }

  let disk_r = max(u_atmo.sun_disk_params.x, 0.0);
  let ground_hit = atmo_sphere_hit(origin, rd, bottom_r);
  if (disk_r > 1e-6 && ground_hit.x < 0.0) {
    let angle = acos(clamp(dot(rd, sun_dir), -1.0, 1.0));
    let aa = max(disk_r * 0.04, 1e-4);
    let edge = 1.0 - smoothstep(disk_r - aa, disk_r + aa, angle);
    if (edge > 0.0) {
      let solid_angle = 4.0 * PI * pow(sin(disk_r * 0.5), 2.0);
      let peak = min(1.0 / max(solid_angle, 1e-12), SUN_DISC_PEAK);
      radiance = radiance + light_color * eval_solar_transmittance(origin, rd) * edge * peak;
    }
  }

  return clamp(radiance * u_atmo.ground_exp.w, vec3<f32>(0.0), vec3<f32>(65504.0));
}

fn eval_procedural_atmosphere(rd: vec3<f32>) -> vec3<f32> {
  let sun_dir = normalize(u_atmo.sun_dir_int.xyz);
  let sun_int = max(u_atmo.sun_dir_int.w, 0.0);
  let sun_col = u_atmo.sun_col_g.rgb;
  let turb = clamp(u_atmo.cam_turb.w, 1.0, 10.0);

  let up = clamp(rd.y, -1.0, 1.0);
  let elev = max(up, 0.0);
  let sun_elev = clamp(sun_dir.y, -0.15, 1.0);

  let air_mass = 1.0 / (elev + 0.14);
  let rayleigh_beta = vec3<f32>(0.055, 0.135, 0.331);
  let mie_beta = vec3<f32>(0.022) * turb;

  let cos_theta = dot(rd, sun_dir);
  let rayleigh_phase = (3.0 / (16.0 * PI)) * (1.0 + cos_theta * cos_theta);
  let mie_phase = hg_phase(cos_theta, clamp(u_atmo.sun_col_g.w, -0.95, 0.96));

  let sun_trans = exp(-rayleigh_beta * (1.0 / (max(sun_elev, 0.05) + 0.18)) * 1.4);
  let horizon_t = pow(1.0 - elev, 3.2);
  let zenith_sky = vec3<f32>(0.10, 0.28, 0.68);
  let horizon_sky = mix(vec3<f32>(0.55, 0.72, 0.90), vec3<f32>(0.92, 0.62, 0.42), clamp(1.0 - sun_elev * 2.0, 0.0, 1.0));
  let base_sky = mix(zenith_sky, horizon_sky, horizon_t) * clamp(sun_elev * 1.8 + 0.25, 0.08, 1.0);

  let scatter = (rayleigh_beta * rayleigh_phase + mie_beta * mie_phase) * min(air_mass, 6.0) * sun_trans * sun_col * sun_int;
  let disk_r = max(u_atmo.sun_disk_params.x, 0.0);
  var sun_disk = vec3<f32>(0.0);
  if (disk_r > 1e-6) {
    let cos_outer = cos(min(disk_r * 1.25, PI));
    let cos_inner = cos(min(disk_r * 0.65, PI));
    sun_disk = smoothstep(cos_outer, max(cos_inner, cos_outer + 1e-6), cos_theta) * sun_col * sun_int * 8.0 * sun_trans;
  }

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
  if (u_atmo.sun_disk_params.y >= 0.5) {
    return vec4<f32>(eval_physical_atmosphere(rd), 1.0);
  }
  return vec4<f32>(eval_procedural_atmosphere(rd), 1.0);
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
  readonly sunAngularRadius?: number | undefined;
  readonly physical?: boolean | undefined;
  readonly planetRadius?: number | undefined;
  readonly atmosphereHeight?: number | undefined;
  readonly rayleighScattering?: readonly [number, number, number] | undefined;
  readonly rayleighScaleHeight?: number | undefined;
  readonly mieScattering?: number | undefined;
  readonly mieAbsorption?: number | undefined;
  readonly mieScaleHeight?: number | undefined;
  readonly absorption?: readonly [number, number, number] | undefined;
  readonly absorptionPeakHeight?: number | undefined;
  readonly absorptionHalfWidth?: number | undefined;
  readonly multipleScattering?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export type AtmosphereSkyRuntimeParams = Partial<
  Omit<AtmosphereSkyKernelFeatureOptions, 'name' | 'stage' | 'hdrFormat' | 'enabled'>
>;

export interface AtmosphereSkyKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setSunDirection(dir: readonly [number, number, number]): void;
  setParams(params: AtmosphereSkyRuntimeParams): void;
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

interface AtmosphereMutableState {
  explicitSunDir: readonly [number, number, number] | undefined;
  sunColor: readonly [number, number, number];
  sunIntensity: number;
  turbidity: number;
  mieAnisotropy: number;
  groundColor: readonly [number, number, number];
  exposureScale: number;
  sunAngularRadius: number;
  physical: boolean;
  planetRadius: number;
  atmosphereHeight: number;
  rayleighScattering: readonly [number, number, number];
  rayleighScaleHeight: number;
  mieScattering: number;
  mieAbsorption: number;
  mieScaleHeight: number;
  absorption: readonly [number, number, number];
  absorptionPeakHeight: number;
  absorptionHalfWidth: number;
  multipleScattering: number;
}

function createInitialAtmosphereState(
  options: AtmosphereSkyKernelFeatureOptions,
): AtmosphereMutableState {
  return {
    explicitSunDir: options.sunDirection,
    sunColor: options.sunColor ?? [1.0, 0.94, 0.86],
    sunIntensity: options.sunIntensity ?? 1.8,
    turbidity: options.turbidity ?? 2.2,
    mieAnisotropy: options.mieAnisotropy ?? 0.76,
    groundColor: options.groundColor ?? [0.18, 0.16, 0.14],
    exposureScale: options.exposureScale ?? 1.0,
    sunAngularRadius: options.sunAngularRadius ?? 0.03,
    physical: options.physical === true,
    planetRadius: options.planetRadius ?? 6_360_000,
    atmosphereHeight: options.atmosphereHeight ?? 60_000,
    rayleighScattering: options.rayleighScattering ?? [5.802e-6, 13.558e-6, 33.1e-6],
    rayleighScaleHeight: options.rayleighScaleHeight ?? 8_000,
    mieScattering: options.mieScattering ?? 3.996e-6,
    mieAbsorption: options.mieAbsorption ?? 0.444e-6,
    mieScaleHeight: options.mieScaleHeight ?? 1_200,
    absorption: options.absorption ?? [0.65e-6, 1.881e-6, 0.085e-6],
    absorptionPeakHeight: options.absorptionPeakHeight ?? 25_000,
    absorptionHalfWidth: options.absorptionHalfWidth ?? 15_000,
    multipleScattering: options.multipleScattering ?? 1,
  };
}

function applySunAndSurfaceParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.sunDirection !== undefined) state.explicitSunDir = p.sunDirection;
  if (p.sunColor !== undefined) state.sunColor = p.sunColor;
  if (p.sunIntensity !== undefined) state.sunIntensity = p.sunIntensity;
  if (p.turbidity !== undefined) state.turbidity = p.turbidity;
  if (p.mieAnisotropy !== undefined) state.mieAnisotropy = p.mieAnisotropy;
  if (p.groundColor !== undefined) state.groundColor = p.groundColor;
  if (p.exposureScale !== undefined) state.exposureScale = p.exposureScale;
  if (p.sunAngularRadius !== undefined) state.sunAngularRadius = p.sunAngularRadius;
}

function applyMediumOpticsParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.physical !== undefined) state.physical = p.physical;
  if (p.planetRadius !== undefined) state.planetRadius = p.planetRadius;
  if (p.atmosphereHeight !== undefined) state.atmosphereHeight = p.atmosphereHeight;
  if (p.rayleighScattering !== undefined) state.rayleighScattering = p.rayleighScattering;
  if (p.rayleighScaleHeight !== undefined) state.rayleighScaleHeight = p.rayleighScaleHeight;
  if (p.mieScattering !== undefined) state.mieScattering = p.mieScattering;
  if (p.mieAbsorption !== undefined) state.mieAbsorption = p.mieAbsorption;
  if (p.mieScaleHeight !== undefined) state.mieScaleHeight = p.mieScaleHeight;
  if (p.absorption !== undefined) state.absorption = p.absorption;
  if (p.absorptionPeakHeight !== undefined) state.absorptionPeakHeight = p.absorptionPeakHeight;
  if (p.absorptionHalfWidth !== undefined) state.absorptionHalfWidth = p.absorptionHalfWidth;
  if (p.multipleScattering !== undefined) state.multipleScattering = p.multipleScattering;
}

function packAtmosphereUniforms(
  uboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  invVpScratch: Float32Array,
  sunDirScratch: [number, number, number],
): void {
  kernelMat4Invert(frame.camera.viewProj, invVpScratch);
  resolveSunFromFrame(frame, state.explicitSunDir, sunDirScratch);
  uboF32.set(invVpScratch, 0);
  uboF32[16] = frame.camera.position[0];
  uboF32[17] = frame.camera.position[1];
  uboF32[18] = frame.camera.position[2];
  uboF32[19] = state.turbidity;
  uboF32[20] = sunDirScratch[0];
  uboF32[21] = sunDirScratch[1];
  uboF32[22] = sunDirScratch[2];
  uboF32[23] = state.sunIntensity;
  uboF32[24] = state.sunColor[0];
  uboF32[25] = state.sunColor[1];
  uboF32[26] = state.sunColor[2];
  uboF32[27] = state.mieAnisotropy;
  uboF32[28] = state.groundColor[0];
  uboF32[29] = state.groundColor[1];
  uboF32[30] = state.groundColor[2];
  uboF32[31] = state.exposureScale;
  uboF32[32] = state.sunAngularRadius;
  uboF32[33] = state.physical ? 1.0 : 0.0;
  uboF32[34] = state.planetRadius * 0.001;
  uboF32[35] = state.atmosphereHeight * 0.001;
  uboF32[36] = state.rayleighScattering[0] * 1000.0;
  uboF32[37] = state.rayleighScattering[1] * 1000.0;
  uboF32[38] = state.rayleighScattering[2] * 1000.0;
  uboF32[39] = state.rayleighScaleHeight * 0.001;
  uboF32[40] = state.mieScattering * 1000.0;
  uboF32[41] = state.mieAbsorption * 1000.0;
  uboF32[42] = state.mieScaleHeight * 0.001;
  uboF32[43] = state.multipleScattering;
  uboF32[44] = state.absorption[0] * 1000.0;
  uboF32[45] = state.absorption[1] * 1000.0;
  uboF32[46] = state.absorption[2] * 1000.0;
  uboF32[47] = state.absorptionPeakHeight * 0.001;
  uboF32[48] = state.absorptionHalfWidth * 0.001;
}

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

  const uboF32 = new Float32Array(52);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const sunDirScratch: [number, number, number] = [0.45, 0.65, 0.6];
  const state = createInitialAtmosphereState(options);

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
          packAtmosphereUniforms(uboF32, frame, state, invVpScratch, sunDirScratch);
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
      state.explicitSunDir = dir;
    },
    setParams(params) {
      applySunAndSurfaceParams(state, params);
      applyMediumOpticsParams(state, params);
    },
    dispose() {},
  });
}
