export type WaterVec2 = readonly [number, number];
export type WaterVec3 = readonly [number, number, number];
export type WaterQuat = readonly [number, number, number, number];

/** Synchronous water buoyancy defaults in SI units. */
export const WATER_BUOYANCY_DEFAULTS = /* @__PURE__ */ (() =>
  Object.freeze({
    buoyancyCoefficientNPerM3: 1000,
    dampingNPerMps: 1000,
    dampingNPerMpsSquared: 100,
    rampMinSpeedMps: 20 / 3.6,
    rampMaxSpeedMps: 50 / 3.6,
    rampMax: 1,
    maxBuoyantForceN: 50000,
    centerPontoonsOnCOM: true,
    riverVelocityStrength: 0.01,
    riverShoreFactor: 0.3,
    maxRiverAccelerationMps2: 100,
    riverTraversalPathWidthM: 3,
    maxLateralAccelerationMps2: 3,
    allowFastUpstream: false,
    alwaysAllowLateralPush: false,
    velocityPontoonIndex: 0,
    applyRiverForces: true,
    applyDrag: false,
    linearDragCoefficient: 20,
    quadraticDragCoefficient: 0.01,
    maxDragSpeedMps: 15 / 3.6,
    angularDragPerSecond: 1,
  }))();

export type WaterSplineSourcePoint = {
  readonly inputKey: number;
  readonly interpolationMode?: 'linear' | 'curve' | 'curve-clamped' | 'curve-custom-tangent';
  /** Engine-basis (x,y,z,w) rotation authority after source conversion; v1 requires normalized keys and a matching `up`. */
  readonly rotationQuat?: WaterQuat;
  readonly arriveRotationQuat?: WaterQuat;
  readonly leaveRotationQuat?: WaterQuat;
  readonly positionM: WaterVec3;
  readonly arriveTangentM: WaterVec3;
  readonly leaveTangentM: WaterVec3;
  readonly up: WaterVec3;
  readonly rollAngle: number;
  readonly angleUnit: 'degrees';
  readonly widthM: number;
  readonly depthM: number;
  readonly velocityMPerSec: number;
  readonly audioIntensity: number;
};

export type WaterSplineMetadataDefaults = Readonly<
  Pick<WaterSplineSourcePoint, 'widthM' | 'depthM' | 'velocityMPerSec' | 'audioIntensity'>
>;
export type WaterSplineInterpolationVersion = 'water-spline/2';

export type WaterFlags = {
  readonly affectsWaterInfo: boolean;
  readonly affectsWaterMesh: boolean;
  readonly affectsLandscape: boolean;
};

export const WATER_BODY_DEFAULT_SHAPE_DILATION_M = 40.96;
export const WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M = 5.12;
export const WATER_UNDERWATER_POST_PROCESS_DEFAULTS = /* @__PURE__ */ Object.freeze({
  enabled: true,
  priority: 0,
  blendRadiusM: 1,
  blendWeight: 1,
});

export type WaterCollisionSource = {
  readonly type: 'none' | 'river-prism' | 'polygon' | 'custom-mesh';
  readonly enabled: boolean;
  /** Packed membership/filter groups used by general scene queries. */
  readonly collisionGroups?: number;
  readonly points?: readonly WaterVec2[];
  readonly meshGuid?: string;
  /** Lake box full vertical depth in meters; half-height is channelDepthM / 2. */
  readonly channelDepthM?: number;
  /** Ocean box vertical half-height in meters, corresponding to CollisionExtents.Z. */
  readonly collisionHalfHeightM?: number;
  /** Ocean collision box X/Z world half extents in meters, independent of OceanExtents and actor scale. */
  readonly collisionHalfExtentsM?: WaterVec2;
  /** Full vertical offset in meters; collision center uses half this offset. */
  readonly collisionHeightOffsetM?: number;
};

export type WaterBodySource = {
  readonly kind: 'water-body';
  readonly type: 'river' | 'lake' | 'ocean' | 'custom';
  readonly spline: {
    readonly closed: boolean;
    readonly points: readonly WaterSplineSourcePoint[];
    readonly metadataDefaults?: WaterSplineMetadataDefaults;
    readonly interpolationVersion?: WaterSplineInterpolationVersion;
  };
  readonly baseHeightM: number;
  /** GPU fixed depth when spline key zero has no nonzero depth; defaults to 5.12 m. */
  readonly fixedWaterDepthM?: number;
  readonly overlapPriority: number;
  /** Total conservative world-Y wave envelope, including any authored bound offset. */
  readonly maxWaveHeightM: number;
  /** River/Lake component-bound upper expansion in local meters; already included in maxWaveHeightM. Defaults to 0. */
  readonly maxWaveHeightOffsetM?: number;
  /** Curve channel depth for component bounds in local meters, independent of collision depth. Defaults to 0. */
  readonly channelDepthM?: number;
  /** WaterInfo footprint dilation in meters; defaults to 40.96 m. */
  readonly shapeDilationM?: number;
  readonly surfaceMaterialGuid: string;
  readonly flags: WaterFlags;
  readonly collision: WaterCollisionSource;
  /** Debug footprint; Ocean query and collision areas use their cooked geometry products. */
  readonly queryFootprint: readonly WaterVec2[];
  readonly zoneGuid?: string;
  /** Ocean body surface/collision extent in meters; independent of Zone span and transform. */
  readonly oceanExtentM?: WaterVec2;
  /** Defaults to true; the visible Ocean center is resolved from the saved Zone world position during Pack cook. */
  readonly centerOnWaterZone?: boolean;
  /** Persisted world-space XZ fallback used when the WaterZone is not loaded. */
  readonly savedZoneLocationWorldXZ?: WaterVec2;
  readonly waveSetGuid?: string;
  readonly heightOffsetM?: number;
  readonly customMeshOverrideGuid?: string;
  readonly riverToLakeTransitionMaterialGuid?: string;
  readonly riverToOceanTransitionMaterialGuid?: string;
  /** Optional rendered terminal join; native query height/depth/flow are unchanged. */
  readonly transitionContinuity?: Readonly<{
    target: 'ocean';
    endpoint: 'end';
    reachM: number;
    blendWidthM: number;
  }>;
  readonly waterInfoMaterialGuid?: string;
  /** Material for generated River/Lake/Ocean static meshes; omission uses surfaceMaterialGuid. */
  readonly lodMaterialGuid?: string;
  readonly underwaterPostProcessMaterialGuid?: string;
  readonly underwaterSettings?: {
    readonly enabled: boolean;
    readonly priority: number;
    readonly blendRadiusM?: number;
    readonly blendWeight?: number;
    readonly maxDepthM: number;
  };
  readonly geometryCook?: {
    readonly splineToleranceM: number;
    readonly collisionToleranceM: number;
  };
  readonly renderOptions?: {
    readonly castShadow: boolean;
    readonly receiveShadow: boolean;
    readonly visible: boolean;
  };
  /** Interior Lake island cutout rings in local XZ meters. */
  readonly holes?: readonly (readonly WaterVec2[])[];
  readonly waveBounds?: {
    readonly minimumM: number;
    readonly maximumM: number;
    readonly edgeBlendWidthM: number;
  };
};

export type WaterBodyCollisionDescriptorV1 = Readonly<{
  version: 1;
  digest: string;
  footprint: Readonly<{ outer: readonly WaterVec2[]; holes: readonly (readonly WaterVec2[])[] }>;
  minimumYM: number;
  maximumYM: number;
  riverSegmentConvexes?: readonly (readonly (readonly WaterVec3[])[])[];
  /** Version 1 never carries cooker-owned River cap roles. */
  riverSegmentConvexTopCapVertexIndices?: never;
  customMesh?: Readonly<{
    meshGuid: string;
    vertices: readonly number[];
    indices: readonly number[];
  }>;
}>;

export type WaterBodyCollisionDescriptorV2 = Readonly<{
  version: 2;
  digest: string;
  footprint: Readonly<{ outer: readonly WaterVec2[]; holes: readonly (readonly WaterVec2[])[] }>;
  minimumYM: number;
  maximumYM: number;
  riverSegmentConvexes: readonly (readonly (readonly WaterVec3[])[])[];
  /** Cook-owned top-cap roles for each convex in the deterministic River hull set. */
  riverSegmentConvexTopCapVertexIndices: readonly (readonly (readonly number[])[])[];
}>;

export type WaterBodyGeometrySnapshot = Readonly<{
  queryFootprint: Readonly<{
    version: 1;
    digest: string;
    outer: readonly WaterVec2[];
    holes: readonly (readonly WaterVec2[])[];
  }>;
  queryVolume: Readonly<{ version: 1; digest: string; minimumYM: number; maximumYM: number }>;
  /** Projected XZ union of resolved Custom override triangles for WaterMesh participation. */
  waterMeshFootprint?: Readonly<{
    version: 1;
    digest: string;
    rings: readonly (readonly WaterVec2[])[];
  }>;
  collisionDescriptor: WaterBodyCollisionDescriptorV1 | WaterBodyCollisionDescriptorV2 | null;
}>;

// Water authoring and runtime admission use the same field/kind pairs. Load the
// layout only when a Water consumer asks for it.
function createWaterBodyReferenceLayout() {
  const surface = ['surfaceMaterialGuid', 'material'] as const;
  const zone = ['zoneGuid', 'water-zone'] as const;
  const waves = ['waveSetGuid', 'water-wave-set'] as const;
  const override = ['customMeshOverrideGuid', 'mesh'] as const;
  const collision = ['collision.meshGuid', 'mesh'] as const;
  const segments = ['riverSegmentMeshGuids', 'mesh'] as const;
  const cookedMeshFields = [
    'visibleMeshGuid',
    'waterInfoMeshGuid',
    'dilatedWaterInfoMeshGuid',
    'collisionMeshGuid',
  ] as const;
  const meshOutputs = cookedMeshFields.map((field) => [field, 'mesh'] as const);
  const materialSlots = (
    [
      'riverToLakeTransitionMaterialGuid',
      'riverToOceanTransitionMaterialGuid',
      'waterInfoMaterialGuid',
      'lodMaterialGuid',
      'underwaterPostProcessMaterialGuid',
    ] as const
  ).map((field) => [field, 'material'] as const);
  const registry = [
    surface,
    zone,
    waves,
    override,
    collision,
    ...meshOutputs,
    segments,
    ...materialSlots,
  ] as const;
  const scene = [
    surface,
    segments,
    override,
    collision,
    ...meshOutputs,
    ...materialSlots,
    zone,
    waves,
  ] as const;
  for (const pair of registry) Object.freeze(pair);
  return Object.freeze({
    registry: Object.freeze(registry),
    authored: Object.freeze([surface, zone, waves, override, collision, ...materialSlots] as const),
    scene: Object.freeze(scene),
    cookedMeshFields: Object.freeze(cookedMeshFields),
    materialSlots: Object.freeze(materialSlots),
  });
}

let bodyReferenceLayout: ReturnType<typeof createWaterBodyReferenceLayout> | undefined;
export function waterBodyReferenceLayout(): ReturnType<typeof createWaterBodyReferenceLayout> {
  bodyReferenceLayout ??= createWaterBodyReferenceLayout();
  return bodyReferenceLayout;
}

export type WaterReferenceKind = string | readonly string[];
export type WaterReferenceEntry = readonly [
  guid: string,
  expectedKind: WaterReferenceKind,
  field: string,
  arrayIndex?: number,
];

function isWaterRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function collectWaterSimulationReferences(
  value: Record<string, unknown>,
  add: (guid: unknown, kind: WaterReferenceKind, field: string, index?: number) => void,
  addArray: (guids: unknown, kind: WaterReferenceKind, field: string) => void,
  runtimeOnly: boolean,
): void {
  addArray(value.materialGuids, 'material', 'materialGuids');
  addArray(value.textureGuids, 'texture', 'textureGuids');
  if (value.system === 'fluid-simulation' && 'impulseNoiseGuid' in value)
    add(value.impulseNoiseGuid, ['texture', 'gpu-texture'], 'impulseNoiseGuid');
  if (runtimeOnly && value.system !== 'water-advanced') return;
  const { shallowStageConfig, riverBakeConfig, oceanPatchConfig } = value;
  if (isWaterRecord(shallowStageConfig))
    addArray(shallowStageConfig.materialGuids, 'material', 'shallowStageConfig.materialGuids');
  if (isWaterRecord(riverBakeConfig))
    add(riverBakeConfig.sourceBodyGuid, 'water-body', 'riverBakeConfig.sourceBodyGuid');
  if (
    isWaterRecord(oceanPatchConfig) &&
    (!runtimeOnly || oceanPatchConfig.algorithm === 'ocean-spectrum-fft/2')
  )
    add(oceanPatchConfig.noiseTextureGuid, 'texture', 'oceanPatchConfig.noiseTextureGuid');
}

/** Shared Water asset reference walker for Pack production and runtime payload validation. */
export function collectWaterAssetReferences(
  asset: unknown,
  options: { readonly scope?: 'registry' | 'authored'; readonly runtimeOnly?: boolean } = {},
): readonly WaterReferenceEntry[] {
  if (!isWaterRecord(asset)) return [];
  const scope = options.scope ?? 'registry';
  const runtimeOnly = options.runtimeOnly ?? false;
  const entries: WaterReferenceEntry[] = [];
  const add = (guid: unknown, kind: WaterReferenceKind, field: string, index?: number) => {
    if (typeof guid === 'string')
      entries.push(index === undefined ? [guid, kind, field] : [guid, kind, field, index]);
  };
  const addArray = (guids: unknown, kind: WaterReferenceKind, field: string) => {
    if (Array.isArray(guids))
      for (const [index, guid] of guids.entries()) add(guid, kind, field, index);
  };
  if (asset.kind === 'water-body') {
    const pairs =
      scope === 'authored'
        ? waterBodyReferenceLayout().authored
        : waterBodyReferenceLayout().registry;
    for (const [field, kind] of pairs) {
      if (field === 'riverSegmentMeshGuids') addArray(asset[field], kind, field);
      else if (field === 'collision.meshGuid')
        add(isWaterRecord(asset.collision) ? asset.collision.meshGuid : undefined, kind, field);
      else add(asset[field], kind, field);
    }
  } else if (asset.kind === 'water-zone') {
    add(asset.farMaterialGuid, 'material', 'farMaterialGuid');
  } else if (asset.kind === 'water-simulation-recipe') {
    collectWaterSimulationReferences(asset, add, addArray, runtimeOnly);
  }
  return entries;
}

/** Cooked output references and authoritative geometry facts owned by Pack. */
export type WaterBodyAsset = WaterBodySource & {
  /** Pack-published mesh outputs, one for each authored River spline segment. */
  readonly riverSegmentMeshGuids?: readonly string[];
  readonly visibleMeshGuid?: string;
  readonly waterInfoMeshGuid?: string;
  /** WaterInfo dilation mesh: River fringe/caps, or Lake/Ocean full offset polygon. */
  readonly dilatedWaterInfoMeshGuid?: string;
  readonly collisionMeshGuid?: string;
  /** Pack output contract v2; absent on legacy bodies that predate separate WaterInfo dilation. */
  readonly waterGeometryVersion?: 2;
  /** Cooked actor-local visible Ocean center in meters. Pack derives it; sources do not author it. */
  readonly oceanCenterM?: WaterVec2;
  /** Frozen Pack transform used by world-dependent geometry and spline-metric sampling. */
  readonly geometryAuthoringWorldMatrixM?: readonly number[];
  readonly geometrySnapshot?: WaterBodyGeometrySnapshot;
};

export type WaterZoneSource = {
  readonly kind: 'water-zone';
  readonly extentM: { readonly spanXM: number; readonly spanZM: number };
  readonly tileSizeM: number;
  readonly tessellationFactor: number;
  readonly lodScale: number;
  /** Presence selects the genuine static-mesh raster/GPU traversal path. */
  readonly gpuMesh?: {
    readonly supersampling: number;
    readonly msaaSamples: 1 | 4;
    readonly occlusion: 'disabled' | 'hzb' | 'precise' | 'hzb-precise';
  };
  readonly waterInfo: {
    readonly resolution: { readonly widthPx: number; readonly heightPx: number };
    readonly format: 'rgba16f' | 'rgba32f';
    readonly blurRadius: number;
    readonly localTessellation: boolean;
    /** Local-space XYZ diameter of the sliding window; defaults to [512,100,512] meters. */
    readonly localExtentM?: WaterVec3;
  };
  readonly farExtentM?: { readonly spanXM: number; readonly spanZM: number };
  readonly farMaterialGuid?: string;
  /** Zone is the fixed default; view-window follows an Ocean's local tessellation window. */
  readonly farMeshBoundary?: 'zone' | 'view-window';
  /** Zone-local fixed Y for far mesh when the Zone has no Ocean owner. */
  readonly farWaterLevelM?: number;
  /** WaterBody source asset GUID that supplies the draw owner when no Ocean exists. */
  readonly farOwnerBodyGuid?: string;
  readonly priority?: number;
};
export type WaterZoneAsset = WaterZoneSource;

export type WaterWaveSource = {
  readonly directionXZ: WaterVec2;
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
};
export type WaterWaveSetSource = {
  readonly kind: 'water-wave-set';
  readonly waveSource:
    | {
        readonly kind: 'generated';
        readonly seed: number;
        readonly generatorId: string;
        readonly generatorVersion: string;
        readonly generatorConfig: Readonly<Record<string, number | boolean>>;
      }
    | { readonly kind: 'predefined'; readonly waves: readonly WaterWaveSource[] };
  readonly depthMaskM: number;
  readonly maxWaveHeightM: number;
  readonly timeSource: 'fixed-step' | 'scene-clock';
};

export type WaterWaveSetAsset = {
  readonly kind: 'water-wave-set';
  readonly sourceMode: 'generated' | 'predefined';
  readonly sourceSeed?: number;
  readonly generatorId?: string;
  readonly generatorVersion?: string;
  readonly generatorConfig?: Readonly<Record<string, number | boolean>>;
  readonly inputDigest: string;
  readonly waves: readonly WaterWaveSource[];
  readonly depthMaskM: number;
  readonly maxWaveHeightM: number;
  readonly timeSource: 'fixed-step' | 'scene-clock';
};

export type WaterFluidSimulationSource = {
  readonly system: 'fluid-simulation';
  /** 1 preserves legacy kernels; 2 uses signed shallow divergence and free-surface displacement. */
  readonly configurationVersion: 1 | 2;
  readonly solverMode: 'ripple' | 'shallow';
  readonly terrainMode: 'none' | 'constant-depth' | 'water-info';
  readonly resolution: readonly [number, number];
  readonly virtualFps: number;
  readonly maxStepsPerFrame: number;
  readonly gridExtentM: WaterVec2;
  /** Independent scalar WaveFoam capture domain; its live center belongs to the Scene instance. */
  readonly waveFoam: Readonly<{ resolution: number; gridExtentM: number }>;
  readonly targets: Readonly<Record<WaterFluidTarget, WaterFluidTargetSource>>;
  readonly injectionLimits: Readonly<{
    heightDeltaM: { readonly encodedRange: WaterVec2; readonly unit: 'm' };
    foamStrength: { readonly encodedRange: WaterVec2; readonly unit: 'unitless' };
  }>;
  /** Accepted queued/active impulses count toward capacity and survive disable or recipe edits. */
  readonly maxImpulses: number;
  /** Default impulse parent noise, resolved through the ordinary recipe asset closure. */
  readonly impulseNoiseGuid: string;
  readonly parameters: Readonly<{
    travelSpeed: number;
    rippleDamping: number;
    rippleFoamDamping: number;
    rippleFoamErasure: number;
    fluidDampingPerSecond: number;
    gravityMPerSecSquared: number;
    shallowEdgeLengthM: number;
    shallowFadingBackPerSecond: number;
    terrainUseWaterDepthOnly: number;
    shallowFoamFadePerSecond: number;
    shallowFoamInjection: number;
    shallowVelocityForFoamMPerSecond: number;
    shallowFoamSlopeMinimum: number;
    shallowFoamSlopeRange: number;
    shallowNormalHeightScale: number;
    constantWaterDepthM: number;
    evaporationMPerSecond: number;
    maskThreshold: number;
    /** Shallow output-normal parameters; Ripple uses its selected R-only material kernel. */
    normalHeightScale: number;
    normalDefaultDepthM: number;
    normalFoamAmount: number;
    normalFoamHeightScale: number;
    normalEdgeFalloff: number;
    waveNormalAmount: number;
    waveNormalBias: number;
    waveMinimumHeightM: number;
    waveHeightDivisorM: number;
    waveEdgeFalloff: number;
    waveTimeBiasSeconds: number;
    /** Applied once per outer frame, independently of fixed solver callback count. */
    foamFadePerFrame: number;
    foamDiffusion: number;
    foamEdgeFalloff: number;
    foamWetPerMeter: number;
    foamWetFadePerFrame: number;
    foamToneMapDensity: number;
  }>;
  readonly shallowFoamEnabled: boolean;
  readonly foamEnabled: boolean;
  /** Version 1 selects the built-in kernels; material overrides are unsupported. */
  readonly materialGuids: readonly [];
  /** Additional texture overrides are unsupported; impulseNoiseGuid is the consumed input. */
  readonly textureGuids: readonly [];
};
export type WaterFluidTarget =
  | 'height'
  | 'velocity'
  | 'normalHeight'
  | 'forces'
  | 'velocityForces'
  | 'wave'
  | 'foam';
export type WaterFluidTargetChannels =
  | 'ripple-height-m'
  /** R=depth m, G=bed m. After Divergence, B is the dimensionless source alias (100/m)*G, not world height. */
  | 'shallow-depth-bed-m'
  | 'velocity-xz-m/s'
  /** RG=tangent normal XZ. B=Ripple positive-X height m, or Shallow depth minus default depth m. */
  | 'normal-xz-height-m'
  /** R=height delta m, G=source numeric foam (cm-domain strength), B=0, A=1. */
  | 'height-foam-mask'
  | 'wave-foam'
  | 'foam';
export interface WaterFluidTargetSource {
  readonly format: 'rgba16float' | 'rgba32float' | 'rg32float' | 'rg16float';
  readonly filter: 'nearest' | 'linear';
  readonly address: 'clamp-to-edge' | 'repeat';
  readonly origin: 'top-left';
  readonly channels: WaterFluidTargetChannels;
  readonly clear: readonly [number, number, number, number];
}
export type WaterAdvancedStageProfile = 'water-body-shallow/2' | 'river-shallow/2';
export const WATER_ADVANCED_DEBUG_WRITER_ORDER = {
  'water-body-shallow/2': ['height-collider-speed', 'normal', 'cell-speed'],
  'river-shallow/2': ['depth-collider', 'water-info-speed', 'bottom-contour'],
} as const;
export type WaterAdvancedDebugWriter =
  | { readonly kind: 'height-collider-speed'; readonly speedMultiplier: number }
  | {
      readonly kind:
        | 'normal'
        | 'cell-speed'
        | 'depth-collider'
        | 'water-info-speed'
        | 'bottom-contour';
    };
export type WaterAdvancedTextureFormat = 'rgba16float' | 'rgba32float';
export type WaterDispersiveOceanConfig = {
  readonly algorithm: 'mode-projected-gravity/1';
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly centerXZ: WaterVec2;
  readonly baseHeightM: number;
  /** Uniform linear-wave reference depth, not a varying Terrain depth. */
  readonly referenceDepthM: number;
  readonly gravityMPerSec2: number;
  /** Increasing surface-relative slab boundaries, from -referenceDepthM to zero. */
  readonly sourceSlabBoundariesM: readonly number[];
  readonly collisions: {
    readonly kind: 'simple' | 'distance-field';
    readonly collisionGroups: number;
    readonly maxElements: number;
    readonly fieldStepM: number;
    readonly maximumFieldSamplesPerColumn: number;
  };
  readonly maximumIntervalSeconds: number;
  /** Artistic gain for full-displacement entry waves and their buoyancy feedback. Default 1; surface transport is unchanged. */
  readonly entryWaveMultiplier?: number;
  /** Artistic gain for conservative surface-transport waves and their external buoyancy feedback. Finite nonnegative; default 1. */
  readonly surfaceTransportMultiplier?: number;
  /** Positive free-wave amplitude decay rate; exp(-rate * seconds), preserving mean displaced water. Default 0.35/s. */
  readonly waveDampingPerSecond?: number;
  readonly boundary:
    | { readonly kind: 'periodic' }
    | { readonly kind: 'absorbing'; readonly widthM: number; readonly dampingPerSecond: number };
  readonly foam: {
    readonly slopeThreshold: number;
    readonly emissionPerSecond: number;
    readonly decayPerSecond: number;
  };
  readonly normalRtFormat: WaterAdvancedTextureFormat;
  readonly gridMesh: null;
};
/** Authored input for the independent River material normal/height detail producer. */
export type WaterVisualNormalDetailFftConfig = Readonly<{
  readonly noiseTextureGuid: string;
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  /** Spectral amplitude in m squared; the source kernel's cm convention is internal. */
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
  readonly slosh: number;
  readonly normalRtFormat: WaterAdvancedTextureFormat;
}>;
export type WaterDispersiveOceanVisualConfig = WaterDispersiveOceanConfig &
  Readonly<{ readonly visualNormalDetailFft: WaterVisualNormalDetailFftConfig }>;
export type WaterAdvancedShallowStage =
  | 'Create Vertices'
  | 'Create Triangles'
  | 'Init'
  | 'Init Foam'
  | 'Pre Sim'
  | 'River Source and Sink'
  | 'Distribute Overlap Volume'
  | 'Extrapolate Velocities'
  | 'Advect Water'
  | 'Extrapolate Height'
  | 'Update Velocity'
  | 'Update Depth'
  | 'Post Sim'
  | 'Compute Normals'
  | 'Prep Debug'
  | 'Prep Debug Beauty'
  | 'Foam'
  | 'Live Sim - Blur Normals';

type WaterRiverBakeGridMetadataBase = Readonly<{
  readonly textureGuid: string;
  readonly sourceRecipeGuid: string;
  readonly sourceRecipeVersion: string;
  readonly sourceBodyGuid: string;
  readonly sourceBodyGeneration: number;
  readonly simulationGeneration: number;
  readonly sequence: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly width: number;
  readonly height: number;
  readonly originXZ: WaterVec2;
  readonly originYM: number;
  readonly spacingXZ: WaterVec2;
}>;

/** Cold-load qualifications kept separate from the existing world-lattice mapping. */
export type WaterRiverBakeGridMetadataV2 = WaterRiverBakeGridMetadataBase &
  Readonly<{
    readonly version: 'water-river-bake/2';
    /** Required paired direct solver-normal texture in the Bake lattice. */
    readonly normalTextureGuid: string;
    readonly normalBasis: 'lattice-axis0-axis1-up/1';
    readonly sourceWorldMatrixM: readonly number[];
    readonly sourceGeometryProjectionHash: string;
    readonly sourceFrame: Readonly<{
      readonly generation: number;
      readonly sequence: number;
      readonly step: number;
      readonly timeSeconds: number;
    }>;
  }>;

export type WaterRiverBakeGridMetadata = WaterRiverBakeGridMetadataV2;

type WaterAdvancedSimulationBase = {
  readonly system: 'water-advanced';
  /** shallowFoam is an explicit Engine extension to the WaterBody source stage profile. */
  readonly enabledFeatures: readonly ('shallow' | 'shallowFoam' | 'riverBake' | 'oceanPatch')[];
  readonly shallowStageConfig?: {
    readonly stageProfile: WaterAdvancedStageProfile;
    readonly gridResolution: readonly [number, number];
    readonly extentM: WaterVec2;
    readonly baseHeightM: number;
    readonly initialDepthM: number;
    readonly gravityMPerSec2: number;
    readonly frictionPerSecond: number;
    readonly maximumVelocityMPerSec: number;
    readonly dryDepthM: number;
    readonly maximumDepthM: number;
    readonly keepWaterDepthInsideColliders: boolean;
    readonly distributeOverlapVolume: boolean;
    readonly advection: 'bilinear' | 'cubic';
    readonly advectionVelocityMultiplier: number;
    readonly velocityDissipationPerSecond: number;
    readonly complexUpwind: boolean;
    readonly upwind: boolean;
    readonly depthLimiter: boolean;
    /** SI m/s in integrationDepthMax * cellSizeM / (gravityMPerSec2 * deltaSeconds). */
    readonly integrationDepthMax: number;
    readonly thinFilmDepthM: number;
    readonly thinFilmDampingPerSecond: number;
    readonly edgeDissipationEnabled: boolean;
    readonly overlapRadiusCells: number;
    readonly overlapVolumeMultiplier: number;
    readonly collisionFalloff: number;
    /** Selects the native collision geometry capture path. */
    readonly rigidMeshCollisions:
      | { readonly kind: 'disabled' }
      | {
          readonly kind: 'simple' | 'distance-field';
          readonly accurate: boolean;
          readonly useWaterHeightForCollision: boolean;
          readonly collisionGroups: number;
          readonly collisionOffsetCells: number;
          readonly overlapThicknessCells: number;
          readonly softCollisionFalloffM: number;
          readonly maxElements: number;
        };
    readonly postSimVelocityBlurRadiusCells: number;
    readonly normalSmoothingRadiusCells: number;
    /** Authored minimum and maximum of the normal/foam output range. */
    readonly normalFoamRange: WaterVec2;
    /** Remaining lifetime, in seconds, over which depth-following height fades to its origin. */
    readonly startFadeSeconds: number;
    readonly runLiveSimulation: boolean;
    readonly followPawn: boolean;
    readonly waterInfoRequired: boolean;
    readonly foam: {
      readonly advectionVelocityMultiplier: number;
      readonly dissipationRatePerSecond: number;
      readonly dissipationSubtractionPerSecond: number;
      readonly minimum: number;
      readonly maximum: number;
      readonly emission: {
        readonly vorticity: { readonly range: WaterVec2; readonly multiplier: number };
        readonly curvature: { readonly range: WaterVec2; readonly multiplier: number };
        readonly speed: { readonly range: WaterVec2; readonly multiplier: number };
        readonly depthDifference: { readonly range: WaterVec2; readonly multiplier: number };
        readonly multiplier: number;
        readonly maximum: number;
        readonly depthRestrictionRangeM: WaterVec2;
        readonly speedRestrictionRangeMPerSec: WaterVec2;
      };
    };
    readonly debug: {
      readonly enabled: boolean;
      readonly writers: readonly WaterAdvancedDebugWriter[];
      /** Independent River Foam writer gate; does not use Prep Debug's enabled gate. */
      readonly foamEmission: boolean;
    };
    readonly beautyEnabled: boolean;
    readonly materialGuids: readonly string[];
    readonly normalRtFormat: WaterAdvancedTextureFormat;
  };
  readonly substepConfig?: {
    readonly numSteps: number;
    readonly simSpeed: number;
    readonly timeStepSource: 'frame-delta';
    /** Running shallow simulations require a positive authored application cap. */
    readonly deltaLimit:
      | { readonly kind: 'source-default' }
      | { readonly kind: 'application-cap'; readonly maximumDeltaSeconds: number };
  };
  readonly riverBakeConfig?: {
    readonly sourceBodyGuid: string;
    readonly outputSourceKey: string;
    readonly bakeExtentM: WaterVec2;
    readonly queryFootprint: readonly WaterVec2[];
    readonly bakedGrid?: WaterRiverBakeGridMetadata;
  };
  readonly materialGuids: readonly string[];
  readonly textureGuids: readonly string[];
};
type WaterSpectrumOceanConfig = WaterVisualNormalDetailFftConfig &
  Readonly<{
    readonly algorithm: 'ocean-spectrum-fft/2';
    readonly chopHack: number;
    readonly twiddle: 'positive';
    readonly normalization: 'none';
    /** Flat centered grid producer only; the source vertex graph has no FFT height input. */
    readonly gridMesh: { readonly extentM: WaterVec2 } | null;
  }>;
/** Version 1 supports mode-projected residual waves and standalone spectral FFT. */
export type WaterAdvancedSimulationV1Source = WaterAdvancedSimulationBase &
  Readonly<{
    readonly configurationVersion: 1;
    readonly oceanPatchConfig?: WaterDispersiveOceanConfig | WaterSpectrumOceanConfig;
  }>;
/** Version 2 opts the mode-projected World owner into its independent visual FFT child. */
export type WaterAdvancedSimulationV2Source = WaterAdvancedSimulationBase &
  Readonly<{
    readonly configurationVersion: 2;
    readonly oceanPatchConfig: WaterDispersiveOceanVisualConfig;
  }>;
export type WaterAdvancedSimulationSource =
  | WaterAdvancedSimulationV1Source
  | WaterAdvancedSimulationV2Source;
export type WaterSimulationRecipeSource = { readonly kind: 'water-simulation-recipe' } & (
  | WaterFluidSimulationSource
  | WaterAdvancedSimulationSource
);
export type WaterSimulationRecipeAsset = WaterSimulationRecipeSource;
