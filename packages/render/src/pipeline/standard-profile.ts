import { type AmbientOcclusionSettings, DEFAULT_AMBIENT_OCCLUSION_METHOD } from '../ssao-config';
import type { StandardOutputContract } from './standard-output/types';

export {
  CLUSTER_GRID_STRIDE_U32,
  DEFAULT_CLUSTER_GRID,
  LIGHT_INDEX_LIST_CAPACITY,
} from './standard-lighting/layout';
export const STANDARD_PIPELINE_ID = 'forgeax::standard' as const;
/**
 * Largest `StandardProfile.lightCount`: the Cluster's DirectLightSlot array
 * length. The slot array is fixed and lights past it are dropped in canonical
 * order.
 */
export const STANDARD_MAX_LIGHT_COUNT = 1024;
/** Integer local-light budget in `1..STANDARD_MAX_LIGHT_COUNT`. */
export type StandardLightCount = number;

/** Whether `value` is an integer local-light budget in `1..STANDARD_MAX_LIGHT_COUNT`. */
export function isStandardLightCount(value: unknown): value is StandardLightCount {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= STANDARD_MAX_LIGHT_COUNT
  );
}
export type StandardVolumetricFogQuality = 'low' | 'high';

/** Lumen HWRT diffuse gather mode: screen-space probes with HWRT fallback, or world irradiance field. */
export type StandardGiLumenMode = 'screen-probe' | 'irradiance-field';

/**
 * Hardware Ray-Traced Lumen GI & Reflections configuration for `StandardProfile.gi`.
 * Requires native Rust wgpu with `EXPERIMENTAL_RAY_QUERY` and a scene TLAS; backends
 * without hardware ray query honestly fall back to `effectiveMode: 'off'`.
 */
export interface StandardLumenHwrtGi {
  readonly mode: 'lumen-hwrt';
  /** Lumen gather lane: `'screen-probe'` (default) or `'irradiance-field'`. */
  readonly gather?: StandardGiLumenMode | undefined;
  /** Enable hit-lighting HWRT reflections alongside diffuse GI (default `true`). */
  readonly reflectionsEnabled?: boolean | undefined;
  /** Diffuse GI intensity multiplier (default `1.0`). */
  readonly giIntensity?: number | undefined;
  /** Specular reflections intensity multiplier (default `1.0`). */
  readonly reflectionsIntensity?: number | undefined;
  /** Ray budget per probe texel (`1..4`, default `2`). */
  readonly raysPerProbe?: 1 | 2 | 3 | 4 | undefined;
  /** Maximum ray trace distance in world units (default `48.0`). */
  readonly maxDistance?: number | undefined;
  /** Roughness ceiling for dedicated GGX reflection traces (default `0.4`). */
  readonly maxReflectionRoughness?: number | undefined;
  /** Temporal accumulation blend factor in `(0, 1]` (default `0.1`). */
  readonly temporalAlpha?: number | undefined;
  /** Multi-bounce fill factor (default `0.35`). */
  readonly bounceFill?: number | undefined;
  /** Short-range bent-normal GTAO radius in world units (default `0.65`). */
  readonly aoRadius?: number | undefined;
  /** Short-range bent-normal GTAO intensity (default `0.75`). */
  readonly aoIntensity?: number | undefined;
  /** Optional sky radiance override (linear RGB) when no ECS `Skylight` is present. */
  readonly skyColor?: readonly [number, number, number] | undefined;
  /** Optional sky intensity override when no ECS `Skylight` is present. */
  readonly skyIntensity?: number | undefined;
}

/** Closed-union GI selector for `StandardProfile.gi`. Omitted behaves identically to `{ mode: 'off' }`. */
export type StandardGiProfile = { readonly mode: 'off' } | StandardLumenHwrtGi;

export interface StandardVolumetricFogProfile {
  readonly quality: StandardVolumetricFogQuality;
  readonly depth: 48 | 64;
  readonly tileSize: 4 | 16;
}

export const STANDARD_POST_STAGE_NAMES = [
  'transparent-blend',
  'bloom',
  'output-transform',
  'fxaa',
  'post-effect',
  'present',
] as const;

export interface StandardAtmosphereProfile {
  readonly aerialPerspectiveQuality?: 'fast' | 'rgb';
  /** Fast volume integration starts no closer than the camera near plane. */
  readonly aerialPerspectiveStartM?: number;
  readonly aerialPerspectiveRangeM?: number;
  readonly traceSampleCountScale?: number;
  readonly sampleCountMaxPerSlice?: number;
  readonly skyAtmosphereAffectsHeightFog?: boolean;
}

export interface StandardProfile {
  /** App configuration revision acknowledged by a submitted scene using this profile. */
  readonly configurationRevision?: number;
  /** Opt in to the desktop UE atmosphere table formats and sampling contract. */
  readonly atmosphereLutModel?: 'ue5-desktop';
  readonly cloudMode0Model?: 'ue5-desktop';
  /** Allocate a separate sky LUT for the environment capture position. */
  readonly realtimeSkyCapture?: boolean;
  /** Concrete budgets derived from the active engine quality selection. */
  readonly quality?: import('../quality').RenderQualityBudgets;
  /** Versioned color ordering; omitted retains the saved V1 pipeline contract. */
  readonly outputContract?: StandardOutputContract;
  /** Merge ready native view raster passes whose shaders only read depth. */
  readonly featureReadOnlyDepthBatching?: boolean;
  /** Run the shared camera depth prepass for Standard Forward. Defaults to true. */
  readonly forwardPrepass?: boolean;
  /** Draw Standard Forward directly to the display surface (1x write or 4x MSAA resolve) using per-fragment tone mapping and display encoding. Disables HDR/post-processing and screen-color consumers. Defaults to false. */
  readonly directOutput?: boolean;
  /** Generate filtered scene color for rough transmission. Defaults to off. */
  readonly roughRefraction?: boolean;
  /** Explicit off/on diagnostic override of the production policy. */
  readonly featureReadOnlyDepthBatchDiagnostic?: boolean;
  readonly pipelineId: typeof STANDARD_PIPELINE_ID;
  readonly lightCount: StandardLightCount;
  /** Graph topology selector; all local lights use the shared Cluster path. */
  readonly renderPath: 'forward' | 'deferred';
  /** Fixed GBuffer contract for every view using this Deferred profile. */
  readonly gbufferFormat?: 'default';
  /** Fast AP stores RGB inscatter and scalar transmittance in a single volume. */
  readonly atmosphere?: StandardAtmosphereProfile | undefined;
  /** Opt-in projected receiver for automatically biased Deferred directional Vogel PCF. */
  readonly deferredDirectionalShadowReceiver?: 'projected';
  /** Allows directional lights to opt into screen-space contact shadows. Defaults to true. */
  readonly contactShadows?: boolean;
  /** Screen projection is the default for eligible Forward views. */
  readonly forwardDirectionalShadowReceiver?: 'screen';
  /** Fade local projected shadows by their estimated screen texel demand. */
  readonly forwardShadowViewFade?: true;
  /** Select the fixed comparison Gather kernel for default square Spot shadows. */
  readonly forwardShadowSpotFilter?: 'gather';
  /** Subsurface kernel samples: low=13, high=25 per axis; defaults to high. */
  readonly subsurfaceQuality?: 'low' | 'high';
  /** Rigid deferred surface identity/geometry attachment for transport and inspection. */
  readonly visibleSurface?: boolean;
  /** Unified Global Illumination selector (`LumenHwrt` or `'off'`). */
  readonly gi?: StandardGiProfile | undefined;
  readonly pbr: boolean;
  /** Sample directional environment reflections. Sky SH and diffuse GI are independent. */
  readonly ibl: boolean;
  readonly ambientOcclusion: AmbientOcclusionSettings;
  /**
   * GPU occlusion culling of the main opaque list: `true` tests each object against the
   * depth pyramid and draws only what is not hidden. Omitted or `false` draws the list
   * directly. Needs indirect draws with a first instance; without them the direct path stays.
   */
  readonly gpuOcclusion?: boolean | undefined;
  /** Opt-in ordering experiment only; omitted preserves production GBuffer order. */
  readonly gbufferBatchOrderDiagnostic?:
    | { readonly order: 'near' | 'far'; readonly programDigests: readonly string[] }
    | undefined;
  /** Renderer-owned 1080p volume profile; tile width/height remain surface-derived. */
  readonly volumetricFog?: StandardVolumetricFogProfile | undefined;
  readonly postStages: typeof STANDARD_POST_STAGE_NAMES;
}

export const DEFAULT_STANDARD_PROFILE: StandardProfile = Object.freeze({
  forwardPrepass: true,
  directOutput: false,
  featureReadOnlyDepthBatching: true,
  roughRefraction: false,
  pipelineId: STANDARD_PIPELINE_ID,
  // Runtime light admission follows the selected profile; physical Cluster
  // capacity comes from the published DirectLightSlot reflection.
  lightCount: STANDARD_MAX_LIGHT_COUNT,
  renderPath: 'forward',
  outputContract: 'standard-output-v2',
  pbr: true,
  ibl: true,
  contactShadows: true,
  ambientOcclusion: Object.freeze({ enabled: true, method: DEFAULT_AMBIENT_OCCLUSION_METHOD }),
  postStages: STANDARD_POST_STAGE_NAMES,
});

/**
 * Tile-friendly mobile XR forward profile targeting 72–90 Hz standalone HMDs:
 * avoids depth-prepass bandwidth, screen-space AO/contact shadows, and desktop
 * post-process stalls while preserving direct Reverse-Z PBR forward output.
 */
export const XR_MOBILE_FORWARD_PROFILE: StandardProfile = Object.freeze({
  forwardPrepass: false,
  directOutput: true,
  featureReadOnlyDepthBatching: false,
  roughRefraction: false,
  pipelineId: STANDARD_PIPELINE_ID,
  lightCount: 64,
  renderPath: 'forward',
  outputContract: 'standard-output-v2',
  pbr: true,
  ibl: true,
  contactShadows: false,
  gpuOcclusion: false,
  ambientOcclusion: Object.freeze({ enabled: false, method: DEFAULT_AMBIENT_OCCLUSION_METHOD }),
  postStages: STANDARD_POST_STAGE_NAMES,
});

export function resolveVolumetricFogProfile(
  profile: Pick<StandardProfile, 'volumetricFog'>,
): StandardVolumetricFogProfile {
  return profile.volumetricFog ?? { quality: 'high', depth: 64, tileSize: 4 };
}
