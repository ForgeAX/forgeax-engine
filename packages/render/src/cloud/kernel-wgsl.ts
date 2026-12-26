import {
  CLOUD_KERNEL_PRELUDE_WGSL,
  CLOUD_KERNEL_REFERENCE_MEDIUM_WGSL,
  CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL,
  CLOUD_KERNEL_TRACE_WGSL,
  RENDER_WGSL_ASSETS,
} from '@forgeax/engine-shader';

/**
 * Where a layer's density comes from.
 * - `procedural`: renderer noise for a layer without a cooked material.
 * - `analytic`: one cooked uniform sample filling the shell.
 * - `sampled`: the cooked layout, mask, height profile and body noise textures.
 */
export type CloudKernelMedium = 'procedural' | 'analytic' | 'sampled' | 'program';

export interface CloudKernelProgramTextureBinding {
  readonly name: string;
  readonly dimension: '2d' | '3d';
}

/** `vec4f` slots of `CloudFrame.material`; the cooked medium module unpacks the same count. */
export const CLOUD_FRAME_MATERIAL_VEC4S = 8;

/** Float offsets of `CloudFrame`; every member is one `vec4f` unless noted. */
export const CLOUD_FRAME = {
  invViewProj: 0,
  prevViewProj: 16,
  camera: 32,
  layer: 36,
  optical: 40,
  albedo: 44,
  weights: 48,
  windErosion: 52,
  probe: 56,
  sampling: 60,
  phase: 64,
  multipleScattering: 68,
  shadow: 72,
  mode0: 76,
  mapOrigin: 80,
  mapRight: 84,
  mapUp: 88,
  mapDirection: 92,
  mapSettings: 96,
  skyAmbient: 100,
  environment: 104,
  sunDirection: 108,
  sunIlluminance: 112,
  emissive: 116,
  /** `CLOUD_FRAME_MATERIAL_VEC4S` vec4f: parameters of a `program` medium. */
  material: 120,
  /** `vec4f`: rgb ground-level solar transmittance fallback, w reserved. */
  groundSolar: 152,
  /** `vec4f`: xyz planet origin (km), w planet radius (km) for `AtmosphereMedium`. */
  atmosphereOriginRadius: 156,
  /** `vec4f`: x atmosphere thickness (km), yzw reserved for `AtmosphereMedium`. */
  atmosphereGeometry: 160,
  /** `vec4f`: xyz fog color, w density (negative for exp2, linear far when maxOpacity < 0). */
  fogColorDensity: 164,
  /** `vec4f`: x heightFalloff (or linear near), y maxOpacity (negative for linear), z aerialFadeEnabled, w fogEnabled. */
  fogHeightOpacity: 168,
  /** Main view only. x is budget distance in meters, y is the minimum count. */
  viewSampling: 172,
  floats: 176,
} as const;

const CLOUD_FRAME_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/frame'];

const PROCEDURAL_MEDIUM_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/procedural-medium'];

const ANALYTIC_MEDIUM_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/analytic-medium'];

// A cooked program material: the author's function is the medium. Occupancy is the layer alone,
// so each in-layer sample evaluates the function once.
const PROGRAM_MEDIUM_ADAPTER_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/program-medium-adapter'];

function mediumBindingsWgsl(medium: CloudKernelMedium, first: number): string {
  const body = medium === 'sampled' ? 'texture_3d<f32>' : 'texture_2d<f32>';
  return RENDER_WGSL_ASSETS['cloud/kernel/medium-bindings']
    .replaceAll('__FX_RTPL_0__', String(first))
    .replaceAll('__FX_RTPL_1__', String(first + 1))
    .replaceAll('__FX_RTPL_2__', String(first + 2))
    .replaceAll('__FX_RTPL_3__', String(first + 3))
    .replaceAll('__FX_RTPL_4__', String(body))
    .replaceAll('__FX_RTPL_5__', String(first + 4));
}

function programBindingsWgsl(
  first: number,
  textures?: readonly CloudKernelProgramTextureBinding[],
  samplerName?: string,
): string {
  if (textures === undefined || textures.length === 0) return '';
  const decls = textures.map(
    (tex, index) =>
      `@group(0) @binding(${first + index}) var ${tex.name}: ${tex.dimension === '3d' ? 'texture_3d<f32>' : 'texture_2d<f32>'};`,
  );
  decls.push(
    `@group(0) @binding(${first + textures.length}) var ${samplerName ?? 'cloudSampler'}: sampler;`,
  );
  return `${decls.join('\n')}\n`;
}

const CLOUD_KERNEL_ATMOSPHERE_STUB_PATTERN =
  /struct AtmosphereMedium \{ planet: vec4f \}\s*fn atmosphere_position\([\s\S]*?fn atmosphere_solar_transmittance\([\s\S]*?\}/;

const CLOUD_KERNEL_REAL_ATMOSPHERE_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/kernel-real-atmosphere'];

/** Shared program text: frame uniform, the selected medium and the production kernels. */
function cloudProgramWgsl(
  medium: CloudKernelMedium,
  programWgsl: string | undefined,
  allowSecondaryMarch = true,
): string {
  const prelude = CLOUD_KERNEL_PRELUDE_WGSL.replace(
    CLOUD_KERNEL_ATMOSPHERE_STUB_PATTERN,
    CLOUD_KERNEL_REAL_ATMOSPHERE_WGSL,
  );
  const mediumWgsl =
    medium === 'program'
      ? `${programWgsl ?? ''}\n${PROGRAM_MEDIUM_ADAPTER_WGSL}`
      : medium === 'sampled'
        ? CLOUD_KERNEL_REFERENCE_MEDIUM_WGSL
        : medium === 'analytic'
          ? ANALYTIC_MEDIUM_WGSL
          : PROCEDURAL_MEDIUM_WGSL;
  const baseTrace = allowSecondaryMarch
    ? CLOUD_KERNEL_TRACE_WGSL
    : CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL;
  // Media without cooked textures keep one binding shape by naming the body lane as 2D.
  const kernels =
    medium === 'sampled' ? baseTrace : baseTrace.replaceAll('texture_3d<f32>', 'texture_2d<f32>');
  return [prelude, CLOUD_FRAME_WGSL, mediumWgsl, kernels].join('\n');
}

function depthWgsl(binding: number, msaa: boolean): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/depth-size']
    .replaceAll('__FX_RTPL_0__', String(binding))
    .replaceAll(
      '__FX_RTPL_1__',
      String(msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'),
    )
    .replaceAll('__FX_RTPL_2__', String(msaa ? '' : ', 0'));
}

// The lit trace of the view ray through uv with the frame's settings; `range` is the nearest
// and farthest scene distance in meters the ray may meet.
const TRACE_RAY_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/trace-ray'];

const KM = 'vec4f(0.001)';
const MAX_KM = 'vec4f(65504.0)';

/**
 * Quarter-resolution trace of one checkerboard phase. Lanes: far transport, near transport, and
 * kilometers of (representative, scene, nearest scene, farthest scene) distance.
 */
export function cloudTraceWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  /** The cooked medium module; required by the `program` medium. */
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
  allowSecondaryMarch = true,
): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/msaa-depth-resolve']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl(medium, programWgsl, allowSecondaryMarch)))
    .replaceAll('__FX_RTPL_1__', String(depthWgsl(1, msaaDepth)))
    .replaceAll('__FX_RTPL_2__', String(mediumBindingsWgsl(medium, 2)))
    .replaceAll('__FX_RTPL_3__', String(TRACE_RAY_WGSL))
    .replaceAll(
      '__FX_RTPL_4__',
      String(programBindingsWgsl(8, programTextures, programSamplerName)),
    )
    .replaceAll('__FX_RTPL_5__', String(KM))
    .replaceAll('__FX_RTPL_6__', String(MAX_KM));
}

/**
 * One-pixel inspection for diagnostic modes 1 and 2, drawn into a 2x1 RGBA32F target. The ray
 * goes through the centre of output pixel `probe.yz` with a half-step phase. Texel 0: mode 1 the
 * conservative sample at the witness, mode 2 the counts (budget, traversed, full calls,
 * occupied). Texel 1: mode 1 extinction per meter at the witness, mode 2 the witness distance in
 * meters; then transmittance, representative depth and scene depth in meters.
 */
export function cloudProbeWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
  allowSecondaryMarch = true,
): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/single-sample-depth-resolve']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl(medium, programWgsl, allowSecondaryMarch)))
    .replaceAll('__FX_RTPL_1__', String(depthWgsl(1, msaaDepth)))
    .replaceAll('__FX_RTPL_2__', String(mediumBindingsWgsl(medium, 2)))
    .replaceAll('__FX_RTPL_3__', String(TRACE_RAY_WGSL))
    .replaceAll(
      '__FX_RTPL_4__',
      String(programBindingsWgsl(8, programTextures, programSamplerName)),
    );
}

/** Half-resolution reconstruction: this frame's phase is traced, the rest is reprojected. */
export function cloudReconstructWgsl(): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/reconstruct-output']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl('procedural', undefined)))
    .replaceAll('__FX_RTPL_1__', String(KM))
    .replaceAll('__FX_RTPL_2__', String(MAX_KM));
}

/** Full-resolution depth-aware upsample over the scene color, or a diagnostic display. */
export function cloudComposeWgsl(msaaDepth: boolean): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/cloud-compose']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl('procedural', undefined)))
    .replaceAll('__FX_RTPL_1__', String(depthWgsl(1, msaaDepth)));
}

/** Beer shadow map column: front depth in km, mean extinction, total optical depth. */
export function cloudShadowWgsl(
  medium: CloudKernelMedium,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/medium']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl(medium, programWgsl, false)))
    .replaceAll('__FX_RTPL_1__', String(mediumBindingsWgsl(medium, 1)))
    .replaceAll(
      '__FX_RTPL_2__',
      String(programBindingsWgsl(6, programTextures, programSamplerName)),
    );
}

/** One 2x2 reduction of the encoded Beer shadow map. */
export function cloudShadowFilterWgsl(): string {
  return RENDER_WGSL_ASSETS['cloud/kernel/cloud-shadow-filter'].replaceAll(
    '__FX_RTPL_0__',
    String(cloudProgramWgsl('procedural', undefined)),
  );
}

/** Six-face SkyLight cubemap capture shader for real-time sky+cloud specular IBL and SH. */
export function cloudIblCubeWgsl(
  medium: CloudKernelMedium,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
  allowSecondaryMarch = true,
): string {
  const probeAtmo = RENDER_WGSL_ASSETS['cloud/kernel/probe-atmo-bindings'];
  const traceRay = TRACE_RAY_WGSL.replace(
    '@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;',
    `@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;\n${probeAtmo}`,
  )
    .replace(
      't_shadow_map, t_pattern, t_pattern)',
      't_shadow_map, t_atmo_transmittance, t_atmo_distant_sky)',
    )
    .replace('sample, t_pattern, t_pattern)', 'sample, t_atmo_transmittance, t_atmo_distant_sky)');
  return RENDER_WGSL_ASSETS['cloud/kernel/ibl-cube']
    .replaceAll('__FX_RTPL_0__', String(cloudProgramWgsl(medium, programWgsl, allowSecondaryMarch)))
    .replaceAll('__FX_RTPL_1__', String(mediumBindingsWgsl(medium, 2)))
    .replaceAll('__FX_RTPL_2__', String(traceRay))
    .replaceAll(
      '__FX_RTPL_3__',
      String(programBindingsWgsl(8, programTextures, programSamplerName)),
    )
    .replaceAll('__FX_RTPL_4__', '');
}
