// Single-pass conservative shallow-water fluid simulation aligned with UE 5.8 ShallowWaterSubsystem.
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import type { WaterFluidFrame, WaterFluidRecipe } from '../fluid-simulation.js';
import type { WaterInfoBed } from './water-info-kernel-feature.js';

export type { WaterInfoBed as WaterFluidBed } from './water-info-kernel-feature.js';

export const WATER_FLUID_KERNEL_FEATURE = 'kernel.water-fluid';
export const WATER_FLUID_FEATURE_IDENTITY = 'water-fluid-simulation';
export const WATER_FLUID_SHALLOW_RASTER_PASS = 'water-fluid-shallow-raster';
export const WATER_FLUID_PACK_RASTER_PASS = 'water-fluid-pack-raster';
export const WATER_FLUID_BAKE_RASTER_PASS = 'water-fluid-bake-raster';
export const MAX_WATER_FLUID_INSTANCES = 4;
export const MAX_WATER_FLUID_STEPS = 16;
export const MAX_WATER_FLUID_IMPULSES = 64;
export const MAX_WATER_FLUID_SOURCES = 8;
export const MAX_WATER_FLUID_COLLIDERS = 8;

const COLLIDER_STIFFNESS = 31;
const IDLE_DECAY_NEPERS = 14;

export type WaterFluidExecutionMode = 'compute' | 'raster' | 'disabled';

export interface WaterFluidKernelFeatureOptions {
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
}

export function resolveWaterFluidExecutionMode(
  options: WaterFluidKernelFeatureOptions = {},
): WaterFluidExecutionMode {
  const supportsCompute = options.supportsCompute ?? true;
  if (supportsCompute && (options.supportsStorageTexture ?? supportsCompute)) {
    return 'compute';
  }
  return (options.rgba32floatRenderable ?? false) || (options.rgba16floatRenderable ?? true)
    ? 'raster'
    : 'disabled';
}

type FluidStateFormat = 'rgba16float' | 'rgba32float';
type PairXZ = readonly [number, number];

const STEP_HEADER_FLOATS = 32;
const STEP_SOURCES_OFFSET = STEP_HEADER_FLOATS + MAX_WATER_FLUID_IMPULSES * 8;
const STEP_COLLIDERS_OFFSET = STEP_SOURCES_OFFSET + MAX_WATER_FLUID_SOURCES * 12;
const STEP_TAIL_OFFSET = STEP_COLLIDERS_OFFSET + MAX_WATER_FLUID_COLLIDERS * 8;
const STEP_UNIFORM_FLOATS = STEP_TAIL_OFFSET + 4;
const TEXTURE_USAGE_COMPUTE = 0x01 | 0x04 | 0x08;
const TEXTURE_USAGE_RASTER = 0x01 | 0x04 | 0x10;

function expandShaderTemplate(template: string, ...replacements: (string | number)[]): string {
  return replacements.reduce<string>(
    (acc, value, index) => acc.replaceAll(`__FX_RTPL_${index}__`, String(value)),
    template,
  );
}

const WGSL_FULLSCREEN_VS = RENDER_WGSL_ASSETS['water/fluid/fullscreen-vs'];
const WGSL_STEP_UNIFORMS = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/step-uniforms'],
  MAX_WATER_FLUID_IMPULSES * 2,
  MAX_WATER_FLUID_SOURCES * 3,
  MAX_WATER_FLUID_COLLIDERS * 2,
);
const WGSL_BED_SAMPLING = RENDER_WGSL_ASSETS['water/fluid/bed-sampling'];
const WGSL_IMPULSE_INJECTION = `
  let count = min(u32(u.flags.z + 0.5), ${MAX_WATER_FLUID_IMPULSES}u);
  for (var i = 0u; i < count; i = i + 1u) {
    let shape = u.impulses[i * 2u];
    let weight = 1.0 - smoothstep(0.0, 1.0, distance(world, shape.xy) / max(shape.z, 1e-4));
    height = height + shape.w * weight;
    foam = max(foam, u.impulses[i * 2u + 1u].x * weight);
  }`;
const WGSL_SHALLOW_CORE = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/shallow-core'],
  WGSL_BED_SAMPLING,
  MAX_WATER_FLUID_COLLIDERS,
  WGSL_IMPULSE_INJECTION,
  MAX_WATER_FLUID_SOURCES,
);
const buildShallowComputeWgsl = (format: FluidStateFormat): string =>
  expandShaderTemplate(
    RENDER_WGSL_ASSETS['water/fluid/build-shallow-compute'],
    WGSL_STEP_UNIFORMS,
    format,
    WGSL_SHALLOW_CORE,
  );
const WGSL_SHALLOW_RASTER = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/shallow-raster'],
  WGSL_STEP_UNIFORMS,
  WGSL_FULLSCREEN_VS,
  WGSL_SHALLOW_CORE,
);
const WGSL_FIELD_STRUCT = RENDER_WGSL_ASSETS['water/fluid/field-struct'];
const WGSL_FIELD_UNIFORMS = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/field-uniforms'],
  WGSL_FIELD_STRUCT,
);
const WGSL_FIELD_EVAL = RENDER_WGSL_ASSETS['water/fluid/field-eval'];
const WGSL_ELEVATION = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/elevation'],
  WGSL_BED_SAMPLING,
);
const WGSL_FIELD_COMPUTE = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/field-compute-fluid-kernel-feature'],
  WGSL_FIELD_UNIFORMS,
  WGSL_ELEVATION,
  expandShaderTemplate(
    RENDER_WGSL_ASSETS['water/fluid/field-compute-expand-shader-template'],
    WGSL_FIELD_EVAL,
  ),
);
const WGSL_FIELD_RASTER = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/field-raster-expand-shader-template'],
  WGSL_FIELD_STRUCT,
  WGSL_ELEVATION,
  expandShaderTemplate(
    RENDER_WGSL_ASSETS['water/fluid/field-raster-fragment'],
    WGSL_FULLSCREEN_VS,
    WGSL_FIELD_EVAL,
  ),
);
const WGSL_BAKE_CORE = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/bake-core'],
  WGSL_BED_SAMPLING,
);
const WGSL_BAKE_COMPUTE = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/bake-compute'],
  WGSL_FIELD_UNIFORMS.replace('out_field:', 'out_grid:'),
  WGSL_BAKE_CORE,
);
const WGSL_BAKE_RASTER = expandShaderTemplate(
  RENDER_WGSL_ASSETS['water/fluid/bake-raster'],
  WGSL_FIELD_STRUCT,
  WGSL_FULLSCREEN_VS,
  WGSL_BAKE_CORE,
);

export interface WaterFluidField {
  readonly texture: TextureId;
  readonly centerXZ: PairXZ;
  readonly extentXZ: PairXZ;
}

export interface WaterFluidGridSource {
  readonly kind: 'source' | 'sink';
  readonly centerXZ: PairXZ;
  readonly halfExtentXZ: PairXZ;
  readonly yawRadians: number;
  readonly levelY: number;
  readonly drainPerSecond: number;
  readonly velocityXZ: PairXZ;
  readonly additiveVelocity: boolean;
}

export interface WaterFluidGridCollider {
  readonly centerXZ: PairXZ;
  readonly halfExtentXZ: PairXZ;
  readonly bottomY: number;
  readonly topY: number;
  readonly round: boolean;
}

export interface WaterFluidGrid {
  readonly id: string;
  readonly bodyGuid: string;
  readonly generation: number;
  readonly reset: boolean;
  readonly resolution: PairXZ;
  readonly centerXZ: PairXZ;
  readonly extentXZ: PairXZ;
  readonly levelY: number;
  readonly useBed: boolean;
  readonly restDepthM: number;
  readonly steps: number;
  readonly dt: number;
  readonly gravity: number;
  readonly velocityLossPerSecond: number;
  readonly maximumVelocity: number;
  readonly dryDepthM: number;
  readonly maximumDepthM: number;
  readonly bake: boolean;
  readonly foamInjectionPerSecond: number;
  readonly foamSpeed: number;
  readonly foamSlopeMinimum: number;
  readonly foamSlopeRange: number;
  readonly foamLossPerSecond: number;
  readonly impulses: readonly (readonly [number, number, number, number, number])[];
  readonly sources: readonly WaterFluidGridSource[];
  readonly colliders: readonly WaterFluidGridCollider[];
}

export type WaterFluidRefusal =
  | 'instance-capacity'
  | 'step-capacity'
  | 'solver-unsupported'
  | 'source-capacity'
  | 'capability-unsupported'
  | 'texture-failed';

export interface WaterFluidAdmission {
  readonly accepted: readonly WaterFluidFrame[];
  readonly acceptedGrids: readonly string[];
  readonly refused: readonly { readonly instanceId: string; readonly reason: WaterFluidRefusal }[];
}

interface BakeTexturePair {
  readonly grid: TextureId;
  readonly normal: TextureId;
}

export interface WaterFluidBake extends BakeTexturePair {
  readonly width: number;
  readonly height: number;
}

export interface WaterFluidKernelInspection {
  readonly mode: WaterFluidExecutionMode;
  readonly stateFormat: FluidStateFormat | 'none';
  readonly instances: number;
  readonly bytes: number;
  readonly stepsExecuted: number;
  readonly impulsesQueued: number;
  readonly impulsesDropped: number;
  readonly restarts: number;
}

export interface WaterFluidKernelFeatureHandle {
  readonly mode: WaterFluidExecutionMode;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setFrames(
    frames: readonly WaterFluidFrame[],
    bed?: (bodyGuid: string) => WaterInfoBed | undefined,
    grids?: readonly WaterFluidGrid[],
    colliders?: readonly WaterFluidGridCollider[],
  ): WaterFluidAdmission;
  bake(id: string): WaterFluidBake | undefined;
  releaseBake(id: string): void;
  field(bodyGuid: string): WaterFluidField | undefined;
  inspect(): WaterFluidKernelInspection;
  dispose(): void;
}

interface PlannedSubstep {
  readIndex: number;
  writeIndex: number;
  readonly uniform: Float32Array;
  readonly uniformBytes: Uint8Array;
}

interface FluidInstanceState {
  readonly slot: number;
  readonly format: FluidStateFormat;
  readonly width: number;
  readonly height: number;
  readonly states: readonly [TextureId, TextureId];
  readonly field: TextureId;
  bakeTextures?: BakeTexturePair;
  isGridMode: boolean;
  bakeRequested: boolean;
  generation: number;
  bodyGuid: string;
  stateWritten: [boolean, boolean];
  latestStateIndex: number;
  centerXZ: [number, number];
  extentXZ: [number, number];
  readonly plannedSteps: PlannedSubstep[];
  stepCount: number;
  readonly queuedForces: Float32Array;
  queuedForceCount: number;
  bed?: WaterInfoBed | undefined;
  fieldSourceIndex: number;
  readonly fieldUniform: Float32Array;
  readonly fieldUniformBytes: Uint8Array;
  fieldDirty: boolean;
  fieldValid: boolean;
  disturbed: boolean;
  idleSeconds: number;
}

interface SubstepSolverProfile {
  readonly cellSizeX: number;
  readonly cellSizeZ: number;
  readonly dt: number;
  readonly gravityOverCellStep: number;
  readonly velocityRetention: number;
  readonly maxVelocity: number;
  readonly restDepthM: number;
  readonly dryDepthM: number;
  readonly depthCapM: number;
  readonly evaporationM: number;
  readonly fadeBackRatio: number;
  readonly foamInjection: number;
  readonly inverseFoamSpeed: number;
  readonly foamSlopeMinimum: number;
  readonly inverseFoamSlopeRange: number;
  readonly foamRetention: number;
  readonly bedLevelOffsetY: number;
  readonly surfaceLevelY: number;
}

interface SubstepCellMotion {
  readonly cellX: number;
  readonly cellZ: number;
  readonly shiftCellsX: number;
  readonly shiftCellsZ: number;
  readonly impulseCount: number;
}

function cflDepthCap(gravity: number, dt: number, cellSizeX: number): number {
  return gravity > 0 ? (0.25 * cellSizeX * cellSizeX) / (gravity * dt * dt) : 1e9;
}

function createFluidTextures(
  assets: KernelAssetApi,
  width: number,
  height: number,
  usage: number,
  specs: readonly (readonly [label: string, format: TextureFormatCode])[],
): TextureId[] | undefined {
  const created: TextureId[] = [];
  for (const [label, format] of specs) {
    const res = assets.createTexture({ width, height, format, usage, label });
    if (!res.ok) {
      for (const id of created) assets.destroyTexture(id);
      return undefined;
    }
    created.push(res.value);
  }
  return created;
}

function packCollidersAndSources(
  uniform: Float32Array,
  colliders: readonly WaterFluidGridCollider[],
  sources: readonly WaterFluidGridSource[],
  surfaceLevelY: number,
  dt: number,
): void {
  uniform.fill(0, STEP_SOURCES_OFFSET, STEP_UNIFORM_FLOATS);
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index] as WaterFluidGridSource;
    const isSink = source.kind === 'sink';
    const hasVelocity = source.velocityXZ[0] !== 0 || source.velocityXZ[1] !== 0;
    const velocityMode = !isSink && hasVelocity ? (source.additiveVelocity ? 1 : 2) : 0;
    const velocityScale = velocityMode === 1 ? dt : velocityMode === 2 ? 1 : 0;
    const levelValue = isSink
      ? Math.exp(-source.drainPerSecond * dt)
      : source.levelY - surfaceLevelY;
    uniform.set(
      [
        source.centerXZ[0],
        source.centerXZ[1],
        source.halfExtentXZ[0],
        source.halfExtentXZ[1],
        Math.cos(source.yawRadians),
        Math.sin(source.yawRadians),
        isSink ? 1 : 0,
        levelValue,
        source.velocityXZ[0] * velocityScale,
        source.velocityXZ[1] * velocityScale,
        velocityMode,
        0,
      ],
      STEP_SOURCES_OFFSET + index * 12,
    );
  }
  const colliderCount = Math.min(colliders.length, MAX_WATER_FLUID_COLLIDERS);
  for (let index = 0; index < colliderCount; index++) {
    const collider = colliders[index] as WaterFluidGridCollider;
    uniform.set(
      [
        collider.centerXZ[0],
        collider.centerXZ[1],
        collider.halfExtentXZ[0],
        collider.halfExtentXZ[1],
        collider.bottomY - surfaceLevelY,
        collider.topY - surfaceLevelY,
        collider.round ? 1 : 0,
        0,
      ],
      STEP_COLLIDERS_OFFSET + index * 8,
    );
  }
  uniform[STEP_TAIL_OFFSET] = colliderCount;
  uniform[STEP_TAIL_OFFSET + 1] = colliderCount > 0 ? COLLIDER_STIFFNESS : 0;
}

function planSingleSubstep(
  instance: FluidInstanceState,
  stepIndex: number,
  motion: SubstepCellMotion,
  profile: SubstepSolverProfile,
  colliders: readonly WaterFluidGridCollider[],
  sources: readonly WaterFluidGridSource[],
): PlannedSubstep {
  let stepPlan = instance.plannedSteps[stepIndex];
  if (!stepPlan) {
    const uniform = new Float32Array(STEP_UNIFORM_FLOATS);
    stepPlan = {
      readIndex: 0,
      writeIndex: 0,
      uniform,
      uniformBytes: new Uint8Array(uniform.buffer),
    };
    instance.plannedSteps[stepIndex] = stepPlan;
  }
  const readIndex = instance.latestStateIndex;
  const writeIndex = 1 - readIndex;
  const bed = instance.bed;
  stepPlan.uniform.set([
    motion.cellX * profile.cellSizeX,
    motion.cellZ * profile.cellSizeZ,
    instance.extentXZ[0],
    instance.extentXZ[1],
    motion.shiftCellsX,
    motion.shiftCellsZ,
    0,
    0,
    profile.gravityOverCellStep,
    profile.velocityRetention,
    profile.maxVelocity,
    profile.dt / profile.cellSizeX,
    instance.stateWritten[readIndex] ? 1 : 0,
    bed ? 1 : 0,
    motion.impulseCount,
    profile.restDepthM,
    profile.dryDepthM,
    profile.depthCapM,
    profile.evaporationM,
    profile.fadeBackRatio,
    profile.foamInjection,
    profile.inverseFoamSpeed,
    profile.foamSlopeMinimum,
    profile.inverseFoamSlopeRange,
    bed?.minX ?? 0,
    bed?.minZ ?? 0,
    bed?.invSpanX ?? 0,
    bed?.invSpanZ ?? 0,
    profile.foamRetention,
    profile.bedLevelOffsetY,
    profile.cellSizeX,
    sources.length,
  ]);
  packCollidersAndSources(stepPlan.uniform, colliders, sources, profile.surfaceLevelY, profile.dt);
  stepPlan.readIndex = readIndex;
  stepPlan.writeIndex = writeIndex;
  instance.stateWritten[writeIndex] = true;
  instance.latestStateIndex = writeIndex;
  instance.centerXZ = [motion.cellX * profile.cellSizeX, motion.cellZ * profile.cellSizeZ];
  return stepPlan;
}

function updateFieldUniformAndDirtyFlag(
  instance: FluidInstanceState,
  bedChanged: boolean,
  normalHeightScale: number,
  dryDepthM: number,
  restDepthM: number,
  cellSizeX: number,
  cellSizeZ: number,
  bedLevelOffsetY: number,
): void {
  instance.fieldSourceIndex = instance.latestStateIndex;
  const isDirty = instance.stepCount > 0 || bedChanged || !instance.fieldValid;
  instance.fieldDirty = isDirty;
  if (!isDirty && !instance.bakeRequested) return;

  const bed = instance.bed;
  instance.fieldUniform.set([
    instance.stateWritten[instance.fieldSourceIndex] ? 1 : 0,
    normalHeightScale / (2 * cellSizeX),
    normalHeightScale / (2 * cellSizeZ),
    dryDepthM,
    instance.centerXZ[0],
    instance.centerXZ[1],
    instance.extentXZ[0],
    instance.extentXZ[1],
    bed?.minX ?? 0,
    bed?.minZ ?? 0,
    bed?.invSpanX ?? 0,
    bed?.invSpanZ ?? 0,
    bed ? 1 : 0,
    restDepthM,
    bedLevelOffsetY,
    0,
  ]);
}

function buildFrameSolverProfile(
  recipe: WaterFluidRecipe,
  dt: number,
  cellSizeX: number,
  cellSizeZ: number,
  bedLevelOffsetY: number,
  surfaceLevelY: number,
): SubstepSolverProfile {
  const params = recipe.parameters;
  const isRipple = recipe.solverMode === 'ripple';
  const gravity = params.gravityMPerSecSquared;
  return {
    cellSizeX,
    cellSizeZ,
    dt,
    gravityOverCellStep: (gravity * dt) / cellSizeX,
    velocityRetention: isRipple
      ? Math.sqrt(Math.min(Math.max(1 - params.rippleDamping, 0), 1))
      : Math.exp(-params.fluidDampingPerSecond * dt),
    maxVelocity: (0.25 * cellSizeX) / dt,
    restDepthM: params.constantWaterDepthM,
    dryDepthM: params.shallowEdgeLengthM,
    depthCapM: cflDepthCap(gravity, dt, cellSizeX),
    evaporationM: params.evaporationMPerSecond * dt,
    fadeBackRatio: 1 - Math.exp(-params.shallowFadingBackPerSecond * dt),
    foamInjection: !isRipple && recipe.shallowFoamEnabled ? params.shallowFoamInjection * dt : 0,
    inverseFoamSpeed: 1 / params.shallowVelocityForFoamMPerSecond,
    foamSlopeMinimum: params.shallowFoamSlopeMinimum,
    inverseFoamSlopeRange: 1 / params.shallowFoamSlopeRange,
    foamRetention: isRipple
      ? Math.min(Math.max(params.rippleFoamDamping, 0), 1)
      : Math.exp(-params.shallowFoamFadePerSecond * dt),
    bedLevelOffsetY,
    surfaceLevelY,
  };
}

function buildGridSolverProfile(
  grid: WaterFluidGrid,
  cellSizeX: number,
  cellSizeZ: number,
  bedLevelOffsetY: number,
): SubstepSolverProfile {
  return {
    cellSizeX,
    cellSizeZ,
    dt: grid.dt,
    gravityOverCellStep: (grid.gravity * grid.dt) / cellSizeX,
    velocityRetention: Math.exp(-grid.velocityLossPerSecond * grid.dt),
    maxVelocity: Math.min(grid.maximumVelocity, (0.25 * cellSizeX) / grid.dt),
    restDepthM: grid.restDepthM,
    dryDepthM: grid.dryDepthM,
    depthCapM: Math.min(grid.maximumDepthM, cflDepthCap(grid.gravity, grid.dt, cellSizeX)),
    evaporationM: 0,
    fadeBackRatio: 0,
    foamInjection: grid.foamInjectionPerSecond * grid.dt,
    inverseFoamSpeed: 1 / Math.max(grid.foamSpeed, 1e-6),
    foamSlopeMinimum: grid.foamSlopeMinimum,
    inverseFoamSlopeRange: 1 / Math.max(grid.foamSlopeRange, 1e-6),
    foamRetention: Math.exp(-grid.foamLossPerSecond * grid.dt),
    bedLevelOffsetY,
    surfaceLevelY: grid.levelY,
  };
}

function registerFluidShaders(
  assets: KernelAssetApi,
  isRasterMode: boolean,
  rasterStateFormat: FluidStateFormat,
  rasterFieldFormat: FluidStateFormat,
): Result<Map<string, ShaderProgramId>, KernelError> {
  const programs = new Map<string, ShaderProgramId>();
  const specs = isRasterMode
    ? ([
        ['shallow', WGSL_SHALLOW_RASTER, [rasterStateFormat]],
        ['field', WGSL_FIELD_RASTER, [rasterFieldFormat]],
        ['bake', WGSL_BAKE_RASTER, [rasterFieldFormat, rasterFieldFormat]],
      ] as const)
    : ([
        ['field', WGSL_FIELD_COMPUTE],
        ['bake', WGSL_BAKE_COMPUTE],
        ['shallow.rgba16float', buildShallowComputeWgsl('rgba16float')],
        ['shallow.rgba32float', buildShallowComputeWgsl('rgba32float')],
      ] as const);

  for (const spec of specs) {
    const label = `${WATER_FLUID_KERNEL_FEATURE}.${spec[0]}`;
    const registered = assets.registerShaderProgram(
      spec.length === 3
        ? {
            code: spec[1],
            vertexEntryPoint: 'vs_fullscreen',
            fragmentEntryPoint: 'fs_main',
            layoutFamilyId: 0,
            colorFormats: spec[2],
            primitiveTopology: 'triangle-list',
            label,
          }
        : { code: spec[1], computeEntryPoint: 'cs_main', layoutFamilyId: 0, label },
    );
    if (!registered.ok) {
      for (const programId of programs.values()) assets.destroyShaderProgram(programId);
      return registered;
    }
    programs.set(spec[0], registered.value);
  }
  return ok(programs);
}

function createDisabledFluidHandle(): WaterFluidKernelFeatureHandle {
  const reason = 'capability-unsupported' as const;
  return {
    mode: 'disabled',
    feature: {
      name: WATER_FLUID_KERNEL_FEATURE,
      stage: 'before-shadow',
      enabled: false,
      install: () => ok(undefined),
    },
    setFrames: (frames, _bed, grids = []) => ({
      accepted: [],
      acceptedGrids: [],
      refused: [
        ...frames.map((frame) => ({ instanceId: frame.instance.instanceId, reason })),
        ...grids.map((grid) => ({ instanceId: grid.id, reason })),
      ],
    }),
    bake: () => undefined,
    releaseBake: () => {},
    field: () => undefined,
    inspect: () => ({
      mode: 'disabled',
      stateFormat: 'none',
      instances: 0,
      bytes: 0,
      stepsExecuted: 0,
      impulsesQueued: 0,
      impulsesDropped: 0,
      restarts: 0,
    }),
    dispose: () => {},
  };
}

function resetInstanceHistoryIfChanged(
  instance: FluidInstanceState,
  generation: number,
  forceReset: boolean,
  counters: { restarts: number },
): void {
  if (instance.generation === generation && !forceReset) return;
  instance.generation = generation;
  counters.restarts++;
  instance.stateWritten = [false, false];
  instance.queuedForceCount = 0;
  instance.fieldValid = false;
  instance.fieldDirty = true;
  instance.disturbed = false;
  instance.idleSeconds = 0;
}

function updateInstanceBedBinding(
  instance: FluidInstanceState,
  nextBed: WaterInfoBed | undefined,
): boolean {
  const prev = instance.bed;
  const changed =
    prev?.texture !== nextBed?.texture ||
    prev?.levelY !== nextBed?.levelY ||
    prev?.minX !== nextBed?.minX ||
    prev?.minZ !== nextBed?.minZ;
  instance.bed = nextBed;
  return changed;
}

export function createWaterFluidKernelFeature(
  assets: KernelAssetApi,
  options: WaterFluidKernelFeatureOptions = {},
): Result<WaterFluidKernelFeatureHandle, KernelError> {
  const mode = resolveWaterFluidExecutionMode(options);
  if (mode === 'disabled') return ok(createDisabledFluidHandle());

  const isRasterMode = mode === 'raster';
  const textureUsage = isRasterMode ? TEXTURE_USAGE_RASTER : TEXTURE_USAGE_COMPUTE;
  const rasterStateFormat: FluidStateFormat =
    options.rgba32floatRenderable === true ? 'rgba32float' : 'rgba16float';
  const rasterFieldFormat: FluidStateFormat =
    options.rgba16floatRenderable === false && options.rgba32floatRenderable === true
      ? 'rgba32float'
      : 'rgba16float';
  const effectiveStateFormat = (requested: FluidStateFormat): FluidStateFormat =>
    isRasterMode ? rasterStateFormat : requested;
  const fieldTextureFormatCode: TextureFormatCode =
    isRasterMode && rasterFieldFormat === 'rgba32float'
      ? TEXTURE_FORMAT_RGBA32_FLOAT
      : TEXTURE_FORMAT_RGBA16_FLOAT;

  const registeredPrograms = registerFluidShaders(
    assets,
    isRasterMode,
    rasterStateFormat,
    rasterFieldFormat,
  );
  if (!registeredPrograms.ok) return registeredPrograms;
  const programs = registeredPrograms.value;
  const getShaderProgram = (key: string): ShaderProgramId => programs.get(key) as ShaderProgramId;

  const instances = new Map<string, FluidInstanceState>();
  const instancesBySlot: (FluidInstanceState | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  const counters = { steps: 0, queued: 0, dropped: 0, restarts: 0 };

  const releaseBakeTextures = (instance: FluidInstanceState): void => {
    if (!instance.bakeTextures) return;
    assets.destroyTexture(instance.bakeTextures.grid);
    assets.destroyTexture(instance.bakeTextures.normal);
    delete instance.bakeTextures;
    instance.bakeRequested = false;
  };

  const releaseInstance = (instance: FluidInstanceState): void => {
    releaseBakeTextures(instance);
    assets.destroyTexture(instance.states[0]);
    assets.destroyTexture(instance.states[1]);
    assets.destroyTexture(instance.field);
    instancesBySlot[instance.slot] = undefined;
  };

  const allocateInstance = (
    slot: number,
    format: FluidStateFormat,
    width: number,
    height: number,
  ): FluidInstanceState | undefined => {
    const stateCode =
      format === 'rgba32float' ? TEXTURE_FORMAT_RGBA32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT;
    const created = createFluidTextures(assets, width, height, textureUsage, [
      [`${WATER_FLUID_KERNEL_FEATURE}.${slot}.state0`, stateCode],
      [`${WATER_FLUID_KERNEL_FEATURE}.${slot}.state1`, stateCode],
      [`${WATER_FLUID_KERNEL_FEATURE}.${slot}.field`, fieldTextureFormatCode],
    ]);
    if (!created) return undefined;
    const fieldUniform = new Float32Array(16);
    return {
      slot,
      format,
      width,
      height,
      states: [created[0] as TextureId, created[1] as TextureId],
      field: created[2] as TextureId,
      isGridMode: false,
      bakeRequested: false,
      generation: -1,
      bodyGuid: '',
      stateWritten: [false, false],
      latestStateIndex: 0,
      centerXZ: [0, 0],
      extentXZ: [1, 1],
      plannedSteps: [],
      stepCount: 0,
      queuedForces: new Float32Array(MAX_WATER_FLUID_IMPULSES * 8),
      queuedForceCount: 0,
      fieldSourceIndex: 0,
      fieldUniform,
      fieldUniformBytes: new Uint8Array(fieldUniform.buffer),
      fieldDirty: true,
      fieldValid: false,
      disturbed: false,
      idleSeconds: 0,
    };
  };

  const ensureBakeTextures = (instance: FluidInstanceState, requested: boolean): void => {
    if (requested && !instance.bakeTextures) {
      const created = createFluidTextures(assets, instance.width, instance.height, textureUsage, [
        [`${WATER_FLUID_KERNEL_FEATURE}.${instance.slot}.bake.grid`, fieldTextureFormatCode],
        [`${WATER_FLUID_KERNEL_FEATURE}.${instance.slot}.bake.normal`, fieldTextureFormatCode],
      ]);
      if (created) {
        instance.bakeTextures = {
          grid: created[0] as TextureId,
          normal: created[1] as TextureId,
        };
      }
    }
    instance.bakeRequested = requested && instance.bakeTextures !== undefined;
  };

  const evaluateInstanceSleep = (
    instance: FluidInstanceState,
    recipe: WaterFluidRecipe,
    referenceStepDt: number,
    hasActiveDisturbance: boolean,
  ): boolean => {
    if (hasActiveDisturbance) {
      instance.disturbed = true;
      instance.idleSeconds = 0;
    }
    const params = recipe.parameters;
    const foamDecayRate =
      recipe.solverMode === 'ripple'
        ? -Math.log(Math.min(Math.max(params.rippleFoamDamping, 1e-4), 1)) / referenceStepDt
        : params.shallowFoamFadePerSecond;
    const slowestDecayRate = Math.min(
      Math.max(params.fluidDampingPerSecond, params.shallowFadingBackPerSecond),
      Math.max(foamDecayRate, 1e-4),
    );
    const isSleeping =
      instance.stateWritten[instance.latestStateIndex] === true &&
      (!instance.disturbed || instance.idleSeconds * slowestDecayRate >= IDLE_DECAY_NEPERS);
    if (isSleeping) instance.disturbed = false;
    return isSleeping;
  };

  const planFluidFrame = (
    instance: FluidInstanceState,
    frame: WaterFluidFrame,
    bed: WaterInfoBed | undefined,
    colliders: readonly WaterFluidGridCollider[],
  ): void => {
    const recipe = frame.instance.recipe;
    const params = recipe.parameters;
    resetInstanceHistoryIfChanged(instance, frame.simulationGeneration, frame.initialize, counters);
    instance.isGridMode = false;
    instance.bakeRequested = false;
    instance.bodyGuid = frame.instance.bodyGuid;

    const activeBed = recipe.terrainMode === 'water-info' ? bed : undefined;
    const bedChanged = updateInstanceBedBinding(instance, activeBed);
    instance.extentXZ = [recipe.gridExtentM[0], recipe.gridExtentM[1]];
    const cellSizeX = instance.extentXZ[0] / instance.width;
    const cellSizeZ = instance.extentXZ[1] / instance.height;

    for (const impulse of frame.impulses) {
      if (instance.queuedForceCount === MAX_WATER_FLUID_IMPULSES) {
        counters.dropped++;
        continue;
      }
      counters.queued++;
      instance.queuedForces.set(
        [
          impulse.positionM[0],
          impulse.positionM[2],
          impulse.radiusM,
          impulse.heightDeltaM,
          impulse.foamStrength,
        ],
        instance.queuedForceCount++ * 8,
      );
    }

    const bedLevelOffsetY = activeBed ? frame.instance.centerM[1] - activeBed.levelY : 0;
    const gridMoved = frame.steps.some(
      (step) =>
        Math.round(step.centerM[0] / cellSizeX) !==
          Math.round(step.previousCenterM[0] / cellSizeX) ||
        Math.round(step.centerM[2] / cellSizeZ) !== Math.round(step.previousCenterM[2] / cellSizeZ),
    );
    const referenceStepDt = frame.steps[0]?.dt ?? 1 / recipe.virtualFps;
    const hasActiveDisturbance =
      instance.queuedForceCount > 0 || colliders.length > 0 || gridMoved || bedChanged;
    instance.stepCount = evaluateInstanceSleep(
      instance,
      recipe,
      referenceStepDt,
      hasActiveDisturbance,
    )
      ? 0
      : frame.steps.length;

    if (instance.stepCount === 0 && !instance.stateWritten[instance.latestStateIndex]) {
      instance.centerXZ = [
        Math.round(frame.previousCenterM[0] / cellSizeX) * cellSizeX,
        Math.round(frame.previousCenterM[2] / cellSizeZ) * cellSizeZ,
      ];
    }

    for (let index = 0; index < instance.stepCount; index++) {
      const step = frame.steps[index] as (typeof frame.steps)[number];
      const cellX = Math.round(step.centerM[0] / cellSizeX);
      const cellZ = Math.round(step.centerM[2] / cellSizeZ);
      const stepPlan = planSingleSubstep(
        instance,
        index,
        {
          cellX,
          cellZ,
          shiftCellsX: cellX - Math.round(step.previousCenterM[0] / cellSizeX),
          shiftCellsZ: cellZ - Math.round(step.previousCenterM[2] / cellSizeZ),
          impulseCount: index === 0 ? instance.queuedForceCount : 0,
        },
        buildFrameSolverProfile(
          recipe,
          step.dt,
          cellSizeX,
          cellSizeZ,
          bedLevelOffsetY,
          frame.instance.centerM[1],
        ),
        colliders,
        [],
      );
      if (index === 0 && instance.queuedForceCount > 0) {
        stepPlan.uniform.set(
          instance.queuedForces.subarray(0, instance.queuedForceCount * 8),
          STEP_HEADER_FLOATS,
        );
      }
    }

    if (instance.stepCount > 0) {
      if (!hasActiveDisturbance) instance.idleSeconds += instance.stepCount * referenceStepDt;
      instance.queuedForceCount = 0;
    }

    const normalHeightScale =
      recipe.solverMode === 'ripple'
        ? Math.max(params.normalHeightScale, params.shallowNormalHeightScale)
        : params.shallowNormalHeightScale;
    updateFieldUniformAndDirtyFlag(
      instance,
      bedChanged,
      normalHeightScale,
      params.shallowEdgeLengthM,
      params.constantWaterDepthM,
      cellSizeX,
      cellSizeZ,
      bedLevelOffsetY,
    );
  };

  const planFluidGrid = (
    instance: FluidInstanceState,
    grid: WaterFluidGrid,
    bed: WaterInfoBed | undefined,
  ): void => {
    resetInstanceHistoryIfChanged(instance, grid.generation, grid.reset, counters);
    instance.isGridMode = true;
    ensureBakeTextures(instance, grid.bake);
    instance.bodyGuid = grid.bodyGuid;

    const activeBed = grid.useBed ? bed : undefined;
    const bedChanged = updateInstanceBedBinding(instance, activeBed);
    instance.extentXZ = [grid.extentXZ[0], grid.extentXZ[1]];
    const cellSizeX = instance.extentXZ[0] / instance.width;
    const cellSizeZ = instance.extentXZ[1] / instance.height;
    const cellX = Math.round(grid.centerXZ[0] / cellSizeX);
    const cellZ = Math.round(grid.centerXZ[1] / cellSizeZ);
    const previousCellX = Math.round(instance.centerXZ[0] / cellSizeX);
    const previousCellZ = Math.round(instance.centerXZ[1] / cellSizeZ);
    const bedLevelOffsetY = activeBed ? grid.levelY - activeBed.levelY : 0;

    const impulseCount = Math.min(grid.impulses.length, MAX_WATER_FLUID_IMPULSES);
    counters.dropped += grid.impulses.length - impulseCount;
    const movedCell = cellX !== previousCellX || cellZ !== previousCellZ;
    if (
      impulseCount > 0 ||
      movedCell ||
      grid.bake ||
      bedChanged ||
      grid.sources.length > 0 ||
      grid.colliders.length > 0
    ) {
      instance.disturbed = true;
      instance.idleSeconds = 0;
    }
    instance.stepCount =
      instance.stateWritten[instance.latestStateIndex] === true && !instance.disturbed
        ? 0
        : grid.steps;

    const profile = buildGridSolverProfile(grid, cellSizeX, cellSizeZ, bedLevelOffsetY);
    for (let index = 0; index < instance.stepCount; index++) {
      const isFirst = index === 0;
      const stepPlan = planSingleSubstep(
        instance,
        index,
        {
          cellX,
          cellZ,
          shiftCellsX: isFirst ? cellX - previousCellX : 0,
          shiftCellsZ: isFirst ? cellZ - previousCellZ : 0,
          impulseCount: isFirst ? impulseCount : 0,
        },
        profile,
        grid.colliders,
        grid.sources,
      );
      if (isFirst) {
        for (let impIndex = 0; impIndex < impulseCount; impIndex++) {
          stepPlan.uniform.set(
            grid.impulses[impIndex] as readonly number[],
            STEP_HEADER_FLOATS + impIndex * 8,
          );
        }
      }
    }
    if (!instance.stateWritten[instance.latestStateIndex]) {
      instance.centerXZ = [cellX * cellSizeX, cellZ * cellSizeZ];
    }
    updateFieldUniformAndDirtyFlag(
      instance,
      bedChanged,
      1,
      grid.dryDepthM,
      grid.restDepthM,
      cellSizeX,
      cellSizeZ,
      bedLevelOffsetY,
    );
  };

  type GraphBuilder = KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  type PassPrepareResources = Parameters<
    NonNullable<Parameters<GraphBuilder['addComputePass']>[1]['prepare']>
  >[1];

  interface FluidPassDescriptor {
    readonly rasterName: string;
    readonly computeName: string;
    readonly reads: readonly KernelGraphTextureHandle[];
    readonly writes: readonly [
      KernelGraphTextureHandle,
      readonly [number, number, number, number],
    ][];
    readonly rasterBindings: readonly [number, KernelGraphTextureHandle][];
    readonly computeBindings: readonly [number, KernelGraphTextureHandle][];
    readonly rasterShaderKey: string;
    readonly computeShaderKey: (instance: FluidInstanceState) => string;
    readonly when: () => boolean;
    readonly selectUniformBytes: (instance: FluidInstanceState) => Uint8Array | undefined;
    readonly onEncoded?: (instance: FluidInstanceState) => void;
  }

  const registerFluidPass = (
    builder: GraphBuilder,
    slot: number,
    descriptor: FluidPassDescriptor,
  ): Result<unknown, KernelError> => {
    let bindingSet: BindingSetId | 0 = 0;
    const prepareForBindings =
      (bindings: readonly [number, KernelGraphTextureHandle][]) =>
      (_frame: KernelStandardPipelineFrame, resources: PassPrepareResources) => {
        const instance = instancesBySlot[slot];
        const uniformBytes = instance ? descriptor.selectUniformBytes(instance) : undefined;
        if (!uniformBytes) return;
        const slice = resources.writeUniform(uniformBytes);
        const setBuilder = resources.beginBindingSet();
        setBuilder.bindUniformSlice(0, slice.offset, slice.length);
        for (const [slotIndex, textureHandle] of bindings) {
          resources.bindTexture(setBuilder, slotIndex, textureHandle);
        }
        bindingSet = setBuilder.finish();
      };

    if (isRasterMode) {
      return builder.addRasterPass(descriptor.rasterName, {
        reads: [...descriptor.reads],
        colorAttachments: descriptor.writes.map(([target, clearColor]) => ({
          target,
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearColor: [...clearColor] as [number, number, number, number],
        })),
        when: descriptor.when,
        prepare: prepareForBindings(descriptor.rasterBindings),
        encode: (pass) => {
          const instance = instancesBySlot[slot];
          if (instance && bindingSet) {
            pass.drawFullscreen(getShaderProgram(descriptor.rasterShaderKey), bindingSet);
            descriptor.onEncoded?.(instance);
          }
        },
      });
    }
    return builder.addComputePass(descriptor.computeName, {
      textureReads: [...descriptor.reads],
      textureWrites: descriptor.writes.map(([target]) => target),
      when: descriptor.when,
      prepare: prepareForBindings(descriptor.computeBindings),
      encode: (pass) => {
        const instance = instancesBySlot[slot];
        if (instance && bindingSet) {
          pass.dispatch(
            getShaderProgram(descriptor.computeShaderKey(instance)),
            bindingSet,
            0,
            0,
            Math.ceil(instance.width / 8),
            Math.ceil(instance.height / 8),
            1,
          );
          descriptor.onEncoded?.(instance);
        }
      },
    });
  };

  const installSlotPasses = (builder: GraphBuilder, slot: number): Result<void, KernelError> => {
    const importedStateFormat: FluidStateFormat = isRasterMode ? rasterStateFormat : 'rgba16float';
    const importedFieldFormat: FluidStateFormat = isRasterMode ? rasterFieldFormat : 'rgba16float';
    const importSlotTexture = (
      suffix: string,
      pickTexture: (instance: FluidInstanceState) => TextureId | undefined,
      format: FluidStateFormat | 'rgba8unorm' = importedStateFormat,
    ) =>
      builder.importTexture(
        `${WATER_FLUID_KERNEL_FEATURE}.${slot}.${suffix}`,
        { format },
        (frame) =>
          (instancesBySlot[slot] && pickTexture(instancesBySlot[slot])) ??
          frame.defaultWhiteTexture,
      );

    const bedRes = importSlotTexture('bed', (inst) => inst.bed?.texture, 'rgba8unorm');
    if (!bedRes.ok) return bedRes;
    const bedHandle = bedRes.value;

    for (let stepIndex = 0; stepIndex < MAX_WATER_FLUID_STEPS; stepIndex++) {
      const readRes = importSlotTexture(`step${stepIndex}.read`, (inst) =>
        stepIndex < inst.stepCount
          ? inst.states[inst.plannedSteps[stepIndex]?.readIndex ?? 0]
          : undefined,
      );
      if (!readRes.ok) return readRes;
      const writeRes = importSlotTexture(`step${stepIndex}.write`, (inst) =>
        stepIndex < inst.stepCount
          ? inst.states[inst.plannedSteps[stepIndex]?.writeIndex ?? 1]
          : undefined,
      );
      if (!writeRes.ok) return writeRes;
      const stepPass = registerFluidPass(builder, slot, {
        rasterName: `${WATER_FLUID_SHALLOW_RASTER_PASS}.${slot}.${stepIndex}`,
        computeName: `${WATER_FLUID_KERNEL_FEATURE}.${slot}.step${stepIndex}`,
        reads: [readRes.value, bedHandle],
        writes: [[writeRes.value, [0, 0, 0, 0]]],
        rasterBindings: [
          [1, readRes.value],
          [2, bedHandle],
        ],
        computeBindings: [
          [1, readRes.value],
          [3, writeRes.value],
          [4, bedHandle],
        ],
        rasterShaderKey: 'shallow',
        computeShaderKey: (inst) => `shallow.${inst.format}`,
        when: () => stepIndex < (instancesBySlot[slot]?.stepCount ?? 0),
        selectUniformBytes: (inst) => inst.plannedSteps[stepIndex]?.uniformBytes,
        onEncoded: () => {
          counters.steps++;
        },
      });
      if (!stepPass.ok) return stepPass;
    }

    const tailHandles: KernelGraphTextureHandle[] = [];
    const tailSpecs = [
      [
        'field.source',
        importedStateFormat,
        (i: FluidInstanceState) => i.states[i.fieldSourceIndex],
      ],
      ['field.target', importedFieldFormat, (i: FluidInstanceState) => i.field],
      ['bake.grid', importedFieldFormat, (i: FluidInstanceState) => i.bakeTextures?.grid],
      ['bake.normal', importedFieldFormat, (i: FluidInstanceState) => i.bakeTextures?.normal],
    ] as const;
    for (const [suffix, fmt, pick] of tailSpecs) {
      const res = importSlotTexture(suffix, pick, fmt);
      if (!res.ok) return res;
      tailHandles.push(res.value);
    }
    const [sourceHandle, fieldHandle, bakeGridHandle, bakeNormalHandle] = tailHandles as [
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
    ];

    const fieldPass = registerFluidPass(builder, slot, {
      rasterName: `${WATER_FLUID_PACK_RASTER_PASS}.${slot}`,
      computeName: `${WATER_FLUID_KERNEL_FEATURE}.${slot}.field`,
      reads: [sourceHandle, bedHandle],
      writes: [[fieldHandle, [0, 0, 0, 0]]],
      rasterBindings: [
        [1, sourceHandle],
        [2, bedHandle],
      ],
      computeBindings: [
        [1, sourceHandle],
        [2, fieldHandle],
        [3, bedHandle],
      ],
      rasterShaderKey: 'field',
      computeShaderKey: () => 'field',
      when: () => instancesBySlot[slot]?.fieldDirty === true,
      selectUniformBytes: (inst) => inst.fieldUniformBytes,
      onEncoded: (inst) => {
        inst.fieldDirty = false;
        inst.fieldValid = true;
      },
    });
    if (!fieldPass.ok) return fieldPass;

    const bakePass = registerFluidPass(builder, slot, {
      rasterName: `${WATER_FLUID_BAKE_RASTER_PASS}.${slot}`,
      computeName: `${WATER_FLUID_KERNEL_FEATURE}.${slot}.bake`,
      reads: [sourceHandle, bedHandle],
      writes: [
        [bakeGridHandle, [0, 0, 0, 0]],
        [bakeNormalHandle, [0, 0, 1, 1]],
      ],
      rasterBindings: [
        [1, sourceHandle],
        [2, bedHandle],
      ],
      computeBindings: [
        [1, sourceHandle],
        [2, bakeGridHandle],
        [3, bedHandle],
        [4, bakeNormalHandle],
      ],
      rasterShaderKey: 'bake',
      computeShaderKey: () => 'bake',
      when: () => instancesBySlot[slot]?.bakeRequested === true,
      selectUniformBytes: (inst) => inst.fieldUniformBytes,
    });
    return bakePass.ok ? ok(undefined) : bakePass;
  };

  const refuseGrid = (grid: WaterFluidGrid): WaterFluidRefusal | undefined => {
    if (grid.steps > MAX_WATER_FLUID_STEPS) return 'step-capacity';
    return grid.sources.length > MAX_WATER_FLUID_SOURCES ? 'source-capacity' : undefined;
  };

  const refuseFrame = (frame: WaterFluidFrame): WaterFluidRefusal | undefined => {
    if (
      frame.instance.recipe.solverMode === 'shallow' &&
      frame.instance.recipe.configurationVersion !== 2
    ) {
      return 'solver-unsupported';
    }
    return frame.steps.length > MAX_WATER_FLUID_STEPS ? 'step-capacity' : undefined;
  };

  const frameStateFormat = (frame: WaterFluidFrame): FluidStateFormat =>
    effectiveStateFormat(
      frame.instance.recipe.targets.height.format === 'rgba32float' ? 'rgba32float' : 'rgba16float',
    );

  const pruneStaleInstances = (
    frames: readonly WaterFluidFrame[],
    grids: readonly WaterFluidGrid[],
  ): void => {
    for (const [instanceId, instance] of instances) {
      const grid = grids.find((candidate) => candidate.id === instanceId);
      const frame = frames.find((candidate) => candidate.instance.instanceId === instanceId);
      const matchesGrid = Boolean(
        grid &&
          !refuseGrid(grid) &&
          instance.format === effectiveStateFormat('rgba32float') &&
          instance.width === grid.resolution[0] &&
          instance.height === grid.resolution[1],
      );
      const matchesFrame = Boolean(
        frame &&
          !refuseFrame(frame) &&
          instance.format === frameStateFormat(frame) &&
          instance.width === frame.instance.recipe.resolution[0] &&
          instance.height === frame.instance.recipe.resolution[1],
      );
      if (!matchesGrid && !matchesFrame) {
        releaseInstance(instance);
        instances.delete(instanceId);
      }
    }
  };

  const obtainInstance = (
    instanceId: string,
    format: FluidStateFormat,
    width: number,
    height: number,
  ): FluidInstanceState | WaterFluidRefusal => {
    const existing = instances.get(instanceId);
    if (existing) return existing;
    const freeSlot = instancesBySlot.indexOf(undefined);
    if (freeSlot < 0) return 'instance-capacity';
    const created = allocateInstance(freeSlot, format, width, height);
    if (!created) return 'texture-failed';
    instancesBySlot[freeSlot] = created;
    instances.set(instanceId, created);
    return created;
  };

  return ok({
    mode,
    feature: {
      name: WATER_FLUID_KERNEL_FEATURE,
      stage: 'before-shadow',
      enabled: false,
      install(builder) {
        for (let slot = 0; slot < MAX_WATER_FLUID_INSTANCES; slot++) {
          const installed = installSlotPasses(builder, slot);
          if (!installed.ok) return installed;
        }
        return ok(undefined);
      },
    },
    setFrames(frames, bed, grids = [], colliders = []) {
      pruneStaleInstances(frames, grids);
      const accepted: WaterFluidFrame[] = [];
      const acceptedGrids: string[] = [];
      const refused: { instanceId: string; reason: WaterFluidRefusal }[] = [];

      for (const frame of frames) {
        const instanceOrRefusal =
          refuseFrame(frame) ??
          obtainInstance(
            frame.instance.instanceId,
            frameStateFormat(frame),
            frame.instance.recipe.resolution[0],
            frame.instance.recipe.resolution[1],
          );
        if (typeof instanceOrRefusal === 'string') {
          refused.push({ instanceId: frame.instance.instanceId, reason: instanceOrRefusal });
        } else {
          planFluidFrame(instanceOrRefusal, frame, bed?.(frame.instance.bodyGuid), colliders);
          accepted.push(frame);
        }
      }
      for (const grid of grids) {
        const instanceOrRefusal =
          refuseGrid(grid) ??
          obtainInstance(
            grid.id,
            effectiveStateFormat('rgba32float'),
            grid.resolution[0],
            grid.resolution[1],
          );
        if (typeof instanceOrRefusal === 'string') {
          refused.push({ instanceId: grid.id, reason: instanceOrRefusal });
        } else {
          planFluidGrid(instanceOrRefusal, grid, bed?.(grid.bodyGuid));
          acceptedGrids.push(grid.id);
        }
      }
      return { accepted, acceptedGrids, refused };
    },
    bake(instanceId) {
      const instance = instances.get(instanceId);
      if (!instance?.bakeTextures || !instance.bakeRequested) return undefined;
      return { ...instance.bakeTextures, width: instance.width, height: instance.height };
    },
    releaseBake(instanceId) {
      const instance = instances.get(instanceId);
      if (instance) releaseBakeTextures(instance);
    },
    field(bodyGuid) {
      let matched: FluidInstanceState | undefined;
      for (const instance of instances.values()) {
        if (instance.bodyGuid === bodyGuid && (!matched || instance.isGridMode)) {
          matched = instance;
        }
      }
      return matched
        ? { texture: matched.field, centerXZ: matched.centerXZ, extentXZ: matched.extentXZ }
        : undefined;
    },
    inspect() {
      let bytes = 0;
      const fieldBytesPerPixel = isRasterMode && rasterFieldFormat === 'rgba32float' ? 16 : 8;
      for (const instance of instances.values()) {
        const stateBytesPerPixel = instance.format === 'rgba32float' ? 16 : 8;
        const bakeBytesPerPixel = instance.bakeTextures ? fieldBytesPerPixel * 2 : 0;
        bytes +=
          instance.width *
          instance.height *
          (fieldBytesPerPixel + bakeBytesPerPixel + 2 * stateBytesPerPixel);
      }
      return {
        mode,
        stateFormat: isRasterMode ? rasterStateFormat : 'rgba32float',
        instances: instances.size,
        bytes,
        stepsExecuted: counters.steps,
        impulsesQueued: counters.queued,
        impulsesDropped: counters.dropped,
        restarts: counters.restarts,
      };
    },
    dispose() {
      for (const instance of instances.values()) releaseInstance(instance);
      instances.clear();
      for (const programId of programs.values()) assets.destroyShaderProgram(programId);
    },
  });
}
