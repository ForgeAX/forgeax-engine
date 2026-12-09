import {
  canonicalJson,
  err,
  ok,
  type Result,
  type WaterFluidSimulationSource,
  type WaterFluidTarget,
  type WaterFluidTargetChannels,
  type WaterVec2,
} from '@forgeax/engine-types';
import { copyFrozenWaterPayload } from './asset-payload.js';
import type { WaterDependencySnapshot } from './contracts.js';
import {
  asRecord,
  bool,
  closedRecord,
  enumOf,
  fieldsOf,
  finite,
  finiteVec,
  hasText,
  lit,
  nonnegative,
  numRange,
  positive,
  safeInt,
  type ValidationRecord,
  vec,
} from './validation-schema.js';

export type WaterFluidRecipe = WaterFluidSimulationSource & {
  readonly kind: 'water-simulation-recipe';
};
export interface WaterFluidSubmissionIdentity {
  readonly sourceFrame: number;
  readonly simulationGeneration: number;
  readonly deviceGeneration: number;
  readonly fixedStep: number;
  readonly timeSeconds: number;
}
type WaterFluidFailure =
  | Readonly<{
      code: 'fluid-recipe-invalid';
      detail: Readonly<{ instanceId: string; field: 'recipe' }>;
    }>
  | Readonly<{
      code: 'fluid-instance-invalid';
      detail: Readonly<{
        instanceId?: string;
        field: 'instance' | 'frame' | 'scene-closure';
        reason:
          | 'identity-grid-or-body'
          | 'time-device-or-source-frame'
          | 'unresolved-scene-closure';
      }>;
    }>
  | Readonly<{
      code: 'fluid-force-invalid';
      detail: Readonly<{
        instanceId: string;
        field: 'impulse';
        reason: 'disabled' | 'shape-or-limits' | 'outside-admission-circle';
      }>;
    }>
  | Readonly<{
      code: 'fluid-force-capacity';
      detail: Readonly<{
        instanceId: string;
        field: 'impulses';
        queued: number;
        active: number;
        capacity: number;
      }>;
    }>
  | Readonly<{
      code: 'fluid-instance-missing';
      detail: Readonly<{ instanceId: string; field: 'instance' }>;
    }>
  | Readonly<{
      code: 'fluid-step-stale';
      detail: Readonly<{
        instanceId: string;
        field: 'submission';
        submitted: WaterFluidSubmissionIdentity;
        current?: WaterFluidSubmissionIdentity;
      }>;
    }>;
export type WaterFluidError = WaterFluidFailure &
  Readonly<{
    readonly expected: string;
    readonly hint: string;
  }>;
export type WaterFluidErrorCode = WaterFluidError['code'];
const fail = (problem: WaterFluidFailure, expected: string): Result<never, WaterFluidError> =>
  err({
    ...problem,
    expected,
    hint: 'repair the named fluid source and retry the same instance',
  });

const TARGET_NAMES: readonly WaterFluidTarget[] = [
  'height',
  'velocity',
  'normalHeight',
  'forces',
  'velocityForces',
  'wave',
  'foam',
];
const TARGET_CHANNELS: Readonly<
  Record<Exclude<WaterFluidTarget, 'height'>, WaterFluidTargetChannels>
> = {
  velocity: 'velocity-xz-m/s',
  velocityForces: 'velocity-xz-m/s',
  normalHeight: 'normal-xz-height-m',
  forces: 'height-foam-mask',
  wave: 'wave-foam',
  foam: 'foam',
};

const unit = numRange(0, 1);
const edgeFalloff = numRange(0, 0.5, true);
const nonnegInt = safeInt();
const emptyArr = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const waveFoamSchema = closedRecord({ resolution: safeInt(4), gridExtentM: positive });
const injectionLimitRule = (unitName: string) =>
  closedRecord(
    { encodedRange: vec(2), unit: lit(unitName) },
    (l) =>
      l.encodedRange[0] < l.encodedRange[1] && l.encodedRange[0] <= 0 && l.encodedRange[1] >= 0,
  );
const injectionLimitsSchema = closedRecord({
  heightDeltaM: injectionLimitRule('m'),
  foamStrength: injectionLimitRule('unitless'),
});
const fluidTargetBase = closedRecord({
  format: enumOf('rgba16float', 'rgba32float', 'rg32float', 'rg16float'),
  filter: enumOf('nearest', 'linear'),
  address: enumOf('clamp-to-edge', 'repeat'),
  origin: lit('top-left'),
  channels: hasText,
  clear: vec(4),
});
const fluidParametersSchema = closedRecord({
  ...fieldsOf(
    unit,
    'travelSpeed rippleDamping rippleFoamDamping terrainUseWaterDepthOnly foamFadePerFrame foamDiffusion foamWetFadePerFrame',
  ),
  ...fieldsOf(
    nonnegative,
    'rippleFoamErasure fluidDampingPerSecond gravityMPerSecSquared shallowFadingBackPerSecond shallowFoamFadePerSecond shallowFoamInjection shallowNormalHeightScale evaporationMPerSecond normalHeightScale normalDefaultDepthM normalFoamAmount normalFoamHeightScale waveNormalAmount foamWetPerMeter foamToneMapDensity',
  ),
  ...fieldsOf(
    positive,
    'shallowEdgeLengthM shallowVelocityForFoamMPerSecond shallowFoamSlopeRange constantWaterDepthM waveHeightDivisorM',
  ),
  ...fieldsOf(
    finite,
    'shallowFoamSlopeMinimum waveNormalBias waveMinimumHeightM waveTimeBiasSeconds',
  ),
  ...fieldsOf(edgeFalloff, 'normalEdgeFalloff waveEdgeFalloff foamEdgeFalloff'),
  maskThreshold: numRange(0, 1, false, true),
});

function validFluidTargets(targets: unknown, solverMode: unknown): boolean {
  const rec = asRecord(targets);
  if (!rec || Object.keys(rec).length !== TARGET_NAMES.length) return false;
  return TARGET_NAMES.every((name) => {
    const t = Object.hasOwn(rec, name) ? rec[name] : undefined;
    if (!fluidTargetBase(t)) return false;
    const expectedChannels =
      name === 'height'
        ? solverMode === 'ripple'
          ? 'ripple-height-m'
          : 'shallow-depth-bed-m'
        : TARGET_CHANNELS[name];
    if (t.channels !== expectedChannels) return false;
    if (
      name !== 'velocity' &&
      name !== 'velocityForces' &&
      t.format !== 'rgba16float' &&
      t.format !== 'rgba32float'
    )
      return false;
    return (
      name !== 'forces' || t.clear.every((n: number, index: number) => n === (index === 3 ? 1 : 0))
    );
  });
}

function validFluidHeader(v: ValidationRecord): boolean {
  return (
    v.kind === 'water-simulation-recipe' &&
    v.system === 'fluid-simulation' &&
    (v.configurationVersion === 1 || v.configurationVersion === 2) &&
    (v.solverMode === 'ripple' || v.solverMode === 'shallow') &&
    (v.terrainMode === 'none' ||
      v.terrainMode === 'constant-depth' ||
      v.terrainMode === 'water-info') &&
    vec(2, safeInt(4))(v.resolution) &&
    v.resolution[0] === v.resolution[1] &&
    vec(2, positive)(v.gridExtentM) &&
    v.gridExtentM[0] === v.gridExtentM[1]
  );
}

/** Source admission is shared by Pack decoding and live Scene configuration. */
export function validWaterFluidConfiguration(value: unknown): value is WaterFluidRecipe {
  const v = asRecord(value);
  return (
    v !== undefined &&
    validFluidHeader(v) &&
    waveFoamSchema(v.waveFoam) &&
    positive(v.virtualFps) &&
    safeInt(1, 16)(v.maxStepsPerFrame) &&
    safeInt(1)(v.maxImpulses) &&
    hasText(v.impulseNoiseGuid) &&
    emptyArr(v.materialGuids) &&
    emptyArr(v.textureGuids) &&
    bool(v.foamEnabled) &&
    bool(v.shallowFoamEnabled) &&
    validFluidTargets(v.targets, v.solverMode) &&
    injectionLimitsSchema(v.injectionLimits) &&
    fluidParametersSchema(v.parameters)
  );
}

export interface WaterFluidInstanceInput {
  readonly instanceId: string;
  readonly recipeGuid: string;
  readonly recipeVersion: string;
  readonly recipe: WaterFluidRecipe;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly centerM: readonly [number, number, number];
  readonly waveFoamCenterM: readonly [number, number, number];
  readonly enabled: boolean;
  readonly resetRevision: number;
  readonly impulseNoiseDependency: WaterDependencySnapshot;
}
const instanceSignature = (input: WaterFluidInstanceInput) =>
  canonicalJson({
    ...input,
    centerM: undefined,
    waveFoamCenterM: undefined,
    impulseNoiseDependency: undefined,
  });

/** Default material impulse. Height is metres; generated G remains source numeric foam. */
export type WaterFluidImpulse = {
  readonly positionM: readonly [number, number, number];
  readonly radiusM: number;
  readonly heightDeltaM: number;
  readonly foamStrength: number;
  readonly lifetimeSeconds: number;
} & (
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'splash';
      readonly startOffsetSeconds: number;
      readonly strengthOverLifePower: number;
    }
);
export type WaterFluidQueuedImpulse = WaterFluidImpulse & { readonly sequence: number };
export type WaterFluidActiveImpulse = WaterFluidQueuedImpulse & { readonly elapsedSeconds: number };
export interface WaterFluidDrawImpulse {
  readonly positionM: readonly [number, number, number];
  readonly radiusM: number;
  readonly heightDeltaM: number;
  readonly foamStrength: number;
  readonly sequence: number;
}
export interface WaterFluidRoles {
  readonly current: 0 | 1 | 2;
  readonly previous: 0 | 1 | 2;
  readonly freeTarget: 0 | 1 | 2;
  readonly heightReadSide: 0 | 1;
  readonly velocityReadSide: 0 | 1;
  readonly foamReadSide: 0 | 1;
}
const INITIAL_ROLES: WaterFluidRoles = Object.freeze({
  current: 0,
  previous: 1,
  freeTarget: 2,
  heightReadSide: 0,
  velocityReadSide: 0,
  foamReadSide: 0,
});
export interface WaterFluidStep {
  readonly fixedStep: number;
  readonly virtualTimeSeconds: number;
  readonly dt: number;
  readonly centerM: readonly [number, number, number];
  readonly previousCenterM: readonly [number, number, number];
  readonly previous2CenterM: readonly [number, number, number];
  readonly before: WaterFluidRoles;
  readonly after: WaterFluidRoles;
  readonly impulses: readonly WaterFluidDrawImpulse[];
}
export interface WaterFluidFrame {
  readonly instance: WaterFluidInstanceInput;
  readonly sourceFrame: number;
  readonly simulationGeneration: number;
  readonly deviceGeneration: number;
  readonly baseStep: number;
  readonly initialize: boolean;
  readonly steps: readonly WaterFluidStep[];
  readonly roles: WaterFluidRoles;
  readonly timeSeconds: number;
  readonly virtualTimeSeconds: number;
  readonly accumulatorSeconds: number;
  readonly consumedImpulseSequence: number;
  readonly pendingImpulses: readonly WaterFluidQueuedImpulse[];
  readonly initialActiveImpulses: readonly WaterFluidActiveImpulse[];
  readonly activeImpulses: readonly WaterFluidActiveImpulse[];
  readonly impulses: readonly WaterFluidDrawImpulse[];
  readonly outerDeltaSeconds: number;
  readonly waveFoamCenterM: readonly [number, number, number];
  readonly previousWaveFoamCenterM: readonly [number, number, number];
  readonly previous2WaveFoamCenterM: readonly [number, number, number];
  readonly previousFrameCenterM: readonly [number, number, number];
  readonly previousCenterM: readonly [number, number, number];
  readonly previous2CenterM: readonly [number, number, number];
}

const lastSubmittedStep = (frame: WaterFluidFrame | undefined): number =>
  frame?.steps.at(-1)?.fixedStep ?? frame?.baseStep ?? 0;

function collectDrawImpulses(active: readonly WaterFluidActiveImpulse[]): WaterFluidDrawImpulse[] {
  const impulses: WaterFluidDrawImpulse[] = [];
  for (const impulse of active) {
    const age =
      impulse.elapsedSeconds - (impulse.kind === 'splash' ? impulse.startOffsetSeconds : 0);
    if (impulse.kind === 'splash' && age < 0) continue;
    const factor =
      impulse.kind === 'direct'
        ? 1
        : Math.min(Math.max(age / impulse.lifetimeSeconds, 0), 1) ** impulse.strengthOverLifePower;
    impulses.push({
      positionM: impulse.positionM,
      radiusM: impulse.radiusM,
      heightDeltaM: impulse.heightDeltaM * factor,
      foamStrength: impulse.foamStrength,
      sequence: impulse.sequence,
    });
  }
  return impulses;
}

/** The same transition runs at extraction and at the receiving render submission. */
export function prepareWaterFluidFrame(
  input: WaterFluidInstanceInput,
  simulationGeneration: number,
  timeSeconds: number,
  deviceGeneration: number,
  sourceFrame: number,
  pendingImpulses: readonly WaterFluidQueuedImpulse[],
  submitted?: WaterFluidFrame,
  initialActiveImpulses: readonly WaterFluidActiveImpulse[] = [],
): WaterFluidFrame {
  const initialize =
    submitted === undefined ||
    submitted.deviceGeneration !== deviceGeneration ||
    submitted.simulationGeneration !== simulationGeneration;
  const base = initialize ? undefined : submitted;
  const prior = submitted?.simulationGeneration === simulationGeneration ? submitted : undefined;
  const dt = 1 / input.recipe.virtualFps;
  const outerDeltaSeconds = base === undefined ? 0 : Math.max(0, timeSeconds - base.timeSeconds);
  let accumulator =
    (base?.accumulatorSeconds ?? 0) +
    Math.min(outerDeltaSeconds, dt * input.recipe.maxStepsPerFrame);
  let roles = base?.roles ?? INITIAL_ROLES;
  let previousCenterM = base?.previousCenterM ?? input.centerM;
  let previous2CenterM = base?.previous2CenterM ?? input.centerM;
  let virtualTime = base?.virtualTimeSeconds ?? 0;
  const previousFrameCenterM = previousCenterM;
  const waveFoamCenterM = input.waveFoamCenterM;
  const baseStep = lastSubmittedStep(base);
  const pending = pendingImpulses.filter(
    (impulse) => impulse.sequence > (prior?.consumedImpulseSequence ?? 0),
  );
  const active = [
    ...(prior?.activeImpulses ?? initialActiveImpulses),
    ...pending.map((impulse) => ({ ...impulse, elapsedSeconds: 0 })),
  ];
  const impulses = collectDrawImpulses(active);
  const steps: WaterFluidStep[] = [];
  // Draw one force snapshot per outer frame; catch-up steps reread it.
  for (let index = 0; index < input.recipe.maxStepsPerFrame && accumulator > dt; index++) {
    const next: WaterFluidRoles = Object.freeze({
      ...roles,
      ...(input.recipe.solverMode === 'ripple'
        ? { previous: roles.current, current: roles.freeTarget, freeTarget: roles.previous }
        : {}),
    });
    virtualTime += dt;
    steps.push(
      Object.freeze({
        fixedStep: baseStep + index + 1,
        virtualTimeSeconds: virtualTime,
        dt,
        centerM: input.centerM,
        previousCenterM,
        previous2CenterM,
        before: roles,
        after: next,
        impulses,
      }),
    );
    previous2CenterM = previousCenterM;
    previousCenterM = input.centerM;
    roles = next;
    accumulator -= dt;
  }
  if (input.recipe.foamEnabled)
    roles = Object.freeze({ ...roles, foamReadSide: (1 - roles.foamReadSide) as 0 | 1 });
  const activeImpulses = active
    .map((impulse) => ({ ...impulse, elapsedSeconds: impulse.elapsedSeconds + outerDeltaSeconds }))
    .filter(
      (impulse) =>
        impulse.lifetimeSeconds >
        impulse.elapsedSeconds - (impulse.kind === 'splash' ? impulse.startOffsetSeconds : 0),
    );
  return copyFrozenWaterPayload({
    instance: input,
    sourceFrame,
    simulationGeneration,
    deviceGeneration,
    baseStep,
    initialize,
    steps: Object.freeze(steps),
    roles,
    timeSeconds,
    virtualTimeSeconds: virtualTime,
    accumulatorSeconds: Math.max(0, accumulator),
    pendingImpulses: pending,
    initialActiveImpulses,
    activeImpulses,
    impulses,
    outerDeltaSeconds,
    previousFrameCenterM,
    waveFoamCenterM,
    previousWaveFoamCenterM: base?.waveFoamCenterM ?? waveFoamCenterM,
    previous2WaveFoamCenterM: base?.previousWaveFoamCenterM ?? waveFoamCenterM,
    consumedImpulseSequence: pending.at(-1)?.sequence ?? prior?.consumedImpulseSequence ?? 0,
    previousCenterM,
    previous2CenterM,
  });
}

export type WaterFluidRuntimeState =
  | Readonly<{
      kind: 'disabled';
      simulationGeneration: number;
      queuedImpulses: number;
      activeImpulses: readonly WaterFluidActiveImpulse[];
    }>
  | Readonly<{
      kind: 'initializing';
      simulationGeneration: number;
      recipeGuid: string;
      queuedImpulses: number;
      activeImpulses: readonly WaterFluidActiveImpulse[];
    }>
  | Readonly<{
      kind: 'active';
      simulationGeneration: number;
      recipeGuid: string;
      mode: 'ripple' | 'shallow';
      deviceGeneration: number;
      fixedStep: number;
      virtualTimeSeconds: number;
      roles: WaterFluidRoles;
      centerM: readonly [number, number, number];
      waveFoamCenterM: readonly [number, number, number];
      previousWaveFoamCenterM: readonly [number, number, number];
      previous2WaveFoamCenterM: readonly [number, number, number];
      queuedImpulses: number;
      activeImpulses: readonly WaterFluidActiveImpulse[];
    }>
  | Readonly<{
      kind: 'unavailable';
      simulationGeneration: number;
      queuedImpulses: number;
      activeImpulses: readonly WaterFluidActiveImpulse[];
      error: WaterFluidError;
    }>;

interface Instance {
  input: WaterFluidInstanceInput;
  signature: string;
  generation: number;
  submitted?: WaterFluidFrame;
  pendingImpulses: WaterFluidQueuedImpulse[];
  activeImpulses: readonly WaterFluidActiveImpulse[];
  nextSequence: number;
  error?: WaterFluidError;
}

const withinRange = (value: number, range: WaterVec2): boolean =>
  finite(value) && value >= range[0] && value <= range[1];

function validFluidImpulseShape(
  impulse: WaterFluidImpulse,
  limits: WaterFluidRecipe['injectionLimits'],
): boolean {
  if (
    !finiteVec(impulse.positionM, 3) ||
    !positive(impulse.radiusM) ||
    !withinRange(impulse.heightDeltaM, limits.heightDeltaM.encodedRange) ||
    !withinRange(impulse.foamStrength, limits.foamStrength.encodedRange) ||
    !nonnegative(impulse.lifetimeSeconds)
  )
    return false;
  if (impulse.kind === 'direct') return true;
  return (
    impulse.kind === 'splash' &&
    impulse.lifetimeSeconds > 0 &&
    nonnegative(impulse.startOffsetSeconds) &&
    nonnegative(impulse.strengthOverLifePower)
  );
}

const validFluidInstanceInput = (
  input: WaterFluidInstanceInput,
  seen: ReadonlySet<string>,
  bodies: ReadonlySet<string>,
): boolean =>
  Boolean(input.instanceId && input.recipeGuid && input.recipeVersion && input.bodyGuid) &&
  !seen.has(input.instanceId) &&
  !(input.enabled && bodies.has(input.bodyGuid)) &&
  finiteVec(input.centerM, 3) &&
  finiteVec(input.waveFoamCenterM, 3) &&
  nonnegInt(input.resetRevision) &&
  nonnegInt(input.bodyGeneration);

/** Scene-local visual simulation authority. GPU resources remain entirely graph-owned. */
export class WaterFluidSimulationSystem {
  private readonly instances = new Map<string, Instance>();
  private nextGeneration = 1;
  private receiverSession: string | undefined;

  reconcile(inputs: readonly WaterFluidInstanceInput[]): Result<void, WaterFluidError> {
    const seen = new Set<string>();
    const bodies = new Set<string>();
    for (const input of inputs) {
      if (!validFluidInstanceInput(input, seen, bodies))
        return fail(
          {
            code: 'fluid-instance-invalid',
            detail: {
              instanceId: input.instanceId,
              field: 'instance',
              reason: 'identity-grid-or-body',
            },
          },
          'a unique instance and Body with a finite world grid and valid generations',
        );
      if (!validWaterFluidConfiguration(input.recipe))
        return fail(
          {
            code: 'fluid-recipe-invalid',
            detail: { instanceId: input.instanceId, field: 'recipe' },
          },
          'a complete version-1 built-in Water fluid recipe with empty materialGuids and textureGuids',
        );
      seen.add(input.instanceId);
      if (input.enabled) bodies.add(input.bodyGuid);
    }
    for (const input of inputs) {
      const signature = instanceSignature(input);
      const previous = this.instances.get(input.instanceId);
      const detached = structuredClone(input);
      const retainInputs =
        previous !== undefined &&
        previous.input.bodyGuid === input.bodyGuid &&
        previous.input.bodyGeneration === input.bodyGeneration &&
        previous.input.resetRevision === input.resetRevision;
      if (previous?.signature === signature) previous.input = detached;
      else
        this.instances.set(input.instanceId, {
          input: detached,
          signature,
          generation: this.nextGeneration++,
          pendingImpulses: retainInputs ? previous.pendingImpulses : [],
          activeImpulses: retainInputs ? previous.activeImpulses : [],
          nextSequence: previous?.nextSequence ?? 1,
        });
    }
    for (const id of this.instances.keys()) if (!seen.has(id)) this.instances.delete(id);
    return ok(undefined);
  }

  enqueueImpulse(instanceId: string, impulse: WaterFluidImpulse): Result<number, WaterFluidError> {
    const instance = this.instances.get(instanceId);
    if (instance === undefined)
      return fail(
        { code: 'fluid-instance-missing', detail: { instanceId, field: 'instance' } },
        'a mounted Scene fluid instance',
      );
    const forceErr = (
      reason: 'disabled' | 'shape-or-limits' | 'outside-admission-circle',
      expected: string,
    ) =>
      fail(
        { code: 'fluid-force-invalid', detail: { instanceId, field: 'impulse', reason } },
        expected,
      );
    if (!instance.input.enabled)
      return forceErr('disabled', 'an enabled fluid instance accepting impulses');
    if (!validFluidImpulseShape(impulse, instance.input.recipe.injectionLimits))
      return forceErr(
        'shape-or-limits',
        'finite default impulse position/radius, admitted height and foam multiplier, and a valid lifetime',
      );
    const queued = instance.pendingImpulses.length;
    const active = instance.activeImpulses.length;
    const capacity = instance.input.recipe.maxImpulses;
    if (queued + active >= capacity)
      return fail(
        {
          code: 'fluid-force-capacity',
          detail: { instanceId, field: 'impulses', queued, active, capacity },
        },
        'queued plus active impulses below the recipe capacity',
      );
    const center = instance.submitted?.previousCenterM ?? instance.input.centerM;
    const distSq =
      (impulse.positionM[0] - center[0]) ** 2 + (impulse.positionM[2] - center[2]) ** 2;
    if (distSq > instance.input.recipe.gridExtentM[0] ** 2)
      return forceErr(
        'outside-admission-circle',
        'an impulse position inside the cached XZ grid admission circle',
      );
    const sequence = instance.nextSequence++;
    instance.pendingImpulses.push(copyFrozenWaterPayload({ ...impulse, sequence }));
    return ok(sequence);
  }

  /**
   * Removes and returns the impulses no frame has taken yet. For a World whose fluid is stepped
   * elsewhere: the caller carries them to the World that steps it.
   */
  takePendingImpulses(instanceId: string): readonly WaterFluidImpulse[] {
    const instance = this.instances.get(instanceId);
    if (instance === undefined || instance.pendingImpulses.length === 0) return [];
    const taken = instance.pendingImpulses;
    instance.pendingImpulses = [];
    return taken;
  }

  prepare(
    timeSeconds: number,
    deviceGeneration: number,
    sourceFrame: number,
    receiverSession?: string,
  ): Result<readonly WaterFluidFrame[], WaterFluidError> {
    if (!finite(timeSeconds) || !nonnegInt(deviceGeneration) || !nonnegInt(sourceFrame))
      return fail(
        {
          code: 'fluid-instance-invalid',
          detail: { field: 'frame', reason: 'time-device-or-source-frame' },
        },
        'finite virtual time and nonnegative integer device generation and source frame',
      );
    if (this.receiverSession !== receiverSession) {
      this.receiverSession = receiverSession;
      for (const instance of this.instances.values()) {
        instance.generation = this.nextGeneration++;
        delete instance.submitted;
        delete instance.error;
      }
    }
    const frames: WaterFluidFrame[] = [];
    for (const i of this.instances.values())
      if (i.input.enabled)
        frames.push(
          prepareWaterFluidFrame(
            i.input,
            i.generation,
            timeSeconds,
            deviceGeneration,
            sourceFrame,
            i.pendingImpulses,
            i.submitted,
            i.activeImpulses,
          ),
        );
    return ok(Object.freeze(frames));
  }

  /** Complete graph submissions advance once per source frame in each device generation. */
  submit(frame: WaterFluidFrame): Result<void, WaterFluidError> {
    const instance = this.instances.get(frame.instance.instanceId);
    const prev = instance?.submitted;
    const step = lastSubmittedStep(prev);
    const sameDevice = prev?.deviceGeneration === frame.deviceGeneration;
    const stale =
      instance === undefined ||
      instance.generation !== frame.simulationGeneration ||
      instance.signature !== instanceSignature(frame.instance) ||
      (sameDevice &&
        prev !== undefined &&
        (prev.sourceFrame >= frame.sourceFrame || step > lastSubmittedStep(frame))) ||
      (prev !== undefined &&
        (prev.deviceGeneration > frame.deviceGeneration || prev.timeSeconds > frame.timeSeconds));
    if (stale)
      return fail(
        {
          code: 'fluid-step-stale',
          detail: {
            instanceId: frame.instance.instanceId,
            field: 'submission',
            submitted: {
              sourceFrame: frame.sourceFrame,
              simulationGeneration: frame.simulationGeneration,
              deviceGeneration: frame.deviceGeneration,
              fixedStep: lastSubmittedStep(frame),
              timeSeconds: frame.timeSeconds,
            },
            ...(instance === undefined
              ? {}
              : {
                  current: {
                    sourceFrame: prev?.sourceFrame ?? frame.sourceFrame,
                    simulationGeneration: instance.generation,
                    deviceGeneration: prev?.deviceGeneration ?? frame.deviceGeneration,
                    fixedStep: step,
                    timeSeconds: prev?.timeSeconds ?? frame.timeSeconds,
                  },
                }),
          },
        },
        'the current simulation/device generation and a newer source frame with monotonic fluid time',
      );
    instance.submitted = copyFrozenWaterPayload(frame);
    instance.pendingImpulses = instance.pendingImpulses.filter(
      (i) => i.sequence > frame.consumedImpulseSequence,
    );
    instance.activeImpulses = frame.activeImpulses;
    delete instance.error;
    return ok(undefined);
  }

  unavailable(instanceId: string, error: WaterFluidError): void {
    const instance = this.instances.get(instanceId);
    if (instance !== undefined) instance.error = structuredClone(error);
  }

  inspect(): Readonly<Record<string, WaterFluidRuntimeState>> {
    return Object.freeze(
      Object.fromEntries(
        [...this.instances].map(([id, state]) => {
          const common = {
            simulationGeneration: state.generation,
            queuedImpulses: state.pendingImpulses.length,
            activeImpulses: copyFrozenWaterPayload(state.activeImpulses),
          };
          const frame = state.submitted;
          const value: WaterFluidRuntimeState = !state.input.enabled
            ? { ...common, kind: 'disabled' }
            : state.error !== undefined
              ? { ...common, kind: 'unavailable', error: structuredClone(state.error) }
              : frame === undefined
                ? { ...common, kind: 'initializing', recipeGuid: state.input.recipeGuid }
                : {
                    ...common,
                    kind: 'active',
                    recipeGuid: state.input.recipeGuid,
                    mode: state.input.recipe.solverMode,
                    deviceGeneration: frame.deviceGeneration,
                    fixedStep: lastSubmittedStep(frame),
                    virtualTimeSeconds: frame.virtualTimeSeconds,
                    roles: frame.roles,
                    centerM: frame.previousCenterM,
                    waveFoamCenterM: frame.waveFoamCenterM,
                    previousWaveFoamCenterM: frame.previousWaveFoamCenterM,
                    previous2WaveFoamCenterM: frame.previous2WaveFoamCenterM,
                  };
          return [id, Object.freeze(value)];
        }),
      ),
    );
  }
  clear(): void {
    this.instances.clear();
  }
}
