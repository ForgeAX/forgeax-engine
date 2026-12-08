import type { Component, EntityHandle, System, World } from '@forgeax/engine-ecs';
import { Disabled, defineSystem } from '@forgeax/engine-ecs';
import { type DerivedRangeWriter, getDerivedWriter } from '@forgeax/engine-ecs/internal';
import {
  CollidingEntities,
  PhysicsDebugLines,
  PhysicsSet,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWritebackPhase,
  physicsSimulationRunning,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import {
  definePhysicsCollisionSyncSystem,
  definePhysicsStepSystem,
  registerRapierSystems,
} from '@forgeax/engine-physics/rapier';
import { debugLines, PropagateTransformsFixed, type Transform } from '@forgeax/engine-scene';
import { getRapierPhysicsWorld3D, type RapierPhysicsWorld3D } from './rapier-physics-world-3d.js';

// ── System name constants ──
const PHYSICS_SYNC_BACKEND = 'physicsSyncBackend' as const;
const PHYSICS_STEP_SIMULATION = 'physicsStepSimulation' as const;
const PHYSICS_WRITEBACK = 'physicsWriteback' as const;
const PHYSICS_COLLISION_SYNC = 'physicsCollisionSync' as const;

export const PhysicsSyncBackend: System<readonly []> = defineSystem({
  sets: [PhysicsSync],
  name: PHYSICS_SYNC_BACKEND,
  queries: [],
  after: [PropagateTransformsFixed],
  fn: (world) => {
    const transformComponent = world.components.resolve('Transform');
    const globalTransformComponent = world.components.resolve('GlobalTransform');
    const pw = getRapierPhysicsWorld3D(world);
    if (transformComponent === undefined || globalTransformComponent === undefined || !pw) return;
    pw._syncFromEcs(world, transformComponent, globalTransformComponent);
  },
});

export const PhysicsStepSimulation: System<readonly []> = definePhysicsStepSystem(
  PHYSICS_STEP_SIMULATION,
  PhysicsSyncBackend,
  PhysicsSimulation,
  physicsSimulationRunning,
  getRapierPhysicsWorld3D,
);

export const PhysicsWriteback: System<readonly []> = defineSystem({
  sets: [PhysicsWritebackPhase],
  name: PHYSICS_WRITEBACK,
  queries: [],
  after: [PhysicsStepSimulation],
  fn: (world) => {
    const transformComponent = world.components.resolve('Transform');
    const pw = getRapierPhysicsWorld3D(world);
    if (transformComponent === undefined || !pw) return;
    const results = pw.writebackDynamicBodies();
    if (results.length > 0) {
      let state = poseWriters.get(world);
      if (state === undefined || state.component !== transformComponent) {
        state = {
          component: transformComponent,
          active: createPoseWriter(world, transformComponent, false),
          unmatched: [],
        };
        poseWriters.set(world, state);
      }
      const unmatched = state.unmatched;
      unmatched.length = 0;
      try {
        publishPoses(state.active, results, unmatched);
        if (unmatched.length > 0) {
          state.disabled ??= createPoseWriter(world, transformComponent, true);
          publishPoses(state.disabled, unmatched);
        }
      } finally {
        unmatched.length = 0;
      }
    }
    pw.writebackDeformables(world, !physicsSimulationRunning(world));
  },
});

type BodyPose = ReturnType<RapierPhysicsWorld3D['writebackDynamicBodies']>[number];
interface PoseWriter {
  readonly writer: DerivedRangeWriter<never, typeof Transform>;
  readonly cursor: { bindingIndex: number; row: number };
  readonly touched: number[];
}
interface PoseWriters {
  readonly component: Component;
  readonly active: PoseWriter;
  disabled?: PoseWriter;
  readonly unmatched: BodyPose[];
}
const poseWriters = new WeakMap<World, PoseWriters>();

function createPoseWriter(world: World, component: Component, disabled: boolean): PoseWriter {
  const transform = component as typeof Transform;
  const query = world
    .query({ write: [transform], ...(disabled ? { with: [Disabled] } : {}) })
    .unwrap();
  return {
    writer: getDerivedWriter(query, transform).unwrap(),
    cursor: { bindingIndex: 0, row: 0 },
    touched: [],
  };
}

/** Commit exact f32 poses and publish only changed rows through the ECS fence. */
function publishPoses(state: PoseWriter, poses: readonly BodyPose[], unmatched?: BodyPose[]): void {
  const { writer, cursor, touched } = state;
  touched.length = 0;
  try {
    writer
      .writeRows(touched, () => {
        for (const pose of poses) {
          if (!writer.locateEntity(pose.entity as EntityHandle, cursor)) {
            unmatched?.push(pose);
            continue;
          }
          const columns = writer.bindings[cursor.bindingIndex]?.write;
          if (columns === undefined) continue;
          const pos = columns.pos,
            rotation = columns.quat;
          const p = cursor.row * 3,
            q = cursor.row * 4;
          const x = Math.fround(pose.pos.x),
            y = Math.fround(pose.pos.y),
            z = Math.fround(pose.pos.z);
          const rx = Math.fround(pose.rotation.x),
            ry = Math.fround(pose.rotation.y);
          const rz = Math.fround(pose.rotation.z),
            rw = Math.fround(pose.rotation.w);
          if (
            pos[p] === x &&
            pos[p + 1] === y &&
            pos[p + 2] === z &&
            rotation[q] === rx &&
            rotation[q + 1] === ry &&
            rotation[q + 2] === rz &&
            rotation[q + 3] === rw
          )
            continue;
          pos[p] = x;
          pos[p + 1] = y;
          pos[p + 2] = z;
          rotation[q] = rx;
          rotation[q + 1] = ry;
          rotation[q + 2] = rz;
          rotation[q + 3] = rw;
          touched.push(cursor.bindingIndex, cursor.row);
        }
      })
      .unwrap();
  } finally {
    touched.length = 0;
  }
}

export const PhysicsCollisionSync: System<readonly []> = definePhysicsCollisionSyncSystem(
  PHYSICS_COLLISION_SYNC,
  PhysicsWriteback,
  PhysicsWritebackPhase,
  CollidingEntities as unknown as Component,
  getRapierPhysicsWorld3D,
);

const PHYSICS_DEBUG_LAYER = 'physics';
const debugDrawPublished = new WeakSet<World>();

/** Publishes the physics debug layer while `PhysicsDebugLines.enabled`, and retires it once after. */
export const PhysicsDebugLinesSync: System<readonly []> = defineSystem({
  name: 'physics-debug-draw',
  queries: [],
  after: [PhysicsCollisionSync],
  fn: (world) => {
    const enabled =
      world.hasResource(PhysicsDebugLines) &&
      world.getResource<PhysicsDebugLines>(PhysicsDebugLines).enabled === true;
    const pw = enabled ? getRapierPhysicsWorld3D(world) : undefined;
    if (pw === undefined) {
      if (debugDrawPublished.delete(world)) debugLines(world).clear(PHYSICS_DEBUG_LAYER);
      return;
    }
    const lines = pw.writeDebugLines();
    debugLines(world).replace(PHYSICS_DEBUG_LAYER, lines.vertices, lines.floatCount);
    debugDrawPublished.add(world);
  },
});

export function registerPhysicsSystems(world: World): () => void {
  return registerRapierSystems(
    world,
    PhysicsSet,
    registerPhysicsComponents,
    [
      PhysicsSyncBackend,
      PhysicsStepSimulation,
      PhysicsWriteback,
      PhysicsCollisionSync,
      PhysicsDebugLinesSync,
    ],
    getRapierPhysicsWorld3D,
    (w) => poseWriters.delete(w),
  );
}
