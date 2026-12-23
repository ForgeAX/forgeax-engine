/**
 * Pure 1:1 SI-metric (m, m/s, m/s^2, s) & ForgeaX RH Y-up data contracts and defaults of
 * Shallow-water fluid simulation runtime:
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Public/ShallowWaterCommon.h (lines 10-30)
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Public/ShallowWaterSettings.h (lines 17-64)
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterSettings.cpp (lines 7-18)
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterSubsystem.cpp (lines 35-83, 677)
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Public/ShallowWaterRiverActor.h (lines 50-143)
 * - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterRiverActor.cpp (lines 61-62, 584-602)
 *
 * Coordinate convention: ForgeaX right-handed Y-up:
 * - Horizontal world plane: (x, z), forward -z, right +x
 * - Vertical elevation & upward surface normal: +y (1 m = 100 cm)
 * - 2D fluid simulation grid vectors (ShallowWaterVector2M): (x -> world X, y -> world Z)
 */

/**  FShallowWaterSimParameters::WorldGridSize = 2000.f cm -> 20.0 m (ShallowWaterCommon.h:18). */
export const SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M = 20.0;

/**  FShallowWaterSimParameters::ResolutionMaxAxis = 512 (ShallowWaterCommon.h:20). */
export const SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS = 512;

/**  ShallowWaterSettings MPC & RT parameter names (ShallowWaterSettings.h:36-48). */
export const SHALLOW_WATER_GRID_CENTER_MPC_NAME = 'SimLocation';
export const SHALLOW_WATER_WORLD_GRID_SIZE_MPC_NAME = 'FluidSimSize';
export const SHALLOW_WATER_RESOLUTION_MAX_AXIS_MPC_NAME = 'FluidSimResolution';
export const SHALLOW_WATER_NORMAL_RT_MATERIAL_NAME = 'NormalAndHeight';
export const SHALLOW_WATER_VELOCITY_RT_MATERIAL_NAME = 'Velocity';
export const SHALLOW_WATER_NORMAL_RT_NAME = 'NormalRT';
export const SHALLOW_WATER_VELOCITY_RT_NAME = 'VelocityRT';

/**  ShallowWaterSettings interaction budgets (ShallowWaterSettings.h:55-57). */
export const SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM = 6;
export const SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM = 6;

/**  CVars & tracker defaults (ShallowWaterSubsystem.cpp:43-55). */
export const SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS = 15.0;
export const SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS = 5.0;

/**
 *  ShallowWater subsystem::RegisterImpact vertical line trace half-height along ForgeaX +Y/-Y:
 * +-10.f cm -> +-0.10 m (ShallowWaterSubsystem.cpp:677).
 */
export const SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M = 0.1;

/**
 * Verbatim SI-metric GPU solver constants decoded from shallow-water body solver
 * (SimStage[3..12], Exp[2226..2228, 2870]) and SampleFluidSimulation (@ 0x20dcd).
 */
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

/**
 * Verbatim SI-metric defaults from ShallowWaterRiver
 * (ShallowWaterRiverActor.h:50-143, ShallowWaterRiverActor.cpp:61-62).
 */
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

/**
 * 2D horizontal grid vector in SI meters: (x -> ForgeaX world X, y -> ForgeaX world Z).
 */
export interface ShallowWaterVector2M {
  readonly x: number;
  readonly y: number;
}

/**
 * 3D ForgeaX RH Y-up vector in SI meters: (x -> right +X, y -> vertical elevation +Y, z -> +Z / -forward).
 */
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
 * Implementation of ShallowWaterRiver::Rebuild() grid resolution sizing
 * (ShallowWaterRiverActor.cpp:584-602) in SI meters across horizontal (X, Z) span.
 */
export function computeShallowWaterRiverGridResolution(
  worldGridSizeXZ: ShallowWaterVector2M,
  resolutionMaxAxis: number,
): ShallowWaterIntVector2 {
  const resMax = Math.max(1, Math.trunc(resolutionMaxAxis));
  const spanX = Math.max(1e-6, worldGridSizeXZ.x);
  const spanZ = Math.max(1e-6, worldGridSizeXZ.y);
  const cellSizeM = Math.max(spanX, spanZ) / resMax;
  const smallNumber = 1e-8;

  let resX = resMax;
  let resZ = Math.floor((resMax * spanZ) / spanX);
  if (spanZ > spanX) {
    resX = Math.floor((resMax * spanX) / spanZ);
    resZ = resMax;
  }
  if (spanX > spanZ && Math.abs(cellSizeM * resZ - spanZ) > smallNumber) {
    resZ += 1;
  }
  if (spanX < spanZ && Math.abs(cellSizeM * resX - spanX) > smallNumber) {
    resX += 1;
  }
  return {
    x: Math.max(1, resX),
    y: Math.max(1, resZ),
  };
}

/**
 * 1:1 translation of FShallowWaterSimParameters (ShallowWaterCommon.h:13-21) in SI meters.
 */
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

/**
 * Procedural impact record for NDC_ShallowWater
 * (ShallowWaterSettings.h:28, ShallowWaterSubsystem.cpp:712-728) in ForgeaX RH Y-up SI meters.
 */
export interface ShallowWaterImpactRecord {
  readonly positionM: ShallowWaterVector3M;
  readonly velocityMps: ShallowWaterVector3M;
  readonly radiusM: number;
}

/**
 * Implementation of ShallowWaterSettings (ShallowWaterSettings.h:17-64, ShallowWaterSettings.cpp:7-18).
 */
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
        ? { id: 'Grid2D_OceanPatch' }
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

  /**  ShallowWaterSettings::GetCategoryName() (ShallowWaterSettings.cpp:15-18). */
  public getCategoryName(): string {
    return 'Plugins';
  }
}
