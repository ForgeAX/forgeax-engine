// Single-pass conservative shallow-water fluid planner and impulse queue aligned with UE 5.8.
import { err, ok, type Result, type WaterFluidSimulationSource } from '@forgeax/engine-types';
import type { Vec3, WaterDependencySnapshot } from './contracts.js';
import {
  anyVal,
  arr,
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
  openRecord,
  positive,
  positiveVec2,
  safeInt,
  type ValidationRule,
  vec,
} from './validation-schema.js';

export type WaterFluidRecipe = WaterFluidSimulationSource & { kind: 'water-simulation-recipe' };

export type WaterFluidErrorCode =
  | 'fluid-recipe-invalid'
  | 'fluid-instance-invalid'
  | 'fluid-force-invalid'
  | 'fluid-force-capacity'
  | 'fluid-instance-missing'
  | 'fluid-step-stale';

export interface WaterFluidError {
  readonly code: WaterFluidErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface WaterFluidInstanceInput {
  readonly instanceId: string;
  readonly recipeGuid: string;
  readonly recipeVersion: string;
  readonly bodyGuid: string;
  readonly recipe: WaterFluidRecipe;
  readonly bodyGeneration: number;
  readonly resetRevision: number;
  readonly centerM: Vec3;
  readonly waveFoamCenterM?: Vec3 | undefined;
  readonly enabled: boolean;
  readonly impulseNoiseDependency?: WaterDependencySnapshot | undefined;
}

export interface WaterFluidDrawImpulse {
  readonly positionM: Vec3;
  readonly radiusM: number;
  readonly heightDeltaM: number;
  readonly foamStrength: number;
}

export type WaterFluidImpulse = Readonly<
  WaterFluidDrawImpulse & {
    readonly lifetimeSeconds: number;
  } & (
      | { readonly kind: 'direct' }
      | {
          readonly kind: 'splash';
          readonly startOffsetSeconds: number;
          readonly strengthOverLifePower: number;
        }
    )
>;

export type WaterFluidQueuedImpulse = Readonly<WaterFluidImpulse & { readonly sequence: number }>;

export type WaterFluidActiveImpulse = Readonly<
  WaterFluidQueuedImpulse & { readonly elapsedSeconds: number }
>;

export interface WaterFluidStep {
  readonly dt: number;
  readonly centerM: Vec3;
  readonly previousCenterM: Vec3;
}

export type WaterFluidCursor = readonly [
  timeSeconds: number,
  accumulatorSeconds: number,
  appliedSequence: number,
  fixedStepCount: number,
];

export interface WaterFluidFrame {
  readonly instance: WaterFluidInstanceInput;
  readonly sourceFrame: number;
  readonly initialize: boolean;
  readonly simulationGeneration: number;
  readonly deviceGeneration: number;
  readonly previousCenterM: Vec3;
  readonly steps: readonly WaterFluidStep[];
  readonly impulses: readonly WaterFluidDrawImpulse[];
  readonly cursor: WaterFluidCursor;
  readonly active: readonly WaterFluidActiveImpulse[];
}

export interface WaterFluidRuntimeState {
  readonly kind: 'disabled' | 'initializing' | 'active';
  readonly simulationGeneration: number;
  readonly fixedStep: number;
  readonly queuedImpulses: number;
  readonly centerM: Vec3;
}

interface FluidInstanceSlot {
  input: WaterFluidInstanceInput;
  signature: string;
  generation: number;
  nextSequence: number;
  pendingImpulses: WaterFluidQueuedImpulse[];
  activeImpulses: readonly WaterFluidActiveImpulse[];
  submittedFrame?: WaterFluidFrame;
}

const isSafeInteger = safeInt();
const cloneVec3 = (v: Vec3): Vec3 => [v[0], v[1], v[2]];
const fluidFailure = (
  code: WaterFluidErrorCode,
  detail: Readonly<Record<string, unknown>> = {},
): Result<never, WaterFluidError> =>
  err({ code, detail, expected: code, hint: 'repair fluid input and retry' });

function computeInstanceSignature(input: WaterFluidInstanceInput): string {
  const { recipe } = input;
  return [
    input.instanceId,
    input.recipeGuid,
    input.recipeVersion,
    input.bodyGuid,
    input.bodyGeneration,
    input.enabled,
    input.resetRevision,
    recipe.solverMode,
    recipe.configurationVersion,
    recipe.terrainMode,
    recipe.resolution[0],
    recipe.gridExtentM[0],
    recipe.virtualFps,
    recipe.maxStepsPerFrame,
    recipe.maxImpulses,
    recipe.targets.height.format,
    Object.values(recipe.parameters).join(','),
  ].join('|');
}

const targetRule = (channels: string, allowTwoChannel = false): ValidationRule =>
  closedRecord({
    format: allowTwoChannel
      ? enumOf('rgba16float', 'rgba32float', 'rg16float', 'rg32float')
      : enumOf('rgba16float', 'rgba32float'),
    filter: enumOf('nearest', 'linear'),
    address: enumOf('clamp-to-edge', 'repeat'),
    origin: lit('top-left'),
    channels: lit(channels),
    clear: vec(4),
  });

const injectionLimitRule = (unit: string): ValidationRule =>
  closedRecord(
    { encodedRange: vec(2), unit: lit(unit) },
    (r) =>
      r.encodedRange[0] < r.encodedRange[1] && r.encodedRange[0] <= 0 && r.encodedRange[1] >= 0,
  );

const squareVec2 =
  (baseRule: ValidationRule): ValidationRule =>
  (value) =>
    Array.isArray(value) && baseRule(value) && value[0] === value[1];

const HEIGHT_TARGET_RULES = {
  ripple: targetRule('ripple-height-m'),
  shallow: targetRule('shallow-depth-bed-m'),
} as const;

const fluidRecipeSchema = closedRecord(
  {
    kind: lit('water-simulation-recipe'),
    system: lit('fluid-simulation'),
    configurationVersion: enumOf(1, 2),
    solverMode: enumOf('ripple', 'shallow'),
    terrainMode: enumOf('constant-depth', 'water-info'),
    resolution: squareVec2(vec(2, safeInt(4))),
    gridExtentM: squareVec2(positiveVec2),
    virtualFps: positive,
    maxStepsPerFrame: safeInt(1, 16),
    maxImpulses: safeInt(1),
    impulseNoiseGuid: hasText,
    waveFoam: closedRecord({ resolution: safeInt(4), gridExtentM: positive }),
    shallowFoamEnabled: bool,
    foamEnabled: bool,
    materialGuids: arr(anyVal, 0, 0),
    textureGuids: arr(anyVal, 0, 0),
    injectionLimits: closedRecord({
      heightDeltaM: injectionLimitRule('m'),
      foamStrength: injectionLimitRule('unitless'),
    }),
    targets: closedRecord({
      height: anyVal,
      velocity: targetRule('velocity-xz-m/s', true),
      velocityForces: targetRule('velocity-xz-m/s', true),
      normalHeight: targetRule('normal-xz-height-m'),
      forces: targetRule('height-foam-mask'),
      wave: targetRule('wave-foam'),
      foam: targetRule('foam'),
    }),
    parameters: closedRecord({
      ...fieldsOf(
        numRange(0, 1),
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
      ...fieldsOf(numRange(0, 0.5, true), 'normalEdgeFalloff waveEdgeFalloff foamEdgeFalloff'),
      maskThreshold: numRange(0, 1, false, true),
    }),
  },
  (recipe) => HEIGHT_TARGET_RULES[recipe.solverMode as 'ripple' | 'shallow'](recipe.targets.height),
);

export function validWaterFluidConfiguration(value: unknown): value is WaterFluidRecipe {
  return fluidRecipeSchema(value);
}

function cloneInstanceInput(
  input: WaterFluidInstanceInput,
  cloneRecipe: boolean,
): WaterFluidInstanceInput {
  return {
    ...input,
    centerM: cloneVec3(input.centerM),
    ...(input.waveFoamCenterM ? { waveFoamCenterM: cloneVec3(input.waveFoamCenterM) } : {}),
    ...(cloneRecipe
      ? { recipe: { ...input.recipe, parameters: { ...input.recipe.parameters } } }
      : {}),
  };
}

function advanceActiveImpulses(
  runningImpulses: readonly WaterFluidActiveImpulse[],
  outerDeltaSeconds: number,
): { impulses: WaterFluidDrawImpulse[]; active: WaterFluidActiveImpulse[] } {
  const impulses: WaterFluidDrawImpulse[] = [];
  const active: WaterFluidActiveImpulse[] = [];
  for (const impulse of runningImpulses) {
    const startOffset = impulse.kind === 'splash' ? impulse.startOffsetSeconds : 0;
    const activeAgeSeconds = impulse.elapsedSeconds - startOffset;
    if (activeAgeSeconds >= 0) {
      const normalizedLife = Math.min(Math.max(activeAgeSeconds / impulse.lifetimeSeconds, 0), 1);
      const lifeWeight =
        impulse.kind === 'direct' ? 1 : normalizedLife ** impulse.strengthOverLifePower;
      impulses.push({
        positionM: cloneVec3(impulse.positionM),
        radiusM: impulse.radiusM,
        heightDeltaM: impulse.heightDeltaM * lifeWeight,
        foamStrength: impulse.foamStrength,
      });
    }
    if (impulse.lifetimeSeconds > activeAgeSeconds + outerDeltaSeconds) {
      active.push({
        ...impulse,
        positionM: cloneVec3(impulse.positionM),
        elapsedSeconds: impulse.elapsedSeconds + outerDeltaSeconds,
      });
    }
  }
  return { impulses, active };
}

export function prepareWaterFluidFrame(
  input: WaterFluidInstanceInput,
  simulationGeneration: number,
  timeSeconds: number,
  deviceGeneration: number,
  sourceFrame: number,
  pendingImpulses: readonly WaterFluidQueuedImpulse[],
  submittedFrame?: WaterFluidFrame,
  initialActiveImpulses: readonly WaterFluidActiveImpulse[] = [],
): WaterFluidFrame {
  const initialize =
    !submittedFrame ||
    submittedFrame.deviceGeneration !== deviceGeneration ||
    submittedFrame.simulationGeneration !== simulationGeneration;
  const activeBase = initialize ? undefined : submittedFrame;
  const sameGenerationPrior =
    submittedFrame?.simulationGeneration === simulationGeneration ? submittedFrame : undefined;

  const fixedStepSeconds = 1 / input.recipe.virtualFps;
  const outerDeltaSeconds = activeBase ? Math.max(0, timeSeconds - activeBase.cursor[0]) : 0;
  let accumulatorSeconds =
    (activeBase?.cursor[1] ?? 0) +
    Math.min(outerDeltaSeconds, fixedStepSeconds * input.recipe.maxStepsPerFrame);
  let previousCenterM = cloneVec3(activeBase?.previousCenterM ?? input.centerM);
  let fixedStepCount = activeBase?.cursor[3] ?? 0;

  const baselineSequence = sameGenerationPrior?.cursor[2] ?? 0;
  const freshImpulses = pendingImpulses.filter((impulse) => impulse.sequence > baselineSequence);
  const { impulses, active } = advanceActiveImpulses(
    [
      ...(sameGenerationPrior?.active ?? initialActiveImpulses),
      ...freshImpulses.map((impulse) => ({ ...impulse, elapsedSeconds: 0 })),
    ],
    outerDeltaSeconds,
  );

  const targetCenterM = cloneVec3(input.centerM);
  const steps: WaterFluidStep[] = [];
  for (
    let index = 0;
    index < input.recipe.maxStepsPerFrame && accumulatorSeconds > fixedStepSeconds;
    index++
  ) {
    steps.push({ dt: fixedStepSeconds, centerM: targetCenterM, previousCenterM });
    previousCenterM = targetCenterM;
    accumulatorSeconds -= fixedStepSeconds;
    fixedStepCount++;
  }

  return {
    instance: cloneInstanceInput(input, false),
    sourceFrame,
    simulationGeneration,
    deviceGeneration,
    initialize,
    previousCenterM,
    steps,
    impulses,
    cursor: [
      timeSeconds,
      Math.max(0, accumulatorSeconds),
      freshImpulses.at(-1)?.sequence ?? baselineSequence,
      fixedStepCount,
    ],
    active,
  };
}

const validInstanceHeader = openRecord({
  instanceId: hasText,
  recipeGuid: hasText,
  recipeVersion: hasText,
  bodyGuid: hasText,
  resetRevision: isSafeInteger,
  bodyGeneration: isSafeInteger,
  centerM: vec(3),
});

function validFluidImpulse(impulse: WaterFluidImpulse, recipe: WaterFluidRecipe): boolean {
  const [minHeight, maxHeight] = recipe.injectionLimits.heightDeltaM.encodedRange;
  const [minFoam, maxFoam] = recipe.injectionLimits.foamStrength.encodedRange;
  const validBase =
    finiteVec(impulse.positionM, 3) &&
    positive(impulse.radiusM) &&
    nonnegative(impulse.lifetimeSeconds) &&
    impulse.heightDeltaM >= minHeight &&
    impulse.heightDeltaM <= maxHeight &&
    impulse.foamStrength >= minFoam &&
    impulse.foamStrength <= maxFoam;
  return (
    validBase &&
    (impulse.kind === 'direct' ||
      (impulse.lifetimeSeconds > 0 &&
        nonnegative(impulse.startOffsetSeconds) &&
        nonnegative(impulse.strengthOverLifePower)))
  );
}

export class WaterFluidSimulationSystem {
  private readonly slots = new Map<string, FluidInstanceSlot>();
  private nextGeneration = 1;

  private upsertSlot(rawInput: WaterFluidInstanceInput): void {
    const signature = computeInstanceSignature(rawInput);
    const existing = this.slots.get(rawInput.instanceId);
    if (existing?.signature === signature) {
      existing.input = {
        ...existing.input,
        centerM: cloneVec3(rawInput.centerM),
        waveFoamCenterM: rawInput.waveFoamCenterM ? cloneVec3(rawInput.waveFoamCenterM) : undefined,
      };
      return;
    }
    const preserveHistory =
      existing?.input.bodyGuid === rawInput.bodyGuid &&
      existing.input.bodyGeneration === rawInput.bodyGeneration &&
      existing.input.resetRevision === rawInput.resetRevision;
    this.slots.set(rawInput.instanceId, {
      input: cloneInstanceInput(rawInput, true),
      signature,
      generation: this.nextGeneration++,
      nextSequence: preserveHistory ? existing.nextSequence : 1,
      pendingImpulses: preserveHistory ? existing.pendingImpulses : [],
      activeImpulses: preserveHistory
        ? (existing.submittedFrame?.active ?? existing.activeImpulses)
        : [],
    });
  }

  reconcile(inputs: readonly WaterFluidInstanceInput[]): Result<void, WaterFluidError> {
    const seenInstanceIds = new Set<string>();
    const activeBodyGuids = new Set<string>();
    for (const input of inputs) {
      if (
        !validInstanceHeader(input) ||
        seenInstanceIds.has(input.instanceId) ||
        (input.enabled && activeBodyGuids.has(input.bodyGuid))
      ) {
        return fluidFailure('fluid-instance-invalid', { instanceId: input.instanceId });
      }
      if (!fluidRecipeSchema(input.recipe)) return fluidFailure('fluid-recipe-invalid');
      seenInstanceIds.add(input.instanceId);
      if (input.enabled) activeBodyGuids.add(input.bodyGuid);
    }
    for (const rawInput of inputs) this.upsertSlot(rawInput);
    for (const instanceId of this.slots.keys()) {
      if (!seenInstanceIds.has(instanceId)) this.slots.delete(instanceId);
    }
    return ok(undefined);
  }

  enqueueImpulse(instanceId: string, impulse: WaterFluidImpulse): Result<number, WaterFluidError> {
    const slot = this.slots.get(instanceId);
    if (!slot) return fluidFailure('fluid-instance-missing', { instanceId });
    if (!slot.input.enabled) return fluidFailure('fluid-force-invalid', { reason: 'disabled' });
    const { recipe } = slot.input;
    if (!validFluidImpulse(impulse, recipe)) return fluidFailure('fluid-force-invalid');
    const activeCount = (slot.submittedFrame?.active ?? slot.activeImpulses).length;
    if (slot.pendingImpulses.length + activeCount >= recipe.maxImpulses) {
      return fluidFailure('fluid-force-capacity');
    }
    const solverCenterM = slot.submittedFrame?.previousCenterM ?? slot.input.centerM;
    const distanceSqXZ =
      (impulse.positionM[0] - solverCenterM[0]) ** 2 +
      (impulse.positionM[2] - solverCenterM[2]) ** 2;
    if (distanceSqXZ > recipe.gridExtentM[0] ** 2) {
      return fluidFailure('fluid-force-invalid', { reason: 'outside-admission-circle' });
    }
    const sequence = slot.nextSequence++;
    slot.pendingImpulses.push({
      ...impulse,
      positionM: cloneVec3(impulse.positionM),
      sequence,
    });
    return ok(sequence);
  }

  takePendingImpulses(instanceId: string): readonly WaterFluidImpulse[] {
    return this.slots.get(instanceId)?.pendingImpulses.splice(0) ?? [];
  }

  prepare(
    timeSeconds: number,
    deviceGeneration = 0,
    sourceFrame = 0,
  ): Result<readonly WaterFluidFrame[], WaterFluidError> {
    if (!finite(timeSeconds) || !isSafeInteger(deviceGeneration) || !isSafeInteger(sourceFrame)) {
      return fluidFailure('fluid-instance-invalid');
    }
    const frames: WaterFluidFrame[] = [];
    for (const slot of this.slots.values()) {
      if (slot.input.enabled) {
        frames.push(
          prepareWaterFluidFrame(
            slot.input,
            slot.generation,
            timeSeconds,
            deviceGeneration,
            sourceFrame,
            slot.pendingImpulses,
            slot.submittedFrame,
            slot.activeImpulses,
          ),
        );
      }
    }
    return ok(frames);
  }

  submit(frame: WaterFluidFrame): Result<void, WaterFluidError> {
    const slot = this.slots.get(frame.instance.instanceId);
    const priorSubmitted = slot?.submittedFrame;
    const isStaleCursor =
      priorSubmitted?.deviceGeneration === frame.deviceGeneration &&
      (frame.cursor[0] < priorSubmitted.cursor[0] ||
        (frame.steps.length === 0 && frame.sourceFrame <= priorSubmitted.sourceFrame));
    if (
      !slot ||
      slot.generation !== frame.simulationGeneration ||
      slot.signature !== computeInstanceSignature(frame.instance) ||
      frame.deviceGeneration < (priorSubmitted?.deviceGeneration ?? 0) ||
      isStaleCursor
    ) {
      return fluidFailure('fluid-step-stale');
    }
    slot.submittedFrame = frame;
    slot.activeImpulses = frame.active;
    slot.pendingImpulses = slot.pendingImpulses.filter(
      (queued) => queued.sequence > frame.cursor[2],
    );
    return ok(undefined);
  }

  inspect(): Readonly<Record<string, WaterFluidRuntimeState>> {
    const states: Record<string, WaterFluidRuntimeState> = {};
    for (const [instanceId, slot] of this.slots) {
      states[instanceId] = {
        kind: !slot.input.enabled ? 'disabled' : slot.submittedFrame ? 'active' : 'initializing',
        simulationGeneration: slot.generation,
        fixedStep: slot.submittedFrame?.cursor[3] ?? 0,
        queuedImpulses: slot.pendingImpulses.length,
        centerM: slot.submittedFrame?.previousCenterM ?? slot.input.centerM,
      };
    }
    return states;
  }

  clear(): void {
    this.slots.clear();
  }
}
