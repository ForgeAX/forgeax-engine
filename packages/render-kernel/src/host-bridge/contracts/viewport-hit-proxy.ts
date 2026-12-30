import type { ShaderRegistry, ShaderRegistryOptions } from '@forgeax/engine-shader';
import type {
  ImportTransport,
  MaterialRenderState,
  Result,
  ShaderEntryPointEffects,
} from '@forgeax/engine-types';
import { type RhiCaps, RhiError, type RhiLimits } from '@forgeax/engine-types/internal/rhi';
import { validateVirtualShadowMapProfile } from '../../core-index.js';
import {
  createUiCompositor as createKernelUiCompositor,
  type UiCompositorHandle,
} from '../ui-raster.js';
import { ANTIALIAS_MSAA_FXAA, ANTIALIAS_NONE } from './camera-and-components.js';
import type {
  KernelVertexStreamRange as MeshVertexStreamRange,
  RenderProfile,
} from './color-space.js';
import { materialDepthStencil } from './material-render-state.js';
import { renderOutputGamutWgsl } from './output-color-space.js';
import { validateRenderQualityBudgets } from './quality.js';
import { RendererContractFailureError } from './render-errors.js';
import { hasStandardAoKeys, resolveSsaoParameters } from './ssao-config.js';
import {
  isStandardLightCount,
  isStandardOutputContract,
  STANDARD_MAX_LIGHT_COUNT,
  STANDARD_PIPELINE_ID,
  STANDARD_POST_STAGE_NAMES,
  validateLightShaftsProfile,
} from './standard-profile.js';
import type { ViewportHitResult } from './viewport-hit.js';
export const createRenderUiCompositor = (
  options: Omit<
    Parameters<typeof createKernelUiCompositor>[0],
    'gamutWgsl' | 'createContractError'
  >,
): Promise<UiCompositorHandle> =>
  createKernelUiCompositor({
    ...options,
    gamutWgsl: renderOutputGamutWgsl(),
    createContractError: (d: string) => new RendererContractFailureError('draw', `UI raster: ${d}`),
  });
const RENDER_PROFILE_KEYS = new Set(
  'quality,configurationRevision,atmosphereLutModel,outputContract,forwardPrepass,directOutput,featureReadOnlyDepthBatching,roughRefraction,featureReadOnlyDepthBatchDiagnostic,pipelineId,lightCount,renderPath,gbufferFormat,atmosphere,deferredDirectionalShadowReceiver,forwardDirectionalShadowReceiver,forwardShadowViewFade,forwardShadowSpotFilter,subsurfaceQuality,defaultAntialias,visibleSurface,visibilityBuffer,clusterLod,virtualShadowMap,gi,pbr,contactShadows,ibl,ambientOcclusion,volumetricFog,lightShafts,gpuOcclusion,gbufferBatchOrderDiagnostic,postStages'.split(
    ',',
  ),
);
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
function validateConfigurationProfile(profile: RenderProfile): string | undefined {
  if (
    profile.configurationRevision !== undefined &&
    (!Number.isSafeInteger(profile.configurationRevision) || profile.configurationRevision < 1)
  )
    return 'configurationRevision must be a positive safe integer';
  if (profile.contactShadows !== undefined && typeof profile.contactShadows !== 'boolean')
    return 'RenderProfile.contactShadows must be boolean';
  if (
    profile.defaultAntialias !== undefined &&
    (!Number.isInteger(profile.defaultAntialias) ||
      profile.defaultAntialias < ANTIALIAS_NONE ||
      profile.defaultAntialias > ANTIALIAS_MSAA_FXAA)
  )
    return `RenderProfile.defaultAntialias must be an integer in [${ANTIALIAS_NONE}, ${ANTIALIAS_MSAA_FXAA}]`;
  const qualityFailure = validateRenderQualityBudgets(profile.quality);
  return qualityFailure !== undefined ? qualityFailure : undefined;
}
function validateProfileFields(profile: RenderProfile): string | undefined {
  if (typeof profile !== 'object' || profile === null) return 'RenderProfile must be a POD object';
  const unknownKey = Object.keys(profile).find((key) => !RENDER_PROFILE_KEYS.has(key));
  return unknownKey !== undefined
    ? `RenderProfile contains unsupported field '${unknownKey}'`
    : profile.outputContract !== undefined && !isStandardOutputContract(profile.outputContract)
      ? 'RenderProfile.outputContract requires standard-output-v1 or standard-output-v2'
      : undefined;
}
export function validateRenderProfile(profile: RenderProfile): string | undefined {
  if (profile?.renderPath === 'auto')
    return validateRenderProfile({ ...profile, renderPath: 'deferred' });
  const validators: readonly (() => string | undefined)[] = [
    () => validateProfileFields(profile),
    () => validateAtmosphereLutModel(profile),
    () => validateConfigurationProfile(profile),
    () => validateStandardPipelineSelection(profile),
    () => validateAtmosphereProfile(profile.atmosphere),
    () => validateVolumetricFogProfile(profile.volumetricFog),
    () => validateLightShaftsProfile(profile.lightShafts),
    () => validateDiagnosticFlags(profile),
    () => validateClusterLodProfile(profile.clusterLod),
    () => validateVirtualShadowMapProfile(profile.virtualShadowMap),
    () => validateGbufferBatchOrderDiagnostic(profile.gbufferBatchOrderDiagnostic),
    () =>
      profile.visibleSurface === true && profile.renderPath !== 'deferred'
        ? 'Visible surfaces require the Standard deferred path'
        : undefined,
    () => validateGiProfile(profile.gi),
    () => {
      for (const field of ['pbr', 'ibl'] as const)
        if (typeof profile[field] !== 'boolean') return `RenderProfile.${field} must be boolean`;
      return undefined;
    },
    () => validateSsaoProfile(profile),
    () => validatePostStageOrder(profile),
  ];
  for (const run of validators) {
    const failure = run();
    if (failure !== undefined) return failure;
  }
  return undefined;
}
function validateAtmosphereLutModel(profile: RenderProfile): string | undefined {
  if (profile.atmosphereLutModel === undefined) return;
  if (profile.atmosphereLutModel !== 'desktop-lut')
    return 'RenderProfile.atmosphereLutModel requires desktop-lut';
  return profile.renderPath !== 'forward'
    ? 'The desktop-lut atmosphere profile requires Standard Forward'
    : undefined;
}
function validatePostStageOrder(profile: RenderProfile): string | undefined {
  const stages = STANDARD_POST_STAGE_NAMES;
  return !Array.isArray(profile.postStages) ||
    profile.postStages.length !== stages.length ||
    stages.some((stage, index) => profile.postStages[index] !== stage)
    ? 'RenderProfile.postStages must preserve the Standard post stage order'
    : undefined;
}
const SINGLE_VALUE_PROFILE_OPTIONS: readonly (readonly [keyof RenderProfile, unknown, string])[] = [
  [
    'forwardDirectionalShadowReceiver',
    'screen',
    'RenderProfile.forwardDirectionalShadowReceiver must be screen when specified',
  ],
  [
    'forwardShadowViewFade',
    true,
    'RenderProfile.forwardShadowViewFade must be true when specified',
  ],
  [
    'forwardShadowSpotFilter',
    'gather',
    'RenderProfile.forwardShadowSpotFilter must be gather when specified',
  ],
  [
    'deferredDirectionalShadowReceiver',
    'projected',
    'RenderProfile.deferredDirectionalShadowReceiver must be projected when specified',
  ],
];
function validateStandardPipelineSelection(profile: RenderProfile): string | undefined {
  if (profile.pipelineId !== STANDARD_PIPELINE_ID)
    return `RenderProfile.pipelineId must be '${STANDARD_PIPELINE_ID}'`;
  if (!isStandardLightCount(profile.lightCount))
    return `RenderProfile.lightCount must be an integer from 1 to ${STANDARD_MAX_LIGHT_COUNT}`;
  if (profile.renderPath !== 'forward' && profile.renderPath !== 'deferred')
    return "RenderProfile.renderPath must be 'forward' or 'deferred'";
  if (
    profile.gbufferFormat !== undefined &&
    (profile.renderPath !== 'deferred' || profile.gbufferFormat !== 'default')
  )
    return "RenderProfile.gbufferFormat must be 'default' with renderPath 'deferred'";
  for (const [field, expected, message] of SINGLE_VALUE_PROFILE_OPTIONS)
    if (profile[field] !== undefined && profile[field] !== expected) return message;
  return profile.subsurfaceQuality !== undefined &&
    profile.subsurfaceQuality !== 'low' &&
    profile.subsurfaceQuality !== 'high'
    ? 'RenderProfile.subsurfaceQuality must be low or high'
    : undefined;
}
function validateAtmosphereProfile(atmosphere: RenderProfile['atmosphere']): string | undefined {
  if (atmosphere === undefined) return;
  if (typeof atmosphere !== 'object' || atmosphere === null)
    return 'RenderProfile.atmosphere must be an object';
  for (const [key, value] of Object.entries(atmosphere))
    if (!validAtmosphereSetting(key, value))
      return `RenderProfile.atmosphere contains an invalid '${key}'`;
  return undefined;
}
function validAtmosphereSetting(key: string, value: unknown): boolean {
  if (key === 'diffuseIrradiance') return value === undefined || value === 'cube' || value === 'sh';
  return key === 'aerialPerspectiveQuality'
    ? value === undefined || value === 'fast' || value === 'rgb'
    : key === 'skyAtmosphereAffectsHeightFog'
      ? value === undefined || typeof value === 'boolean'
      : key === 'aerialPerspectiveStartM'
        ? validAtmosphereNumber(value, 0, 1e8)
        : key === 'aerialPerspectiveRangeM'
          ? validAtmosphereNumber(value, 1, 1e8)
          : key === 'traceSampleCountScale'
            ? validAtmosphereNumber(value, 0, 32)
            : key === 'sampleCountMaxPerSlice'
              ? value === undefined ||
                (Number.isInteger(value) && validAtmosphereNumber(value, 1, 64))
              : false;
}
function validAtmosphereNumber(value: unknown, min: number, max: number): boolean {
  return value === undefined || (typeof value === 'number' && value >= min && value <= max);
}
function validateVolumetricFogProfile(volume: RenderProfile['volumetricFog']): string | undefined {
  return volume === undefined
    ? undefined
    : !isPlainRecord(volume) ||
        Object.keys(volume).some((key) => !['quality', 'depth', 'tileSize'].includes(key)) ||
        (volume.quality !== 'low' && volume.quality !== 'high') ||
        (volume.depth !== 48 && volume.depth !== 64) ||
        (volume.tileSize !== 4 && volume.tileSize !== 16)
      ? 'RenderProfile.volumetricFog requires quality low/high, depth 48/64 and tileSize 4/16'
      : undefined;
}
const OPTIONAL_BOOLEAN_FLAGS = [
  'roughRefraction',
  'directOutput',
  'featureReadOnlyDepthBatching',
  'featureReadOnlyDepthBatchDiagnostic',
  'visibleSurface',
  'visibilityBuffer',
  'gpuOcclusion',
] as const;
function validateDiagnosticFlags(profile: RenderProfile): string | undefined {
  const policy = profile.forwardPrepass;
  if (policy !== undefined && policy !== 'auto' && typeof policy !== 'boolean')
    return 'RenderProfile.forwardPrepass must be auto or boolean';
  for (const field of OPTIONAL_BOOLEAN_FLAGS)
    if (profile[field] !== undefined && typeof profile[field] !== 'boolean')
      return `RenderProfile.${field} must be boolean`;
  return profile.directOutput === true && profile.renderPath !== 'forward'
    ? 'Direct output requires Standard forward'
    : undefined;
}

const CLUSTER_LOD_PROFILE_KEYS = new Set([
  'enabled',
  'targetPixelsPerEdge',
  'shadowTargetPixelsPerEdge',
  'maxShadowInstances',
  'reuseShadowCuts',
  'splitSelectionCut',
  'profileSelection',
  'pooledIndexBytesPerRow',
  'shareTierIndexHeadroom',
  'compactVisibleReferences',
  'twoPassOcclusion',
  'gpuTraversalMode',
  'motionHistoryMode',
  'cpuSelectionMode',
  'outputCapacityOverride',
]);
function validateClusterLodModes(
  clusterLod: Exclude<RenderProfile['clusterLod'], boolean | undefined>,
): string | undefined {
  const { gpuTraversalMode, motionHistoryMode, cpuSelectionMode, twoPassOcclusion } = clusterLod;
  if (
    clusterLod.compactVisibleReferences !== undefined &&
    typeof clusterLod.compactVisibleReferences !== 'boolean'
  )
    return 'RenderProfile.clusterLod.compactVisibleReferences must be boolean';
  if (clusterLod.compactVisibleReferences && !twoPassOcclusion)
    return 'RenderProfile.clusterLod.compactVisibleReferences requires twoPassOcclusion';
  if (twoPassOcclusion !== undefined && typeof twoPassOcclusion !== 'boolean')
    return 'RenderProfile.clusterLod.twoPassOcclusion must be boolean';
  if (twoPassOcclusion && gpuTraversalMode !== 'hierarchy-frustum')
    return 'RenderProfile.clusterLod.twoPassOcclusion requires hierarchy-frustum';
  if (
    gpuTraversalMode !== undefined &&
    gpuTraversalMode !== 'flat' &&
    gpuTraversalMode !== 'hierarchy-frustum'
  )
    return 'RenderProfile.clusterLod.gpuTraversalMode must be flat or hierarchy-frustum';
  if (
    motionHistoryMode !== undefined &&
    motionHistoryMode !== 'cut-signature' &&
    motionHistoryMode !== 'rigid-transform'
  )
    return 'RenderProfile.clusterLod.motionHistoryMode must be cut-signature or rigid-transform';
  if (
    cpuSelectionMode !== undefined &&
    cpuSelectionMode !== 'full-cpu-cut' &&
    cpuSelectionMode !== 'tier-proxy'
  )
    return 'RenderProfile.clusterLod.cpuSelectionMode must be full-cpu-cut or tier-proxy';
  if (cpuSelectionMode === 'tier-proxy' && motionHistoryMode !== 'rigid-transform')
    return 'RenderProfile.clusterLod.cpuSelectionMode tier-proxy requires rigid-transform motion history';
  return undefined;
}
function validateClusterLodFlags(
  clusterLod: Exclude<RenderProfile['clusterLod'], boolean | undefined>,
): string | undefined {
  for (const key of [
    'shareTierIndexHeadroom',
    'splitSelectionCut',
    'profileSelection',
    'reuseShadowCuts',
    'enabled',
  ] as const) {
    if (clusterLod[key] !== undefined && typeof clusterLod[key] !== 'boolean')
      return `RenderProfile.clusterLod.${key} must be boolean`;
  }
  const budget = clusterLod.pooledIndexBytesPerRow;
  if (clusterLod.shareTierIndexHeadroom && budget === undefined)
    return 'RenderProfile.clusterLod.shareTierIndexHeadroom requires pooledIndexBytesPerRow';
  if (budget !== undefined) {
    if (!Number.isInteger(budget) || budget < 4 || budget > 64 * 1024 * 1024 || budget % 4 !== 0)
      return 'RenderProfile.clusterLod.pooledIndexBytesPerRow must be a multiple of four in [4, 67108864]';
    if (!clusterLod.compactVisibleReferences)
      return 'RenderProfile.clusterLod.pooledIndexBytesPerRow requires compactVisibleReferences';
  }
  if (clusterLod.splitSelectionCut && clusterLod.profileSelection)
    return 'RenderProfile.clusterLod.splitSelectionCut conflicts with profileSelection';
  return undefined;
}
function validateClusterLodProfile(clusterLod: RenderProfile['clusterLod']): string | undefined {
  if (clusterLod === undefined || typeof clusterLod === 'boolean') return undefined;
  if (
    !isPlainRecord(clusterLod) ||
    Object.keys(clusterLod).some((key) => !CLUSTER_LOD_PROFILE_KEYS.has(key))
  )
    return 'RenderProfile.clusterLod must be a boolean or valid ClusterLod options object';
  const modeError = validateClusterLodModes(clusterLod);
  if (modeError !== undefined) return modeError;
  const flagError = validateClusterLodFlags(clusterLod);
  if (flagError !== undefined) return flagError;
  if (
    clusterLod.targetPixelsPerEdge !== undefined &&
    !validAtmosphereNumber(clusterLod.targetPixelsPerEdge, 0.05, 256)
  )
    return 'RenderProfile.clusterLod.targetPixelsPerEdge must be in [0.05, 256]';
  if (
    clusterLod.shadowTargetPixelsPerEdge !== undefined &&
    !validAtmosphereNumber(clusterLod.shadowTargetPixelsPerEdge, 0.05, 256)
  )
    return 'RenderProfile.clusterLod.shadowTargetPixelsPerEdge must be in [0.05, 256]';
  if (
    clusterLod.maxShadowInstances !== undefined &&
    (!Number.isInteger(clusterLod.maxShadowInstances) ||
      !validAtmosphereNumber(clusterLod.maxShadowInstances, 0, 65536))
  )
    return 'RenderProfile.clusterLod.maxShadowInstances must be an integer in [0, 65536]';
  if (
    clusterLod.outputCapacityOverride !== undefined &&
    (!Number.isInteger(clusterLod.outputCapacityOverride) ||
      !validAtmosphereNumber(clusterLod.outputCapacityOverride, 3, 16777216))
  )
    return 'RenderProfile.clusterLod.outputCapacityOverride must be an integer in [3, 16777216]';
  return undefined;
}
function validateGbufferBatchOrderDiagnostic(
  diagnostic: RenderProfile['gbufferBatchOrderDiagnostic'],
): string | undefined {
  return diagnostic === undefined
    ? undefined
    : !isPlainRecord(diagnostic) ||
        Object.keys(diagnostic).some((key) => key !== 'order' && key !== 'programDigests') ||
        (diagnostic.order !== 'near' && diagnostic.order !== 'far') ||
        !Array.isArray(diagnostic.programDigests) ||
        diagnostic.programDigests.length > 128 ||
        !diagnostic.programDigests.every(
          (digest) => typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest),
        )
      ? 'RenderProfile.gbufferBatchOrderDiagnostic requires near/far order and up to 128 audited SHA-256 programDigests'
      : undefined;
}
const DYNAMIC_GI_GI_KEYS = new Set(
  'mode,gather,lightingMode,surfaceCacheAtlasSize,surfaceCacheMaxCapturesPerFrame,surfaceCacheMaxLightsPerTile,radiosityEnabled,radiosityUpdateFactor,rcTraceBudget,reflectionsEnabled,secondaryReflectionsAllowed,reflectionsDownsampleFactor,spDownsampleFactor,spTracingOctahedronResolution,spNumAdaptiveProbes,rcProbeResolution,cardTexelDensityScale,cardMinResolution,cardMaxResolution,cardClipSphereRadius,directLightingUpdateFactor,radiosityProbeSpacing,radiosityHemisphereProbeResolution,shortRangeAoDownsampleFactor,shortRangeAoSliceCount,shortRangeAoBentNormal,shortRangeAoHardwareRayTracing,tvGridPixelSize,tvSpatialFilter,tvTraceFromVolume,tvRcGridRes,tvRcProbeResolution,tvRcTraceBudget,tvTracingOctRes,reflMaxRoughnessForFoliage,reflFrontLayerEnable,tlasBuildMode,skeletalMeshCards,rtSkinningEnabled,maxDynamicBlasUpdatesPerFrame,giIntensity,reflectionsIntensity,raysPerProbe,maxDistance,maxReflectionRoughness,maxReflectionBounces,cachedLightingPreExposureEv,temporalAlpha,bounceFill,aoRadius,aoIntensity,skyColor,skyIntensity,farFieldEnabled,farFieldOcclusionOnly,farFieldMaxTraceDistance,farFieldBias,farFieldDitherScale,nearFieldSceneRadius'.split(
    ',',
  ),
);
function isFiniteInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function validDynamicGiGiScalarRange(key: string, value: unknown): boolean | undefined {
  return key === 'giIntensity' || key === 'reflectionsIntensity' || key === 'skyIntensity'
    ? isFiniteInRange(value, 0, 100)
    : key === 'maxDistance'
      ? isFiniteInRange(value, 0.5, 10_000)
      : key === 'maxReflectionRoughness' || key === 'bounceFill'
        ? isFiniteInRange(value, 0, 1)
        : key === 'temporalAlpha'
          ? isFiniteInRange(value, 1e-4, 1)
          : key === 'aoRadius'
            ? isFiniteInRange(value, 0, 64)
            : key === 'aoIntensity'
              ? isFiniteInRange(value, 0, 8)
              : key === 'farFieldMaxTraceDistance'
                ? isFiniteInRange(value, 1, 1_000_000)
                : key === 'farFieldBias' || key === 'farFieldDitherScale'
                  ? isFiniteInRange(value, 0, 1_000)
                  : key === 'nearFieldSceneRadius'
                    ? isFiniteInRange(value, 1, 100_000)
                    : key === 'cachedLightingPreExposureEv'
                      ? isFiniteInRange(value, -16, 16)
                      : undefined;
}
function isValidSurfaceCacheAtlasSize(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 128 &&
    value <= 4096 &&
    value % 128 === 0
  );
}
function isValidSurfaceCacheLightsPerTile(value: unknown): boolean {
  return value === 1 || value === 2 || value === 4 || value === 8 || value === 16 || value === 32;
}
function validDynamicGiScreenProbeScalabilityOption(
  key: string,
  value: unknown,
): boolean | undefined {
  switch (key) {
    case 'spDownsampleFactor':
      return value === 8 || value === 16 || value === 32;
    case 'spTracingOctahedronResolution':
      return value === 8 || value === 16;
    case 'spNumAdaptiveProbes':
      return value === 4 || value === 8 || value === 16;
    case 'rcProbeResolution':
      return value === 16 || value === 32;
    default:
      return undefined;
  }
}
function validDynamicGiGatherScalabilityOption(key: string, value: unknown): boolean | undefined {
  switch (key) {
    case 'radiosityUpdateFactor':
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 512;
    case 'directLightingUpdateFactor':
      return value === 32 || value === 64 || value === 128;
    case 'rcTraceBudget':
      return typeof value === 'number' && Number.isInteger(value) && value >= 8 && value <= 1024;
    default:
      return validDynamicGiScreenProbeScalabilityOption(key, value);
  }
}
function validDynamicGiSurfaceScalabilityOption(key: string, value: unknown): boolean | undefined {
  switch (key) {
    case 'cardTexelDensityScale':
      return isFiniteInRange(value, 1, 1000);
    case 'cardMinResolution':
      return value === 2 || value === 4;
    case 'cardMaxResolution':
      return value === 256 || value === 512;
    case 'cardClipSphereRadius':
      return isFiniteInRange(value, 0, 100_000);
    case 'radiosityProbeSpacing':
      return value === 4 || value === 8;
    case 'radiosityHemisphereProbeResolution':
      return value === 3 || value === 4;
    case 'tvGridPixelSize':
      return value === 32 || value === 64 || value === 128;
    default:
      return undefined;
  }
}
function validDynamicGiTranslucencyScalabilityOption(
  key: string,
  value: unknown,
): boolean | undefined {
  switch (key) {
    case 'tvTraceFromVolume':
      return typeof value === 'boolean';
    case 'tvRcGridRes':
      return value === 12 || value === 24;
    case 'tvRcProbeResolution':
      return value === 8 || value === 16;
    case 'tvRcTraceBudget':
      return typeof value === 'number' && Number.isInteger(value) && value >= 8 && value <= 1024;
    case 'tvTracingOctRes':
      return value === 3 || value === 4;
    default:
      return undefined;
  }
}
function validDynamicGiReflAndRtScalabilityOption(
  key: string,
  value: unknown,
): boolean | undefined {
  switch (key) {
    case 'maxDynamicBlasUpdatesPerFrame':
      return (
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000
      );
    case 'reflectionsDownsampleFactor':
    case 'shortRangeAoDownsampleFactor':
    case 'shortRangeAoSliceCount':
      return value === 1 || value === 2;
    case 'reflMaxRoughnessForFoliage':
      return isFiniteInRange(value, 0, 1);
    case 'tlasBuildMode':
      return value === 'fast-build' || value === 'fast-trace';
    case 'secondaryReflectionsAllowed':
    case 'rtSkinningEnabled':
    case 'shortRangeAoBentNormal':
    case 'shortRangeAoHardwareRayTracing':
    case 'tvSpatialFilter':
    case 'reflFrontLayerEnable':
    case 'skeletalMeshCards':
      return typeof value === 'boolean';
    default:
      return undefined;
  }
}
function validDynamicGiScalabilityOption(key: string, value: unknown): boolean | undefined {
  return (
    validDynamicGiGatherScalabilityOption(key, value) ??
    validDynamicGiSurfaceScalabilityOption(key, value) ??
    validDynamicGiTranslucencyScalabilityOption(key, value) ??
    validDynamicGiReflAndRtScalabilityOption(key, value)
  );
}
function validDynamicGiSurfaceCacheOption(key: string, value: unknown): boolean | undefined {
  switch (key) {
    case 'lightingMode':
      return (
        value === 'surface-cache' ||
        value === 'hit-lighting-for-reflections' ||
        value === 'hit-lighting'
      );
    case 'surfaceCacheAtlasSize':
      return isValidSurfaceCacheAtlasSize(value);
    case 'surfaceCacheMaxCapturesPerFrame':
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1024;
    case 'surfaceCacheMaxLightsPerTile':
      return isValidSurfaceCacheLightsPerTile(value);
    case 'radiosityEnabled':
    case 'farFieldEnabled':
    case 'farFieldOcclusionOnly':
      return typeof value === 'boolean';
    default:
      return undefined;
  }
}
function isValidMaxReflectionBounces(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 64;
}
function validDynamicGiGiOption(key: string, value: unknown): boolean {
  if (value === undefined) return true;
  const scalarOk = validDynamicGiGiScalarRange(key, value);
  if (scalarOk !== undefined) return scalarOk;
  const scOk =
    validDynamicGiSurfaceCacheOption(key, value) ?? validDynamicGiScalabilityOption(key, value);
  if (scOk !== undefined) return scOk;
  return key === 'mode'
    ? value === 'dynamic-gi'
    : key === 'gather'
      ? value === 'screen-probe' || value === 'irradiance-field'
      : key === 'reflectionsEnabled'
        ? typeof value === 'boolean'
        : key === 'raysPerProbe'
          ? value === 1 || value === 2 || value === 3 || value === 4
          : key === 'maxReflectionBounces'
            ? isValidMaxReflectionBounces(value)
            : key === 'skyColor'
              ? Array.isArray(value) &&
                value.length === 3 &&
                value.every((c) => isFiniteInRange(c, 0, 1000))
              : false;
}
function validateGiProfile(gi: RenderProfile['gi']): string | undefined {
  if (gi === undefined) return undefined;
  if (!isPlainRecord(gi)) return 'RenderProfile.gi must be an object';
  const raw: Record<string, unknown> = gi,
    mode = raw.mode;
  if (mode === 'off') {
    const extra = Object.keys(raw).find((key) => key !== 'mode');
    return extra === undefined
      ? undefined
      : `RenderProfile.gi mode 'off' does not accept '${extra}'`;
  }
  if (mode !== 'dynamic-gi') return "RenderProfile.gi.mode must be 'off' or 'dynamic-gi'";
  for (const [key, value] of Object.entries(raw)) {
    if (!DYNAMIC_GI_GI_KEYS.has(key)) return `RenderProfile.gi contains unsupported field '${key}'`;
    if (!validDynamicGiGiOption(key, value)) return `RenderProfile.gi.${key} is invalid`;
  }
  return undefined;
}
function validateSsaoProfile(profile: RenderProfile): string | undefined {
  const settings = profile.ambientOcclusion;
  if (!isPlainRecord(settings) || typeof settings.enabled !== 'boolean')
    return 'RenderProfile.ambientOcclusion requires a boolean enabled field';
  if (!hasStandardAoKeys(settings))
    return 'Use Standard SSAO or GTAO on indirect lighting; remove legacy AO parameters';
  const resolved = resolveSsaoParameters(settings);
  return !resolved.ok
    ? resolved.error.hint
    : Object.keys(settings).some((key) => key !== 'enabled' && !Object.hasOwn(resolved.value, key))
      ? 'RenderProfile.ambientOcclusion contains an unsupported parameter'
      : undefined;
}
export interface MaterialRasterSourceRecord {
  readonly descriptor: GPURenderPipelineDescriptor;
  readonly fragmentSource: string | { readonly source: string };
  readonly fragmentEffects: ShaderEntryPointEffects | undefined;
}
const materialRasterSources = new WeakMap<GPURenderPipeline, MaterialRasterSourceRecord>();
export function registerMaterialRasterSource(
  pipeline: GPURenderPipeline,
  source: MaterialRasterSourceRecord,
): void {
  if (!materialRasterSources.has(pipeline)) materialRasterSources.set(pipeline, source);
}
export function materialRasterSource(
  pipeline: GPURenderPipeline,
): MaterialRasterSourceRecord | undefined {
  return materialRasterSources.get(pipeline);
}
type PickFailure = 'geometry-coverage' | 'material-coverage';
type PickDetail = Extract<ViewportHitResult, { kind: 'unavailable' }>['detail'];
export type ViewportHitDraw = Readonly<
  Record<'first' | 'count' | 'baseVertex' | 'instanceCount' | 'firstInstance', number>
> & {
  readonly indices: {
    readonly buffer: GPUBuffer;
    readonly format: 'uint16' | 'uint32';
    readonly offset?: number | undefined;
  } | null;
  readonly vertex: GPUBuffer;
  readonly bindings: readonly {
    readonly group: GPUBindGroup;
    readonly offsets?: readonly number[];
  }[];
  readonly state: MaterialRenderState | undefined;
  readonly pipeline: GPURenderPipeline;
  readonly entity: number | null;
  readonly vertexOffset?: number | undefined;
  readonly vertexStreams?: readonly MeshVertexStreamRange[] | undefined;
};
type HitPipeline = Pick<ViewportHitDraw, 'pipeline' | 'state'>;
export function createViewportHitCapture<TCamera extends object = Record<string, unknown>>(
  camera: TCamera,
  warmup = false,
) {
  const draws: ViewportHitDraw[] = [],
    recipes: HitPipeline[] = [];
  const seen = warmup ? new Map<GPURenderPipeline, Set<string>>() : undefined;
  let failure: PickFailure | undefined, detail: PickDetail;
  return {
    camera,
    draws,
    warmup,
    recipes,
    get failure() {
      return failure;
    },
    get detail() {
      return detail;
    },
    reject(reason: PickFailure, evidence?: PickDetail) {
      if (failure === undefined) {
        failure = reason;
        detail = evidence;
      }
    },
    recordPipeline({ pipeline, state }: HitPipeline) {
      if (seen === undefined || failure !== undefined || recipes.length === 32) return;
      const key = JSON.stringify(materialDepthStencil('depth32float', state));
      let variants = seen.get(pipeline);
      if (!variants) {
        variants = new Set<string>();
        seen.set(pipeline, variants);
      }
      if (variants.has(key)) return;
      variants.add(key);
      recipes.push({ pipeline, state });
    },
    registerSource(pipeline: GPURenderPipeline, source: MaterialRasterSourceRecord) {
      registerMaterialRasterSource(pipeline, source);
    },
    record(draw: ViewportHitDraw) {
      if (failure !== undefined) return;
      if (draws.length === 16384) failure = 'geometry-coverage';
      else draws.push(draw);
    },
  };
}
export type ViewportHitCapture = ReturnType<typeof createViewportHitCapture>;
export type ViewportHitPixel = Readonly<Record<'x' | 'y' | 'width' | 'height', number>>;
export type ViewportHitFrameState = object;

export interface SourceViewPreparation extends Generator<Promise<void> | undefined> {
  isCurrent(): boolean;
  isObsolete(): boolean;
  retire(): Promise<Result<void, RhiError>>;
}
export function isObsoleteSourceViewFailure(view: SourceViewPreparation, cause: unknown): boolean {
  const isGraphPrepInvalid =
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as { readonly code?: unknown }).code === 'graph-preparation-invalid';
  return (
    ((cause instanceof RhiError && cause.code === 'rhi-descriptor-invalid') ||
      isGraphPrepInvalid) &&
    view.isObsolete()
  );
}
export type BundlerOptions = {
  readonly [K in 'shaderManifestUrl' | 'build']?: string | undefined;
} & {
  readonly importTransport?: ImportTransport | undefined;
  readonly readShaderManifest?: ShaderRegistryOptions['readText'];
  readonly prepareShaderProgramCompiler?: ShaderRegistryOptions['prepareProgramCompiler'];
};
export interface RendererHostBundlerOptions extends BundlerOptions {
  readonly admittedShaderCatalog?: ShaderRegistry;
  readonly onDeviceAdmitted?: (device: {
    readonly caps: RhiCaps;
    readonly limits: RhiLimits;
  }) => void;
}
export const RECOVERY_PHASES = [
  'quiesce',
  'acquire-adapter',
  'acquire-device',
  'rehydrate',
  'compile-graph',
  'publish',
  'cleanup',
] as const;
export type RecoveryPhase = (typeof RECOVERY_PHASES)[number];
export interface PublishedLevelPreparation {
  step(): boolean | Promise<void>;
  isCurrent(): boolean;
  select(active: boolean): () => void;
  retireStep(): boolean | Promise<void>;
}

const freezeOpt = <T extends object>(v: T): Readonly<T> => Object.freeze({ ...v });

function freezeGiProfile(gi: NonNullable<RenderProfile['gi']>): NonNullable<RenderProfile['gi']> {
  if (gi.mode === 'off') return Object.freeze({ mode: 'off' });
  return Object.freeze({
    ...gi,
    ...(gi.skyColor === undefined
      ? {}
      : { skyColor: Object.freeze([...gi.skyColor]) as readonly [number, number, number] }),
  });
}

function freezeQualityBudgets(q: NonNullable<RenderProfile['quality']>) {
  return Object.freeze({
    ...q,
    ambientOcclusion: Object.freeze({ ...q.ambientOcclusion }),
    ssr: Object.freeze({ ...q.ssr }),
    ...(q.dynamicGi === undefined ? {} : { dynamicGi: Object.freeze({ ...q.dynamicGi }) }),
  });
}

function freezeBatchOrder(b: NonNullable<RenderProfile['gbufferBatchOrderDiagnostic']>) {
  return Object.freeze({
    order: b.order,
    programDigests: Object.freeze([...b.programDigests]),
  });
}

export function freezeRenderProfile(profile: RenderProfile): RenderProfile {
  const { atmosphere, quality, gbufferBatchOrderDiagnostic: batchOrder } = profile;
  const { gi, ambientOcclusion, volumetricFog } = profile;
  return Object.freeze({
    ...profile,
    ...(atmosphere === undefined ? {} : { atmosphere: freezeOpt(atmosphere) }),
    ...(quality === undefined ? {} : { quality: freezeQualityBudgets(quality) }),
    ...(batchOrder === undefined
      ? {}
      : { gbufferBatchOrderDiagnostic: freezeBatchOrder(batchOrder) }),
    ...(gi === undefined ? {} : { gi: freezeGiProfile(gi) }),
    ambientOcclusion: Object.freeze({
      ...ambientOcclusion,
      ...(ambientOcclusion.gtao === undefined ? {} : { gtao: freezeOpt(ambientOcclusion.gtao) }),
    }),
    ...(volumetricFog === undefined ? {} : { volumetricFog: freezeOpt(volumetricFog) }),
    ...(profile.lightShafts === undefined ? {} : { lightShafts: freezeOpt(profile.lightShafts) }),
    postStages: Object.freeze([...profile.postStages]) as RenderProfile['postStages'],
  });
}

export interface ViewportDisplayMapping {
  readonly width: number;
  readonly height: number;
  readonly camera?: object | undefined;
  readonly mapDisplayToScene?:
    | ((out: { x: number; y: number }, displayX: number, displayY: number) => boolean)
    | undefined;
}
