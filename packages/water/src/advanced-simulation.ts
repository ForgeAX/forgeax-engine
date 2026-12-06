import { AssetGuid } from '@forgeax/engine-pack/source';
import {
  canonicalJson,
  err,
  ok,
  type Result,
  sha256,
  type WaterAdvancedShallowStage,
  type WaterAdvancedSimulationSource,
} from '@forgeax/engine-types';
import { copyFrozenWaterPayload } from './asset-payload.js';
import { type Vec2, type Vec3, type WaterError, WaterQueryFlags } from './contracts';
import { AdvancedSimLifecycle, copy2, copy3, isValidCompletion } from './gpu-sim-lifecycle.js';
import type { WaterSystem } from './system';
import { validateWaterAsset, waterRiverBakeGeometryProjectionHash } from './validate';
import {
  bool,
  enumOf,
  finite,
  finiteVec,
  nonnegative,
  positive,
  safeInt,
  vec,
} from './validation-schema.js';

export type WaterAdvancedError = Readonly<{
  code:
    | 'water-advanced-invalid-input'
    | 'water-advanced-source-parameter-unavailable'
    | 'water-advanced-stale-generation'
    | 'water-advanced-unsupported'
    | 'water-advanced-stage-failed'
    | 'water-advanced-disabled'
    | 'water-advanced-readback-unavailable'
    | 'water-advanced-bake-unavailable';
  expected: string;
  hint: string;
  detail: Readonly<{ recipeGuid: string; generation: number; cause?: unknown }>;
}>;
export type WaterAdvancedRecipe = Readonly<{
  guid: string;
  contentVersion: string;
  asset: WaterAdvancedSimulationSource & { readonly kind: 'water-simulation-recipe' };
}>;
type ShallowRecipe = WaterAdvancedRecipe & {
  readonly asset: WaterAdvancedRecipe['asset'] & {
    readonly shallowStageConfig: NonNullable<WaterAdvancedRecipe['asset']['shallowStageConfig']>;
  };
};
export type WaterAdvancedBody = Readonly<{
  guid: string;
  sourceAssetGuid: string;
  generation: number;
}>;
export type WaterAdvancedGridTransform = Readonly<{
  centerXZ: Vec2;
  extentM: Vec2;
  yawRadians: number;
  heightOriginM: number;
}>;
export type WaterAdvancedImpact = Readonly<{
  id: number;
  positionM: Vec3;
  velocityMPerSec: Vec3;
  radiusM: number;
  timeSeconds: number;
}>;
export type WaterAdvancedSourceSink = Readonly<{
  id: number;
  enabled: boolean;
  kind: 'source' | 'sink';
  positionM: Vec3;
  extentM: Vec3;
  yawRadians: number;
  additiveVelocity: boolean;
  sinkDissipationPerSecond: number;
  velocityMPerSec: Vec3;
}>;
export type WaterAdvancedWaterInfo =
  | Readonly<{ status: 'pending' | 'unavailable'; bodyGeneration: number }>
  | Readonly<{
      status: 'ready';
      bodyGeneration: number;
      zoneGeneration: number;
      targetName: string;
      targetFormat: 'rgba16float' | 'rgba32float';
      slice: number;
      centerXZ: Vec2;
      extentM: Vec2;
      waterHeightRangeM: Vec2;
      groundHeightRangeM: Vec2;
      maxVelocityMPerSec: number;
    }>;
export type WaterAdvancedFrameInput = Readonly<{
  deltaSeconds: number;
  timeSeconds: number;
  centerXZ: Vec2;
  yawRadians: number;
  pawn?: Readonly<{ positionM: Vec3; velocityMPerSec: Vec3; touchingWater: boolean }>;
}>;
export type WaterAdvancedCollisionSurface =
  | Readonly<{ status: 'disabled' }>
  | Readonly<{
      status: 'pending';
      reason: 'owner-unavailable' | 'body-unavailable' | 'query-unavailable';
      error?: WaterError;
    }>
  | Readonly<{
      status: 'ready';
      bodyGuid: string;
      sourceAssetGuid: string;
      sourceVersion: string;
      bodyGeneration: number;
      sourcePublicationGeneration?: number;
      positionM: Vec3;
      timeSeconds: number;
    }>;
export type WaterAdvancedStageTask = Readonly<{
  stage: WaterAdvancedShallowStage;
  step: number;
  substep: number;
  ordinal: number;
  previousStageOrdinal: number | null;
  deltaSeconds: number;
  reset: boolean;
}>;
export type WaterAdvancedFrame = Readonly<{
  recipe: ShallowRecipe;
  body: WaterAdvancedBody;
  generation: number;
  sequence: number;
  step: number;
  reset: boolean;
  timeSeconds: number;
  deltaSeconds: number;
  transform: WaterAdvancedGridTransform;
  previousTransform: WaterAdvancedGridTransform;
  waterInfo: WaterAdvancedWaterInfo;
  collisionSurface: WaterAdvancedCollisionSurface;
  impacts: readonly WaterAdvancedImpact[];
  sourceSinks: readonly WaterAdvancedSourceSink[];
  stages: readonly WaterAdvancedStageTask[];
  secondsUntilDestroyed: number;
  bakeRequest: number | null;
  /** Body identity, matrix, geometry and lattice frozen when this source frame is formed. */
  bakeCapture?: WaterAdvancedBakeCapture;
  captureStages: boolean;
}>;
export type WaterAdvancedBakeCapture = Readonly<{
  readonly sourceBodyGuid: string;
  readonly sourceBodyGeneration: number;
  readonly sourceWorldMatrixM: readonly number[];
  readonly sourceGeometryProjectionHash: string;
  readonly sourceFrame: Readonly<{
    readonly generation: number;
    readonly sequence: number;
    readonly step: number;
    readonly timeSeconds: number;
  }>;
  readonly lattice: Readonly<{
    readonly width: number;
    readonly height: number;
    readonly originXZ: Vec2;
    readonly originYM: number;
    readonly spacingXZ: Vec2;
  }>;
}>;
export type WaterAdvancedLifecycle =
  | 'disabled'
  | 'waiting-water-info'
  | 'waiting-water-surface'
  | 'initializing'
  | 'active'
  | 'fading'
  | 'retired'
  | 'unsupported'
  | 'failed';
export type WaterAdvancedCompletion = Readonly<{
  frameId: number;
  deviceGeneration: number;
  graphGeneration: number;
}>;
export type WaterAdvancedTextureReadback = Readonly<{
  name: string;
  format: 'rgba16float' | 'rgba32float' | 'rgba8unorm';
  width: number;
  height: number;
  bytesPerRow: number;
  bytes: Uint8Array;
  completion: WaterAdvancedCompletion;
  sourceFrame?: Readonly<{
    generation: number;
    sequence: number;
    step: number;
    timeSeconds: number;
  }>;
}>;
export type WaterAdvancedBakeReadback = Readonly<{
  frame: WaterAdvancedFrame;
  gridPixels: WaterAdvancedTextureReadback;
  normalPixels: WaterAdvancedTextureReadback;
  completion: WaterAdvancedCompletion;
}>;
export type WaterAdvancedInspection = Readonly<{
  recipeGuid: string;
  body: WaterAdvancedBody;
  generation: number;
  status: WaterAdvancedLifecycle;
  step: number;
  submittedSequence: number;
  completedSequence: number;
  previousStage: WaterAdvancedShallowStage | null;
  queuedImpacts: number;
  sourceSinkCount: number;
  transform: WaterAdvancedGridTransform;
  previousTransform: WaterAdvancedGridTransform;
  waterInfo: WaterAdvancedWaterInfo['status'];
  collisionSurface: WaterAdvancedCollisionSurface;
  secondsUntilDestroyed: number;
  bake: Readonly<{
    status: 'idle' | 'requested' | 'reading' | 'captured' | 'published' | 'failed';
    request: number;
    error?: WaterAdvancedError;
  }>;
  completion?: WaterAdvancedCompletion;
  readbackError?: WaterAdvancedError;
  error?: WaterAdvancedError;
}>;

const RESET_STAGES = ['Create Vertices', 'Create Triangles', 'Init'] as const;
const CORE_STAGES = [
  'Extrapolate Velocities',
  'Advect Water',
  'Extrapolate Height',
  'Update Velocity',
  'Update Depth',
] as const;
const BLOCKED_STATUSES = new Set<WaterAdvancedLifecycle>([
  'waiting-water-info',
  'waiting-water-surface',
  'retired',
  'failed',
  'unsupported',
]);
const nonnegInt = safeInt();
const posVec3 = vec(3, positive);
const sourceSinkKind = enumOf('source', 'sink');
const freezeTransform = (value: WaterAdvancedGridTransform): WaterAdvancedGridTransform =>
  Object.freeze({ ...value, centerXZ: copy2(value.centerXZ), extentM: copy2(value.extentM) });

export function waterAdvancedOutputNames(
  recipeGuid: string,
  bodyGuid: string,
  worldIdentity: string,
) {
  const prefix = `water-advanced-${sha256(canonicalJson([recipeGuid, bodyGuid, worldIdentity]))}`;
  return Object.freeze({
    prefix,
    grid: `${prefix}-source-grid-local16`,
    normal: `${prefix}-normal`,
    materialGrid: `${prefix}-material-grid-world32-history`,
    materialNormal: `${prefix}-material-normal-history`,
    foam: `${prefix}-foam`,
    mapping: `${prefix}-mapping`,
    previousGrid: `${prefix}-previous-grid`,
    previousNormal: `${prefix}-previous-normal`,
    previousMapping: `${prefix}-previous-mapping`,
    bake: `${prefix}-river-bake`,
  });
}

type AppendStage = (
  stage: WaterAdvancedShallowStage,
  substep: number,
  deltaSeconds: number,
) => void;

function appendSimulationStages(
  config: NonNullable<WaterAdvancedSimulationSource['shallowStageConfig']>,
  numSteps: number,
  dt: number,
  add: AppendStage,
): void {
  const river = config.stageProfile === 'river-shallow/2';
  if (river) {
    add('Pre Sim', 0, dt);
    add('River Source and Sink', 0, dt);
    if (config.distributeOverlapVolume) add('Distribute Overlap Volume', 0, dt);
  }
  for (let substep = 0; substep < numSteps; substep++) {
    if (!river) {
      add('Pre Sim', substep, dt);
      if (config.distributeOverlapVolume) add('Distribute Overlap Volume', substep, dt);
    }
    for (const stage of CORE_STAGES) add(stage, substep, dt);
  }
  add('Post Sim', 0, dt);
  add('Compute Normals', 0, dt);
}

function appendPresentationStages(
  recipe: WaterAdvancedSimulationSource,
  config: NonNullable<WaterAdvancedSimulationSource['shallowStageConfig']>,
  river: boolean,
  reset: boolean,
  frameDeltaSeconds: number,
  dt: number,
  add: AppendStage,
): void {
  if (!reset && config.debug.enabled && config.debug.writers.length > 0) add('Prep Debug', 0, dt);
  if (!reset && config.beautyEnabled && !river) add('Prep Debug Beauty', 0, dt);
  if ((river && config.runLiveSimulation) || recipe.enabledFeatures.includes('shallowFoam')) {
    add('Foam', 0, frameDeltaSeconds);
    if (river) add('Live Sim - Blur Normals', 0, dt);
  }
}

/** The profile owns order and loop boundaries; authored recipes cannot reorder the solver. */
function waterAdvancedStageTasks(
  recipe: WaterAdvancedSimulationSource,
  reset: boolean,
  step: number,
  frameDeltaSeconds: number,
  maximumDeltaSeconds: number,
): readonly WaterAdvancedStageTask[] {
  const config = recipe.shallowStageConfig;
  const substeps = recipe.substepConfig;
  if (!config || !substeps || !recipe.enabledFeatures.includes('shallow')) return [];
  const river = config.stageProfile === 'river-shallow/2';
  const rows: WaterAdvancedStageTask[] = [];
  const dt =
    Math.min(frameDeltaSeconds / substeps.numSteps, maximumDeltaSeconds) * substeps.simSpeed;
  const add: AppendStage = (stage, substep, deltaSeconds) => {
    const ordinal = rows.length;
    rows.push(
      Object.freeze({
        stage,
        step,
        substep,
        ordinal,
        previousStageOrdinal: ordinal === 0 ? null : ordinal - 1,
        deltaSeconds,
        reset,
      }),
    );
  };
  if (reset) {
    for (const stage of RESET_STAGES)
      if (stage === 'Init' || river || config.beautyEnabled) add(stage, 0, 0);
    if (river) add('Init Foam', 0, 0);
  } else if (!river || config.runLiveSimulation)
    appendSimulationStages(config, substeps.numSteps, dt, add);
  appendPresentationStages(recipe, config, river, reset, frameDeltaSeconds, dt, add);
  return Object.freeze(rows);
}

const validFrameInput = (input: WaterAdvancedFrameInput): boolean =>
  nonnegative(input.deltaSeconds) &&
  nonnegative(input.timeSeconds) &&
  finiteVec(input.centerXZ, 2) &&
  input.yawRadians === 0 &&
  (!input.pawn ||
    (finiteVec(input.pawn.positionM, 3) &&
      finiteVec(input.pawn.velocityMPerSec, 3) &&
      bool(input.pawn.touchingWater)));

const validSourceSink = (value: WaterAdvancedSourceSink): boolean =>
  nonnegInt(value.id) &&
  bool(value.enabled) &&
  sourceSinkKind(value.kind) &&
  finiteVec(value.positionM, 3) &&
  finiteVec(value.velocityMPerSec, 3) &&
  posVec3(value.extentM) &&
  finite(value.yawRadians) &&
  bool(value.additiveVelocity) &&
  nonnegative(value.sinkDissipationPerSecond);

/** Scene-owned intent/state only. No GPU handle or mutable simulation grid crosses this boundary. */
export class WaterAdvancedSimulation {
  readonly recipe: ShallowRecipe;
  readonly body: WaterAdvancedBody;
  readonly #sim: AdvancedSimLifecycle<WaterAdvancedFrame>;
  #step = 0;
  #status: WaterAdvancedLifecycle = 'initializing';
  #impacts: WaterAdvancedImpact[] = [];
  #sourceSinks: readonly WaterAdvancedSourceSink[] = [];
  #lastWaterOverlap: number | undefined;
  #secondsUntilDestroyed = 15;
  #input: WaterAdvancedFrameInput | undefined;
  #waterInfo: WaterAdvancedWaterInfo;
  #collisionSurface: WaterAdvancedCollisionSurface = { status: 'disabled' };
  #transform: WaterAdvancedGridTransform;
  #previousTransform: WaterAdvancedGridTransform;
  #previousStage: WaterAdvancedShallowStage | null = null;
  #captureCompletions = new Map<number, WaterAdvancedCompletion>();
  #error: WaterAdvancedError | undefined;
  #bake: WaterAdvancedInspection['bake'] = { status: 'idle', request: 0 };
  #captureStages = false;
  #bakeReadback: WaterAdvancedBakeReadback | undefined;

  private constructor(
    recipe: ShallowRecipe,
    body: WaterAdvancedBody,
    private readonly maximumDeltaSeconds: number,
    private readonly waterSystem: WaterSystem | undefined,
  ) {
    this.recipe = copyFrozenWaterPayload(recipe);
    this.body = Object.freeze({ ...body });
    this.#sim = new AdvancedSimLifecycle(
      recipe.guid,
      'inspect the exact recipe, stage and device generation before retrying or resetting',
    );
    this.#waterInfo = { status: 'pending', bodyGeneration: body.generation };
    this.#transform = freezeTransform({
      centerXZ: [0, 0],
      extentM: recipe.asset.shallowStageConfig.extentM,
      yawRadians: 0,
      heightOriginM: recipe.asset.shallowStageConfig.baseHeightM,
    });
    this.#previousTransform = this.#transform;
  }

  static create(
    recipe: WaterAdvancedRecipe,
    body: WaterAdvancedBody,
    waterSystem?: WaterSystem,
  ): Result<WaterAdvancedSimulation, WaterAdvancedError> {
    const source = validateWaterAsset(recipe.asset);
    if (
      !source.ok ||
      !AssetGuid.parse(recipe.guid).ok ||
      !recipe.contentVersion ||
      !body.guid ||
      !AssetGuid.parse(body.sourceAssetGuid).ok ||
      !safeInt(1)(body.generation) ||
      (recipe.asset.riverBakeConfig &&
        recipe.asset.riverBakeConfig.sourceBodyGuid !== body.sourceAssetGuid)
    )
      return err({
        code: 'water-advanced-invalid-input',
        expected: 'one validated versioned WaterAdvanced recipe and mounted Body generation',
        hint: 'load the recipe through Pack/Catalog and use the current Body snapshot',
        detail: { recipeGuid: recipe.guid, generation: 1, cause: source.ok ? body : source.error },
      });
    const shallowStageConfig = recipe.asset.shallowStageConfig;
    if (!recipe.asset.enabledFeatures.includes('shallow') || shallowStageConfig === undefined)
      return err({
        code: 'water-advanced-invalid-input',
        expected: 'a shallow-enabled recipe for a Body simulation',
        hint: 'request OceanPatch through WaterSystem instead',
        detail: { recipeGuid: recipe.guid, generation: 1 },
      });
    const limit = recipe.asset.substepConfig?.deltaLimit;
    if (limit?.kind !== 'application-cap')
      return err({
        code: 'water-advanced-source-parameter-unavailable',
        expected: 'an explicit application-cap with a positive maximumDeltaSeconds',
        hint: 'author substepConfig.deltaLimit with kind application-cap and a positive maximumDeltaSeconds',
        detail: {
          recipeGuid: recipe.guid,
          generation: 1,
          cause: { parameter: 'substepConfig.deltaLimit', mode: 'source-default' },
        },
      });
    return ok(
      new WaterAdvancedSimulation(
        { ...recipe, asset: { ...recipe.asset, shallowStageConfig } },
        body,
        limit.maximumDeltaSeconds,
        waterSystem,
      ),
    );
  }

  #captureCollisionSurface(input: WaterAdvancedFrameInput): WaterAdvancedCollisionSurface {
    if (this.recipe.asset.shallowStageConfig?.rigidMeshCollisions.kind === 'disabled')
      return Object.freeze({ status: 'disabled' });
    const system = this.waterSystem;
    if (system === undefined)
      return Object.freeze({ status: 'pending', reason: 'owner-unavailable' });
    const snapshot = system.snapshot(this.body.guid);
    const heightOriginM = snapshot?.worldMatrixM[13];
    if (
      snapshot?.sceneGeneration !== this.body.generation ||
      snapshot.sourceAssetGuid !== this.body.sourceAssetGuid ||
      heightOriginM === undefined
    )
      return Object.freeze({ status: 'pending', reason: 'body-unavailable' });
    const positionM: Vec3 = input.pawn?.positionM ?? [
      input.centerXZ[0],
      heightOriginM,
      input.centerXZ[1],
    ];
    const query = system.queryBody(this.body.guid, {
      positionM,
      timeSeconds: input.timeSeconds,
      flags: WaterQueryFlags.ComputeLocation,
      expectedBodyGeneration: this.body.generation,
    });
    if (!query.ok)
      return Object.freeze({ status: 'pending', reason: 'query-unavailable', error: query.error });
    if (!query.value.valid.has('location') || query.value.excluded || !query.value.surfaceM)
      return Object.freeze({ status: 'pending', reason: 'query-unavailable' });
    return Object.freeze({
      status: 'ready',
      bodyGuid: snapshot.guid,
      sourceAssetGuid: snapshot.sourceAssetGuid,
      sourceVersion: snapshot.sourceVersion,
      bodyGeneration: snapshot.sceneGeneration,
      ...(snapshot.sourcePublication === undefined
        ? {}
        : { sourcePublicationGeneration: snapshot.sourcePublication.generation }),
      positionM: copy3(query.value.surfaceM),
      timeSeconds: input.timeSeconds,
    });
  }

  failure(code: WaterAdvancedError['code'], expected: string, cause?: unknown): WaterAdvancedError {
    return this.#sim.failure(code, expected, cause);
  }

  update(input: WaterAdvancedFrameInput): Result<void, WaterAdvancedError> {
    if (this.#status === 'retired')
      return err(this.failure('water-advanced-disabled', 'a live mounted simulation'));
    if (!validFrameInput(input))
      return err(
        this.failure(
          'water-advanced-invalid-input',
          'finite m/XZ/Y inputs and current-generation WaterInfo',
        ),
      );
    this.#input = structuredClone(input);
    this.#collisionSurface = this.#captureCollisionSurface(input);
    const config = this.recipe.asset.shallowStageConfig;
    if (this.#lastWaterOverlap === undefined || input.pawn?.touchingWater)
      this.#lastWaterOverlap = input.timeSeconds;
    this.#secondsUntilDestroyed = config?.followPawn
      ? Math.max(0, 15 - (input.timeSeconds - this.#lastWaterOverlap))
      : 15;
    const center: Vec2 =
      config?.followPawn && input.pawn
        ? [input.pawn.positionM[0], input.pawn.positionM[2]]
        : input.centerXZ;
    this.#transform = freezeTransform({
      ...this.#transform,
      centerXZ: center,
      yawRadians: input.yawRadians,
    });
    if (!this.#sim.enabled) this.#status = 'disabled';
    else if (config?.followPawn && this.#secondsUntilDestroyed === 0) this.retire();
    else if (this.#error)
      this.#status = this.#error.code === 'water-advanced-unsupported' ? 'unsupported' : 'failed';
    else if (this.#collisionSurface.status === 'pending') {
      this.#status = 'waiting-water-surface';
      this.#sim.pending = undefined;
    } else if (config?.waterInfoRequired && this.#waterInfo.status !== 'ready')
      this.#status = 'waiting-water-info';
    else
      this.#status = this.#sim.resetFlag
        ? 'initializing'
        : config?.followPawn && this.#secondsUntilDestroyed < 15
          ? 'fading'
          : 'active';
    return ok(undefined);
  }

  bindWaterInfo(waterInfo: WaterAdvancedWaterInfo): void {
    if (waterInfo.bodyGeneration !== this.body.generation) return;
    this.#waterInfo = structuredClone(waterInfo);
    if (!this.#sim.enabled || this.#status === 'retired' || this.#error) return;
    if (this.recipe.asset.shallowStageConfig?.waterInfoRequired && waterInfo.status !== 'ready') {
      this.#status = 'waiting-water-info';
      this.#sim.pending = undefined;
    } else if (this.#status === 'waiting-water-info')
      this.#status =
        this.#collisionSurface.status === 'pending'
          ? 'waiting-water-surface'
          : this.#sim.resetFlag
            ? 'initializing'
            : 'active';
  }

  requestStageCapture(): void {
    this.#captureStages = true;
    this.#sim.clearReadbacks();
  }

  unavailableReadbacks(
    frame: WaterAdvancedFrame,
    cause?: unknown,
  ): Result<void, WaterAdvancedError> {
    if (
      frame.generation !== this.#sim.generation ||
      (!frame.captureStages && frame.bakeRequest === null)
    )
      return ok(undefined);
    this.#captureCompletions.delete(frame.sequence);
    const error = this.#sim.markReadbacksUnavailable(
      'completed feature-texture observations delivered to the source owner',
      cause,
    );
    if (frame.bakeRequest !== null)
      this.finishBake(
        frame.bakeRequest,
        this.failure(
          'water-advanced-bake-unavailable',
          'the completed River Bake texture copy',
          cause,
        ),
      );
    return err(error);
  }

  textureReadbacks(): readonly WaterAdvancedTextureReadback[] {
    return this.#sim.textureReadbacks();
  }

  bakeReadback(): WaterAdvancedBakeReadback | undefined {
    return this.#bakeReadback === undefined ? undefined : structuredClone(this.#bakeReadback);
  }

  acceptReadbacks(
    frame: WaterAdvancedFrame,
    readbacks: readonly WaterAdvancedTextureReadback[],
  ): Result<void, WaterAdvancedError> {
    if (!frame.captureStages && frame.bakeRequest === null) return ok(undefined);
    const completion =
      frame.generation === this.#sim.generation
        ? this.#captureCompletions.get(frame.sequence)
        : undefined;
    const accepted = this.#sim.acceptStageReadbacks(
      readbacks,
      completion,
      (row) => ({
        ...row,
        sourceFrame: {
          generation: frame.generation,
          sequence: frame.sequence,
          step: frame.step,
          timeSeconds: frame.timeSeconds,
        },
      }),
      'readbacks from their exact completed simulation frame and current device generation',
      'completed feature-texture observations delivered to the source owner',
      () => this.#captureCompletions.delete(frame.sequence),
    );
    if (!accepted.ok) {
      if (
        accepted.error.code === 'water-advanced-readback-unavailable' &&
        frame.bakeRequest !== null
      )
        this.finishBake(
          frame.bakeRequest,
          this.failure('water-advanced-bake-unavailable', 'the completed River Bake texture copy', {
            reason: 'no-feature-texture-observations',
          }),
        );
      return accepted;
    }
    if (frame.bakeRequest !== null && this.#bake.request === frame.bakeRequest) {
      const gridPixels = accepted.value.find((readback) => readback.name.endsWith('-river-bake'));
      const normalPixels = accepted.value.find((readback) =>
        readback.name.endsWith('-river-bake-normal'),
      );
      if (gridPixels === undefined || normalPixels === undefined) {
        this.finishBake(
          frame.bakeRequest,
          this.failure(
            'water-advanced-bake-unavailable',
            'the completed River Bake grid and direct solver-normal texture copies from the same frame',
          ),
        );
        return ok(undefined);
      }
      this.#bakeReadback = structuredClone({
        frame,
        gridPixels,
        normalPixels,
        completion: gridPixels.completion,
      });
      this.#bake = { status: 'captured', request: frame.bakeRequest };
    }
    return ok(undefined);
  }

  enqueueImpact(impact: WaterAdvancedImpact): Result<void, WaterAdvancedError> {
    if (!this.#sim.enabled || this.#status === 'retired')
      return err(
        this.failure('water-advanced-disabled', 'a live enabled simulation for collision input'),
      );
    if (
      !nonnegInt(impact.id) ||
      !finiteVec(impact.positionM, 3) ||
      !finiteVec(impact.velocityMPerSec, 3) ||
      !positive(impact.radiusM) ||
      !nonnegative(impact.timeSeconds) ||
      this.#impacts.length >= 128
    )
      return err(
        this.failure(
          'water-advanced-invalid-input',
          'a finite world-space collision impact and bounded 128-entry NDC queue',
        ),
      );
    if (this.#impacts.some((value) => value.id === impact.id)) return ok(undefined);
    this.#impacts.push(
      Object.freeze({
        ...impact,
        positionM: copy3(impact.positionM),
        velocityMPerSec: copy3(impact.velocityMPerSec),
      }),
    );
    return ok(undefined);
  }

  setSourceSinks(values: readonly WaterAdvancedSourceSink[]): Result<void, WaterAdvancedError> {
    if (this.#status === 'retired')
      return err(
        this.failure('water-advanced-disabled', 'a live simulation for source and sink input'),
      );
    if (
      values.length > 64 ||
      new Set(values.map((value) => value.id)).size !== values.length ||
      !values.every(validSourceSink)
    )
      return err(
        this.failure(
          'water-advanced-invalid-input',
          'at most 64 uniquely identified finite River sources and sinks',
        ),
      );
    this.#sourceSinks = Object.freeze(
      values.map((value) =>
        Object.freeze({
          ...value,
          positionM: copy3(value.positionM),
          extentM: copy3(value.extentM),
          velocityMPerSec: copy3(value.velocityMPerSec),
        }),
      ),
    );
    return ok(undefined);
  }

  #clearCycle(clearCaptureStages: boolean): void {
    this.#sim.bumpGeneration();
    this.#impacts = [];
    this.#captureCompletions.clear();
    this.#bakeReadback = undefined;
    if (clearCaptureStages) this.#captureStages = false;
    this.#bake = { status: 'idle', request: this.#bake.request };
  }

  setEnabled(enabled: boolean): void {
    if (this.#status === 'retired' || this.#sim.enabled === enabled) return;
    this.#sim.enabled = enabled;
    if (enabled) this.reset();
    else {
      this.#clearCycle(true);
      this.#status = 'disabled';
    }
  }

  reset(): void {
    if (this.#status === 'retired') return;
    this.#clearCycle(false);
    this.#sim.resetFlag = true;
    this.#step = 0;
    this.#error = undefined;
    this.#previousStage = null;
    this.#previousTransform = this.#transform;
    this.#status = this.#sim.enabled ? 'initializing' : 'disabled';
  }

  requestBake(): Result<number, WaterAdvancedError> {
    if (
      !this.#sim.enabled ||
      !this.recipe.asset.enabledFeatures.includes('riverBake') ||
      this.#sim.resetFlag ||
      BLOCKED_STATUSES.has(this.#status)
    )
      return err(
        this.failure(
          'water-advanced-bake-unavailable',
          'an active initialized River with riverBake enabled',
        ),
      );
    if (
      this.#bake.status === 'requested' ||
      this.#bake.status === 'reading' ||
      this.#bake.status === 'captured'
    )
      return ok(this.#bake.request);
    this.#bake = { status: 'requested', request: this.#bake.request + 1 };
    this.#sim.pending = undefined;
    return ok(this.#bake.request);
  }

  frame(): WaterAdvancedFrame | undefined {
    if (
      !this.#sim.enabled ||
      !this.#input ||
      this.#collisionSurface.status === 'pending' ||
      BLOCKED_STATUSES.has(this.#status) ||
      !this.recipe.asset.enabledFeatures.includes('shallow')
    )
      return undefined;
    if (this.#sim.pending) return this.#sim.pending;
    const input = this.#input;
    const sequence = this.#sim.nextSequence();
    const step = this.#step + 1;
    const bakeRequest = this.#bake.status === 'requested' ? this.#bake.request : null;
    const bakeCapture =
      bakeRequest === null ? undefined : this.#captureBakeSource(input, sequence, step);
    this.#sim.pending = Object.freeze({
      recipe: this.recipe,
      body: this.body,
      generation: this.#sim.generation,
      sequence,
      step,
      reset: this.#sim.resetFlag,
      timeSeconds: input.timeSeconds,
      deltaSeconds: input.deltaSeconds,
      transform: this.#transform,
      previousTransform: this.#previousTransform,
      waterInfo: structuredClone(this.#waterInfo),
      collisionSurface: this.#collisionSurface,
      impacts: Object.freeze(this.#sim.resetFlag ? [] : [...this.#impacts]),
      sourceSinks: this.#sourceSinks,
      stages: waterAdvancedStageTasks(
        this.recipe.asset,
        this.#sim.resetFlag,
        step,
        input.deltaSeconds,
        this.maximumDeltaSeconds,
      ),
      secondsUntilDestroyed: this.#secondsUntilDestroyed,
      bakeRequest,
      ...(bakeCapture === undefined ? {} : { bakeCapture }),
      captureStages: this.#captureStages,
    });
    return this.#sim.pending;
  }

  #captureBakeSource(
    input: WaterAdvancedFrameInput,
    sequence: number,
    step: number,
  ): WaterAdvancedBakeCapture | undefined {
    const snapshot = this.waterSystem?.snapshot(this.body.guid);
    const config = this.recipe.asset.riverBakeConfig;
    const shallow = this.recipe.asset.shallowStageConfig;
    const geometryHash = snapshot && waterRiverBakeGeometryProjectionHash(snapshot.asset);
    if (
      !snapshot ||
      !config ||
      !shallow ||
      snapshot.sceneGeneration !== this.body.generation ||
      snapshot.sourceAssetGuid.toLowerCase() !== this.body.sourceAssetGuid.toLowerCase() ||
      config.sourceBodyGuid.toLowerCase() !== snapshot.sourceAssetGuid.toLowerCase() ||
      !geometryHash ||
      !finiteVec(snapshot.worldMatrixM, 16) ||
      this.#transform.yawRadians !== 0 ||
      this.#transform.extentM.some((value, index) => value !== config.bakeExtentM[index])
    )
      return undefined;
    const [width, height] = shallow.gridResolution;
    const spacingXZ: Vec2 = [config.bakeExtentM[0] / width, config.bakeExtentM[1] / height];
    return Object.freeze({
      sourceBodyGuid: snapshot.sourceAssetGuid,
      sourceBodyGeneration: snapshot.sceneGeneration,
      sourceWorldMatrixM: Object.freeze([...snapshot.worldMatrixM]),
      sourceGeometryProjectionHash: geometryHash,
      sourceFrame: Object.freeze({
        generation: this.#sim.generation,
        sequence,
        step,
        timeSeconds: input.timeSeconds,
      }),
      lattice: Object.freeze({
        width,
        height,
        originXZ: copy2([
          this.#transform.centerXZ[0] - config.bakeExtentM[0] / 2 + spacingXZ[0] / 2,
          this.#transform.centerXZ[1] - config.bakeExtentM[1] / 2 + spacingXZ[1] / 2,
        ]),
        originYM: this.#transform.heightOriginM,
        spacingXZ: copy2(spacingXZ),
      }),
    });
  }

  submitted(
    frame: WaterAdvancedFrame,
    executedStageCount: number,
  ): Result<void, WaterAdvancedError> {
    if (frame.generation !== this.#sim.generation || frame.sequence !== this.#sim.pending?.sequence)
      return err(
        this.failure('water-advanced-stale-generation', 'the pending complete simulation step'),
      );
    if (executedStageCount !== frame.stages.length)
      return err(
        this.failure(
          'water-advanced-stage-failed',
          'every enabled stage in one step reaches the same submission',
          { expected: frame.stages.length, actual: executedStageCount },
        ),
      );
    this.#sim.submittedSequence = frame.sequence;
    this.#step = frame.step;
    this.#previousStage = frame.stages.at(-1)?.stage ?? null;
    this.#previousTransform = frame.transform;
    this.#sim.resetFlag = false;
    if (!frame.reset) {
      const consumed = new Set(frame.impacts.map((value) => value.id));
      this.#impacts = this.#impacts.filter((value) => !consumed.has(value.id));
    }
    if (frame.captureStages) this.#captureStages = false;
    if (frame.bakeRequest !== null) this.#bake = { status: 'reading', request: frame.bakeRequest };
    this.#sim.pending = undefined;
    return ok(undefined);
  }

  completed(
    frame: WaterAdvancedFrame,
    completion: WaterAdvancedCompletion,
  ): Result<void, WaterAdvancedError> {
    if (
      frame.generation !== this.#sim.generation ||
      frame.sequence > this.#sim.submittedSequence ||
      !isValidCompletion(completion)
    )
      return err(
        this.failure(
          'water-advanced-stale-generation',
          'completion from a submitted frame in the current simulation generation',
        ),
      );
    if (frame.captureStages || frame.bakeRequest !== null)
      this.#captureCompletions.set(frame.sequence, Object.freeze({ ...completion }));
    this.#sim.recordCompletion(frame.sequence, completion);
    return ok(undefined);
  }

  finishBake(request: number, error?: WaterAdvancedError): void {
    if (request !== this.#bake.request) return;
    this.#bake = Object.freeze({
      status: error ? 'failed' : 'published',
      request,
      ...(error ? { error } : {}),
    });
  }

  fail(error: WaterAdvancedError): void {
    this.#error = error;
    this.#status = error.code === 'water-advanced-unsupported' ? 'unsupported' : 'failed';
    this.#sim.pending = undefined;
  }

  deviceLost(): void {
    if (this.#status !== 'retired') this.reset();
  }

  retire(): void {
    if (this.#status === 'retired') return;
    this.#clearCycle(true);
    this.#status = 'retired';
    this.#sim.enabled = false;
    this.#input = undefined;
    this.#sourceSinks = [];
  }

  inspect(): WaterAdvancedInspection {
    return Object.freeze({
      recipeGuid: this.recipe.guid,
      body: this.body,
      generation: this.#sim.generation,
      status: this.#status,
      step: this.#step,
      submittedSequence: this.#sim.submittedSequence,
      completedSequence: this.#sim.completedSequence,
      previousStage: this.#previousStage,
      queuedImpacts: this.#impacts.length,
      sourceSinkCount: this.#sourceSinks.length,
      transform: this.#transform,
      previousTransform: this.#previousTransform,
      waterInfo: this.#waterInfo.status,
      collisionSurface: this.#collisionSurface,
      secondsUntilDestroyed: this.#secondsUntilDestroyed,
      bake: this.#bake,
      ...(this.#sim.completion ? { completion: this.#sim.completion } : {}),
      ...(this.#sim.readbackError ? { readbackError: this.#sim.readbackError } : {}),
      ...(this.#error ? { error: this.#error } : {}),
    });
  }
}
