export type WaterVec2 = readonly [number, number];
export type WaterVec3 = readonly [number, number, number];
export type WaterQuat = readonly [number, number, number, number];

const DEFAULT_DOWNSTREAM_AXIS_OF_ROTATION: WaterVec3 = Object.freeze([0, 0, 0]);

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
    riverShoreFactor: 0.003,
    maxRiverAccelerationMps2: 100,
    riverTraversalPathWidthM: 3,
    maxLateralAccelerationMps2: 3,
    allowFastUpstream: false,
    alwaysAllowLateralPush: false,
    velocityPontoonIndex: 0,
    applyRiverForces: true,
    applyDownstreamAngularRotation: false,
    downstreamAxisOfRotation: DEFAULT_DOWNSTREAM_AXIS_OF_ROTATION,
    downstreamRotationStrength: 0.05,
    downstreamRotationStiffness: 20,
    downstreamRotationAngularDamping: 5,
    downstreamMaxAcceleration: 10,
    applyDrag: false,
    linearDragCoefficient: 20,
    quadraticDragCoefficient: 0.01,
    maxDragSpeedMps: 15 / 3.6,
    angularDragPerSecond: 1,
  }))();

export type WaterSplineSourcePoint = {
  readonly inputKey: number;
  readonly interpolationMode?: 'linear' | 'curve' | 'curve-clamped' | 'curve-custom-tangent';
  /** Engine-basis (x,y,z,w) rotation authority after source conversion; v2 requires normalized keys and a matching `up`. */
  readonly rotationQuat?: WaterQuat;
  readonly arriveRotationQuat?: WaterQuat;
  readonly leaveRotationQuat?: WaterQuat;
  readonly positionM: WaterVec3;
  readonly arriveTangentM: WaterVec3;
  readonly leaveTangentM: WaterVec3;
  readonly up: WaterVec3;
  readonly widthM: number;
  readonly depthM: number;
  readonly velocityMPerSec: number;
  readonly audioIntensity: number;
};

export type WaterSplineAuthoringPoint = Partial<Omit<WaterSplineSourcePoint, 'positionM'>> & {
  readonly positionM: WaterVec3;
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

/** UE 5.8 `UWaterBodyComponent::ShapeDilation = 4096.0f` cm -> 40.96 m. */
export const WATER_BODY_DEFAULT_SHAPE_DILATION_M = 40.96;
/** UE 5.8 `UWaterBodyComponent::FixedWaterDepth = 512.0` cm -> 5.12 m. */
export const WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M = 5.12;
/** UE 5.8 `UWaterBodyComponent::TargetWaveMaskDepth = 2048.f` cm -> 20.48 m (`WaterBodyComponent.cpp:113`). */
export const WATER_BODY_DEFAULT_TARGET_WAVE_MASK_DEPTH_M = 20.48;
export const WATER_UNDERWATER_POST_PROCESS_DEFAULTS = /* @__PURE__ */ Object.freeze({
  enabled: true,
  priority: 0,
  blendRadiusM: 1,
  blendWeight: 1,
});

export type WaterCollisionSource = {
  readonly type: 'none' | 'river-prism' | 'polygon' | 'box' | 'custom-mesh';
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

type WaterBodyOptionalFields = {
  /** GPU fixed depth when spline key zero has no nonzero depth; defaults to 5.12 m. */
  readonly fixedWaterDepthM?: number;
  /** Water depth in meters at which waves start attenuating (`UWaterBodyComponent::TargetWaveMaskDepth`, defaults to 20.48 m). */
  readonly targetWaveMaskDepthM?: number;
  /** Offset in meters added to the dynamically computed WaveSet max height (`UWaterBodyComponent::MaxWaveHeightOffset`, defaults to 0). */
  readonly maxWaveHeightOffsetM?: number;
  /** Curve channel depth for component bounds in local meters, independent of collision depth. Defaults to 20 m for 'ocean', 5 m for 'lake', 2.56 m for 'river', and 0 otherwise. */
  readonly channelDepthM?: number;
  /** WaterInfo footprint dilation in meters; defaults to 40.96 m. */
  readonly shapeDilationM?: number;
  readonly zoneGuid?: string;
  /** Ocean body surface extent in meters (`UWaterBodyOceanComponent::OceanExtents`, defaults to [512, 512] m); independent of Zone span and transform. */
  readonly oceanExtentM?: WaterVec2;
  /** Defaults to true (`UWaterBodyOceanComponent::bCenterOnWaterZone = true`). */
  readonly centerOnWaterZone?: boolean;
  /** Optional persisted world-space XZ fallback used when the WaterZone is not at world origin. */
  readonly savedZoneLocationWorldXZ?: WaterVec2;
  readonly waveSetGuid?: string;
  /** Non-negative Ocean dynamic height offset in meters (`UWaterBodyOceanComponent::SetHeightOffset`, clamped via `FMath::Max(0.0f, InHeightOffset)`). */
  readonly heightOffsetM?: number;
  readonly customMeshOverrideGuid?: string;
  readonly riverToLakeTransitionMaterialGuid?: string;
  readonly riverToOceanTransitionMaterialGuid?: string;
  readonly waterInfoMaterialGuid?: string;
  readonly underwaterPostProcessMaterialGuid?: string;
  readonly underwaterSettings?: {
    readonly enabled?: boolean;
    readonly priority?: number;
    readonly blendRadiusM?: number;
    readonly blendWeight?: number;
    readonly maxDepthM?: number;
  };
  readonly geometryCook?: {
    readonly splineToleranceM: number;
    readonly collisionToleranceM: number;
  };
  readonly renderOptions?: {
    readonly castShadow?: boolean;
    readonly receiveShadow?: boolean;
    readonly visible?: boolean;
  };
  /** Interior island cutout rings in local XZ meters (used by Ocean shoreline island cutouts via cooked footprint/closed Ocean `spline`; UE 5.8 Lake meshes triangulate a single closed outer spline without island/exclusion holes). */
  readonly holes?: readonly (readonly WaterVec2[])[];
  readonly waveBounds?: {
    readonly minimumM: number;
    readonly maximumM: number;
    readonly edgeBlendWidthM: number;
  };
};

export type WaterBodySource = WaterBodyOptionalFields & {
  readonly kind: 'water-body';
  readonly type: 'river' | 'lake' | 'ocean' | 'custom';
  readonly spline?: {
    readonly closed?: boolean;
    readonly points: readonly WaterSplineAuthoringPoint[];
    readonly metadataDefaults?: Partial<WaterSplineMetadataDefaults>;
    readonly interpolationVersion?: WaterSplineInterpolationVersion;
  };
  readonly baseHeightM?: number;
  readonly overlapPriority?: number;
  readonly surfaceMaterialGuid?: string;
  readonly flags?: Partial<WaterFlags>;
  readonly collision?: Partial<WaterCollisionSource>;
  /** Debug footprint; Ocean query and collision areas use their cooked geometry products. */
  readonly queryFootprint?: readonly WaterVec2[];
};

export type WaterBodyCollisionDescriptor = Readonly<{
  version: 1;
  digest: string;
  footprint: Readonly<{ outer: readonly WaterVec2[]; holes: readonly (readonly WaterVec2[])[] }>;
  minimumYM: number;
  maximumYM: number;
  box?: Readonly<{
    centerM: WaterVec3;
    halfExtentsM: WaterVec3;
  }>;
  riverSegmentConvexes?: readonly (readonly (readonly WaterVec3[])[])[];
  riverSegmentConvexTopCapVertexIndices?: readonly (readonly (readonly number[])[])[];
  customMesh?: Readonly<{
    meshGuid: string;
    vertices: readonly number[];
    indices: readonly number[];
  }>;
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
  collisionDescriptor: WaterBodyCollisionDescriptor | null;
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
  if (runtimeOnly && value.system !== 'water-advanced') return;
  const { riverBakeConfig, oceanPatchConfig } = value;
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
export type WaterBodyAsset = WaterBodyOptionalFields & {
  readonly kind: 'water-body';
  readonly type: 'river' | 'lake' | 'ocean' | 'custom';
  readonly spline: {
    readonly closed: boolean;
    readonly points: readonly WaterSplineSourcePoint[];
    readonly metadataDefaults?: WaterSplineMetadataDefaults;
    readonly interpolationVersion?: WaterSplineInterpolationVersion;
  };
  readonly baseHeightM: number;
  readonly overlapPriority: number;
  readonly surfaceMaterialGuid: string;
  readonly flags: WaterFlags;
  readonly collision: WaterCollisionSource;
  readonly queryFootprint: readonly WaterVec2[];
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

type WaterZoneOptionalFields = {
  readonly farExtentM?: { readonly spanXM: number; readonly spanZM: number };
  readonly farMaterialGuid?: string;
  /** Zone-local fixed Y for far mesh when the Zone has no Ocean owner. */
  readonly farWaterLevelM?: number;
  /** WaterBody source asset GUID that supplies the draw owner when no Ocean exists. */
  readonly farOwnerBodyGuid?: string;
  readonly priority?: number;
};

export type WaterZoneSource = WaterZoneOptionalFields & {
  readonly kind: 'water-zone';
  readonly extentM?: { readonly spanXM: number; readonly spanZM: number };
  readonly tileSizeM?: number;
  readonly tessellationFactor?: number;
  readonly lodScale?: number;
  readonly waterInfo?: {
    readonly resolution?: { readonly widthPx: number; readonly heightPx: number };
    readonly format?: 'rgba16f' | 'rgba32f';
    readonly blurRadius?: number;
    readonly localTessellation?: boolean;
    /** Local-space XYZ diameter of the sliding window; defaults to [512,100,512] meters. */
    readonly localExtentM?: WaterVec3;
  };
};

export type WaterZoneAsset = WaterZoneOptionalFields & {
  readonly kind: 'water-zone';
  readonly extentM: { readonly spanXM: number; readonly spanZM: number };
  readonly tileSizeM: number;
  readonly tessellationFactor: number;
  readonly lodScale: number;
  readonly waterInfo: {
    readonly resolution: { readonly widthPx: number; readonly heightPx: number };
    readonly format: 'rgba16f' | 'rgba32f';
    readonly blurRadius: number;
    readonly localTessellation: boolean;
    /** Local-space XYZ diameter of the sliding window; defaults to [512,100,512] meters. */
    readonly localExtentM?: WaterVec3;
  };
};

export type WaterWaveSource = {
  readonly directionXZ: WaterVec2;
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
};

export type WaterSimpleGerstnerGeneratorConfig = {
  readonly count: number;
  readonly randomness: number;
  readonly wavelengthMinM: number;
  readonly wavelengthMaxM: number;
  readonly wavelengthFalloff: number;
  readonly amplitudeMinM: number;
  readonly amplitudeMaxM: number;
  readonly amplitudeFalloff: number;
  readonly windAngleDegrees: number;
  readonly directionAngularSpreadDegrees: number;
  readonly smallWaveSteepness: number;
  readonly largeWaveSteepness: number;
  readonly steepnessFalloff: number;
};

export type WaterGeneratedWaveSource =
  | {
      readonly kind: 'generated';
      readonly seed: number;
      readonly generatorId: 'gerstner-simple';
      readonly generatorVersion: string;
      readonly generatorConfig: Partial<WaterSimpleGerstnerGeneratorConfig>;
    }
  | {
      readonly kind: 'generated';
      readonly seed: number;
      readonly generatorId: string;
      readonly generatorVersion: string;
      readonly generatorConfig: Readonly<Record<string, number | boolean>>;
    };

export type WaterWaveSetSource = {
  readonly kind: 'water-wave-set';
  readonly waveSource?:
    | {
        readonly kind?: 'generated';
        readonly seed?: number;
        readonly generatorId?: 'gerstner-simple';
        readonly generatorVersion?: string;
        readonly generatorConfig?: Partial<WaterSimpleGerstnerGeneratorConfig>;
      }
    | {
        readonly kind?: 'generated';
        readonly seed?: number;
        readonly generatorId: string;
        readonly generatorVersion?: string;
        readonly generatorConfig?: Readonly<Record<string, number | boolean>>;
      }
    | { readonly kind: 'predefined'; readonly waves: readonly WaterWaveSource[] };
  readonly maxWaveHeightM?: number;
  readonly timeSource?: 'fixed-step' | 'scene-clock';
};

export type WaterWaveSetAsset = {
  readonly kind: 'water-wave-set';
  readonly sourceMode: 'generated' | 'predefined';
  readonly sourceSeed?: number;
  readonly generatorId?: 'gerstner-simple' | (string & {});
  readonly generatorVersion?: string;
  readonly generatorConfig?:
    | Partial<WaterSimpleGerstnerGeneratorConfig>
    | Readonly<Record<string, number | boolean>>;
  readonly inputDigest: string;
  readonly waves: readonly WaterWaveSource[];
  readonly maxWaveHeightM: number;
  readonly timeSource: 'fixed-step' | 'scene-clock';
};
export type WaterAdvancedTextureFormat = 'rgba16float' | 'rgba32float';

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

type WaterSpectrumOceanConfig = Readonly<{
  readonly algorithm: 'ocean-spectrum-fft/2';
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
  readonly chopHack: number;
  readonly twiddle: 'positive';
  readonly normalization: 'none';
  readonly normalRtFormat: WaterAdvancedTextureFormat;
  /** Flat centered grid producer only; the source vertex graph has no FFT height input. */
  readonly gridMesh: { readonly extentM: WaterVec2 } | null;
}>;

export type WaterAdvancedSimulationSource = {
  readonly system: 'water-advanced';
  readonly configurationVersion: 1;
  readonly enabledFeatures: readonly ('riverBake' | 'oceanPatch')[];
  readonly riverBakeConfig?: {
    readonly sourceBodyGuid: string;
    readonly outputSourceKey: string;
    readonly bakeExtentM: WaterVec2;
    readonly queryFootprint: readonly WaterVec2[];
    readonly bakedGrid?: WaterRiverBakeGridMetadata;
  };
  readonly oceanPatchConfig?: WaterSpectrumOceanConfig;
  readonly materialGuids: readonly string[];
  readonly textureGuids: readonly string[];
};
export type WaterSimulationRecipeSource = {
  readonly kind: 'water-simulation-recipe';
} & WaterAdvancedSimulationSource;
export type WaterSimulationRecipeAsset = WaterSimulationRecipeSource;
