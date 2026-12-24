// Overlap-gated ECS buoyancy schedule aligned with UE 5.8 BuoyancyComponent & BuoyancySubsystem.
import {
  defineSystem,
  Entity,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  type SchemaOf,
  type ShapeOf,
  Time,
  type World,
} from '@forgeax/engine-ecs';
import { readEntityComponentEpoch } from '@forgeax/engine-ecs/projection';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  type PhysicsBodyDynamics,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  PhysicsWritebackPhase,
  RigidBody,
} from '@forgeax/engine-physics';
import { ChildOf, GlobalTransform, Transform, WaterPontoonSet } from '@forgeax/engine-scene';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  stepWaterBuoyancy,
  transformAnchoredWaterPoint,
  WaterBuoyancyCoefficientCache,
  type WaterBuoyancyError,
  type WaterBuoyancyFailure,
  type WaterBuoyancyForceEvent,
  type WaterBuoyancyStep,
  type WaterPontoon,
  type WaterSplashWakeEvent,
} from '../buoyancy.js';
import {
  requireWaterValue,
  type Vec3,
  WATER_BUOYANCY_RESOURCE,
  type WaterBodySnapshot,
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  type WaterBuoyancyState,
  type WaterWaveSetAsset,
} from '../contracts.js';
import { vecAdd } from '../mesh-transforms.js';
import type { WaterSystem } from '../system.js';

type PontoonComponentData = ShapeOf<SchemaOf<typeof WaterPontoonSet>>;

interface CachedPontoonGeometry {
  readonly configurationVersion: number;
  readonly anchorMode: number;
  readonly centerPontoonsOnCOM: boolean;
  readonly radiiM: Float32Array;
  readonly anchorsM: Float32Array;
  readonly socketEntities: Float64Array;
}

interface BuoyancyParticipant {
  rootGeneration: number;
  componentEpoch: number;
  geometry: CachedPontoonGeometry;
  coefficientCache: WaterBuoyancyCoefficientCache;
  pendingStep?: WaterBuoyancyStep;
  previousWaterStates: Map<string, NonNullable<WaterPontoon['previousWaterState']>>;
}

const EMPTY_FROZEN_LIST: readonly never[] = Object.freeze([]);
const DEFAULT_WORLD_GRAVITY_MPS2: Vec3 = Object.freeze([0, -9.81, 0]);
const scratchAccumulatedMatrix = mat4.create();
const scratchLocalMatrix = mat4.create();
const scratchDecomposePos = vec3.create();
const scratchDecomposeScale = vec3.create();
const scratchRotationQuat = quat.create();
const scratchHierarchyChain: EntityHandle[] = [];

function invalidBuoyancyConfig(detail: WaterBuoyancyError['detail']): WaterBuoyancyFailure {
  return {
    code: 'buoyancy-config-invalid',
    expected: 'WaterPontoonSet configurationVersion 1 with one live root-relative anchor authority',
    hint: 'repair the saved pontoon configuration or socket hierarchy',
    detail,
  };
}

function readTriplet(values: ArrayLike<number>, tripletIndex: number): Vec3 {
  const offset = tripletIndex * 3;
  return [
    requireWaterValue(values[offset]),
    requireWaterValue(values[offset + 1]),
    requireWaterValue(values[offset + 2]),
  ];
}

function arraysEqual(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function matchesCachedGeometry(
  cached: CachedPontoonGeometry,
  component: PontoonComponentData,
): boolean {
  return (
    cached.configurationVersion === component.configurationVersion &&
    cached.anchorMode === component.anchorMode &&
    cached.centerPontoonsOnCOM === component.centerPontoonsOnCOM &&
    arraysEqual(cached.radiiM, component.radiiM) &&
    arraysEqual(cached.anchorsM, component.anchorsM) &&
    arraysEqual(cached.socketEntities, component.socketEntities)
  );
}

function resolveSocketRelativePose(
  world: World,
  rootEntity: EntityHandle,
  socketEntity: EntityHandle,
): Result<{ rootPositionM: Vec3; coefficientPositionM: Vec3 }, WaterBuoyancyFailure> {
  const failSocket = (reason: string) => {
    scratchHierarchyChain.length = 0;
    return err(invalidBuoyancyConfig({ kind: 'socket', socket: socketEntity, reason }));
  };
  if (socketEntity === rootEntity) return failSocket('not-descendant');

  scratchHierarchyChain.length = 0;
  let cursor = socketEntity;
  while (cursor !== rootEntity) {
    if (
      scratchHierarchyChain.length >= 128 ||
      scratchHierarchyChain.includes(cursor) ||
      !world.get(cursor, Entity).ok
    ) {
      return failSocket('stale-or-cyclic');
    }
    scratchHierarchyChain.push(cursor);
    const parentLink = world.get(cursor, ChildOf);
    if (!parentLink.ok || parentLink.value.parent === null) return failSocket('detached');
    cursor = parentLink.value.parent;
  }

  mat4.identity(scratchAccumulatedMatrix);
  let coefficientPositionM: Vec3 = [0, 0, 0];
  for (let index = scratchHierarchyChain.length - 1; index >= 0; index--) {
    const localTransform = world.get(requireWaterValue(scratchHierarchyChain[index]), Transform);
    if (!localTransform.ok) return failSocket('transform-missing');
    const { pos, quat: localQuat, scale } = localTransform.value;
    mat4.compose(scratchLocalMatrix, pos, localQuat, scale);
    mat4.multiply(scratchAccumulatedMatrix, scratchAccumulatedMatrix, scratchLocalMatrix);
    if (index === 0) coefficientPositionM = readTriplet(pos, 0);
  }
  scratchHierarchyChain.length = 0;
  return ok({
    rootPositionM: [
      requireWaterValue(scratchAccumulatedMatrix[12]),
      requireWaterValue(scratchAccumulatedMatrix[13]),
      requireWaterValue(scratchAccumulatedMatrix[14]),
    ],
    coefficientPositionM,
  });
}

function computeRootInverseRotation(
  world: World,
  entity: EntityHandle,
  worldMatrix: Float32Array,
): Result<PhysicsBodyDynamics['rotation'], WaterBuoyancyFailure> {
  if (world.get(entity, ChildOf).ok) {
    mat4.decompose(scratchDecomposePos, scratchRotationQuat, scratchDecomposeScale, worldMatrix);
  } else {
    const localTransform = world.get(entity, Transform);
    if (!localTransform.ok) {
      return err(
        invalidBuoyancyConfig({ kind: 'configuration', entity, reason: 'root-transform-missing' }),
      );
    }
    scratchRotationQuat.set(localTransform.value.quat);
  }
  const qx = requireWaterValue(scratchRotationQuat[0]);
  const qy = requireWaterValue(scratchRotationQuat[1]);
  const qz = requireWaterValue(scratchRotationQuat[2]);
  const qw = requireWaterValue(scratchRotationQuat[3]);
  const norm = Math.hypot(qx, qy, qz, qw);
  if (!worldMatrix.every(Number.isFinite) || !Number.isFinite(norm) || norm === 0) {
    return err(
      invalidBuoyancyConfig({ kind: 'configuration', entity, reason: 'root-transform-invalid' }),
    );
  }
  return ok([-qx / norm, -qy / norm, -qz / norm, qw / norm]);
}

function validatePontoonComponentHeader(
  entity: EntityHandle,
  component: PontoonComponentData,
): WaterBuoyancyFailure | undefined {
  const count = component.radiiM.length;
  const validSocketLayout =
    (component.anchorMode === 0 && component.socketEntities.length === 0) ||
    (component.anchorMode === 1 && component.socketEntities.length === count);
  const validEnabledLength =
    component.enabledPontoons.length === 0 || component.enabledPontoons.length === count;
  if (
    component.configurationVersion !== 1 ||
    count < 1 ||
    count > 32 ||
    component.anchorsM.length !== count * 3 ||
    !validEnabledLength ||
    !validSocketLayout
  ) {
    return invalidBuoyancyConfig({ kind: 'configuration', entity, reason: 'cardinality' });
  }
  for (let i = 0; i < component.enabledPontoons.length; i++) {
    const flag = component.enabledPontoons[i];
    if (flag !== 0 && flag !== 1) {
      return invalidBuoyancyConfig({ kind: 'configuration', entity, reason: 'enabled-mask' });
    }
  }
  return undefined;
}

function resolveEntityPontoons(
  world: World,
  entity: EntityHandle,
  component: PontoonComponentData,
  dynamics: PhysicsBodyDynamics,
  previousStates: ReadonlyMap<string, NonNullable<WaterPontoon['previousWaterState']>> | undefined,
): Result<readonly WaterPontoon[], WaterBuoyancyFailure> {
  const globalTransform = world.get(entity, GlobalTransform);
  if (!globalTransform.ok) {
    return err(
      invalidBuoyancyConfig({ kind: 'configuration', entity, reason: 'root-transform-missing' }),
    );
  }
  const worldMatrix = globalTransform.value.world;
  const inverseRotation = computeRootInverseRotation(world, entity, worldMatrix);
  if (!inverseRotation.ok) return inverseRotation;

  const pontoons: WaterPontoon[] = [];
  for (let index = 0; index < component.radiiM.length; index++) {
    const id = `pontoon-${index}`;
    const authoredAnchor = readTriplet(component.anchorsM, index);
    let coefficientPositionM = authoredAnchor;
    let centerM: Vec3;
    if (component.anchorMode === 1) {
      const socketPose = resolveSocketRelativePose(
        world,
        entity,
        requireWaterValue(component.socketEntities[index]) as EntityHandle,
      );
      if (!socketPose.ok) return socketPose;
      coefficientPositionM = socketPose.value.coefficientPositionM;
      const worldSocketOrigin = transformAnchoredWaterPoint(
        worldMatrix,
        socketPose.value.rootPositionM,
        inverseRotation.value,
        dynamics,
      );
      centerM = vecAdd(worldSocketOrigin, authoredAnchor);
    } else {
      centerM = transformAnchoredWaterPoint(
        worldMatrix,
        authoredAnchor,
        inverseRotation.value,
        dynamics,
      );
    }
    pontoons.push({
      id,
      radiusM: requireWaterValue(component.radiiM[index]),
      enabled: component.enabledPontoons.length === 0 || component.enabledPontoons[index] === 1,
      centerM,
      coefficientPositionM,
      anchor: component.anchorMode === 0 ? 'relative' : 'socket',
      previousWaterState: previousStates?.get(id) ?? { inWater: false },
    });
  }
  return ok(pontoons);
}

function hasPreviouslySubmergedPontoon(participant: BuoyancyParticipant | undefined): boolean {
  if (!participant) return false;
  for (const state of participant.previousWaterStates.values()) {
    if (state.inWater) return true;
  }
  return false;
}

function resolveEntityGravityMps2(world: World, physics: PhysicsWorld, entity: EntityHandle): Vec3 {
  const baseGravity =
    typeof physics.getGravity === 'function' ? physics.getGravity() : DEFAULT_WORLD_GRAVITY_MPS2;
  const rigidBody = world.get(entity, RigidBody);
  const scale =
    rigidBody.ok && Number.isFinite(rigidBody.value.gravityScale)
      ? rigidBody.value.gravityScale
      : 1;
  return [
    Number(baseGravity[0]) * scale,
    Number(baseGravity[1]) * scale,
    Number(baseGravity[2]) * scale,
  ];
}

function pruneStalePreviousWaterBodies(participant: BuoyancyParticipant, water: WaterSystem): void {
  for (const [pontoonId, previousState] of participant.previousWaterStates) {
    if (
      previousState.bodyGuid !== undefined &&
      water.snapshot(previousState.bodyGuid)?.sceneGeneration !== previousState.bodyGeneration
    ) {
      const {
        bodyGuid: _staleGuid,
        bodyGeneration: _staleGeneration,
        ...retainedBaseline
      } = previousState;
      participant.previousWaterStates.set(pontoonId, retainedBaseline);
    }
  }
}

function recordCompletedPontoonState(
  participant: BuoyancyParticipant,
  pontoonTrace: WaterBuoyancyStep['pontoons'][number],
  stepSleeping: boolean,
): void {
  if (!pontoonTrace.enabled) return;
  const existing = participant.previousWaterStates.get(pontoonTrace.pontoonId);
  if (stepSleeping && !pontoonTrace.inWater && existing?.inWater) return;
  if (
    stepSleeping &&
    existing?.inWater === pontoonTrace.inWater &&
    existing.bodyGuid === pontoonTrace.selectedBodyGuid &&
    existing.bodyGeneration === pontoonTrace.selectedBodyGeneration &&
    (!pontoonTrace.inWater || existing.waterYM !== undefined)
  ) {
    return;
  }
  participant.previousWaterStates.set(pontoonTrace.pontoonId, {
    inWater: pontoonTrace.inWater,
    ...(pontoonTrace.selectedBodyGuid !== undefined &&
    pontoonTrace.selectedBodyGeneration !== undefined
      ? {
          bodyGuid: pontoonTrace.selectedBodyGuid,
          bodyGeneration: pontoonTrace.selectedBodyGeneration,
        }
      : {}),
    ...(pontoonTrace.waterYM !== undefined
      ? {
          waterYM: pontoonTrace.waterYM,
          ...(pontoonTrace.waterVelocityMps !== undefined
            ? { waterVelocityMps: pontoonTrace.waterVelocityMps }
            : {}),
        }
      : {}),
  });
}

export function installWaterBuoyancy(
  world: World,
  water: WaterSystem,
  resolveBody: (entity: number) => WaterBodySnapshot | undefined,
): () => void {
  const buoyancyState: WaterBuoyancyState = {
    steps: EMPTY_FROZEN_LIST,
    forceEvents: EMPTY_FROZEN_LIST,
    splashWakeEvents: EMPTY_FROZEN_LIST,
  };
  let lastCompletionTimeSeconds = Number.NaN;
  const participants = new Map<number, BuoyancyParticipant>();
  const liveEntities = new Set<number>();
  const addedPontoonsQuery = world.query({ added: [WaterPontoonSet] }).unwrap();
  const pontoonsQuery = world.query({ read: [WaterPontoonSet] }).unwrap();
  world.insertResource(WATER_BUOYANCY_RESOURCE, buoyancyState);

  const selectWaveTimeSeconds = (
    overlaps: readonly { readonly entity: number }[],
    fixedTime: { tick: number; delta: number },
  ): number => {
    let wavedBody: WaterBodySnapshot | undefined;
    for (const overlap of overlaps) {
      const snapshot = resolveBody(overlap.entity);
      if (snapshot && snapshot.asset.type !== 'river' && snapshot.asset.waveSetGuid) {
        wavedBody = snapshot;
        break;
      }
    }
    const waveSet = wavedBody?.dependencies.find(
      (dep) => dep.field === 'waveSetGuid' && dep.status === 'valid',
    )?.payload as WaterWaveSetAsset | undefined;
    return waveSet?.timeSource === 'fixed-step'
      ? fixedTime.tick * fixedTime.delta
      : world.getResource(Time).elapsed;
  };

  const syncParticipant = (
    entity: EntityHandle,
    component: PontoonComponentData,
    rootGeneration: number,
  ): BuoyancyParticipant => {
    const componentEpoch = readEntityComponentEpoch(world, entity, WaterPontoonSet);
    const existing = participants.get(entity);
    if (
      existing &&
      existing.rootGeneration === rootGeneration &&
      existing.componentEpoch === componentEpoch
    ) {
      return existing;
    }
    const keepCache =
      existing !== undefined &&
      existing.rootGeneration === rootGeneration &&
      matchesCachedGeometry(existing.geometry, component);
    const updated: BuoyancyParticipant = {
      rootGeneration,
      componentEpoch,
      geometry: keepCache
        ? existing.geometry
        : {
            configurationVersion: component.configurationVersion,
            anchorMode: component.anchorMode,
            centerPontoonsOnCOM: component.centerPontoonsOnCOM,
            radiiM: Float32Array.from(component.radiiM),
            anchorsM: Float32Array.from(component.anchorsM),
            socketEntities: Float64Array.from(component.socketEntities),
          },
      coefficientCache: keepCache ? existing.coefficientCache : new WaterBuoyancyCoefficientCache(),
      previousWaterStates: keepCache ? existing.previousWaterStates : new Map(),
    };
    participants.set(entity, updated);
    return updated;
  };

  const resolveCandidateOverlap = (physics: PhysicsWorld, overlap: { readonly entity: number }) => {
    const snapshot = resolveBody(overlap.entity);
    const publication = physics.getDerivedPublication?.(overlap.entity);
    if (
      snapshot &&
      publication &&
      (publication.revision === snapshot.sceneGeneration ||
        publication.revision === snapshot.collisionGeneration)
    ) {
      return ok(snapshot);
    }
    return err<WaterBuoyancyFailure>({
      code: 'buoyancy-candidate-rejected',
      expected: 'overlap collider matching current accepted Water collision and Scene generation',
      hint: 'wait for WaterBody collision publication',
      detail: {
        kind: 'candidate',
        reason: 'water-publication',
        overlap,
        ...(snapshot ? { bodyGuid: snapshot.guid, bodyGeneration: snapshot.sceneGeneration } : {}),
        ...(publication ? { collisionRevision: publication.revision } : {}),
      },
    });
  };

  const evaluateEntityBuoyancy = (
    entity: EntityHandle,
    component: PontoonComponentData,
    physics: PhysicsWorld | undefined,
    fixedTime: { tick: number; delta: number },
    stepRecords: { entity: number; result: Result<WaterBuoyancyStep, WaterBuoyancyFailure> }[],
  ): void => {
    if (!physics?.getCommittedBodyDynamics || !physics.getSensorOverlaps) {
      stepRecords.push({
        entity,
        result: err({
          code: 'buoyancy-physics-unsupported',
          expected: 'committed dynamics and completed sensor overlap roster',
          hint: 'select a physics backend supporting synchronous buoyancy',
          detail: {
            kind: 'physics',
            reason: physics === undefined ? 'backend-missing' : 'dynamics-capability',
            entity,
          },
        }),
      });
      return;
    }
    const dynamics = physics.getCommittedBodyDynamics(entity);
    if (!dynamics.ok) {
      stepRecords.push({ entity, result: err(dynamics.error) });
      return;
    }
    const overlaps = physics.getSensorOverlaps(entity, component.overlapFilterMask);
    if (!overlaps.ok) {
      stepRecords.push({ entity, result: err(overlaps.error) });
      return;
    }
    const headerError = validatePontoonComponentHeader(entity, component);
    if (headerError) {
      stepRecords.push({ entity, result: err(headerError) });
      return;
    }
    if (
      overlaps.value.current.length === 0 &&
      overlaps.value.stale.length === 0 &&
      !hasPreviouslySubmergedPontoon(participants.get(entity))
    ) {
      return;
    }

    const participant = syncParticipant(entity, component, dynamics.value.generation);
    pruneStalePreviousWaterBodies(participant, water);
    const pontoons = resolveEntityPontoons(
      world,
      entity,
      component,
      dynamics.value,
      participant.previousWaterStates,
    );
    if (!pontoons.ok) {
      stepRecords.push({ entity, result: err(pontoons.error) });
      return;
    }

    const motion = physics.getBodyMotion?.(entity);
    const stepResult = stepWaterBuoyancy({
      physics,
      water,
      dynamics: dynamics.value,
      overlaps: overlaps.value,
      coefficientCache: participant.coefficientCache,
      pontoons: pontoons.value,
      settings: component,
      fixedDeltaSeconds: fixedTime.delta,
      fixedTimeSeconds: selectWaveTimeSeconds(overlaps.value.current, fixedTime),
      isSleeping: motion?.ok ? motion.value.sleeping : false,
      gravityMps2: resolveEntityGravityMps2(world, physics, entity),
      resolveBody: (overlap) => resolveCandidateOverlap(physics, overlap),
    });
    stepRecords.push({ entity, result: stepResult });
    if (stepResult.ok) participant.pendingStep = stepResult.value;
  };

  const waterBuoyancySystem = defineSystem({
    name: 'waterBuoyancy',
    sets: [WaterBuoyancy],
    after: [PhysicsSync],
    before: [PhysicsSimulation],
    queries: [],
    fn: () => {
      for (const span of addedPontoonsQuery.spans().unwrap()) {
        for (const entity of span.entities) participants.delete(entity);
      }
      const physics = world.hasResource(PhysicsWorldResource)
        ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
        : undefined;
      const fixedTime = world.getResource(FixedTime);
      let stepRecords:
        | { entity: number; result: Result<WaterBuoyancyStep, WaterBuoyancyFailure> }[]
        | undefined;
      liveEntities.clear();

      for (const span of pontoonsQuery.spans().unwrap()) {
        const enabledColumn = span.get(WaterPontoonSet).enabled;
        for (let index = 0; index < span.length; index++) {
          const entity = requireWaterValue(span.entities[index]) as EntityHandle;
          liveEntities.add(Number(entity));
          if (enabledColumn[index] === 0) {
            delete participants.get(Number(entity))?.pendingStep;
            continue;
          }
          stepRecords ??= [];
          evaluateEntityBuoyancy(
            entity,
            world.get(entity, WaterPontoonSet).unwrap(),
            physics,
            fixedTime,
            stepRecords,
          );
        }
      }
      for (const entity of participants.keys()) {
        if (!liveEntities.has(entity)) participants.delete(entity);
      }
      liveEntities.clear();

      if (!stepRecords || stepRecords.length === 0) {
        buoyancyState.steps = EMPTY_FROZEN_LIST;
        buoyancyState.forceEvents = EMPTY_FROZEN_LIST;
        return;
      }
      buoyancyState.steps = Object.freeze(stepRecords);
      let forceEvents: WaterBuoyancyForceEvent[] | undefined;
      for (const record of stepRecords) {
        if (record.result.ok && record.result.value.forceEvents.length > 0) {
          forceEvents ??= [];
          forceEvents.push(...record.result.value.forceEvents);
        }
      }
      buoyancyState.forceEvents = forceEvents ? Object.freeze(forceEvents) : EMPTY_FROZEN_LIST;
    },
  });
  world.addSystem(FixedUpdate, waterBuoyancySystem).unwrap();

  const commitCompletedSteps = (
    physics: PhysicsWorld,
    completedEvents: WaterSplashWakeEvent[],
  ): void => {
    for (const [entity, participant] of participants) {
      const step = participant.pendingStep;
      delete participant.pendingStep;
      if (!step) continue;
      const dynamics = physics.getCommittedBodyDynamics?.(entity);
      if (
        !dynamics?.ok ||
        dynamics.value.generation !== step.rootGeneration ||
        dynamics.value.completedStep < step.physicsStep
      ) {
        continue;
      }
      for (const event of step.splashWakeEvents) {
        if (
          event.bodyGuid !== undefined &&
          water.snapshot(event.bodyGuid)?.sceneGeneration !== event.bodyGeneration
        ) {
          participant.previousWaterStates.delete(event.pontoonId);
          continue;
        }
        completedEvents.push(event);
      }
      for (const pontoonTrace of step.pontoons) {
        recordCompletedPontoonState(participant, pontoonTrace, step.sleeping);
      }
    }
  };

  const waterBuoyancyCompletionSystem = defineSystem({
    name: 'waterBuoyancyCompletion',
    sets: [WaterBuoyancyCompletion],
    after: [PhysicsWritebackPhase],
    queries: [],
    fn: () => {
      if (!world.hasResource(PhysicsWorldResource)) {
        buoyancyState.splashWakeEvents = EMPTY_FROZEN_LIST;
        return;
      }
      const completedEvents: WaterSplashWakeEvent[] = [];
      commitCompletedSteps(world.getResource<PhysicsWorld>(PhysicsWorldResource), completedEvents);
      const elapsedSeconds = world.getResource(Time).elapsed;
      const sameVisualFrame = elapsedSeconds === lastCompletionTimeSeconds;
      lastCompletionTimeSeconds = elapsedSeconds;
      if (completedEvents.length === 0) {
        if (!sameVisualFrame) buoyancyState.splashWakeEvents = EMPTY_FROZEN_LIST;
        return;
      }
      buoyancyState.splashWakeEvents = sameVisualFrame
        ? Object.freeze([...buoyancyState.splashWakeEvents, ...completedEvents])
        : Object.freeze(completedEvents);
    },
  });
  world.addSystem(FixedUpdate, waterBuoyancyCompletionSystem).unwrap();

  return () => {
    world.removeSystem(FixedUpdate, waterBuoyancySystem);
    world.removeSystem(FixedUpdate, waterBuoyancyCompletionSystem);
    world.removeResource(WATER_BUOYANCY_RESOURCE);
    participants.clear();
  };
}
