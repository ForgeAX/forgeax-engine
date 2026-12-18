// Visual water-plane intersection contact probes for non-buoyant and buoyant scene entities.
import {
  defineSystem,
  type EntityHandle,
  FixedTime,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { readEntityComponentEpoch } from '@forgeax/engine-ecs/projection';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  type PhysicsBodyDynamics,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine-physics';
import { GlobalTransform, WaterContactProbeSet } from '@forgeax/engine-scene';
import { buildWaterPlaneIntersection, transformAnchoredWaterPoint } from '../buoyancy.js';
import {
  requireWaterValue,
  type Vec3,
  WATER_VISUAL_CONTACTS_RESOURCE,
  type WaterBodySnapshot,
  WaterContactProbes,
  WaterQueryFlags,
  WaterSceneReconcile,
  type WaterVisualContactState,
} from '../contracts.js';
import type { WaterSystem } from '../system.js';

const CONTACT_PROBE_QUERY_FLAGS =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeVelocity |
  WaterQueryFlags.IncludeWaves;
const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0]);
const EMPTY_FROZEN_LIST: readonly never[] = Object.freeze([]);
const EMPTY_VISUAL_CONTACT_STATE: WaterVisualContactState = Object.freeze({
  roots: EMPTY_FROZEN_LIST,
  contacts: EMPTY_FROZEN_LIST,
  failures: EMPTY_FROZEN_LIST,
});

function allNumbersFinite(values: ArrayLike<number>, requirePositive = false): boolean {
  for (let i = 0; i < values.length; i++) {
    const value = requireWaterValue(values[i]);
    if (!Number.isFinite(value) || (requirePositive && value <= 0)) return false;
  }
  return true;
}

function isValidProbeSetConfiguration(
  radiiM: ArrayLike<number>,
  centersM: ArrayLike<number>,
  contactCoverage: number,
  worldMatrix: ArrayLike<number>,
): boolean {
  const count = radiiM.length;
  return (
    count > 0 &&
    count <= 128 &&
    centersM.length === count * 3 &&
    worldMatrix.length >= 16 &&
    Number.isFinite(contactCoverage) &&
    contactCoverage >= 0 &&
    contactCoverage <= 1 &&
    allNumbersFinite(centersM) &&
    allNumbersFinite(radiiM, true) &&
    allNumbersFinite(worldMatrix)
  );
}

interface ProbeEvaluationContext {
  readonly water: WaterSystem;
  readonly entity: EntityHandle;
  readonly root: WaterVisualContactState['roots'][number];
  readonly body: WaterBodySnapshot;
  readonly worldMatrix: ArrayLike<number>;
  readonly probeSet: {
    readonly radiiM: ArrayLike<number>;
    readonly centersM: ArrayLike<number>;
    readonly contactCoverage: number;
  };
  readonly dynamics: PhysicsBodyDynamics | undefined;
  readonly inverseRotation: PhysicsBodyDynamics['rotation'];
  readonly sourcePhysicsStep: number;
  readonly queryTimeSeconds: number;
}

function sampleEntityProbes(
  context: ProbeEvaluationContext,
  contacts: WaterVisualContactState['contacts'][number][],
  failures: WaterVisualContactState['failures'][number][],
): void {
  const {
    water,
    entity,
    root,
    body,
    worldMatrix,
    probeSet,
    dynamics,
    inverseRotation,
    sourcePhysicsStep,
    queryTimeSeconds,
  } = context;

  for (let probeIndex = 0; probeIndex < probeSet.radiiM.length; probeIndex++) {
    const baseOffset = probeIndex * 3;
    const localCenterM: Vec3 = [
      requireWaterValue(probeSet.centersM[baseOffset]),
      requireWaterValue(probeSet.centersM[baseOffset + 1]),
      requireWaterValue(probeSet.centersM[baseOffset + 2]),
    ];
    const probeCenterM = transformAnchoredWaterPoint(
      worldMatrix,
      localCenterM,
      inverseRotation,
      dynamics,
    );
    const queryResult = water.queryBody(body.guid, {
      positionM: probeCenterM,
      timeSeconds: queryTimeSeconds,
      expectedBodyGeneration: body.sceneGeneration,
      flags: CONTACT_PROBE_QUERY_FLAGS,
    });
    if (!queryResult.ok) {
      failures.push({ entity, code: 'water-contact-query-failed', detail: queryResult.error });
      continue;
    }

    const surfaceYM = queryResult.value.surfaceM?.[1];
    const sphereRadiusM = requireWaterValue(probeSet.radiiM[probeIndex]);
    if (
      queryResult.value.excluded ||
      surfaceYM === undefined ||
      Math.abs(surfaceYM - probeCenterM[1]) >= sphereRadiusM
    ) {
      continue;
    }

    const contact = buildWaterPlaneIntersection(
      probeCenterM,
      sphereRadiusM,
      surfaceYM,
      queryResult.value.velocityMPerSec ?? ZERO_VEC3,
      dynamics,
    );
    contacts.push(
      Object.freeze({
        ...root,
        kind: 'visual-probe' as const,
        sourcePhysicsStep,
        queryTimeSeconds,
        probeId: `probe-${probeIndex}`,
        bodyGuid: body.guid,
        bodyGeneration: body.sceneGeneration,
        phase: 'contact' as const,
        coverage: probeSet.contactCoverage,
        contact,
      }),
    );
  }
}

export function installWaterContactProbes(
  world: World,
  water: WaterSystem,
  resolveBody: (entity: number) => WaterBodySnapshot | undefined,
): () => void {
  let publishedState: WaterVisualContactState = EMPTY_VISUAL_CONTACT_STATE;
  const probeSetsQuery = world.query({ read: [WaterContactProbeSet, GlobalTransform] }).unwrap();
  world.insertResource<WaterVisualContactState>(WATER_VISUAL_CONTACTS_RESOURCE, publishedState);
  const scratchTranslation = vec3.create();
  const scratchRotation = quat.create();
  const scratchScale = vec3.create();

  const evaluateEntityProbes = (
    entity: EntityHandle,
    physics: PhysicsWorld | undefined,
    elapsedSeconds: number,
    roots: WaterVisualContactState['roots'][number][],
    contacts: WaterVisualContactState['contacts'][number][],
    failures: WaterVisualContactState['failures'][number][],
  ): void => {
    const probeSet = world.get(entity, WaterContactProbeSet).unwrap();
    const worldMatrix = world.get(entity, GlobalTransform).unwrap().world;
    if (
      !isValidProbeSetConfiguration(
        probeSet.radiiM,
        probeSet.centersM,
        probeSet.contactCoverage,
        worldMatrix,
      )
    ) {
      failures.push({
        entity,
        code: 'water-contact-probes-invalid',
        detail: { count: probeSet.radiiM.length },
      });
      return;
    }

    const targetBody = probeSet.body === null ? undefined : resolveBody(probeSet.body);
    if (!targetBody) {
      failures.push({
        entity,
        code: 'water-contact-body-unavailable',
        detail: { bodyEntity: probeSet.body },
      });
      return;
    }

    const dynamicsResult = physics?.getCommittedBodyDynamics?.(entity);
    if (world.get(entity, RigidBody).ok && !dynamicsResult?.ok) {
      failures.push({
        entity,
        code: 'water-contact-dynamics-unavailable',
        detail: dynamicsResult?.error ?? { reason: 'physics-unavailable' },
      });
      return;
    }

    const dynamics = dynamicsResult?.ok ? dynamicsResult.value : undefined;
    const componentEpoch = readEntityComponentEpoch(world, entity, WaterContactProbeSet);
    const rootRecord = Object.freeze({
      rootEntity: entity,
      rootGeneration: dynamics?.generation ?? componentEpoch,
      sourceIdentity: `visual-probe:${componentEpoch}`,
    });
    roots.push(rootRecord);

    mat4.decompose(scratchTranslation, scratchRotation, scratchScale, worldMatrix);
    const inverseRotation: PhysicsBodyDynamics['rotation'] = [
      -requireWaterValue(scratchRotation[0]),
      -requireWaterValue(scratchRotation[1]),
      -requireWaterValue(scratchRotation[2]),
      requireWaterValue(scratchRotation[3]),
    ];
    const sourcePhysicsStep =
      physics?.getSolverClock?.().completedStep ??
      dynamics?.completedStep ??
      world.getResource(FixedTime).tick;

    sampleEntityProbes(
      {
        water,
        entity,
        root: rootRecord,
        body: targetBody,
        worldMatrix,
        probeSet,
        dynamics,
        inverseRotation,
        sourcePhysicsStep,
        queryTimeSeconds: elapsedSeconds,
      },
      contacts,
      failures,
    );
  };

  const contactProbeSystem = defineSystem({
    name: 'waterContactProbes',
    sets: [WaterContactProbes],
    after: [WaterSceneReconcile],
    queries: [],
    fn: () => {
      let roots: WaterVisualContactState['roots'][number][] | undefined;
      let contacts: WaterVisualContactState['contacts'][number][] | undefined;
      let failures: WaterVisualContactState['failures'][number][] | undefined;
      let physics: PhysicsWorld | undefined;
      let resolvedPhysics = false;
      const elapsedSeconds = world.getResource(Time).elapsed;

      for (const span of probeSetsQuery.spans().unwrap()) {
        const enabledColumn = span.get(WaterContactProbeSet).enabled;
        for (let index = 0; index < span.length; index++) {
          if (enabledColumn[index] === 0) continue;
          if (!resolvedPhysics) {
            physics = world.hasResource(PhysicsWorldResource)
              ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
              : undefined;
            resolvedPhysics = true;
          }
          roots ??= [];
          contacts ??= [];
          failures ??= [];
          evaluateEntityProbes(
            requireWaterValue(span.entities[index]) as EntityHandle,
            physics,
            elapsedSeconds,
            roots,
            contacts,
            failures,
          );
        }
      }
      if (!roots && !contacts && !failures) {
        if (publishedState !== EMPTY_VISUAL_CONTACT_STATE) {
          publishedState = EMPTY_VISUAL_CONTACT_STATE;
          world.insertResource<WaterVisualContactState>(
            WATER_VISUAL_CONTACTS_RESOURCE,
            publishedState,
          );
        }
        return;
      }
      publishedState = Object.freeze({
        roots: roots && roots.length > 0 ? Object.freeze(roots) : EMPTY_FROZEN_LIST,
        contacts: contacts && contacts.length > 0 ? Object.freeze(contacts) : EMPTY_FROZEN_LIST,
        failures: failures && failures.length > 0 ? Object.freeze(failures) : EMPTY_FROZEN_LIST,
      });
      world.insertResource<WaterVisualContactState>(WATER_VISUAL_CONTACTS_RESOURCE, publishedState);
    },
  });
  world.addSystem(Update, contactProbeSystem).unwrap();
  return () => {
    world.removeSystem(Update, contactProbeSystem);
    world.removeResource(WATER_VISUAL_CONTACTS_RESOURCE);
  };
}
