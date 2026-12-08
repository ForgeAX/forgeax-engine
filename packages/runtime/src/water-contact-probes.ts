import {
  beginScheduleWork,
  defineSystem,
  type EntityHandle,
  FixedTime,
  hasScheduleRunObservers,
  registerScheduleWork,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { readEntityComponentEpoch } from '@forgeax/engine-ecs/projection';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import { type PhysicsWorld, PhysicsWorldResource, RigidBody } from '@forgeax/engine-physics';
import { GlobalTransform, WaterContactProbeSet } from '@forgeax/engine-scene';
import {
  rotateWaterVector,
  type Vec3,
  WATER_VISUAL_CONTACTS_RESOURCE,
  type WaterBodySnapshot,
  WaterQueryFlags,
  type WaterSystem,
  type WaterVisualContactState,
} from '@forgeax/engine-water';
import { requireWaterValue } from '@forgeax/engine-water/internal';
import { WaterContactProbes, WaterSceneReconcile } from './water-system-order.js';

export { WATER_VISUAL_CONTACTS_RESOURCE } from '@forgeax/engine-water';

const WATER_CONTACT_PROFILE_WORK = [
  'water/contact-probes/body-dynamics',
  'water/contact-probes/body-query',
  'water/query/terrain-routing',
  'water/query/terrain-sample',
  'water/query/wave-preparation',
  'water/query/spline-evaluation',
  'water/query/wave-evaluation',
  'water/query/residual-evaluation',
] as const;

const CONTACT_QUERY_FLAGS =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeVelocity |
  WaterQueryFlags.IncludeWaves;

const ZERO_VEC3: Vec3 = [0, 0, 0];

function allFinite(values: ArrayLike<number>, positiveOnly = false): boolean {
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (!Number.isFinite(v) || (positiveOnly && v <= 0)) return false;
  }
  return true;
}

function withWork<T>(world: World, name: string, fn: () => T): T {
  const scope = beginScheduleWork(world, name);
  try {
    return fn();
  } finally {
    scope?.end();
  }
}

function probeConfigValid(
  radiiM: ArrayLike<number>,
  centersM: ArrayLike<number>,
  contactCoverage: number,
  matrix: ArrayLike<number>,
): boolean {
  return (
    radiiM.length > 0 &&
    radiiM.length <= 128 &&
    centersM.length === radiiM.length * 3 &&
    allFinite(centersM) &&
    allFinite(radiiM, true) &&
    Number.isFinite(contactCoverage) &&
    contactCoverage >= 0 &&
    contactCoverage <= 1 &&
    allFinite(matrix)
  );
}

type ProbeDynamics = Extract<
  ReturnType<NonNullable<PhysicsWorld['getCommittedBodyDynamics']>>,
  { ok: true }
>['value'];

function collectEntityProbeContacts(
  world: World,
  water: WaterSystem,
  physics: PhysicsWorld | undefined,
  observe: { begin: (operation: string) => ReturnType<typeof beginScheduleWork> } | undefined,
  entity: EntityHandle,
  root: WaterVisualContactState['roots'][number],
  body: WaterBodySnapshot,
  matrix: ArrayLike<number>,
  radiiM: ArrayLike<number>,
  centersM: ArrayLike<number>,
  contactCoverage: number,
  dynamics: ProbeDynamics | undefined,
  elapsed: number,
  inverseRotation: readonly [number, number, number, number],
  contacts: WaterVisualContactState['contacts'][number][],
  failures: WaterVisualContactState['failures'][number][],
): void {
  const origin = dynamics?.positionM ?? [
    requireWaterValue(matrix[12]),
    requireWaterValue(matrix[13]),
    requireWaterValue(matrix[14]),
  ];
  const m0 = requireWaterValue(matrix[0]);
  const m1 = requireWaterValue(matrix[1]);
  const m2 = requireWaterValue(matrix[2]);
  const m4 = requireWaterValue(matrix[4]);
  const m5 = requireWaterValue(matrix[5]);
  const m6 = requireWaterValue(matrix[6]);
  const m8 = requireWaterValue(matrix[8]);
  const m9 = requireWaterValue(matrix[9]);
  const m10 = requireWaterValue(matrix[10]);

  for (let p = 0; p < radiiM.length; p++) {
    const lx = requireWaterValue(centersM[p * 3]);
    const ly = requireWaterValue(centersM[p * 3 + 1]);
    const lz = requireWaterValue(centersM[p * 3 + 2]);
    let offset: Vec3 = [
      m0 * lx + m4 * ly + m8 * lz,
      m1 * lx + m5 * ly + m9 * lz,
      m2 * lx + m6 * ly + m10 * lz,
    ];
    if (dynamics !== undefined) {
      offset = rotateWaterVector(dynamics.rotation, rotateWaterVector(inverseRotation, offset));
    }
    const position: Vec3 = [
      requireWaterValue(origin[0]) + offset[0],
      requireWaterValue(origin[1]) + offset[1],
      requireWaterValue(origin[2]) + offset[2],
    ];
    water.prepareOceanPatchQueries(body.guid, body.sceneGeneration, [position]);
    const nativeClock = physics?.getSolverClock?.();
    const query = withWork(world, 'water/contact-probes/body-query', () =>
      water.queryBody(
        body.guid,
        {
          positionM: position,
          timeSeconds: elapsed,
          expectedBodyGeneration: body.sceneGeneration,
          ...(nativeClock === undefined
            ? {}
            : {
                nativePhysics: {
                  completedStep: nativeClock.completedStep,
                  timeSeconds: nativeClock.simulationTimeSeconds,
                },
              }),
          flags: CONTACT_QUERY_FLAGS,
        },
        observe,
      ),
    );
    if (!query.ok) {
      failures.push({ entity, code: 'water-contact-query-failed', detail: query.error });
      continue;
    }
    const sample = query.value;
    const waterY = sample.surfaceM?.[1];
    const radius = requireWaterValue(radiiM[p]);
    if (sample.excluded || waterY === undefined || Math.abs(waterY - position[1]) >= radius)
      continue;
    const contactPosition: Vec3 = Object.freeze([position[0], waterY, position[2]]);
    const com = dynamics?.centerOfMassM;
    const rx = com ? contactPosition[0] - requireWaterValue(com[0]) : 0;
    const ry = com ? contactPosition[1] - requireWaterValue(com[1]) : 0;
    const rz = com ? contactPosition[2] - requireWaterValue(com[2]) : 0;
    const [ax, ay, az] = dynamics?.angularVelocityRadps ?? ZERO_VEC3;
    const [vx, vy, vz] = dynamics?.linearVelocityMps ?? ZERO_VEC3;
    const [wx, wy, wz] = sample.velocityMPerSec ?? ZERO_VEC3;
    contacts.push(
      Object.freeze({
        ...root,
        kind: 'visual-probe',
        sourcePhysicsStep:
          nativeClock?.completedStep ??
          dynamics?.completedStep ??
          world.getResource(FixedTime).tick,
        queryTimeSeconds: elapsed,
        probeId: `probe-${p}`,
        bodyGuid: body.guid,
        bodyGeneration: body.sceneGeneration,
        phase: 'contact',
        coverage: contactCoverage,
        contact: Object.freeze({
          kind: 'water-plane-intersection',
          positionM: contactPosition,
          radiusM: Math.sqrt(radius * radius - (waterY - position[1]) ** 2),
          relativeVelocityMps: Object.freeze([
            vx + ay * rz - az * ry - wx,
            vy + az * rx - ax * rz - wy,
            vz + ax * ry - ay * rx - wz,
          ] as const),
        }),
      }),
    );
  }
}

export function installWaterContactProbes(
  world: World,
  water: WaterSystem,
  resolveBody: (entity: number) => WaterBodySnapshot | undefined,
): () => void {
  const releaseProfileWork = WATER_CONTACT_PROFILE_WORK.map((name) =>
    registerScheduleWork(world, name),
  );
  world.insertResource<WaterVisualContactState>(WATER_VISUAL_CONTACTS_RESOURCE, {
    roots: [],
    contacts: [],
    failures: [],
  });
  const tmpPos = vec3.create();
  const tmpRot = quat.create();
  const tmpScale = vec3.create();

  const waterContactProbesSystem = defineSystem({
    name: 'waterContactProbes',
    sets: [WaterContactProbes],
    after: [WaterSceneReconcile],
    queries: [],
    fn: () => {
      const observe = hasScheduleRunObservers(world)
        ? { begin: (operation: string) => beginScheduleWork(world, operation) }
        : undefined;
      const roots: WaterVisualContactState['roots'][number][] = [];
      const contacts: WaterVisualContactState['contacts'][number][] = [];
      const failures: WaterVisualContactState['failures'][number][] = [];
      const physics = world.hasResource(PhysicsWorldResource)
        ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
        : undefined;
      const elapsed = world.getResource(Time).elapsed;

      for (const span of world
        .query({ read: [WaterContactProbeSet, GlobalTransform] })
        .unwrap()
        .spans()
        .unwrap()) {
        const enabled = span.get(WaterContactProbeSet).enabled;
        for (let i = 0; i < span.length; i++) {
          if (enabled[i] === 0) continue;
          const entity = span.entities[i] as EntityHandle;
          const c = world.get(entity, WaterContactProbeSet).unwrap();
          const matrix = world.get(entity, GlobalTransform).unwrap().world;
          if (!probeConfigValid(c.radiiM, c.centersM, c.contactCoverage, matrix)) {
            failures.push({
              entity,
              code: 'water-contact-probes-invalid',
              detail: { count: c.radiiM.length },
            });
            continue;
          }
          const body = c.body === null ? undefined : resolveBody(c.body);
          if (body === undefined) {
            failures.push({
              entity,
              code: 'water-contact-body-unavailable',
              detail: { bodyEntity: c.body },
            });
            continue;
          }
          const dynamicsResult = withWork(world, 'water/contact-probes/body-dynamics', () =>
            physics?.getCommittedBodyDynamics?.(entity),
          );
          if (world.get(entity, RigidBody).ok && !dynamicsResult?.ok) {
            failures.push({
              entity,
              code: 'water-contact-dynamics-unavailable',
              detail: dynamicsResult?.error ?? { reason: 'physics-unavailable' },
            });
            continue;
          }
          const dynamics = dynamicsResult?.ok ? dynamicsResult.value : undefined;
          const epoch = readEntityComponentEpoch(world, entity, WaterContactProbeSet);
          const root = Object.freeze({
            rootEntity: entity,
            rootGeneration: dynamics?.generation ?? epoch,
            sourceIdentity: `visual-probe:${epoch}`,
          });
          roots.push(root);
          mat4.decompose(tmpPos, tmpRot, tmpScale, matrix);
          const inverseRotation: readonly [number, number, number, number] = [
            -(tmpRot[0] ?? 0),
            -(tmpRot[1] ?? 0),
            -(tmpRot[2] ?? 0),
            tmpRot[3] ?? 1,
          ];
          collectEntityProbeContacts(
            world,
            water,
            physics,
            observe,
            entity,
            root,
            body,
            matrix,
            c.radiiM,
            c.centersM,
            c.contactCoverage,
            dynamics,
            elapsed,
            inverseRotation,
            contacts,
            failures,
          );
        }
      }

      world.insertResource<WaterVisualContactState>(
        WATER_VISUAL_CONTACTS_RESOURCE,
        Object.freeze({
          roots: Object.freeze(roots),
          contacts: Object.freeze(contacts),
          failures: Object.freeze(failures),
        }),
      );
    },
  });
  world.addSystem(Update, waterContactProbesSystem).unwrap();
  return () => {
    world.removeSystem(Update, waterContactProbesSystem);
    world.removeResource(WATER_VISUAL_CONTACTS_RESOURCE);
    for (const release of releaseProfileWork) release();
  };
}
