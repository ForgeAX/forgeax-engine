import type { Component, EntityHandle, System, World } from '@forgeax/engine-ecs';
import { Disabled, defineSystem } from '@forgeax/engine-ecs';
import { type DerivedRangeWriter, getDerivedWriter } from '@forgeax/engine-ecs/internal';
import { createComponentPresenceReader, readRenderArrayView } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  CollidingEntities,
  installPhysicsDomainHooks,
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
import {
  ChildOf,
  debugLines,
  PropagateTransformsFixed,
  type Transform,
} from '@forgeax/engine-scene';
import type { PackedPoseBuffer } from './body-motion.js';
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

function ensurePoseWriters(world: World, transformComponent: Component): PoseWriters {
  let state = poseWriters.get(world);
  if (state === undefined || state.component !== transformComponent) {
    state = {
      component: transformComponent,
      active: createPoseWriter(world, transformComponent, false),
      unmatched: [],
      unmatchedIndices: [],
      hasChildOf: createComponentPresenceReader(world, ChildOf),
    };
    poseWriters.set(world, state);
  }
  return state;
}

function useFineGrainedObjectWriteback(pw: RapierPhysicsWorld3D): boolean {
  return (
    Object.hasOwn(pw, 'writebackDynamicBodies') ||
    (pw as { readonly batchMode?: string }).batchMode === 'fine-grained'
  );
}

export const PhysicsWriteback: System<readonly []> = defineSystem({
  sets: [PhysicsWritebackPhase],
  name: PHYSICS_WRITEBACK,
  queries: [],
  after: [PhysicsStepSimulation],
  fn: (world) => {
    const transformComponent = world.components.resolve('Transform');
    const pw = getRapierPhysicsWorld3D(world);
    if (transformComponent === undefined || !pw) return;
    if (useFineGrainedObjectWriteback(pw)) {
      const results = pw.writebackDynamicBodies();
      if (results.length > 0) {
        const state = ensurePoseWriters(world, transformComponent);
        const unmatched = state.unmatched;
        unmatched.length = 0;
        try {
          publishPoses(world, state.active, results, unmatched);
          if (unmatched.length > 0) {
            state.disabled ??= createPoseWriter(world, transformComponent, true);
            publishPoses(world, state.disabled, unmatched);
          }
        } finally {
          unmatched.length = 0;
        }
      }
    } else {
      const packed = pw.writebackPackedPoses();
      if (packed.count > 0) {
        const state = ensurePoseWriters(world, transformComponent);
        const unmatchedIndices = state.unmatchedIndices;
        unmatchedIndices.length = 0;
        try {
          const hasChildOf = state.hasChildOf();
          publishPackedPoses(world, state.active, packed, undefined, unmatchedIndices, hasChildOf);
          if (unmatchedIndices.length > 0) {
            state.disabled ??= createPoseWriter(world, transformComponent, true);
            publishPackedPoses(
              world,
              state.disabled,
              packed,
              unmatchedIndices,
              undefined,
              hasChildOf,
            );
          }
        } finally {
          unmatchedIndices.length = 0;
        }
      }
    }
    pw.writebackDeformables(world, !physicsSimulationRunning(world));
  },
});

type BodyPose = ReturnType<RapierPhysicsWorld3D['writebackDynamicBodies']>[number];
export interface PoseWriter {
  readonly writer: DerivedRangeWriter<never, typeof Transform>;
  readonly cursor: { bindingIndex: number; row: number };
  readonly touched: number[];
}
interface PoseWriters {
  readonly component: Component;
  readonly active: PoseWriter;
  disabled?: PoseWriter;
  readonly unmatched: BodyPose[];
  readonly unmatchedIndices: number[];
  readonly hasChildOf: () => boolean;
}
const poseWriters = new WeakMap<World, PoseWriters>();

export function createPoseWriter(
  world: World,
  component: Component,
  disabled: boolean,
): PoseWriter {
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

const scratchParentMat3D = new Float32Array(16);
const scratchInvParent3D = mat4.create();
const scratchParentPos3D = vec3.create();
const scratchParentQuat3D = quat.create();
const scratchParentScale3D = vec3.create();
const scratchLocalPos3D = vec3.create();
const scratchLocalQuat3D = quat.create();
const scratchProjected3D = new Float32Array(7);

function projectParentedPose3D(
  world: World,
  globalTransformComponent: Component,
  entity: EntityHandle,
  wx: number,
  wy: number,
  wz: number,
  wqx: number,
  wqy: number,
  wqz: number,
  wqw: number,
): boolean {
  const parent = world[worldRead].getFieldValue(entity, ChildOf, 'parent') as
    | EntityHandle
    | undefined;
  if (parent === undefined) return false;
  const parentWorld = readRenderArrayView(world, parent, globalTransformComponent, 'world');
  if (parentWorld === undefined || parentWorld.length < 16) return false;
  scratchParentMat3D.set(parentWorld);
  if (mat4.invert(scratchInvParent3D, scratchParentMat3D) === null) return false;
  scratchLocalPos3D[0] = wx;
  scratchLocalPos3D[1] = wy;
  scratchLocalPos3D[2] = wz;
  mat4.transformPoint(scratchLocalPos3D, scratchInvParent3D, scratchLocalPos3D);
  mat4.decompose(scratchParentPos3D, scratchParentQuat3D, scratchParentScale3D, scratchParentMat3D);
  quat.invert(scratchParentQuat3D, scratchParentQuat3D);
  scratchLocalQuat3D[0] = wqx;
  scratchLocalQuat3D[1] = wqy;
  scratchLocalQuat3D[2] = wqz;
  scratchLocalQuat3D[3] = wqw;
  quat.multiply(scratchLocalQuat3D, scratchParentQuat3D, scratchLocalQuat3D);
  scratchProjected3D[0] = scratchLocalPos3D[0] as number;
  scratchProjected3D[1] = scratchLocalPos3D[1] as number;
  scratchProjected3D[2] = scratchLocalPos3D[2] as number;
  scratchProjected3D[3] = scratchLocalQuat3D[0] as number;
  scratchProjected3D[4] = scratchLocalQuat3D[1] as number;
  scratchProjected3D[5] = scratchLocalQuat3D[2] as number;
  scratchProjected3D[6] = scratchLocalQuat3D[3] as number;
  return true;
}

function writePackedPoseRow(
  world: World,
  globalTransformComponent: Component | undefined,
  checkParent: boolean,
  state: PoseWriter,
  u32: Uint32Array,
  f32: Float32Array,
  base: number,
  poseIndex: number,
  unmatchedIndices?: number[],
): void {
  const { writer, cursor, touched } = state;
  const entity = u32[base] as EntityHandle;
  if (!writer.locateEntity(entity, cursor)) {
    unmatchedIndices?.push(poseIndex);
    return;
  }
  const columns = writer.bindings[cursor.bindingIndex]?.write;
  if (columns === undefined) return;
  let x = f32[base + 1] as number;
  let y = f32[base + 2] as number;
  let z = f32[base + 3] as number;
  let rx = f32[base + 4] as number;
  let ry = f32[base + 5] as number;
  let rz = f32[base + 6] as number;
  let rw = f32[base + 7] as number;
  if (
    checkParent &&
    globalTransformComponent !== undefined &&
    world.hasComponent(entity, ChildOf) &&
    projectParentedPose3D(world, globalTransformComponent, entity, x, y, z, rx, ry, rz, rw)
  ) {
    x = Math.fround(scratchProjected3D[0] as number);
    y = Math.fround(scratchProjected3D[1] as number);
    z = Math.fround(scratchProjected3D[2] as number);
    rx = Math.fround(scratchProjected3D[3] as number);
    ry = Math.fround(scratchProjected3D[4] as number);
    rz = Math.fround(scratchProjected3D[5] as number);
    rw = Math.fround(scratchProjected3D[6] as number);
  }
  const pos = columns.pos;
  const rotation = columns.quat;
  const p = cursor.row * 3;
  const q = cursor.row * 4;
  if (
    pos[p] === x &&
    pos[p + 1] === y &&
    pos[p + 2] === z &&
    rotation[q] === rx &&
    rotation[q + 1] === ry &&
    rotation[q + 2] === rz &&
    rotation[q + 3] === rw
  )
    return;
  pos[p] = x;
  pos[p + 1] = y;
  pos[p + 2] = z;
  rotation[q] = rx;
  rotation[q + 1] = ry;
  rotation[q + 2] = rz;
  rotation[q + 3] = rw;
  touched.push(cursor.bindingIndex, cursor.row);
}

/**
 * Commit packed [u32 entityKey, f32 px..qw] poses directly into ECS Transform SoA columns
 * with zero per-body temporary JS object allocations.
 */
export function publishPackedPoses(
  world: World,
  state: PoseWriter,
  packed: PackedPoseBuffer,
  subsetIndices?: readonly number[],
  unmatchedIndices?: number[],
  hasChildOf?: boolean,
): void {
  const { writer, touched } = state;
  const { u32, f32, baseWord, count } = packed;
  const checkParent =
    hasChildOf !== undefined ? hasChildOf : world.components.resolve('ChildOf') !== undefined;
  const globalTransformComponent = checkParent
    ? world.components.resolve('GlobalTransform')
    : undefined;
  touched.length = 0;
  try {
    writer
      .writeRows(touched, () => {
        if (subsetIndices !== undefined) {
          for (let k = 0; k < subsetIndices.length; k++) {
            const i = subsetIndices[k] as number;
            writePackedPoseRow(
              world,
              globalTransformComponent,
              checkParent,
              state,
              u32,
              f32,
              baseWord + i * 8,
              i,
            );
          }
        } else {
          for (let i = 0; i < count; i++) {
            writePackedPoseRow(
              world,
              globalTransformComponent,
              checkParent,
              state,
              u32,
              f32,
              baseWord + i * 8,
              i,
              unmatchedIndices,
            );
          }
        }
      })
      .unwrap();
  } finally {
    touched.length = 0;
  }
}

/**
 * Commit exact f32 poses and publish only changed rows through the ECS fence. A body
 * under a parent stores its pose relative to that parent, as on the packed path.
 */
function publishPoses(
  world: World,
  state: PoseWriter,
  poses: readonly BodyPose[],
  unmatched?: BodyPose[],
): void {
  const { writer, cursor, touched } = state;
  const globalTransformComponent =
    world.components.resolve('ChildOf') !== undefined
      ? world.components.resolve('GlobalTransform')
      : undefined;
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
          const entity = pose.entity as EntityHandle;
          const local =
            globalTransformComponent !== undefined &&
            world.hasComponent(entity, ChildOf) &&
            projectParentedPose3D(
              world,
              globalTransformComponent,
              entity,
              pose.pos.x,
              pose.pos.y,
              pose.pos.z,
              pose.rotation.x,
              pose.rotation.y,
              pose.rotation.z,
              pose.rotation.w,
            );
          const x = Math.fround(local ? (scratchProjected3D[0] as number) : pose.pos.x),
            y = Math.fround(local ? (scratchProjected3D[1] as number) : pose.pos.y),
            z = Math.fround(local ? (scratchProjected3D[2] as number) : pose.pos.z);
          const rx = Math.fround(local ? (scratchProjected3D[3] as number) : pose.rotation.x),
            ry = Math.fround(local ? (scratchProjected3D[4] as number) : pose.rotation.y);
          const rz = Math.fround(local ? (scratchProjected3D[5] as number) : pose.rotation.z),
            rw = Math.fround(local ? (scratchProjected3D[6] as number) : pose.rotation.w);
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
  installPhysicsDomainHooks();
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
