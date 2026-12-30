/**
 * SI-metric (m, m/s, m/s^2, s) shallow-water fluid simulation data contracts, grid resolution
 * sizing, and solver defaults in ForgeaX right-handed Y-up coordinates:
 * - Horizontal world plane: (x, z), forward -z, right +x
 * - Vertical elevation & surface normal: +y
 * - 2D fluid grid vectors (ShallowWaterVector2M): (x -> world X, y -> world Z)
 */

/** Default moving shallow-water simulation grid span in meters. */
export const SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M = 20.0;

/** Default simulation grid resolution along the longest horizontal axis. */
export const SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS = 512;

/** Standard shader parameter and render-target channel names for shallow-water fluid output. */
export const SHALLOW_WATER_GRID_CENTER_MPC_NAME = 'SimLocation';
export const SHALLOW_WATER_WORLD_GRID_SIZE_MPC_NAME = 'FluidSimSize';
export const SHALLOW_WATER_RESOLUTION_MAX_AXIS_MPC_NAME = 'FluidSimResolution';
export const SHALLOW_WATER_NORMAL_RT_MATERIAL_NAME = 'NormalAndHeight';
export const SHALLOW_WATER_VELOCITY_RT_MATERIAL_NAME = 'Velocity';
export const SHALLOW_WATER_NORMAL_RT_NAME = 'NormalRT';
export const SHALLOW_WATER_VELOCITY_RT_NAME = 'VelocityRT';

/** Default per-frame interactive collider and transient impulse slot budgets. */
export const SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM = 6;
export const SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM = 6;

/** Default sleep inactivity timeouts in seconds for the shallow-water solver and impact tracker. */
export const SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS = 15.0;
export const SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS = 5.0;

/** Vertical surface-contact half-height in meters when registering transient fluid impacts. */
export const SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M = 0.1;

/** Default SI physical and numerical integration constants for the 2D shallow-water heightfield solver. */
export const SHALLOW_WATER_BODY_SIM_DEFAULTS = Object.freeze({
  worldGridSizeM: SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M,
  resolutionMaxAxis: SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS,
  gravityMps2: 9.8,
  numSubsteps: 2,
  defaultFrameDeltaSeconds: 1.0 / 60.0,
  maxFrameDeltaSeconds: 1.0 / 90.0,
  maxDepthM: 100.0,
  maxVelocityMps: 20.0,
  manningFriction: 0.1,
  velocityDissipation: 0.999,
  flowVelocityForceGain: 3.0,
  integrationDepthMaxVelocityMps: 2.0,
  fadeOutShallowStartDxFactor: 0.1,
  fadeOutShallowSpeedMps: 0.05,
  unitSpaceRadialFalloffStart: 0.499,
  borderWidthCells: 2,
  sdfSoftCollisionFalloffM: 0.3,
  colliderMinRelativeSpeedMps: 0.3,
  impactSoftCollisionFalloffRatio: 0.8,
  overlapDistributeHalfWidth: 2,
  overlapDistributeGain: 10.0,
  overlapDistributeTimeScale: 30.0,
  velocityExtrapolateHalfWidth: 1,
  heightExtrapolateHalfWidth: 2,
  foamStrength: 0.05,
  foamDamping: 0.75,
  foamHeightOffsetM: 0.01,
  renderSmoothHalfWidth: 2,
  renderSmoothingHeightCutoffM: 0.5,
  maxFluidDisplacementM: 10.24,
  destroyFadeDurationSeconds: 1.0,
  defaultFlatRestDepthM: 2.56,
} as const);

/** Default SI parameters for static river shallow-water baking passes. */
export const SHALLOW_WATER_RIVER_DEFAULTS = Object.freeze({
  resolutionMaxAxis: 512,
  sourceSizeM: 10.0,
  simSpeed: 10.0,
  numSteps: 10,
  matchSpline: true,
  matchSplineHeightAmount: 2.0,
  removeOutsideSplineAmount: 50.0,
  smoothingWidth: 5,
  smoothingCutoffM: 5.0,
  bottomContourCaptureOffsetM: 150.0,
  bottomContourCollisionDilationM: 0.0,
} as const);

/** 2D horizontal grid vector in SI meters: (x -> world X, y -> world Z). */
export interface ShallowWaterVector2M {
  readonly x: number;
  readonly y: number;
}

/** 3D ForgeaX RH Y-up vector in SI meters: (x -> right +X, y -> vertical +Y, z -> +Z / -forward). */
export interface ShallowWaterVector3M {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ShallowWaterIntVector2 {
  readonly x: number;
  readonly y: number;
}

/**
 * Computes aspect-ratio-preserving square-cell grid dimensions (resX, resZ) bounded by
 * resolutionMaxAxis along the longer horizontal domain span.
 */
export function computeShallowWaterRiverGridResolution(
  worldGridSizeXZ: ShallowWaterVector2M,
  resolutionMaxAxis: number,
): ShallowWaterIntVector2 {
  const resMax = Math.max(1, Math.trunc(resolutionMaxAxis));
  const spanX = Math.max(1e-6, worldGridSizeXZ.x);
  const spanZ = Math.max(1e-6, worldGridSizeXZ.y);
  const cellSizeM = Math.max(spanX, spanZ) / resMax;
  const eps = 1e-8;

  let resX = resMax;
  let resZ = Math.floor((resMax * spanZ) / spanX);
  if (spanZ > spanX) {
    resX = Math.floor((resMax * spanX) / spanZ);
    resZ = resMax;
  }
  if (spanX > spanZ && Math.abs(cellSizeM * resZ - spanZ) > eps) {
    resZ += 1;
  }
  if (spanX < spanZ && Math.abs(cellSizeM * resX - spanX) > eps) {
    resX += 1;
  }
  return {
    x: Math.max(1, resX),
    y: Math.max(1, resZ),
  };
}

/** Spatial domain size and axis resolution configuration for shallow-water simulation. */
export interface ShallowWaterSimParametersInit {
  readonly worldGridSizeM?: number;
  readonly resolutionMaxAxis?: number;
}

export class ShallowWaterSimParameters {
  public worldGridSizeM: number;
  public resolutionMaxAxis: number;

  public constructor(init?: ShallowWaterSimParametersInit) {
    this.worldGridSizeM = init?.worldGridSizeM ?? SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M;
    this.resolutionMaxAxis = init?.resolutionMaxAxis ?? SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS;
  }
}

/** Transient world-space spherical impulse entry injected into the shallow-water heightfield. */
export interface ShallowWaterImpactRecord {
  readonly positionM: ShallowWaterVector3M;
  readonly velocityMps: ShallowWaterVector3M;
  readonly radiusM: number;
}

/** Global shallow-water simulation and interaction budget settings. */
export interface ShallowWaterSettingsInit {
  readonly defaultShallowWaterSimulation?: { readonly id: string } | null;
  readonly defaultShallowWaterCollisionNdc?: Record<string, unknown> | null;
  readonly defaultOceanPatchSystem?: { readonly id: string } | null;
  readonly shallowWaterSimParameters?: ShallowWaterSimParametersInit;
  readonly waterMpc?: Record<string, unknown> | null;
  readonly gridCenterMpcName?: string;
  readonly worldGridSizeMpcName?: string;
  readonly resolutionMaxAxisMpcName?: string;
  readonly normalRtMaterialName?: string;
  readonly velocityRtMaterialName?: string;
  readonly normalRtName?: string;
  readonly velocityRtName?: string;
  readonly useDefaultShallowWaterSubsystem?: boolean;
  readonly outputVelocity?: boolean;
  readonly maxActivePawnNum?: number;
  readonly maxImpulseForceNum?: number;
  readonly physicsAssetProxiesDataAsset?: Record<string, unknown> | null;
  readonly visualizeActivePawn?: boolean;
}

export class ShallowWaterSettings {
  public defaultShallowWaterSimulation: { readonly id: string } | null;
  public defaultShallowWaterCollisionNdc: Record<string, unknown> | null;
  public defaultOceanPatchSystem: { readonly id: string } | null;
  public shallowWaterSimParameters: ShallowWaterSimParameters;
  public waterMpc: Record<string, unknown> | null;
  public gridCenterMpcName: string;
  public worldGridSizeMpcName: string;
  public resolutionMaxAxisMpcName: string;
  public normalRtMaterialName: string;
  public velocityRtMaterialName: string;
  public normalRtName: string;
  public velocityRtName: string;
  public useDefaultShallowWaterSubsystem: boolean;
  public outputVelocity: boolean;
  public maxActivePawnNum: number;
  public maxImpulseForceNum: number;
  public physicsAssetProxiesDataAsset: Record<string, unknown> | null;
  public visualizeActivePawn: boolean;

  public constructor(init?: ShallowWaterSettingsInit) {
    this.defaultShallowWaterSimulation =
      init?.defaultShallowWaterSimulation === undefined
        ? { id: 'ShallowWaterBodySim' }
        : init.defaultShallowWaterSimulation;
    this.defaultShallowWaterCollisionNdc = init?.defaultShallowWaterCollisionNdc ?? null;
    this.defaultOceanPatchSystem =
      init?.defaultOceanPatchSystem === undefined
        ? { id: 'SpectralOceanPatch' }
        : init.defaultOceanPatchSystem;
    this.shallowWaterSimParameters = new ShallowWaterSimParameters(init?.shallowWaterSimParameters);
    this.waterMpc = init?.waterMpc ?? null;
    this.gridCenterMpcName = init?.gridCenterMpcName ?? SHALLOW_WATER_GRID_CENTER_MPC_NAME;
    this.worldGridSizeMpcName =
      init?.worldGridSizeMpcName ?? SHALLOW_WATER_WORLD_GRID_SIZE_MPC_NAME;
    this.resolutionMaxAxisMpcName =
      init?.resolutionMaxAxisMpcName ?? SHALLOW_WATER_RESOLUTION_MAX_AXIS_MPC_NAME;
    this.normalRtMaterialName = init?.normalRtMaterialName ?? SHALLOW_WATER_NORMAL_RT_MATERIAL_NAME;
    this.velocityRtMaterialName =
      init?.velocityRtMaterialName ?? SHALLOW_WATER_VELOCITY_RT_MATERIAL_NAME;
    this.normalRtName = init?.normalRtName ?? SHALLOW_WATER_NORMAL_RT_NAME;
    this.velocityRtName = init?.velocityRtName ?? SHALLOW_WATER_VELOCITY_RT_NAME;
    this.useDefaultShallowWaterSubsystem = init?.useDefaultShallowWaterSubsystem ?? false;
    this.outputVelocity = init?.outputVelocity ?? false;
    this.maxActivePawnNum = init?.maxActivePawnNum ?? SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM;
    this.maxImpulseForceNum =
      init?.maxImpulseForceNum ?? SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM;
    this.physicsAssetProxiesDataAsset = init?.physicsAssetProxiesDataAsset ?? null;
    this.visualizeActivePawn = init?.visualizeActivePawn ?? false;
  }

  public getCategoryName(): string {
    return 'Plugins';
  }
}
