// @forgeax/engine-physics — ECS Component schemas.
//
// RigidBody and Collider are the two user-facing entry points; AI users
// spawn entities with these components to opt into physics simulation.
// CollidingEntities is the runtime set-query component for continuous
// collision status (started/stopped model, no 'continued' event).

import {
  type Component,
  componentDefinition,
  defineComponent,
  type EntityHandle,
  type SchemaOf,
  type ShapeOf,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { TransformInterpolation } from '@forgeax/engine-scene';
import type { RigidBodyType } from '@forgeax/engine-types';
import { PhysicsError } from '@forgeax/engine-types';
import type { PhysicsVector } from './derived-physics.js';
import { Joint } from './joint.js';

export type { RigidBodyType };

/**
 * Collider shape discriminant — 3 AI-friendly shape names.
 *
 * `'cuboid'`: box shape defined by half-extents (x, y, z).
 * `'sphere'`: sphere defined by radius.
 * `'capsule'`: capsule defined by half-height + radius.
 *
 * Named `'sphere'` not `'ball'` per plan-strategy D-5: AI users see
 * the familiar geometric term; backend maps to Rapier `ColliderDesc.ball()`.
 */
export type ColliderShape = keyof typeof ColliderShapeValue;

// ─── D-3: numeric enum constants + narrowing helpers ─────────────────────
//
// Aligned with `packages/runtime/src/components/camera.ts:41-53`
// `cameraProjectionFromF32` pattern. The ECS `enum` field maps to `number`
// (Uint32Array column); these constants let AI users write
// `{ type: RigidBodyTypeValue.dynamic }` instead of bare magic numbers,
// and the narrowing helpers let backends switch cleanly on the string union.
//
// Declared BEFORE the RigidBody / Collider components so each component's enum
// field descriptor can reference the SAME `*Value` map as its `labels`
// (Derive, don't Duplicate — one object is both the AI-facing const AND the
// schema-projected label map that `describeComponent` surfaces).

export const RigidBodyTypeValue = {
  /** Rapier Fixed. */
  static: 0,
  /** Rapier Dynamic. */
  dynamic: 1,
  /** Rapier KinematicPositionBased. */
  kinematic: 2,
} as const;

export function rigidBodyTypeFromF32(n: number): RigidBodyType {
  switch (n) {
    case RigidBodyTypeValue.dynamic:
      return 'dynamic';
    case RigidBodyTypeValue.kinematic:
      return 'kinematic';
    default:
      return 'static';
  }
}

export const ColliderShapeValue = {
  cuboid: 0,
  sphere: 1,
  capsule: 2,
  cylinder: 3,
  cone: 4,
  convexHull: 5,
  trimesh: 6,
} as const;

export function colliderShapeFromF32(n: number): ColliderShape {
  switch (n) {
    case ColliderShapeValue.sphere:
      return 'sphere';
    case ColliderShapeValue.capsule:
      return 'capsule';
    case ColliderShapeValue.cylinder:
      return 'cylinder';
    case ColliderShapeValue.cone:
      return 'cone';
    case ColliderShapeValue.convexHull:
      return 'convexHull';
    case ColliderShapeValue.trimesh:
      return 'trimesh';
    default:
      return 'cuboid';
  }
}

/**
 * ECS Component: rigid body physics properties.
 *
 * AI user entry point — spawn with `world.spawn(RigidBody({ type: 'dynamic' }))`
 * to opt an entity into physics simulation.
 *
 * | Field | Type | Default | Purpose |
 * |:--|:--|:--|:--|
 * | `type` | `RigidBodyType` | `'dynamic'` | Motion type discriminant |
 * | `mass` | `number` | `1.0` | Linear mass (> 0 for dynamic) |
 * | `linearDamping` | `number` | `0.0` | Velocity damping factor [0, 1] |
 * | `angularDamping` | `number` | `0.0` | Angular velocity damping [0, 1] |
 * | `gravityScale` | `number` | `1.0` | Per-body gravity multiplier |
 * | `ccdEnabled` | `boolean` | `false` | Continuous collision detection |
 *
 * `type` declares `labels: RigidBodyTypeValue` so `describeComponent` projects
 * the `static=0 / dynamic=1 / kinematic=2` map through the front door — an AI
 * learns the legal variants from the schema, not from engine source.
 */
export const RigidBody = defineComponent(
  'RigidBody',
  {
    type: { type: 'enum', default: RigidBodyTypeValue.dynamic, labels: RigidBodyTypeValue },
    mass: { type: 'f32', default: 1 },
    linearDamping: { type: 'f32', default: 0 },
    angularDamping: { type: 'f32', default: 0 },
    gravityScale: { type: 'f32', default: 1 },
    ccdEnabled: { type: 'bool', default: false },
    /** Creation policy. Changing it requires retiring and respawning the body. */
    canSleep: { type: 'bool', default: true },
    lockRotation: { type: 'bool', default: false },
    /** World-axis freedoms: x=1, y=2, z=4. Zero locks all; seven enables all. */
    translationAxes: { type: 'u32', default: 7 },
    rotationAxes: { type: 'u32', default: 7 },
    additionalSolverIterations: { type: 'u32', default: 0 },
  },
  { requires: [TransformInterpolation] },
);

/**
 * ECS Component: collision geometry.
 *
 * Spawn alongside RigidBody to give an entity a collision shape. Entities
 * with Collider but no RigidBody are treated as static colliders (Rapier
 * native behavior — collider without parent body is fixed): `physicsSyncBackend`
 * synthesizes an implicit static body for them, so a bare-Collider floor/wall is
 * simulated as immovable level geometry — the natural way to author static
 * scenery without a redundant `RigidBody{static}`.
 *
 * | Field | Type | Default | Purpose |
 * |:--|:--|:--|:--|
 * | `shape` | `ColliderShape` | — | Shape discriminant |
 * | `halfExtents` | `[number, number, number]` | `[0.5, 0.5, 0.5]` | Cuboid half-width/height/depth |
 * | `mesh` | `asset<mesh>` | `0` | Cooked source for convexHull / trimesh |
 * | `radius` | `number` | `0.5` | Sphere / capsule / cylinder / cone radius |
 * | `halfHeight` | `number` | `0.5` | Capsule / cylinder / cone half-height |
 * | `friction` | `number` | `0.5` | Coulomb friction coefficient |
 * | `restitution` | `number` | `0.0` | Elasticity (1.0 = perfect bounce) |
 * | `density` | `number` | `1.0` | Mass density (alternative to mass) |
 * | `isSensor` | `bool` | `false` | Sensor mode (detect, no physical response) |
 * | `collisionGroups` | `u32` | `0x0001_FFFF` | 32-bit packed membership/filter |
 * | `solverGroups` | `u32` | `0xFFFF_FFFF` | 32-bit packed constraint groups |
 */
export const Collider = defineComponent('Collider', {
  shape: { type: 'enum', default: ColliderShapeValue.cuboid, labels: ColliderShapeValue },
  /** ConvexHull/trimesh resolve this ordinary mesh asset; slot zero is unbound. */
  mesh: { type: 'asset<mesh>' },
  // feat-20260709 M4: cuboid half-extents collapsed from 3 per-axis scalar
  // columns into one inline array<f32,3> column. Explicit layer-2 default
  // (the array layer-3 fallback is all-zero, which would give a degenerate
  // zero-size box). radius/halfHeight stay scalar (OOS-1: independent
  // sphere/capsule params, not part of the cuboid vec).
  halfExtents: { type: 'array<f32, 3>', default: new Float32Array([0.5, 0.5, 0.5]) },
  radius: { type: 'f32', default: 0.5 },
  halfHeight: { type: 'f32', default: 0.5 },
  friction: { type: 'f32', default: 0.5 },
  restitution: { type: 'f32', default: 0 },
  density: { type: 'f32', default: 1 },
  isSensor: { type: 'bool', default: false },
  collisionGroups: { type: 'u32', default: 0x0001_ffff },
  solverGroups: { type: 'u32', default: 0xffff_ffff },
});

/** Read-side row of {@link Collider}; `halfExtents` is a zero-copy view into World storage. */
export type ColliderData = ShapeOf<SchemaOf<typeof Collider>>;

/** Owned copy of a {@link Collider} row that a physics backend may retain across frames. */
export type ColliderSnapshot = Readonly<Omit<ColliderData, 'halfExtents'>> & {
  readonly halfExtents: PhysicsVector;
};

export function snapshotCollider(data: ColliderData): ColliderSnapshot {
  return {
    ...data,
    halfExtents: [data.halfExtents[0] ?? 0, data.halfExtents[1] ?? 0, data.halfExtents[2] ?? 0],
  };
}

/**
 * ECS Component: kinematic character controller tuning + output state.
 *
 * Spawn alongside a `RigidBody({ type: 'kinematic' })` + `Collider` to opt an
 * entity into collision-aware movement via `PhysicsWorld.moveAndSlide`. The
 * tuning fields are stable character properties; `grounded` is written back by
 * the engine after each `moveAndSlide` (game code reads it, never writes it).
 *
 * All fields are flat scalars in engine units (degrees, world-space distance) —
 * no Rapier types leak through. Slope angles use the `Deg` suffix to make the
 * unit explicit; the backend translates degrees to radians. A single field
 * carries both the on/off switch and the value: `autoStepMaxHeight === 0`
 * disables auto-step, `snapToGroundDist === 0` disables snap-to-ground.
 *
 * | Field | Type | Default | Purpose |
 * |:--|:--|:--|:--|
 * | `offset` | `f32` | `0.01` | Skin thickness, prevents penetration |
 * | `maxSlopeClimbDeg` | `f32` | `45` | Max climbable slope angle (degrees) |
 * | `minSlopeSlideDeg` | `f32` | `30` | Slope angle past which sliding starts (degrees) |
 * | `autoStepMaxHeight` | `f32` | `0.3` | Max auto-step height (0 = off) |
 * | `autoStepMinWidth` | `f32` | `0.2` | Min step width to be steppable |
 * | `snapToGroundDist` | `f32` | `0.2` | Downhill ground-snap distance (0 = off) |
 * | `grounded` | `bool` | `false` | Engine-written: grounded after last move |
 */
export const CharacterController = defineComponent('CharacterController', {
  offset: { type: 'f32', default: 0.01 },
  maxSlopeClimbDeg: { type: 'f32', default: 45 },
  minSlopeSlideDeg: { type: 'f32', default: 30 },
  autoStepMaxHeight: { type: 'f32', default: 0.3 },
  autoStepMinWidth: { type: 'f32', default: 0.2 },
  snapToGroundDist: { type: 'f32', default: 0.2 },
  grounded: { type: 'bool', default: false, transient: true },
});

/** Read-side row of {@link CharacterController}. */
export type CharacterControllerData = ShapeOf<SchemaOf<typeof CharacterController>>;

export function readCharacterController(
  world: World | undefined,
  entity: number,
): CharacterControllerData {
  if (world === undefined) {
    return componentDefinition(CharacterController).defaults as unknown as CharacterControllerData;
  }
  const reader = world[worldRead];
  if (reader !== undefined) {
    const handle = entity as EntityHandle;
    const offset = reader.getFieldValue(handle, CharacterController, 'offset');
    if (offset !== undefined) {
      return {
        offset,
        maxSlopeClimbDeg: reader.getFieldValue(
          handle,
          CharacterController,
          'maxSlopeClimbDeg',
        ) as number,
        minSlopeSlideDeg: reader.getFieldValue(
          handle,
          CharacterController,
          'minSlopeSlideDeg',
        ) as number,
        autoStepMaxHeight: reader.getFieldValue(
          handle,
          CharacterController,
          'autoStepMaxHeight',
        ) as number,
        autoStepMinWidth: reader.getFieldValue(
          handle,
          CharacterController,
          'autoStepMinWidth',
        ) as number,
        snapToGroundDist: reader.getFieldValue(
          handle,
          CharacterController,
          'snapToGroundDist',
        ) as number,
        grounded: reader.getFieldValue(handle, CharacterController, 'grounded') === 1,
      };
    }
    return componentDefinition(CharacterController).defaults as unknown as CharacterControllerData;
  }
  const read = world.get(entity as EntityHandle, CharacterController);
  return read.ok
    ? read.value
    : (componentDefinition(CharacterController).defaults as unknown as CharacterControllerData);
}

/**
 * ECS Component: set of entities currently colliding with the holder entity.
 *
 * Maintained by the physics tick systems: an entity is added when contact starts
 * and removed when it stops. Query this component to know whose colliders overlap
 * right now. To react once when that changes, read `PhysicsWorld.collisionEvents`,
 * which reports the same pair changes as started/stopped records.
 */
export const CollidingEntities = defineComponent(
  'CollidingEntities',
  {
    entities: { type: 'array<entity>' },
  },
  { transient: true },
);

/**
 * ECS Component: opt a `Cloth` or `Flesh` entity into soft-body physics simulation.
 *
 * Topology, anchors, pinned nodes and constitutive material properties live on the
 * entity's `Cloth` / `Flesh` asset. This component carries per-instance runtime
 * switches, multiplicative scale factors (1.0 = use asset property directly), and
 * collision/solver group masks.
 */
export const Deformable = defineComponent('Deformable', {
  enabled: { type: 'bool', default: true },
  useAssetPins: { type: 'bool', default: true },
  gravityScale: { type: 'f32', default: 1 },
  volumeFactor: { type: 'f32', default: 1 },
  stiffnessScale: { type: 'f32', default: 1 },
  dampingScale: { type: 'f32', default: 1 },
  /** How strongly the `Wind` resource acts on this cloth; 0 shelters it. */
  windScale: { type: 'f32', default: 1 },
  collisionGroups: { type: 'u32', default: 0x0001_ffff },
  solverGroups: { type: 'u32', default: 0xffff_ffff },
});

/** Read-side row of {@link Deformable}. */
export type DeformableData = ShapeOf<SchemaOf<typeof Deformable>>;

const PHYSICS_COMPONENTS: readonly Component[] = [
  TransformInterpolation,
  CharacterController,
  Collider,
  CollidingEntities,
  Deformable,
  Joint,
  RigidBody,
];

/** Install the physics component vocabulary in a World and release its leases on teardown. */
export function registerPhysicsComponents(world: World): () => void {
  const leases = PHYSICS_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

/** Validate bounded authored solver precision before a backend mutates native state. */
export function validateAdditionalSolverIterations(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 32)
    throw PhysicsError.fromDetail(
      'additionalSolverIterations is an integer in [0,32]',
      { code: 'invalid-body-config', field: 'additionalSolverIterations', value },
      'repair the authored RigidBody before synchronization',
    );
  return value;
}
