import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
// Cloud layer on the kernel render graph. The shell geometry, medium, lighting, Beer shadow map,
// trace, reconstruction and upsample math are the Shader package's cloud kernels; this module owns
// the passes, their resources and the frame uniform.
//
//   before-shadow: Beer shadow map and its 2x2 reductions, when the layer casts or uses one
//   after-opaque:  half or quarter scene depth min/max -> matching checkerboard trace
//                  (consuming pre-opaque atmosphere cloud sources) -> double-size
//                  reconstruction with reprojected history -> in-place depth-aware resolve

import {
  type AtmosphereSkyKernelFeatureHandle,
  type BindingSetBuilder,
  type BindingSetId,
  CLOUD_SHADOW_SPATIAL_PASSES,
  type KernelAssetApi,
  type KernelColorTargetDesc,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardCloudShadow,
  type KernelStandardCloudShadowSource,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  SkyPass,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TemporalHistoryPool,
  type TemporalHistorySlot,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  CLOUD_FRAME,
  CLOUD_FRAME_MATERIAL_VEC4S,
  type CloudKernelMedium,
  cloudComposeWgsl,
  cloudIblCubeWgsl,
  cloudProbeWgsl,
  cloudReconstructWgsl,
  cloudShadowFilterWgsl,
  cloudShadowWgsl,
  cloudTraceWgsl,
} from './kernel-wgsl';
import {
  CLOUD_BASE_SAMPLE_COUNTS,
  CLOUD_SAMPLED_MAX_STEPS,
  cookedCloudViewSampleBudget,
} from './tracing/policy';
import type { CloudViewSettings } from './tracing/view';

export const CLOUD_KERNEL_FEATURE = 'kernel.volumetric-cloud';
export const CLOUD_KERNEL_SHADOW_FEATURE = 'kernel.volumetric-cloud.shadow';
const CLOUD_DEPTH_MINMAX_HALF_LABEL = 'cloud-scene-depth-minmax-half';

export { CLOUD_DEPTH_MINMAX_HALF_LABEL as CLOUD_DEPTH_MINMAX_HALF_PASS };

const CLOUD_DEPTH_MINMAX_QUARTER_LABEL = 'cloud-scene-depth-minmax-quarter';

export { CLOUD_DEPTH_MINMAX_QUARTER_LABEL as CLOUD_DEPTH_MINMAX_QUARTER_PASS };

/** Premultiplied transmittance blend for in-place `cloud-layer-resolve` (zero scene color copy). */
export const CLOUD_IN_PLACE_RESOLVE_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'one' as GPUBlendFactor,
    dstFactor: 'src-alpha' as GPUBlendFactor,
  }),
  alpha: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
});

export interface StandardCloudInPlaceInput {
  readonly depthFormat?: GPUTextureFormat | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly samplesMotionInput?: boolean | undefined;
  readonly transportOnly?: boolean | undefined;
}

/**
 * Returns `true` when `cloud-layer-resolve` is transport-only (no `motion-input` sample,
 * single-sample target, `rgba16float` cloud depth), enabling direct in-place premultiplied
 * transmittance blending onto `currentColor` without a full-res HDR scene copy.
 */
export function standardCloudCompositesInPlace(input: StandardCloudInPlaceInput = {}): boolean {
  const depthFormat = input.depthFormat ?? 'rgba16float';
  const sampleCount = input.sampleCount ?? 1;
  const transportOnly = input.transportOnly !== false;
  return (
    depthFormat === 'rgba16float' &&
    sampleCount === 1 &&
    transportOnly &&
    input.samplesMotionInput !== true
  );
}

/** Builds the half-res Reverse-Z scene depth min/max reduction shader (`(farZ = minZ, nearZ = maxZ)`). */
export function buildCloudDepthMinMaxHalfWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const dimsExpr = msaaDepth
    ? 'vec2i(textureDimensions(opaqueDepth))'
    : 'vec2i(textureDimensions(opaqueDepth, 0))';
  const sampleBody = msaaDepth
    ? `    let px = source_pixel(base, tap, last);
    for (var s = 0; s < 4; s += 1) {
      let z = textureLoad(opaqueDepth, px, s);
      farZ = min(farZ, z);
      nearZ = max(nearZ, z);
    }`
    : `    let z = textureLoad(opaqueDepth, source_pixel(base, tap, last), 0);
    farZ = min(farZ, z);
    nearZ = max(nearZ, z);`;
  return RENDER_WGSL_ASSETS['cloud/kernel/source-pixel']
    .replaceAll('__FX_RTPL_0__', String(depthType))
    .replaceAll('__FX_RTPL_1__', String(dimsExpr))
    .replaceAll('__FX_RTPL_2__', String(sampleBody));
}

/** Quarter-res Reverse-Z scene depth min/max reduction shader (`(farZ = minZ, nearZ = maxZ)`). */
export const CLOUD_DEPTH_MINMAX_QUARTER_WGSL =
  RENDER_WGSL_ASSETS['cloud/kernel/depth-minmax-quarter'];

const CLOUD_TRACE_EXTRA_BINDINGS_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/trace-extra-bindings'];

const CLOUD_PROBE_ATMO_BINDINGS_WGSL = RENDER_WGSL_ASSETS['cloud/kernel/probe-atmo-bindings'];

const TRACE_4X4_LOOP_PATTERN =
  /var range = vec2f\(CLOUD_UNTRACED_DEPTH_METERS, 0\.0\);[\s\S]*?range = vec2f\(min\(range\.x, meters\), max\(range\.y, meters\)\);\s*\}\s*\}/;

function buildCloudTraceEnhancedWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTexture[],
  programSamplerName?: string,
  allowSecondaryMarch = true,
): string {
  const base = cloudTraceWgsl(
    medium,
    msaaDepth,
    programWgsl,
    programTextures,
    programSamplerName,
    allowSecondaryMarch,
  );
  return base
    .replace(
      '@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;',
      `@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;\n${CLOUD_TRACE_EXTRA_BINDINGS_WGSL}`,
    )
    .replace(
      't_shadow_map, t_pattern, t_pattern)',
      't_shadow_map, t_atmo_transmittance, t_atmo_distant_sky)',
    )
    .replace('sample, t_pattern, t_pattern)', 'sample, t_atmo_transmittance, t_atmo_distant_sky)')
    .replace(
      TRACE_4X4_LOOP_PATTERN,
      `let mm_dims = vec2i(textureDimensions(t_depth_minmax, 0));
  let mm_px = clamp(vec2i(cell), vec2i(0), mm_dims - vec2i(1));
  let range = cloud_minmax_range_meters(textureLoad(t_depth_minmax, mm_px, 0).rg, uv);`,
    );
}

function buildCloudProbeEnhancedWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTexture[],
  programSamplerName?: string,
  allowSecondaryMarch = true,
): string {
  const base = cloudProbeWgsl(
    medium,
    msaaDepth,
    programWgsl,
    programTextures,
    programSamplerName,
    allowSecondaryMarch,
  );
  return base
    .replace(
      '@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;',
      `@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;\n${CLOUD_PROBE_ATMO_BINDINGS_WGSL}`,
    )
    .replace(
      't_shadow_map, t_pattern, t_pattern)',
      't_shadow_map, t_atmo_transmittance, t_atmo_distant_sky)',
    )
    .replace('sample, t_pattern, t_pattern)', 'sample, t_atmo_transmittance, t_atmo_distant_sky)');
}

/** Derives transport-only in-place resolve WGSL (no `t_color` read, premultiplied transmittance blend). */
export function buildCloudComposeInPlaceWgsl(msaaDepth: boolean): string {
  return cloudComposeWgsl(msaaDepth)
    .replace('@group(0) @binding(2) var t_color: texture_2d<f32>;\n', '')
    .replace(
      /\s*let color_size = vec2i\(textureDimensions\(t_color\)\);\n\s*let pixel = clamp\(vec2i\(input\.position\.xy\), vec2i\(0\), color_size - vec2i\(1\)\);\n\s*let background = textureLoad\(t_color, pixel, 0\);/,
      '',
    )
    .replace(
      'if cloud.probe.x == 3.0 { return vec4f(vec3f(transport.a), 1.0); }',
      'if cloud.probe.x == 3.0 { return vec4f(vec3f(transport.a), 0.0); }',
    )
    .replace(
      'return vec4f(vec3f(select(0.0, 1.0, 1.0 - transport.a > 0.05)), 1.0);',
      'return vec4f(vec3f(select(0.0, 1.0, 1.0 - transport.a > 0.05)), 0.0);',
    )
    .replace(
      'return vec4f(max(cloud_compose_transport(background.rgb, vec4f(transport.rgb * cloud_pre_exp, transport.a)), vec3f(0.0)), background.a);',
      'return vec4f(max(transport.rgb * cloud_pre_exp, vec3f(0.0)), saturate(transport.a));',
    );
}

interface CloudGraphAtmosphereSources {
  readonly transmittance?: KernelGraphTextureHandle | undefined;
  readonly multipleScattering?: KernelGraphTextureHandle | undefined;
  readonly distantSkyLight?: KernelGraphTextureHandle | undefined;
  readonly getAtmosphereGeometry?:
    | (() => {
        readonly planetRadiusMeters: number;
        readonly atmosphereHeightMeters: number;
      })
    | undefined;
}

const DEFAULT_CLOUD_PLANET_RADIUS_METERS = 6360000;
const DEFAULT_CLOUD_ATMOSPHERE_HEIGHT_METERS = 60000;

interface CloudAtmosphereFrameState {
  readonly hasTransmittance: boolean;
  readonly hasDistantSky: boolean;
  readonly planetRadiusMeters: number;
  readonly atmosphereHeightMeters: number;
}

function readCloudGraphAtmosphereSources(
  targets: KernelPipelineTargets,
): CloudGraphAtmosphereSources | undefined {
  const extras = targets.extras as Record<string, unknown> | undefined;
  if (extras === undefined) return undefined;
  const direct = extras.atmosphereCloudSources as Partial<CloudGraphAtmosphereSources> | undefined;
  if (direct?.transmittance !== undefined || direct?.distantSkyLight !== undefined) {
    return direct;
  }
  const bundle = extras.atmosphere as
    | { readonly cloudSources?: CloudGraphAtmosphereSources | undefined }
    | undefined;
  if (bundle?.cloudSources !== undefined) return bundle.cloudSources;
  const transmittance = targets.extras?.['atmo-lut-transmittance'];
  const multipleScattering = targets.extras?.['atmo-lut-multiscatter'];
  const distantSkyLight = targets.extras?.['atmo-lut-distant'];
  if (transmittance === undefined && distantSkyLight === undefined) return undefined;
  return { transmittance, multipleScattering, distantSkyLight };
}

/** Reference view budget; `viewSampleCountScale` multiplies it. */
export const CLOUD_BASE_VIEW_SAMPLES = CLOUD_BASE_SAMPLE_COUNTS.view;
/** Scene surfaces nearer than this take part in history disocclusion tests. */
const CLOUD_DISOCCLUSION_LIMIT_METERS = 5000;
export const CLOUD_SHADOW_MAX_SPATIAL_PASSES = 4;
const CHECKER_PHASES = [0, 0, 1, 1, 1, 0, 0, 1] as const;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export interface CloudKernelShadowMap {
  /** The cloud trace reads sun occlusion from the map instead of a secondary march. */
  readonly lighting: boolean;
  /** Other consumers may read the map for surface and atmosphere shadows. */
  readonly cast: boolean;
  /** Lateral full width in meters. */
  readonly extentMeters: number;
  /** Distance from the ground anchor to the light plane. */
  readonly lightDistanceMeters: number;
  /** Finite trace depth measured from the light plane. */
  readonly depthMeters: number;
  /** Raw side length in texels. */
  readonly resolution: number;
  readonly mapSamples: number;
  /** 2x2 reductions applied to the raw map, zero to four. */
  readonly spatialPasses: number;
  readonly biasMeters: number;
  readonly strength: number;
  readonly surfaceStrength: number;
  /** How much of the Beer factor the air below the layer receives; omitted means none. */
  readonly atmosphereStrength?: number | undefined;
}

/** Pre-opaque atmosphere LUT textures forwarded directly when graph extras are not used. */
export interface CloudKernelAtmosphereSources {
  readonly transmittance?: TextureId | undefined;
  readonly multipleScattering?: TextureId | undefined;
  readonly distantSkyLight?: TextureId | undefined;
}

export interface CloudKernelProgramTexture {
  readonly name: string;
  readonly dimension: '2d' | '3d';
  readonly textureId: TextureId;
}

/** Everything one frame of one layer needs; lengths are meters, extinction is inverse meters. */
export interface CloudKernelLayer extends CloudViewSettings {
  readonly medium: CloudKernelMedium;
  /**
   * The cooked medium module of a program material; required by the `program` medium.
   * `identity` names the shader: an edit of `parameters` alone compiles nothing.
   */
  readonly program?:
    | {
        readonly identity: string;
        readonly wgsl: string;
        /** Packed by `encodeCloudRendererParameters`; floats past the frame's slots are ignored. */
        readonly parameters: Float32Array;
        readonly textures?: readonly CloudKernelProgramTexture[] | undefined;
        readonly samplerName?: string | undefined;
      }
    | undefined;
  /** Cooked reference textures; required by the `sampled` medium. */
  readonly textures?:
    | {
        readonly pattern: TextureId;
        readonly mask: TextureId;
        readonly profile: TextureId;
        readonly body: TextureId;
      }
    | undefined;
  readonly bottomMeters: number;
  readonly thicknessMeters: number;
  readonly entryLimitMeters: number;
  readonly traceLimitMeters: number;
  readonly layoutScaleMeters: number;
  readonly coverageBias: number;
  readonly extinctionPerMeter: number;
  readonly albedo: readonly [number, number, number, number];
  /** layout, mask, profile, body, erosion */
  readonly weights: readonly [number, number, number, number, number];
  readonly emissivePerMeter: readonly [number, number, number];
  readonly windOffsetMeters: readonly [number, number, number];
  readonly useDetail: boolean;
  readonly skipEmpty: boolean;
  readonly viewSampleCountScale: number;
  readonly viewBlueNoise: boolean;
  readonly stopTransmittance: number;
  /** g, g2, blend */
  readonly phase: readonly [number, number, number];
  /** contribution, occlusion, eccentricity, extra octaves (0..2) */
  readonly multipleScattering: readonly [number, number, number, number];
  readonly selfShadow: boolean;
  readonly shadowSamples: number;
  readonly shadowDistanceMeters: number;
  readonly directionToLight: readonly [number, number, number];
  readonly sunIlluminance: readonly [number, number, number];
  readonly skyRadiance: readonly [number, number, number];
  readonly skyLight: boolean;
  readonly shadowMap?: CloudKernelShadowMap | undefined;
  /** 0 renders; 3 displays transmittance; 4 displays the silhouette contour. */
  readonly diagnosticMode: number;
  /** Output pixel inspected by diagnostic modes 1 and 2; origin top left. */
  readonly diagnosticPixel?: readonly [number, number] | undefined;
  /** Optional pre-opaque atmosphere LUT sources for direct solar transmittance & distant skylight. */
  readonly atmosphereSources?: CloudKernelAtmosphereSources | undefined;
  /** Optional precomputed ground-level solar transmittance fallback when per-sample LUT lookup is off. */
  readonly groundSolarTransmittance?: readonly [number, number, number] | undefined;
  /** When false, uses `groundSolarTransmittance` instead of per-sample `t_atmo_transmittance` lookup. */
  readonly perSampleTransmittance?: boolean | undefined;
  /** A change discards reconstruction history. */
  readonly historyEpoch: number;
}

/** World-space projection of the published Beer shadow map. */
export interface CloudKernelShadowProjection {
  readonly texture: TextureId;
  /** Side length of the published (reduced) map. */
  readonly resolution: number;
  readonly origin: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly directionToLight: readonly [number, number, number];
  readonly extentMeters: number;
  readonly depthMeters: number;
  readonly surfaceStrength: number;
}

export interface CloudKernelInspection {
  readonly active: boolean;
  readonly medium: CloudKernelMedium | undefined;
  /** Width and height of the traced lane in the last frame. */
  readonly traceSize: readonly [number, number];
  /** Whether the last reconstruction reused history. */
  readonly historyUsed: boolean;
  /** Times history was discarded since creation. */
  readonly historyResets: number;
  readonly frames: number;
  /** Checkerboard phase (0..3) traced on the last completed frame. */
  readonly phase?: number | undefined;
  /** Reset reasons recorded on the last completed frame (empty when history was reused). */
  readonly lastResetReasons?: readonly string[] | undefined;
  /** Present while the layer casts a map and one has been rendered. */
  readonly shadow: CloudKernelShadowProjection | undefined;
  /**
   * Present while diagnostic mode 1 or 2 is set: a 2x1 RGBA32F texture holding the trace facts of
   * the inspected pixel (layout in `cloudProbeWgsl`). Read it with an extra readback.
   */
  readonly probe: { readonly texture: TextureId; readonly mode: 1 | 2 } | undefined;
}

export interface CloudKernelFeatureOptions {
  /** A trace resolution change replaces the graph's depth and color targets. */
  readonly onGraphInvalidate?: () => void;
  readonly historyPool: TemporalHistoryPool;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** Whether backend supports WebGPU compute / `rgba32float` render targets (defaults to `supportsMsaaDepth !== false`). */
  readonly supportsCompute?: boolean | undefined;
  /**
   * When `true` (default when `standardCloudCompositesInPlace` holds), `cloud-layer-resolve`
   * blends directly onto `currentColor` (`loadOp: 'load'`, premultiplied transmittance blend)
   * without allocating or copying a full-res HDR scene texture.
   */
  readonly inPlaceResolve?: boolean | undefined;
  /** Set `true` if a caller requires `motion-input` sampling during resolve (disables in-place). */
  readonly samplesMotionInput?: boolean | undefined;
}

export type CloudKernelSkyCaptureSource = NonNullable<
  Parameters<NonNullable<AtmosphereSkyKernelFeatureHandle['setCloudSkyCaptureSource']>>[0]
>;

export interface CloudKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly shadowFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Sets or clears the layer. Programs for a new medium are registered here, not in a frame. */
  setLayer(layer: CloudKernelLayer | undefined): Result<void, KernelError>;
  resetHistory(): void;
  /**
   * The Beer shadow map as the surfaces of a view at `cameraPosition` read it this frame, when
   * the layer casts one with a surface strength above zero. Same placement the map pass uses.
   */
  readonly surfaceShadow: KernelStandardCloudShadowSource;
  /** The same map and placement at the layer's atmosphere strength, for the sky's ray march. */
  readonly atmosphereShadow: KernelStandardCloudShadowSource;
  /** Real-time SkyLight cubemap capture hook compositing volumetric clouds over the physical sky. */
  readonly skyCapture: CloudKernelSkyCaptureSource;
  /** True when the current layer requires `shadowFeature` (`before-shadow`) to render its Beer shadow map. */
  requiresShadowPass?(): boolean;
  inspect(): CloudKernelInspection;
  dispose(): void;
}

const DEFAULT_WEBGL2_SELF_SHADOW_MAP: CloudKernelShadowMap = Object.freeze({
  lighting: true,
  cast: false,
  extentMeters: 40000,
  lightDistanceMeters: 12000,
  depthMeters: 16000,
  resolution: 128,
  mapSamples: 12,
  spatialPasses: 1,
  biasMeters: 120,
  strength: 1,
  surfaceStrength: 0,
});

function resolveEffectiveCloudShadowMap(
  current: CloudKernelLayer | undefined,
  supportsCompute: boolean,
): CloudKernelShadowMap | undefined {
  if (current === undefined) return undefined;
  const promoteSelfShadow = !supportsCompute && current.selfShadow;
  const map = current.shadowMap;
  if (map !== undefined) {
    if (promoteSelfShadow && !map.lighting) {
      return { ...map, lighting: true };
    }
    return map.lighting || map.cast ? map : undefined;
  }
  // On WebGL2 (`!supportsCompute`), the nested secondary shadow march is omitted to stay within
  // ANGLE D3D11 / mobile driver limits. Synthesize a mobile-budget Beer Shadow Map when a layer
  // enables `selfShadow` without an explicit `shadowMap`, preserving volumetric self-shadowing.
  return promoteSelfShadow ? DEFAULT_WEBGL2_SELF_SHADOW_MAP : undefined;
}

interface CloudShadowBasis {
  origin: [number, number, number];
  right: [number, number, number];
  up: [number, number, number];
  direction: [number, number, number];
}

function projectCloudShadowBasis(
  out: CloudShadowBasis,
  map: CloudKernelShadowMap,
  publishedResolution: number,
  cameraPosition: readonly [number, number, number],
  toLight: [number, number, number],
): void {
  const reference: [number, number, number] = Math.abs(toLight[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const right = normalize3(cross3(reference, toLight));
  const up = cross3(toLight, right);
  out.right[0] = right[0];
  out.right[1] = right[1];
  out.right[2] = right[2];
  out.up[0] = up[0];
  out.up[1] = up[1];
  out.up[2] = up[2];
  out.direction[0] = toLight[0];
  out.direction[1] = toLight[1];
  out.direction[2] = toLight[2];
  const texel = map.extentMeters / Math.max(1, publishedResolution);
  const anchor: [number, number, number] = [cameraPosition[0], 0, cameraPosition[2]];
  const dot = (axis: readonly [number, number, number]) =>
    anchor[0] * axis[0] + anchor[1] * axis[1] + anchor[2] * axis[2];
  const alongRight = Math.round(dot(right) / texel) * texel;
  const alongUp = Math.round(dot(up) / texel) * texel;
  const alongLight = dot(toLight) + map.lightDistanceMeters;
  for (let axis = 0; axis < 3; axis++) {
    out.origin[axis] =
      (right[axis] as number) * alongRight +
      (up[axis] as number) * alongUp +
      (toLight[axis] as number) * alongLight;
  }
}

function writeCloudVec(
  target: Float32Array,
  offset: number,
  x: number,
  y: number,
  z: number,
  w: number,
): void {
  target[offset] = x;
  target[offset + 1] = y;
  target[offset + 2] = z;
  target[offset + 3] = w;
}

function writeShadowBasisUniforms(
  target: Float32Array,
  map: CloudKernelShadowMap,
  basis: CloudShadowBasis,
  toLight: readonly [number, number, number],
): void {
  writeCloudVec(
    target,
    CLOUD_FRAME.mapOrigin,
    basis.origin[0],
    basis.origin[1],
    basis.origin[2],
    map.extentMeters,
  );
  writeCloudVec(
    target,
    CLOUD_FRAME.mapRight,
    basis.right[0],
    basis.right[1],
    basis.right[2],
    map.depthMeters,
  );
  writeCloudVec(target, CLOUD_FRAME.mapUp, basis.up[0], basis.up[1], basis.up[2], map.biasMeters);
  writeCloudVec(target, CLOUD_FRAME.mapDirection, toLight[0], toLight[1], toLight[2], map.strength);
  writeCloudVec(
    target,
    CLOUD_FRAME.mapSettings,
    map.lighting ? 1 : 0,
    map.cast ? 1 : 0,
    map.mapSamples,
    map.surfaceStrength,
  );
}

function packCloudIblFrameUniform(
  out: Float32Array,
  current: CloudKernelLayer,
  camPos: readonly [number, number, number],
  toLight: readonly [number, number, number],
  atmosphere: { readonly planetRadiusMeters: number; readonly atmosphereHeightMeters: number },
  envCubeTint: readonly [number, number, number] | undefined,
): void {
  out.fill(0);
  writeCloudVec(out, CLOUD_FRAME.camera, camPos[0], camPos[1], camPos[2], 0);
  writeCloudVec(
    out,
    CLOUD_FRAME.layer,
    current.bottomMeters,
    current.thicknessMeters,
    current.entryLimitMeters,
    current.traceLimitMeters,
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.optical,
    current.layoutScaleMeters,
    current.coverageBias,
    current.extinctionPerMeter,
    current.skipEmpty ? 1 : 0,
  );
  out.set(current.albedo, CLOUD_FRAME.albedo);
  writeCloudVec(
    out,
    CLOUD_FRAME.weights,
    current.weights[0],
    current.weights[1],
    current.weights[2],
    current.weights[3],
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.windErosion,
    current.windOffsetMeters[0],
    current.windOffsetMeters[1],
    current.windOffsetMeters[2],
    current.weights[4],
  );
  writeCloudVec(out, CLOUD_FRAME.probe, 0, 0, 0, current.useDetail ? 1 : 0);
  const material = current.medium === 'program' ? current.program?.parameters : undefined;
  for (let index = 0; index < CLOUD_FRAME_MATERIAL_VEC4S * 4; index++) {
    out[CLOUD_FRAME.material + index] = material?.[index] ?? 0;
  }
  const captureSamples = Math.max(
    16,
    Math.min(32, Math.round(CLOUD_BASE_VIEW_SAMPLES * current.viewSampleCountScale * 0.5)),
  );
  writeCloudVec(out, CLOUD_FRAME.sampling, captureSamples, 48, current.stopTransmittance, 0);
  writeCloudVec(out, CLOUD_FRAME.phase, current.phase[0], current.phase[1], current.phase[2], 1.0);
  writeCloudVec(
    out,
    CLOUD_FRAME.multipleScattering,
    current.multipleScattering[0],
    current.multipleScattering[1],
    current.multipleScattering[2],
    Math.max(0, Math.min(2, Math.round(current.multipleScattering[3]))),
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.shadow,
    current.selfShadow ? 1 : 0,
    Math.max(2, Math.min(4, Math.round(current.shadowSamples))),
    current.shadowDistanceMeters,
    0,
  );
  const groundSolar = current.groundSolarTransmittance ?? [1, 1, 1];
  writeCloudVec(
    out,
    CLOUD_FRAME.skyAmbient,
    current.skyRadiance[0],
    current.skyRadiance[1],
    current.skyRadiance[2],
    1,
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.environment,
    current.perSampleTransmittance !== false ? 1 : 0,
    current.skyLight ? 1 : 0,
    0,
    CLOUD_DISOCCLUSION_LIMIT_METERS,
  );
  writeCloudVec(out, CLOUD_FRAME.sunDirection, toLight[0], toLight[1], toLight[2], 0);
  writeCloudVec(
    out,
    CLOUD_FRAME.sunIlluminance,
    current.sunIlluminance[0],
    current.sunIlluminance[1],
    current.sunIlluminance[2],
    0,
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.emissive,
    current.emissivePerMeter[0],
    current.emissivePerMeter[1],
    current.emissivePerMeter[2],
    0,
  );
  writeCloudVec(out, CLOUD_FRAME.groundSolar, groundSolar[0], groundSolar[1], groundSolar[2], 0);
  writeCloudVec(
    out,
    CLOUD_FRAME.atmosphereOriginRadius,
    0,
    0,
    0,
    atmosphere.planetRadiusMeters * 0.001,
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.atmosphereGeometry,
    atmosphere.atmosphereHeightMeters * 0.001,
    0,
    0,
    0,
  );
  writeCloudVec(
    out,
    CLOUD_FRAME.fogColorDensity,
    envCubeTint?.[0] ?? 1,
    envCubeTint?.[1] ?? 1,
    envCubeTint?.[2] ?? 1,
    1,
  );
  // Enable aerial perspective fade near the horizon, disable height fog in sky IBL capture.
  writeCloudVec(out, CLOUD_FRAME.fogHeightOpacity, 0, 0, 1, 0);
}

interface ShadowChain {
  readonly resolution: number;
  /** Raw map followed by each reduction. */
  readonly levels: TextureId[];
}

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function cross3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function createCloudKernelFeature(
  assets: KernelAssetApi,
  options: CloudKernelFeatureOptions,
): Result<CloudKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const historyPool = options.historyPool;
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const supportsCompute = options.supportsCompute ?? allowMsaaDepth;
  const probeFormat: GPUTextureFormat = supportsCompute ? 'rgba32float' : 'rgba16float';
  const probeFormatCode =
    probeFormat === 'rgba32float' ? TEXTURE_FORMAT_RGBA32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT;
  const lane: GPUTextureFormat = 'rgba16float';
  const inPlaceResolve =
    options.inPlaceResolve ??
    standardCloudCompositesInPlace({
      depthFormat: lane,
      sampleCount: 1,
      samplesMotionInput: options.samplesMotionInput,
    });

  const programs = new Map<string, ShaderProgramId>();
  const failedPrograms = new Map<string, Result<ShaderProgramId, KernelError>>();
  const program = (
    key: string,
    code: () => string,
    colorFormats: readonly GPUTextureFormat[],
    colorTargets?: readonly KernelColorTargetDesc[],
    vertexEntryPoint = 'vs_main',
    sampleCount?: 1 | 4,
  ): Result<ShaderProgramId, KernelError> => {
    const existing = programs.get(key);
    if (existing !== undefined) return ok(existing);
    // A program that failed is not compiled again every frame the layer is set.
    const failed = failedPrograms.get(key);
    if (failed !== undefined) return failed;
    const registered = assets.registerShaderProgram({
      code: code(),
      vertexEntryPoint,
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      ...(colorTargets !== undefined ? { colorTargets } : { colorFormats }),
      ...(sampleCount === 4 ? { sampleCount: 4 as const } : {}),
      label: `${CLOUD_KERNEL_FEATURE}.${key}`,
    });
    if (registered.ok) programs.set(key, registered.value);
    else failedPrograms.set(key, registered);
    return registered;
  };
  const lanes = [lane, lane, lane] as const;
  /** Names a layer's medium shaders: the medium, and for a program material its identity. */
  const mediumKey = (value: CloudKernelLayer): string => {
    if (value.medium !== 'program') return value.medium;
    const base = `program.${value.program?.identity ?? ''}`;
    const textures = value.program?.textures;
    if (textures === undefined || textures.length === 0) return base;
    const sig = textures.map((t) => `${t.name}:${t.dimension}`).join(',');
    return `${base}.tex(${sig}).${value.program?.samplerName ?? 'cloudSampler'}`;
  };
  let programMediumKey: string | undefined;
  const retireProgramMedium = () => {
    if (programMediumKey === undefined) return;
    for (const name of ['trace', 'probe']) {
      for (const suffix of ['', '.msaa']) {
        const id = programs.get(`${name}.${programMediumKey}${suffix}`);
        if (id !== undefined) assets.destroyShaderProgram(id);
        programs.delete(`${name}.${programMediumKey}${suffix}`);
        failedPrograms.delete(`${name}.${programMediumKey}${suffix}`);
      }
    }
    const shadow = programs.get(`shadow.${programMediumKey}`);
    if (shadow !== undefined) assets.destroyShaderProgram(shadow);
    programs.delete(`shadow.${programMediumKey}`);
    failedPrograms.delete(`shadow.${programMediumKey}`);
    const iblCube = programs.get(`ibl-cube.${programMediumKey}`);
    if (iblCube !== undefined) assets.destroyShaderProgram(iblCube);
    programs.delete(`ibl-cube.${programMediumKey}`);
    failedPrograms.delete(`ibl-cube.${programMediumKey}`);
    programMediumKey = undefined;
  };
  // Register only single-sample base shaders eagerly; MSAA (`texture_depth_multisampled_2d`)
  // variants compile lazily on 4x MSAA WebGPU frames so WebGL2 init never fails.
  const inPlaceTargets: readonly KernelColorTargetDesc[] = [
    { format: hdrFormat, blendState: CLOUD_IN_PLACE_RESOLVE_BLEND_STATE },
  ];
  const fixed = [
    program('depth-minmax-half', () => buildCloudDepthMinMaxHalfWgsl(false), ['rg16float']),
    program('depth-minmax-quarter', () => CLOUD_DEPTH_MINMAX_QUARTER_WGSL, ['rg16float']),
    program('reconstruct', cloudReconstructWgsl, lanes),
    inPlaceResolve
      ? program('compose.in-place', () => buildCloudComposeInPlaceWgsl(false), [], inPlaceTargets)
      : program('compose', () => cloudComposeWgsl(false), [hdrFormat]),
    program('shadow-filter', cloudShadowFilterWgsl, [lane]),
  ];
  const wrapSampler = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
    label: `${CLOUD_KERNEL_FEATURE}.wrap`,
  });
  let probeTexture: TextureId | undefined;
  const destroyProbe = () => {
    if (probeTexture !== undefined) assets.destroyTexture(probeTexture);
    probeTexture = undefined;
  };
  const release = () => {
    destroyProbe();
    for (const id of programs.values()) assets.destroyShaderProgram(id);
    programs.clear();
    if (wrapSampler.ok) assets.destroySampler(wrapSampler.value);
  };
  for (const result of fixed) {
    if (result.ok) continue;
    release();
    return result;
  }
  if (!wrapSampler.ok) {
    release();
    return wrapSampler;
  }
  const wrap: SamplerId = wrapSampler.value;
  const depthMinMaxHalfProgram = programs.get('depth-minmax-half') as ShaderProgramId;
  const depthMinMaxQuarterProgram = programs.get('depth-minmax-quarter') as ShaderProgramId;
  const reconstructProgram = programs.get('reconstruct') as ShaderProgramId;
  const filterProgram = programs.get('shadow-filter') as ShaderProgramId;

  let layer: CloudKernelLayer | undefined;
  let effectiveShadowMap: CloudKernelShadowMap | undefined;
  let chain: ShadowChain | undefined;
  let pendingReset = true;
  let pendingResetReasons: string[] = ['initialization'];
  let lastResetReasons: readonly string[] = [];
  let historyEpoch = Number.NaN;
  let historyResets = 0;
  let historyUsed = false;
  let frames = 0;
  let phaseCounter = 0;
  let lastPhase = 0;
  let traceWidth = 0;
  let traceHeight = 0;
  let shadowRendered = false;
  let hasPreviousViewProj = false;

  const frameData = new Float32Array(CLOUD_FRAME.floats);
  const frameBytes = new Uint8Array(frameData.buffer);
  const iblFrameData = new Float32Array(CLOUD_FRAME.floats);
  const iblFrameBytes = new Uint8Array(iblFrameData.buffer);
  const iblCubeTargets: readonly KernelColorTargetDesc[] = [
    { format: 'rgba16float', blendState: CLOUD_IN_PLACE_RESOLVE_BLEND_STATE },
  ];
  const inverseViewProj = new Float32Array(16);
  const previousViewProj = new Float32Array(16);
  const mainShadowBasis: CloudShadowBasis = {
    origin: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    direction: [0, 1, 0],
  };
  const iblShadowBasis: CloudShadowBasis = {
    origin: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    direction: [0, 1, 0],
  };

  const destroyChain = () => {
    if (chain === undefined) return;
    for (const id of chain.levels) assets.destroyTexture(id);
    chain = undefined;
    shadowRendered = false;
  };

  const ensureChain = (map: CloudKernelShadowMap): Result<void, KernelError> => {
    const resolution = Math.max(16, Math.min(2048, Math.round(map.resolution)));
    if (chain !== undefined && chain.resolution === resolution) return ok(undefined);
    destroyChain();
    const levels: TextureId[] = [];
    for (let level = 0; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
      const size = Math.max(1, Math.ceil(resolution / 2 ** level));
      const created = assets.createTexture({
        width: size,
        height: size,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
        label: `${CLOUD_KERNEL_SHADOW_FEATURE}.level${level}`,
      });
      if (!created.ok) {
        for (const id of levels) assets.destroyTexture(id);
        return created;
      }
      levels.push(created.value);
    }
    chain = { resolution, levels };
    return ok(undefined);
  };

  const shadowPasses = (map: CloudKernelShadowMap): number =>
    Math.max(0, Math.min(CLOUD_SHADOW_MAX_SPATIAL_PASSES, Math.round(map.spatialPasses)));

  const wantsShadowMap = (): CloudKernelShadowMap | undefined =>
    chain !== undefined ? effectiveShadowMap : undefined;

  const writeVec = (offset: number, x: number, y: number, z: number, w: number) => {
    writeCloudVec(frameData, offset, x, y, z, w);
  };

  /**
   * Places the map for a camera: a light-plane basis that stays stable while the sun moves, and
   * an anchor snapped to the published map's texel grid so camera motion cannot slide the pattern.
   */
  const projectShadowMap = (
    out: CloudShadowBasis,
    map: CloudKernelShadowMap,
    cameraPosition: readonly [number, number, number],
    toLight: [number, number, number],
  ): void => {
    const published = Math.max(
      1,
      Math.ceil((chain as ShadowChain).resolution / 2 ** shadowPasses(map)),
    );
    projectCloudShadowBasis(out, map, published, cameraPosition, toLight);
  };

  const writeShadowMapUniform = (
    cameraPos: readonly [number, number, number],
    toLight: [number, number, number],
  ): void => {
    const map = wantsShadowMap();
    if (map === undefined) {
      frameData.fill(0, CLOUD_FRAME.mapOrigin, CLOUD_FRAME.skyAmbient);
      return;
    }
    projectShadowMap(mainShadowBasis, map, cameraPos, toLight);
    writeShadowBasisUniforms(frameData, map, mainShadowBasis, toLight);
  };

  const writeLightingUniform = (
    current: CloudKernelLayer,
    toLight: readonly [number, number, number],
    atmoState?: CloudAtmosphereFrameState | undefined,
  ): void => {
    const hasDistantSky = atmoState?.hasDistantSky === true;
    const hasTransmittance = atmoState?.hasTransmittance === true;
    const atmosphereAvailable = hasDistantSky || hasTransmittance;
    const perSampleTransmittance = hasTransmittance && current.perSampleTransmittance !== false;
    const groundSolar = current.groundSolarTransmittance ?? [1, 1, 1];
    const planetRadiusKm =
      (atmoState?.planetRadiusMeters ?? DEFAULT_CLOUD_PLANET_RADIUS_METERS) * 0.001;
    const atmosphereHeightKm =
      (atmoState?.atmosphereHeightMeters ?? DEFAULT_CLOUD_ATMOSPHERE_HEIGHT_METERS) * 0.001;
    writeVec(
      CLOUD_FRAME.skyAmbient,
      current.skyRadiance[0],
      current.skyRadiance[1],
      current.skyRadiance[2],
      atmosphereAvailable ? 1 : 0,
    );
    writeVec(
      CLOUD_FRAME.environment,
      perSampleTransmittance ? 1 : 0,
      current.skyLight ? 1 : 0,
      historyUsed ? 1 : 0,
      CLOUD_DISOCCLUSION_LIMIT_METERS,
    );
    writeVec(CLOUD_FRAME.sunDirection, toLight[0], toLight[1], toLight[2], 0);
    writeVec(
      CLOUD_FRAME.sunIlluminance,
      current.sunIlluminance[0],
      current.sunIlluminance[1],
      current.sunIlluminance[2],
      0,
    );
    writeVec(
      CLOUD_FRAME.emissive,
      current.emissivePerMeter[0],
      current.emissivePerMeter[1],
      current.emissivePerMeter[2],
      0,
    );
    writeVec(CLOUD_FRAME.groundSolar, groundSolar[0], groundSolar[1], groundSolar[2], 0);
    writeVec(CLOUD_FRAME.atmosphereOriginRadius, 0, 0, 0, planetRadiusKm);
    writeVec(CLOUD_FRAME.atmosphereGeometry, atmosphereHeightKm, 0, 0, 0);
  };

  const writeFogUniform = (
    frame: KernelStandardPipelineFrame,
    atmoState?: CloudAtmosphereFrameState | undefined,
  ): void => {
    const aerialFadeEnabled =
      atmoState?.hasTransmittance === true && atmoState?.hasDistantSky === true ? 1 : 0;
    const fog = frame.fog;
    if (fog === undefined || fog.mode === 'none') {
      writeVec(CLOUD_FRAME.fogColorDensity, 0, 0, 0, 0);
      writeVec(CLOUD_FRAME.fogHeightOpacity, 0, 0, aerialFadeEnabled, 0);
      return;
    }
    const maxOp = fog.maxOpacity ?? 1;
    if (fog.mode === 'linear') {
      writeVec(
        CLOUD_FRAME.fogColorDensity,
        fog.color[0],
        fog.color[1],
        fog.color[2],
        fog.far ?? 100,
      );
      writeVec(CLOUD_FRAME.fogHeightOpacity, fog.near ?? 1, -maxOp, aerialFadeEnabled, 1);
      return;
    }
    if (fog.mode === 'exp2') {
      writeVec(
        CLOUD_FRAME.fogColorDensity,
        fog.color[0],
        fog.color[1],
        fog.color[2],
        -(fog.density ?? 0),
      );
      writeVec(CLOUD_FRAME.fogHeightOpacity, 0, maxOp, aerialFadeEnabled, 1);
      return;
    }
    const falloff = fog.heightFalloff ?? 0;
    const pvt = frame.camera.preViewTranslation;
    const heightShift =
      pvt !== undefined && falloff !== 0
        ? Math.exp(Math.max(-60, Math.min(60, falloff * pvt[1])))
        : 1;
    writeVec(
      CLOUD_FRAME.fogColorDensity,
      fog.color[0],
      fog.color[1],
      fog.color[2],
      (fog.density ?? 0) * heightShift,
    );
    writeVec(CLOUD_FRAME.fogHeightOpacity, falloff, maxOp, aerialFadeEnabled, 1);
  };

  /** Fills the frame uniform from the layer and this view. */
  const fillFrame = (
    frame: KernelStandardPipelineFrame,
    current: CloudKernelLayer,
    atmoState?: CloudAtmosphereFrameState | undefined,
  ): void => {
    const camera = frame.camera;
    const isTemporalIsolated = camera.skipTemporal === true;
    kernelMat4Invert(camera.viewProj, inverseViewProj);
    frameData.set(inverseViewProj, CLOUD_FRAME.invViewProj);
    frameData.set(
      !isTemporalIsolated && hasPreviousViewProj ? previousViewProj : camera.viewProj,
      CLOUD_FRAME.prevViewProj,
    );
    const phase = lastPhase * 2;
    writeVec(
      CLOUD_FRAME.camera,
      camera.position[0],
      camera.position[1],
      camera.position[2],
      frames,
    );
    writeVec(
      CLOUD_FRAME.layer,
      current.bottomMeters,
      current.thicknessMeters,
      current.entryLimitMeters,
      current.traceLimitMeters,
    );
    writeVec(
      CLOUD_FRAME.optical,
      current.layoutScaleMeters,
      current.coverageBias,
      current.extinctionPerMeter,
      current.skipEmpty ? 1 : 0,
    );
    frameData.set(current.albedo, CLOUD_FRAME.albedo);
    writeVec(
      CLOUD_FRAME.weights,
      current.weights[0],
      current.weights[1],
      current.weights[2],
      current.weights[3],
    );
    writeVec(
      CLOUD_FRAME.windErosion,
      current.windOffsetMeters[0],
      current.windOffsetMeters[1],
      current.windOffsetMeters[2],
      current.weights[4],
    );
    writeVec(
      CLOUD_FRAME.probe,
      current.diagnosticMode,
      current.diagnosticPixel?.[0] ?? 0,
      current.diagnosticPixel?.[1] ?? 0,
      current.useDetail ? 1 : 0,
    );
    const material = current.medium === 'program' ? current.program?.parameters : undefined;
    for (let index = 0; index < CLOUD_FRAME_MATERIAL_VEC4S * 4; index++)
      frameData[CLOUD_FRAME.material + index] = material?.[index] ?? 0;
    writeVec(
      CLOUD_FRAME.sampling,
      Math.max(current.viewMinSamples, cookedCloudViewSampleBudget(current.viewSampleCountScale)),
      CLOUD_SAMPLED_MAX_STEPS,
      current.stopTransmittance,
      current.viewBlueNoise ? 1 : 0,
    );
    writeVec(
      CLOUD_FRAME.viewSampling,
      current.viewDistanceToMaxSamplesMeters,
      current.viewMinSamples,
      0,
      0,
    );
    const cloudPreExp =
      frame.preExposure !== undefined && Number.isFinite(frame.preExposure) && frame.preExposure > 0
        ? frame.preExposure
        : 1.0;
    writeVec(CLOUD_FRAME.phase, current.phase[0], current.phase[1], current.phase[2], cloudPreExp);
    writeVec(
      CLOUD_FRAME.multipleScattering,
      current.multipleScattering[0],
      current.multipleScattering[1],
      current.multipleScattering[2],
      Math.max(0, Math.min(2, Math.round(current.multipleScattering[3]))),
    );
    writeVec(
      CLOUD_FRAME.shadow,
      current.selfShadow ? 1 : 0,
      current.shadowSamples,
      current.shadowDistanceMeters,
      0,
    );
    writeVec(
      CLOUD_FRAME.mode0,
      CHECKER_PHASES[phase] as number,
      CHECKER_PHASES[phase + 1] as number,
      traceWidth,
      traceHeight,
    );

    const toLight = normalize3(current.directionToLight);
    writeShadowMapUniform(camera.position, toLight);
    writeLightingUniform(current, toLight, atmoState);
    writeFogUniform(frame, atmoState);
  };

  const bindMedium = (
    builder: BindingSetBuilder,
    first: number,
    frame: KernelStandardPipelineFrame,
    current: CloudKernelLayer,
  ) => {
    const white = frame.defaultWhiteTexture;
    const textures = current.medium === 'sampled' ? current.textures : undefined;
    builder.bindTexture(first, textures?.pattern ?? white);
    builder.bindTexture(first + 1, textures?.mask ?? white);
    builder.bindTexture(first + 2, textures?.profile ?? white);
    builder.bindTexture(first + 3, textures?.body ?? white);
    builder.bindSampler(first + 4, wrap);
  };

  const bindProgramTextures = (
    builder: BindingSetBuilder,
    first: number,
    current: CloudKernelLayer,
  ) => {
    if (current.medium !== 'program') return;
    const textures = current.program?.textures;
    if (textures === undefined || textures.length === 0) return;
    for (let index = 0; index < textures.length; index++) {
      const entry = textures[index];
      if (entry !== undefined) builder.bindTexture(first + index, entry.textureId);
    }
    builder.bindSampler(first + textures.length, wrap);
  };

  const shadowFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: CLOUD_KERNEL_SHADOW_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    install(builder, targets) {
      const levels = [];
      for (let level = 0; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
        const imported = builder.importTexture(
          `${CLOUD_KERNEL_SHADOW_FEATURE}.level${level}`,
          { format: lane },
          (frame) => chain?.levels[level] ?? frame.defaultWhiteTexture,
        );
        if (!imported.ok) return imported;
        levels.push(imported.value);
      }
      let bindings = 0;
      const raw = builder.addRasterPass(SkyPass.cloudShadow, {
        colorAttachments: [
          { target: levels[0] as (typeof levels)[0], loadOp: 'clear', storeOp: 'store' },
        ],
        when: () => wantsShadowMap() !== undefined,
        prepare: (frame, resources) => {
          const current = layer as CloudKernelLayer;
          // The atmosphere publishes its geometry after shadow graph installation.
          const geometry = readCloudGraphAtmosphereSources(targets)?.getAtmosphereGeometry?.();
          fillFrame(
            frame,
            current,
            geometry === undefined
              ? undefined
              : {
                  ...geometry,
                  hasDistantSky: false,
                  hasTransmittance: false,
                },
          );
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          bindMedium(set, 1, frame, current);
          bindProgramTextures(set, 6, current);
          bindings = set.finish();
          shadowRendered = true;
        },
        encode: (pass) => {
          const shader = programs.get(`shadow.${mediumKey(layer as CloudKernelLayer)}`);
          if (shader !== undefined) pass.drawFullscreen(shader, bindings as BindingSetId);
        },
      });
      if (!raw.ok) return raw;
      for (let level = 1; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
        let filterBindings = 0;
        const source = levels[level - 1] as (typeof levels)[0];
        const passName =
          CLOUD_SHADOW_SPATIAL_PASSES[level - 1] ?? `${CLOUD_KERNEL_SHADOW_FEATURE}.reduce${level}`;
        const filtered = builder.addRasterPass(passName, {
          reads: [source],
          colorAttachments: [
            { target: levels[level] as (typeof levels)[0], loadOp: 'clear', storeOp: 'store' },
          ],
          when: () => {
            const map = wantsShadowMap();
            return map !== undefined && level <= shadowPasses(map);
          },
          prepare: (_frame, resources) => {
            const set = resources.beginBindingSet();
            resources.bindTexture(set, 0, source);
            filterBindings = set.finish();
          },
          encode: (pass) => pass.drawFullscreen(filterProgram, filterBindings as BindingSetId),
        });
        if (!filtered.ok) return filtered;
      }
      return ok(undefined);
    },
  };

  const publishedShadowTexture = (): TextureId | undefined => {
    const map = wantsShadowMap();
    return map === undefined ? undefined : (chain as ShadowChain).levels[shadowPasses(map)];
  };

  const useMsaaDepthForFrame = (
    frame: KernelStandardPipelineFrame,
    resolved1x: KernelGraphTextureHandle | undefined,
  ): boolean =>
    resolved1x === undefined &&
    allowMsaaDepth &&
    frame.sampleCount === 4 &&
    frame.supportsScene4Bgl;

  const installTraceDepth = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    depthView: KernelGraphTextureRef,
    sceneScale: number,
    resolved1x: KernelGraphTextureHandle | undefined,
    active: () => boolean,
    downsample: number,
  ): Result<
    {
      readonly depth: KernelGraphTextureHandle;
      readonly extent: { readonly width: number; readonly height: number } | undefined;
    },
    KernelError
  > => {
    const scene = targets.sceneExtent;
    const extentFor = (divisor: number) =>
      scene === undefined
        ? undefined
        : {
            width: Math.max(1, Math.ceil(scene.width / divisor)),
            height: Math.max(1, Math.ceil(scene.height / divisor)),
          };
    const halfExtent = extentFor(2);
    const halfDesc = { format: 'rg16float' as const, ...(halfExtent ?? { scale: sceneScale / 2 }) };
    const half = builder.createTexture(CLOUD_DEPTH_MINMAX_HALF_LABEL, halfDesc);
    if (!half.ok) return half;

    let halfBindings = 0;
    const halfPass = builder.addRasterPass(CLOUD_DEPTH_MINMAX_HALF_LABEL, {
      reads: [depthView],
      colorAttachments: [
        { target: half.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      when: active,
      prepare: (_frame, resources) => {
        const set = resources.beginBindingSet();
        resources.bindTexture(set, 0, depthView);
        halfBindings = set.finish();
      },
      encode: (pass, frame) => {
        let shader = depthMinMaxHalfProgram;
        if (useMsaaDepthForFrame(frame, resolved1x)) {
          const msaaRes = program(
            'depth-minmax-half.msaa',
            () => buildCloudDepthMinMaxHalfWgsl(true),
            ['rg16float'],
          );
          if (msaaRes.ok) shader = msaaRes.value;
        }
        pass.drawFullscreen(shader, halfBindings as BindingSetId);
      },
    });
    if (!halfPass.ok) return halfPass;

    targets.setExtra?.(CLOUD_DEPTH_MINMAX_HALF_LABEL, half.value);
    if (downsample === 2) return ok({ depth: half.value, extent: halfExtent });

    const quarterExtent = extentFor(4);
    const quarter = builder.createTexture(CLOUD_DEPTH_MINMAX_QUARTER_LABEL, {
      format: 'rg16float',
      ...(quarterExtent ?? { scale: sceneScale / 4 }),
    });
    if (!quarter.ok) return quarter;
    let quarterBindings = 0;
    const quarterPass = builder.addRasterPass(CLOUD_DEPTH_MINMAX_QUARTER_LABEL, {
      reads: [half.value],
      colorAttachments: [
        { target: quarter.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      when: active,
      prepare: (_frame, resources) => {
        const set = resources.beginBindingSet();
        resources.bindTexture(set, 1, half.value);
        quarterBindings = set.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(depthMinMaxQuarterProgram, quarterBindings as BindingSetId);
      },
    });
    if (!quarterPass.ok) return quarterPass;

    targets.setExtra?.(CLOUD_DEPTH_MINMAX_QUARTER_LABEL, quarter.value);
    return ok({ depth: quarter.value, extent: quarterExtent });
  };

  const bindCloudAtmosphereSources = (
    set: BindingSetBuilder,
    resources: Parameters<
      NonNullable<
        Parameters<
          KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
        >[1]['prepare']
      >
    >[1],
    frame: KernelStandardPipelineFrame,
    current: CloudKernelLayer,
    atmoSources: CloudGraphAtmosphereSources | undefined,
  ): void => {
    if (atmoSources?.transmittance !== undefined) {
      resources.bindTexture(set, 21, atmoSources.transmittance);
    } else {
      set.bindTexture(21, current.atmosphereSources?.transmittance ?? frame.defaultWhiteTexture);
    }
    if (atmoSources?.distantSkyLight !== undefined) {
      resources.bindTexture(set, 22, atmoSources.distantSkyLight);
    } else {
      set.bindTexture(22, current.atmosphereSources?.distantSkyLight ?? frame.defaultWhiteTexture);
    }
  };

  const installCloudResolvePass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    sourceColor: KernelGraphTextureHandle,
    depthView: KernelGraphTextureRef,
    writes: readonly KernelGraphTextureHandle[],
    sceneScale: number,
    resolved1x: KernelGraphTextureHandle | undefined,
    active: () => boolean,
  ): Result<void, KernelError> => {
    let composeBindings = 0;
    const finishResolveFrame = (frame: KernelStandardPipelineFrame) => {
      if (frame.camera.skipTemporal === true) return;
      previousViewProj.set(frame.camera.viewProj);
      hasPreviousViewProj = true;
      frames++;
      phaseCounter = (lastPhase + 1) & 3;
    };

    if (inPlaceResolve) {
      // UE 5.9 VolumetricRenderTarget.cpp:1123 (`ComposeVolumetricRenderTargetOverScene`):
      // under Forward 4x MSAA, composite directly onto `SceneTextures.Color.Target` (`msaaColor`)
      // with `loadOp: 'load'` and hardware premultiplied transmittance blend so all 4 MSAA
      // subsamples stay intact for downstream SLW / transparent passes without an extra blit.
      const msaaColor = targets.msaaColor;
      const useMsaaColor = msaaColor !== undefined;
      return builder.addRasterPass(SkyPass.cloudResolve, {
        reads: [depthView, ...writes],
        colorAttachments: [
          useMsaaColor
            ? { target: msaaColor, resolveTarget: sourceColor, loadOp: 'load', storeOp: 'auto' }
            : { target: sourceColor, loadOp: 'load', storeOp: 'store' },
        ],
        when: active,
        prepare: (frame, resources) => {
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, depthView);
          for (let index = 0; index < 3; index++) {
            resources.bindTexture(set, 3 + index, writes[index] as KernelGraphTextureHandle);
          }
          composeBindings = set.finish();
          finishResolveFrame(frame);
        },
        encode: (pass, frame) => {
          const msaaDepth = useMsaaDepthForFrame(frame, resolved1x);
          const key = `compose.in-place${msaaDepth ? '.msaa' : ''}${useMsaaColor ? '.msaa4' : ''}`;
          let shader = programs.get(key);
          if (shader === undefined) {
            const res = program(
              key,
              () => buildCloudComposeInPlaceWgsl(msaaDepth),
              [],
              inPlaceTargets,
              'vs_main',
              useMsaaColor ? 4 : undefined,
            );
            shader = res.ok ? res.value : (programs.get('compose.in-place') as ShaderProgramId);
          }
          pass.drawFullscreen(shader, composeBindings as BindingSetId);
        },
      });
    }

    const output = builder.createTexture(`${CLOUD_KERNEL_FEATURE}.output`, {
      format: hdrFormat,
      scale: sceneScale,
    });
    if (!output.ok) return output;
    const composed = builder.addRasterPass(SkyPass.cloudResolve, {
      reads: [sourceColor, depthView, ...writes],
      colorAttachments: [
        { target: output.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      when: active,
      prepare: (frame, resources) => {
        const slice = resources.writeUniform(frameBytes);
        const set = resources.beginBindingSet();
        set.bindUniformSlice(0, slice.offset, slice.length);
        resources.bindTexture(set, 1, depthView);
        resources.bindTexture(set, 2, sourceColor);
        for (let index = 0; index < 3; index++) {
          resources.bindTexture(set, 3 + index, writes[index] as KernelGraphTextureHandle);
        }
        composeBindings = set.finish();
        finishResolveFrame(frame);
      },
      encode: (pass, frame) => {
        let shader = programs.get('compose') as ShaderProgramId;
        if (useMsaaDepthForFrame(frame, resolved1x)) {
          const msaaRes = program('compose.msaa', () => cloudComposeWgsl(true), [hdrFormat]);
          if (msaaRes.ok) shader = msaaRes.value;
        }
        pass.drawFullscreen(shader, composeBindings as BindingSetId);
      },
    });
    if (!composed.ok) return composed;
    targets.setCurrentColor?.(output.value);
    return ok(undefined);
  };

  const traceDownsample = () => layer?.viewTraceDownsample ?? 4;
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: CLOUD_KERNEL_FEATURE,
    stage: 'after-opaque',
    after: [
      'kernel.subsurface-scatter',
      'kernel.ssr',
      'kernel.atmosphere-sky.aerial',
      'kernel.opaque-fog',
    ],
    before: ['kernel.points-lines', 'kernel.water-advanced'],
    enabled: false,
    install(builder, targets) {
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = resolved1x ?? targets.sceneDepth;
      if (sourceDepth === undefined) return ok(undefined);
      const sceneScale = targets.sceneScale ?? 1;
      const downsample = traceDownsample();
      const sourceColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const atmoSources = readCloudGraphAtmosphereSources(targets);
      const active = () => layer !== undefined;

      const minmax = installTraceDepth(
        builder,
        targets,
        depthView,
        sceneScale,
        resolved1x,
        active,
        downsample,
      );
      if (!minmax.ok) return minmax;
      const traceExtent = minmax.value.extent;
      const transient = (name: string) =>
        builder.createTexture(`${CLOUD_KERNEL_FEATURE}.${name}`, {
          format: lane,
          ...(traceExtent ?? { scale: sceneScale / downsample }),
        });
      const traceFar = transient('trace-far');
      if (!traceFar.ok) return traceFar;
      const traceNear = transient('trace-near');
      if (!traceNear.ok) return traceNear;
      const traceDepth = transient('trace-depth');
      if (!traceDepth.ok) return traceDepth;

      const slots: (TemporalHistorySlot | undefined)[] = [undefined, undefined, undefined];
      const slotNames = ['far', 'near', 'depth'] as const;
      let slotFrame = -1;
      let slotSkipTemporal = false;
      let slotWidth = -1;
      let slotHeight = -1;
      const ensureSlots = (frame: KernelStandardPipelineFrame) => {
        const skipTemporal = frame.camera.skipTemporal === true;
        let nextTraceW: number;
        let nextTraceH: number;
        if (traceExtent !== undefined && !skipTemporal) {
          nextTraceW = traceExtent.width;
          nextTraceH = traceExtent.height;
        } else {
          const internalW = Math.max(1, Math.round(frame.width * sceneScale));
          const internalH = Math.max(1, Math.round(frame.height * sceneScale));
          nextTraceW = Math.max(1, Math.ceil(internalW / downsample));
          nextTraceH = Math.max(1, Math.ceil(internalH / downsample));
        }
        if (
          slotFrame === frames &&
          slotSkipTemporal === skipTemporal &&
          slotWidth === nextTraceW &&
          slotHeight === nextTraceH
        ) {
          return;
        }
        slotFrame = frames;
        slotSkipTemporal = skipTemporal;
        slotWidth = nextTraceW;
        slotHeight = nextTraceH;
        traceWidth = nextTraceW;
        traceHeight = nextTraceH;
        const prefix = skipTemporal
          ? `${CLOUD_KERNEL_FEATURE}.capture-history`
          : `${CLOUD_KERNEL_FEATURE}.history`;
        for (let index = 0; index < 3; index++) {
          const acquired = historyPool.acquire(`${prefix}-${slotNames[index]}`, {
            width: traceWidth * 2,
            height: traceHeight * 2,
            format: lane,
          });
          slots[index] = acquired.ok ? acquired.value : undefined;
        }
      };
      const history = (index: number, side: 'read' | 'write') =>
        builder.importTexture(
          `${CLOUD_KERNEL_FEATURE}.history-${slotNames[index]}-${side}`,
          { format: lane },
          (frame) => {
            ensureSlots(frame);
            return slots[index]?.[side] ?? frame.defaultWhiteTexture;
          },
        );
      const reads: (typeof traceFar.value)[] = [];
      const writes: (typeof traceFar.value)[] = [];
      for (let index = 0; index < 3; index++) {
        const read = history(index, 'read');
        if (!read.ok) return read;
        const write = history(index, 'write');
        if (!write.ok) return write;
        reads.push(read.value);
        writes.push(write.value);
      }

      const atmoExtraReads: KernelGraphTextureRef[] = [];
      if (atmoSources?.transmittance !== undefined) atmoExtraReads.push(atmoSources.transmittance);
      if (atmoSources?.distantSkyLight !== undefined) {
        atmoExtraReads.push(atmoSources.distantSkyLight);
      }

      let traceBindings = 0;
      const traceAttachments = [traceFar.value, traceNear.value, traceDepth.value].map(
        (target) => ({
          target,
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearColor: [0, 0, 0, 1] as const,
        }),
      );
      const traceReads: KernelGraphTextureRef[] = [
        depthView,
        minmax.value.depth,
        ...atmoExtraReads,
      ];
      const prepareTracePass = (
        frame: KernelStandardPipelineFrame,
        resources: Parameters<
          NonNullable<
            Parameters<
              KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
            >[1]['prepare']
          >
        >[1],
      ) => {
        const current = layer as CloudKernelLayer;
        ensureSlots(frame);
        if (frame.camera.skipTemporal === true) {
          lastPhase = 0;
          historyUsed = false;
        } else {
          const valid = slots.every((slot) => slot?.historyValid === true);
          const didReset = pendingReset || !valid;
          if (didReset) {
            historyResets++;
            phaseCounter = 0;
            const reasons = [...pendingResetReasons];
            if (!valid && !reasons.includes('allocation')) reasons.push('allocation');
            if (reasons.length === 0) reasons.push('initialization');
            lastResetReasons = reasons;
          } else {
            lastResetReasons = [];
          }
          lastPhase = phaseCounter & 3;
          historyUsed = valid && !pendingReset && hasPreviousViewProj;
          pendingReset = false;
          pendingResetReasons = [];
        }
        const hasAtmoTrans =
          atmoSources?.transmittance !== undefined ||
          current.atmosphereSources?.transmittance !== undefined;
        const hasAtmoDistant =
          atmoSources?.distantSkyLight !== undefined ||
          current.atmosphereSources?.distantSkyLight !== undefined;
        const atmoGeom = atmoSources?.getAtmosphereGeometry?.();
        fillFrame(frame, current, {
          hasTransmittance: hasAtmoTrans,
          hasDistantSky: hasAtmoDistant,
          planetRadiusMeters: atmoGeom?.planetRadiusMeters ?? DEFAULT_CLOUD_PLANET_RADIUS_METERS,
          atmosphereHeightMeters:
            atmoGeom?.atmosphereHeightMeters ?? DEFAULT_CLOUD_ATMOSPHERE_HEIGHT_METERS,
        });
        const slice = resources.writeUniform(frameBytes);
        const set = resources.beginBindingSet();
        set.bindUniformSlice(0, slice.offset, slice.length);
        resources.bindTexture(set, 1, depthView);
        bindMedium(set, 2, frame, current);
        set.bindTexture(
          7,
          effectiveShadowMap?.lighting === true
            ? (publishedShadowTexture() ?? frame.defaultWhiteTexture)
            : frame.defaultWhiteTexture,
        );
        bindProgramTextures(set, 8, current);
        resources.bindTexture(set, 20, minmax.value.depth);
        bindCloudAtmosphereSources(set, resources, frame, current, atmoSources);
        traceBindings = set.finish();
      };
      const encodeTracePass = (
        pass: Parameters<
          Parameters<
            KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
          >[1]['encode']
        >[0],
        frame: KernelStandardPipelineFrame,
      ) => {
        const current = layer as CloudKernelLayer;
        const mKey = mediumKey(current);
        const baseKey = `trace.${mKey}`;
        let shader = programs.get(baseKey);
        if (useMsaaDepthForFrame(frame, resolved1x)) {
          const wgsl = current.medium === 'program' ? current.program?.wgsl : undefined;
          const programTextures =
            current.medium === 'program' ? current.program?.textures : undefined;
          const programSamplerName =
            current.medium === 'program' ? current.program?.samplerName : undefined;
          const msaaRes = program(
            `${baseKey}.msaa`,
            () =>
              buildCloudTraceEnhancedWgsl(
                current.medium,
                true,
                wgsl,
                programTextures,
                programSamplerName,
                supportsCompute,
              ),
            lanes,
          );
          if (msaaRes.ok) shader = msaaRes.value;
        }
        if (shader !== undefined) pass.drawFullscreen(shader, traceBindings as BindingSetId);
      };
      // Emit mutually-exclusive sampled vs analytic trace passes so the executed pass name
      // reflects the active medium dynamically after `setLayer()` without freezing at `install()`.
      const tracedSampled = builder.addRasterPass(SkyPass.cloudSampledTrace, {
        reads: traceReads,
        colorAttachments: traceAttachments,
        when: () => layer !== undefined && layer.medium !== 'analytic',
        prepare: prepareTracePass,
        encode: encodeTracePass,
      });
      if (!tracedSampled.ok) return tracedSampled;
      const tracedAnalytic = builder.addRasterPass(SkyPass.cloudAnalyticTrace, {
        reads: traceReads,
        colorAttachments: traceAttachments,
        when: () => layer !== undefined && layer.medium === 'analytic',
        prepare: prepareTracePass,
        encode: encodeTracePass,
      });
      if (!tracedAnalytic.ok) return tracedAnalytic;

      // Diagnostic modes 1 and 2: one more ray, into its own texture; the picture is untouched.
      const probeTarget = builder.importTexture(
        `${CLOUD_KERNEL_FEATURE}.probe`,
        { format: probeFormat },
        (frame) => probeTexture ?? frame.defaultWhiteTexture,
      );
      if (!probeTarget.ok) return probeTarget;
      let probeBindings = 0;
      const probed = builder.addRasterPass(SkyPass.cloudProbe, {
        reads: [depthView, ...atmoExtraReads],
        colorAttachments: [
          {
            target: probeTarget.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 0],
          },
        ],
        when: () => active() && probeTexture !== undefined,
        prepare: (frame, resources) => {
          const current = layer as CloudKernelLayer;
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, depthView);
          bindMedium(set, 2, frame, current);
          set.bindTexture(
            7,
            effectiveShadowMap?.lighting === true
              ? (publishedShadowTexture() ?? frame.defaultWhiteTexture)
              : frame.defaultWhiteTexture,
          );
          bindProgramTextures(set, 8, current);
          bindCloudAtmosphereSources(set, resources, frame, current, atmoSources);
          probeBindings = set.finish();
        },
        encode: (pass, frame) => {
          const current = layer as CloudKernelLayer;
          const mKey = mediumKey(current);
          const baseKey = `probe.${mKey}`;
          let shader = programs.get(baseKey);
          if (useMsaaDepthForFrame(frame, resolved1x)) {
            const wgsl = current.medium === 'program' ? current.program?.wgsl : undefined;
            const programTextures =
              current.medium === 'program' ? current.program?.textures : undefined;
            const programSamplerName =
              current.medium === 'program' ? current.program?.samplerName : undefined;
            const msaaRes = program(
              `${baseKey}.msaa`,
              () =>
                buildCloudProbeEnhancedWgsl(
                  current.medium,
                  true,
                  wgsl,
                  programTextures,
                  programSamplerName,
                  supportsCompute,
                ),
              [probeFormat],
            );
            if (msaaRes.ok) shader = msaaRes.value;
          }
          if (shader !== undefined) pass.drawFullscreen(shader, probeBindings as BindingSetId);
        },
      });
      if (!probed.ok) return probed;

      let reconstructBindings = 0;
      const reconstructed = builder.addRasterPass(SkyPass.cloudReconstruction, {
        reads: [traceFar.value, traceNear.value, traceDepth.value, ...reads],
        colorAttachments: writes.map((target) => ({
          target,
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearColor: [0, 0, 0, 1] as const,
        })),
        when: active,
        prepare: (frame, resources) => {
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, traceFar.value);
          resources.bindTexture(set, 2, traceNear.value);
          resources.bindTexture(set, 3, traceDepth.value);
          for (let index = 0; index < 3; index++) {
            resources.bindTexture(set, 4 + index, reads[index] as (typeof reads)[0]);
          }
          set.bindSampler(7, frame.postSampler);
          reconstructBindings = set.finish();
        },
        encode: (pass) =>
          pass.drawFullscreen(reconstructProgram, reconstructBindings as BindingSetId),
      });
      if (!reconstructed.ok) return reconstructed;

      return installCloudResolvePass(
        builder,
        targets,
        sourceColor,
        depthView,
        writes,
        sceneScale,
        resolved1x,
        active,
      );
    },
  };

  /** The published map as a view at `cameraPosition` reads it, at one consumer's strength. */
  const castShadow = (
    cameraPosition: readonly [number, number, number],
    strength: number,
  ): KernelStandardCloudShadow | undefined => {
    const map = wantsShadowMap();
    if (layer === undefined || map === undefined || !map.cast || !(strength > 0)) return undefined;
    projectShadowMap(mainShadowBasis, map, cameraPosition, normalize3(layer.directionToLight));
    return {
      texture: (chain as ShadowChain).levels[shadowPasses(map)] as TextureId,
      origin: mainShadowBasis.origin,
      right: mainShadowBasis.right,
      up: mainShadowBasis.up,
      directionToLight: mainShadowBasis.direction,
      extentMeters: map.extentMeters,
      depthMeters: map.depthMeters,
      strength,
    };
  };

  /** Program clouds default `extinctionPerMeter` to `-1` (meaning "use authored material value"). */
  const isCloudSkyCaptureEligible = (
    current: CloudKernelLayer | undefined,
  ): current is CloudKernelLayer => {
    if (current === undefined || current.diagnosticMode !== 0) return false;
    if (current.medium === 'program') {
      return current.program !== undefined && current.extinctionPerMeter !== 0;
    }
    return current.extinctionPerMeter > 0;
  };

  /** Quantized SkyLight cubemap capture signature & pass preparation for real-time sky+cloud IBL. */
  const skyCapture: CloudKernelSkyCaptureSource = {
    getSignature(cameraPosition) {
      const current = layer;
      if (!isCloudSkyCaptureEligible(current)) {
        return undefined;
      }
      const wx = Math.round(current.windOffsetMeters[0] / 32);
      const wy = Math.round(current.windOffsetMeters[1] / 32);
      const wz = Math.round(current.windOffsetMeters[2] / 32);
      const cx = cameraPosition !== undefined ? Math.round(cameraPosition[0] / 64) : 0;
      const cz = cameraPosition !== undefined ? Math.round(cameraPosition[2] / 64) : 0;
      const toLight = normalize3(current.directionToLight);
      const programParamSig =
        current.medium === 'program' && current.program?.parameters !== undefined
          ? Array.from(current.program.parameters, (v) => v.toFixed(3)).join(',')
          : '';
      return [
        mediumKey(current),
        current.historyEpoch,
        current.bottomMeters.toFixed(1),
        current.thicknessMeters.toFixed(1),
        current.layoutScaleMeters.toFixed(1),
        current.coverageBias.toFixed(3),
        current.extinctionPerMeter.toExponential(3),
        current.albedo[0].toFixed(3),
        current.albedo[1].toFixed(3),
        current.albedo[2].toFixed(3),
        current.weights[0].toFixed(2),
        current.weights[1].toFixed(2),
        current.weights[2].toFixed(2),
        current.weights[3].toFixed(2),
        toLight[0].toFixed(3),
        toLight[1].toFixed(3),
        toLight[2].toFixed(3),
        current.sunIlluminance[0].toFixed(2),
        current.sunIlluminance[1].toFixed(2),
        current.sunIlluminance[2].toFixed(2),
        wx,
        wy,
        wz,
        cx,
        cz,
        effectiveShadowMap?.lighting === true && shadowRendered ? 'bsm1' : 'bsm0',
        programParamSig,
      ].join('|');
    },
    prepare(frame, resources, atmosphere) {
      const current = layer;
      if (!isCloudSkyCaptureEligible(current)) {
        return undefined;
      }
      const key = mediumKey(current);
      const isProgram = current.medium === 'program';
      const compiled = program(
        `ibl-cube.${key}`,
        () =>
          cloudIblCubeWgsl(
            current.medium,
            isProgram ? current.program?.wgsl : undefined,
            isProgram ? current.program?.textures : undefined,
            isProgram ? current.program?.samplerName : undefined,
            supportsCompute,
          ),
        [],
        iblCubeTargets,
        'vs_ibl_cube',
      );
      if (!compiled.ok) return undefined;

      const cam = frame.camera.position;
      const quantizedCam: [number, number, number] = [
        Math.round(cam[0] / 64) * 64,
        Math.max(0, Math.min(cam[1], 1000)),
        Math.round(cam[2] / 64) * 64,
      ];
      const toLight = normalize3(current.directionToLight);
      packCloudIblFrameUniform(
        iblFrameData,
        current,
        quantizedCam,
        toLight,
        atmosphere,
        frame.envCubeTint,
      );
      let iblShadowTex: TextureId | undefined;
      const iblShadowMap =
        effectiveShadowMap?.lighting === true && shadowRendered ? wantsShadowMap() : undefined;
      if (iblShadowMap !== undefined) {
        const tex = publishedShadowTexture();
        if (tex !== undefined) {
          projectShadowMap(iblShadowBasis, iblShadowMap, quantizedCam, toLight);
          writeShadowBasisUniforms(iblFrameData, iblShadowMap, iblShadowBasis, toLight);
          iblShadowTex = tex;
        }
      }

      const slice = resources.writeUniform(iblFrameBytes);
      const set = resources.beginBindingSet();
      set.bindUniformSlice(0, slice.offset, slice.length);
      bindMedium(set, 2, frame, current);
      set.bindTexture(7, iblShadowTex ?? frame.defaultWhiteTexture);
      bindProgramTextures(set, 8, current);
      resources.bindTexture(set, 21, atmosphere.transmittance);
      resources.bindTexture(set, 22, atmosphere.distantSkyLight);
      return {
        shader: compiled.value,
        bindings: set.finish() as BindingSetId,
      };
    },
  };

  const updateViewSampling = (next: CloudKernelLayer, reasons: string[]) => {
    const resized = traceDownsample() !== next.viewTraceDownsample;
    if (resized) options.onGraphInvalidate?.();
    if (
      layer !== undefined &&
      (resized ||
        layer.shadowSamples !== next.shadowSamples ||
        layer.viewMinSamples !== next.viewMinSamples ||
        layer.viewDistanceToMaxSamplesMeters !== next.viewDistanceToMaxSamplesMeters ||
        layer.viewSampleCountScale !== next.viewSampleCountScale ||
        layer.viewBlueNoise !== next.viewBlueNoise)
    )
      reasons.push('sampling');
  };

  return ok({
    feature,
    shadowFeature,
    setLayer(next) {
      if (next === undefined) {
        destroyChain();
        destroyProbe();
        layer = undefined;
        effectiveShadowMap = undefined;
        pendingReset = true;
        pendingResetReasons = ['initialization'];
        return ok(undefined);
      }
      const medium = next.medium;
      const key = mediumKey(next);
      // A program medium without its module fails here as a shader error, not in a frame.
      const wgsl = medium === 'program' ? next.program?.wgsl : undefined;
      const programTextures = medium === 'program' ? next.program?.textures : undefined;
      const programSamplerName = medium === 'program' ? next.program?.samplerName : undefined;
      // One program material's shaders are retained: a new identity retires the previous one.
      if (medium === 'program' && key !== programMediumKey) {
        retireProgramMedium();
        programMediumKey = key;
      }
      const registered = [
        program(
          `trace.${key}`,
          () =>
            buildCloudTraceEnhancedWgsl(
              medium,
              false,
              wgsl,
              programTextures,
              programSamplerName,
              supportsCompute,
            ),
          lanes,
        ),
      ];
      const map = resolveEffectiveCloudShadowMap(next, supportsCompute);
      if (map !== undefined) {
        registered.push(
          program(
            `shadow.${key}`,
            () => cloudShadowWgsl(medium, wgsl, programTextures, programSamplerName),
            [lane],
          ),
        );
        const ensured = ensureChain(map);
        if (!ensured.ok) return ensured;
      } else {
        destroyChain();
      }
      if (next.diagnosticMode === 1 || next.diagnosticMode === 2) {
        registered.push(
          program(
            `probe.${key}`,
            () =>
              buildCloudProbeEnhancedWgsl(
                medium,
                false,
                wgsl,
                programTextures,
                programSamplerName,
                supportsCompute,
              ),
            [probeFormat],
          ),
        );
        if (probeTexture === undefined) {
          const created = assets.createTexture({
            width: 2,
            height: 1,
            format: probeFormatCode,
            usage: GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
            label: `${CLOUD_KERNEL_FEATURE}.probe`,
          });
          if (!created.ok) return created;
          probeTexture = created.value;
        }
      } else {
        destroyProbe();
      }
      for (const result of registered) if (!result.ok) return result;
      const resetReasons: string[] = [];
      updateViewSampling(next, resetReasons);
      if (layer === undefined || next.historyEpoch !== historyEpoch)
        resetReasons.push('initialization');
      if (layer !== undefined && key !== mediumKey(layer)) resetReasons.push('material');
      if (resetReasons.length > 0) {
        pendingReset = true;
        for (const reason of resetReasons) {
          if (!pendingResetReasons.includes(reason)) pendingResetReasons.push(reason);
        }
      }
      historyEpoch = next.historyEpoch;
      layer = next;
      effectiveShadowMap = map;
      return ok(undefined);
    },
    resetHistory() {
      pendingReset = true;
      if (!pendingResetReasons.includes('initialization'))
        pendingResetReasons.push('initialization');
    },
    surfaceShadow: (cameraPosition) =>
      castShadow(cameraPosition, wantsShadowMap()?.surfaceStrength ?? 0),
    atmosphereShadow: (cameraPosition) =>
      castShadow(cameraPosition, wantsShadowMap()?.atmosphereStrength ?? 0),
    skyCapture,
    requiresShadowPass: () => effectiveShadowMap !== undefined,
    inspect() {
      const map = wantsShadowMap();
      const texture = publishedShadowTexture();
      return {
        active: layer !== undefined,
        medium: layer?.medium,
        probe:
          probeTexture === undefined || layer === undefined
            ? undefined
            : { texture: probeTexture, mode: layer.diagnosticMode === 1 ? 1 : 2 },
        traceSize: [traceWidth, traceHeight],
        historyUsed,
        historyResets,
        frames,
        phase: lastPhase,
        lastResetReasons,
        shadow:
          map === undefined || texture === undefined || !map.cast || !shadowRendered
            ? undefined
            : {
                texture,
                resolution: Math.max(
                  1,
                  Math.ceil((chain as ShadowChain).resolution / 2 ** shadowPasses(map)),
                ),
                origin: [
                  mainShadowBasis.origin[0],
                  mainShadowBasis.origin[1],
                  mainShadowBasis.origin[2],
                ],
                right: [
                  mainShadowBasis.right[0],
                  mainShadowBasis.right[1],
                  mainShadowBasis.right[2],
                ],
                up: [mainShadowBasis.up[0], mainShadowBasis.up[1], mainShadowBasis.up[2]],
                directionToLight: [
                  mainShadowBasis.direction[0],
                  mainShadowBasis.direction[1],
                  mainShadowBasis.direction[2],
                ],
                extentMeters: map.extentMeters,
                depthMeters: map.depthMeters,
                surfaceStrength: map.surfaceStrength,
              },
      };
    },
    dispose() {
      layer = undefined;
      effectiveShadowMap = undefined;
      destroyChain();
      release();
    },
  });
}
