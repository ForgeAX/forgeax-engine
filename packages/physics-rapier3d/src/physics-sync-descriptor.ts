import { type Component, Disabled, type EntityHandle, type World } from '@forgeax/engine-ecs';
import {
  createArchetypeReader,
  createStateProjection,
  readRenderArrayView,
  type StateProjection,
  type StateProjectionBatch,
} from '@forgeax/engine-ecs/projection';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  type CharacterSynchronization,
  Collider,
  type ColliderData,
  ColliderShapeValue,
  type ColliderSnapshot,
  colliderShapeFromF32,
  type MoveAndSlideOptions,
  PhysicsError,
  RigidBody,
  RigidBodyTypeValue,
  rigidBodyTypeFromF32,
  snapshotCollider,
} from '@forgeax/engine-physics';
import {
  type CharacterUpVector,
  DEFAULT_CHARACTER_UP,
  PHYSICS_DT_MAX,
  type PhysicsRigidBodyConfig,
  rapierBodyTypeToString,
  STATIC_RIGID_BODY_DEFAULTS,
} from '@forgeax/engine-physics/rapier';
import { ChildOf } from '@forgeax/engine-scene';
import { type RigidBodyType, unpackSlot } from '@forgeax/engine-types';
import type { ColliderDesc } from '../pkg/rapier.mjs';
import type { DerivedBodyRecord } from './derived-candidate-records.js';
import {
  isFiniteVec3,
  isMeshColliderShape,
  type RapierRigidBody,
  toRapierQuat,
  toRapierVec3,
} from './physics-entity-records.js';
import type { Rapier3DModule } from './wasm-loader.js';

export { PHYSICS_DT_MAX };

export interface PhysicsTransform3D {
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly rotation: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
  readonly scale: { readonly x: number; readonly y: number; readonly z: number };
}

export interface PhysicsSyncQueryRow {
  readonly entity: EntityHandle;
  has(component: Component): boolean;
  get(component: Component): Record<string, unknown> | undefined;
}

export interface PhysicsSyncQuery extends Iterable<PhysicsSyncQueryRow> {
  at(entity: EntityHandle): PhysicsSyncQueryRow | undefined;
}

export interface PhysicsSyncArchetypeFlags {
  readonly hasRigidBody: boolean;
  readonly hasCollider: boolean;
  readonly hasCharacterController: boolean;
  readonly hasDisabled: boolean;
  readonly hasChildOf: boolean;
  readonly hasTransform: boolean;
}

export interface PhysicsSyncState {
  readonly world: World;
  readonly transformComponent: Component;
  readonly globalTransformComponent: Component;
  readonly queries: readonly PhysicsSyncQuery[];
  readonly projection: StateProjection;
  readonly readArchetype: (entity: EntityHandle) => PhysicsSyncArchetypeFlags | undefined;
  readonly accepted: Map<number, PhysicsSyncDescriptor>;
}

export function findSyncQueryRow(
  state: PhysicsSyncState | undefined,
  entity: EntityHandle,
): PhysicsSyncQueryRow | undefined {
  if (state === undefined) return undefined;
  for (const query of state.queries) {
    const row = query.at(entity);
    if (row !== undefined) return row;
  }
  return undefined;
}

export interface PhysicsSyncDescriptor {
  readonly entity: EntityHandle;
  readonly transform: PhysicsTransform3D;
  readonly rigidBody: PhysicsRigidBodyConfig;
  readonly collider: ColliderSnapshot | undefined;
  readonly hasCharacterController: boolean;
  readonly characterControllerOffset: number | undefined;
}

type PhysicsDescriptorReader = Pick<
  PhysicsSyncState,
  'world' | 'transformComponent' | 'globalTransformComponent'
> & { readonly projection: Pick<StateProjection, 'changed'> };

export function samePhysicsValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === undefined ||
    right === undefined ||
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  )
    return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => samePhysicsValue(a[key], b[key]))
  );
}

export function hasZeroColliderScale(scale: PhysicsTransform3D['scale']): boolean {
  return scale.x === 0 || scale.y === 0 || scale.z === 0;
}

/** Four Float32 epsilons enclose matrix decomposition noise, relative to committed geometry. */
export function sameColliderScale(
  left: PhysicsTransform3D['scale'] | undefined,
  right: PhysicsTransform3D['scale'],
): boolean {
  return (
    left !== undefined &&
    (['x', 'y', 'z'] as const).every((axis) => {
      const a = Math.abs(left[axis]),
        b = Math.abs(right[axis]);
      return Math.abs(a - b) <= Math.max(a, b) * 2 ** -21;
    })
  );
}

function hasReadableWorldPose(world: ArrayLike<number> | undefined): world is ArrayLike<number> {
  return world !== undefined && world.length >= 16;
}

const poseScratchPosition = vec3.create();
const poseScratchRotation = quat.create();
const poseScratchScale = vec3.create();
const poseScratchWorld = new Float32Array(16);

export function physicsRowIsStatic(row: PhysicsSyncQueryRow): boolean {
  if (!row.has(RigidBody)) return true;
  const rigidBody = row.get(RigidBody) as { readonly type: number } | undefined;
  return rigidBody !== undefined && rigidBodyTypeFromF32(rigidBody.type) === 'static';
}

function readPhysicsTransform(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
): PhysicsTransform3D | undefined {
  // Root TRS is already world-space; a parented row consumes Scene's matrix.
  const worldPose = row.has(ChildOf)
    ? readRenderArrayView(state.world, row.entity, state.globalTransformComponent, 'world')
    : undefined;
  let position: ArrayLike<number> | undefined;
  let rotation: ArrayLike<number> | undefined;
  let scale: ArrayLike<number> | undefined;
  if (hasReadableWorldPose(worldPose)) {
    poseScratchWorld.set(worldPose);
    mat4.decompose(poseScratchPosition, poseScratchRotation, poseScratchScale, poseScratchWorld);
    position = poseScratchPosition;
    rotation = poseScratchRotation;
    scale = poseScratchScale;
  } else {
    position = readRenderArrayView(state.world, row.entity, state.transformComponent, 'pos');
    rotation = readRenderArrayView(state.world, row.entity, state.transformComponent, 'quat');
    scale = readRenderArrayView(state.world, row.entity, state.transformComponent, 'scale');
  }
  if (position === undefined || rotation === undefined || scale === undefined) return undefined;
  return {
    position: toRapierVec3(position),
    rotation: toRapierQuat(rotation),
    scale: { x: scale[0] ?? 1, y: scale[1] ?? 1, z: scale[2] ?? 1 },
  };
}

function readRigidBodyConfig(
  row: PhysicsSyncQueryRow,
  unchanged: boolean,
  previous: PhysicsSyncDescriptor | undefined,
): PhysicsSyncDescriptor['rigidBody'] {
  // Membership is separate from surviving-value evidence: removals are structural.
  if (!row.has(RigidBody)) return STATIC_RIGID_BODY_DEFAULTS;
  if (unchanged && previous !== undefined) return previous.rigidBody;
  const data = row.get(RigidBody) as
    | (Omit<PhysicsRigidBodyConfig, 'ccdEnabled'> & { readonly ccdEnabled: number | boolean })
    | undefined;
  return data === undefined
    ? STATIC_RIGID_BODY_DEFAULTS
    : {
        type: data.type,
        mass: data.mass,
        linearDamping: data.linearDamping,
        angularDamping: data.angularDamping,
        gravityScale: data.gravityScale,
        ccdEnabled: Number(data.ccdEnabled),
        canSleep: data.canSleep === undefined ? true : Boolean(data.canSleep),
        lockRotation: Boolean(data.lockRotation),
        translationAxes: data.translationAxes ?? 7,
        rotationAxes: data.rotationAxes ?? 7,
        additionalSolverIterations: data.additionalSolverIterations ?? 0,
      };
}

export function readPhysicsSyncDescriptor(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsSyncDescriptor | undefined,
): PhysicsSyncDescriptor | undefined {
  if (!row.has(Collider) && !row.has(RigidBody)) return undefined;
  const transform = readPhysicsTransform(row, state);
  if (transform === undefined) return undefined;
  const unchanged = (component: Component) =>
    previous !== undefined && !state.projection.changed(row.entity, component);
  const collider = !row.has(Collider)
    ? undefined
    : previous?.collider !== undefined && unchanged(Collider)
      ? previous.collider
      : (() => {
          const data = row.get(Collider) as ColliderData | undefined;
          return data === undefined ? undefined : snapshotCollider(data);
        })();
  const hasCharacterController = row.has(CharacterController);
  return {
    entity: row.entity,
    transform,
    rigidBody: readRigidBodyConfig(row, unchanged(RigidBody), previous),
    collider,
    hasCharacterController,
    characterControllerOffset: !hasCharacterController
      ? undefined
      : previous?.hasCharacterController === true && unchanged(CharacterController)
        ? previous.characterControllerOffset
        : (row.get(CharacterController) as { readonly offset: number } | undefined)?.offset,
  };
}

/** Explicit owned descriptor for a resident member, including Disabled rows. */
export function readResidentPhysicsDescriptor(
  world: World,
  entity: EntityHandle,
): PhysicsSyncDescriptor | undefined {
  const transformComponent = world.components.resolve('Transform');
  const globalTransformComponent = world.components.resolve('GlobalTransform');
  if (transformComponent === undefined || globalTransformComponent === undefined) return;
  if (!world.hasComponent(entity, transformComponent)) return;
  return readPhysicsSyncDescriptor(
    {
      entity,
      has: (component) => world.hasComponent(entity, component),
      get: (component) => {
        const result = world.get(entity, component);
        return result.ok ? (result.value as Record<string, unknown>) : undefined;
      },
    },
    { world, transformComponent, globalTransformComponent, projection: { changed: () => true } },
    undefined,
  );
}

/** Ordinary ECS readers and their accepted projection share one native sync owner. */
export function createPhysicsSyncState(
  world: World,
  transformComponent: Component,
  globalTransformComponent: Component,
): PhysicsSyncState | undefined {
  const queryResult = world.query({
    read: [Collider],
    optional: [
      transformComponent,
      globalTransformComponent,
      RigidBody,
      CharacterController,
      ChildOf,
    ],
  });
  if (!queryResult.ok) return undefined;
  const bodyQuery = world.query({
    read: [RigidBody],
    without: [Collider],
    optional: [transformComponent, globalTransformComponent, CharacterController, ChildOf],
  });
  if (!bodyQuery.ok) throw bodyQuery.error;
  return {
    world,
    transformComponent,
    globalTransformComponent,
    queries: [queryResult.value, bodyQuery.value] as unknown as readonly PhysicsSyncQuery[],
    projection: createStateProjection(
      world,
      [
        transformComponent,
        globalTransformComponent,
        Collider,
        RigidBody,
        CharacterController,
        ChildOf,
        Disabled,
      ],
      [Collider, RigidBody],
    ),
    readArchetype: createArchetypeReader(world, (has) => ({
      hasRigidBody: has(RigidBody),
      hasCollider: has(Collider),
      hasCharacterController: has(CharacterController),
      hasDisabled: has(Disabled),
      hasChildOf: has(ChildOf),
      hasTransform: has(transformComponent),
    })),
    accepted: new Map(),
  };
}

/** True when any non-Transform component changed or membership mutated in this batch. */
export function hasNonTransformProjectionChange(
  batch: StateProjectionBatch,
  transformComponent: Component,
  globalTransformComponent: Component,
): boolean {
  if (batch.membershipChanged) return true;
  const changed = batch.changedComponents;
  for (let i = 0; i < changed.length; i++) {
    const component = changed[i];
    if (component !== transformComponent && component !== globalTransformComponent) return true;
  }
  return false;
}

function anyConfigComponentChanged(projection: StateProjection, entity: EntityHandle): boolean {
  return (
    projection.changed(entity, RigidBody) ||
    projection.changed(entity, Collider) ||
    projection.changed(entity, CharacterController) ||
    projection.changed(entity, ChildOf) ||
    projection.changed(entity, Disabled)
  );
}

/**
 * True when a root, non-disabled dynamic body kept its archetype, physics
 * config, and authored scale so Transform-only writes need no full reconcile.
 */
export function matchesUnchangedRootDynamic(
  state: PhysicsSyncState,
  entity: EntityHandle,
  previous: PhysicsSyncDescriptor,
  configChanged: boolean,
): boolean {
  if (configChanged && anyConfigComponentChanged(state.projection, entity)) return false;
  const layout = state.readArchetype(entity);
  if (layout === undefined || !layout.hasRigidBody || !layout.hasTransform) return false;
  if (layout.hasDisabled || layout.hasChildOf) return false;
  if ((previous.collider !== undefined) !== layout.hasCollider) return false;
  if (previous.hasCharacterController !== layout.hasCharacterController) return false;
  const scale = readRenderArrayView(state.world, entity, state.transformComponent, 'scale');
  if (scale === undefined) return false;
  return (
    scale[0] === previous.transform.scale.x &&
    scale[1] === previous.transform.scale.y &&
    scale[2] === previous.transform.scale.z
  );
}

/** Exact authored pose key used to reject stale asynchronous solver output. */
export function physicsSourcePoseKey(state: PhysicsSyncState | undefined, entity: number): string {
  if (!state) return '';
  const read = state.world.get(entity as EntityHandle, state.transformComponent);
  if (!read.ok) return '';
  const value = read.value as unknown as {
    pos: ArrayLike<number>;
    quat: ArrayLike<number>;
    scale: ArrayLike<number>;
  };
  return JSON.stringify([Array.from(value.pos), Array.from(value.quat), Array.from(value.scale)]);
}

export function authoredColliderChanged(
  previous: PhysicsSyncDescriptor | undefined,
  descriptor: PhysicsSyncDescriptor,
  derivedBodies: Map<number, DerivedBodyRecord>,
): boolean {
  const collider = descriptor.collider;
  if (!samePhysicsValue(previous?.collider, collider)) return true;
  if (previous === undefined || collider === undefined) return false;
  const previousScale = previous.transform.scale;
  const scale = descriptor.transform.scale;
  // Scale changes mesh geometry even when Rapier owns a dynamic body's pose.
  if (isMeshColliderShape(collider.shape)) return !sameColliderScale(previousScale, scale);
  // Entering or leaving zero scale changes a static primitive's presence.
  if (hasZeroColliderScale(previousScale) === hasZeroColliderScale(scale)) return false;
  const bodyType =
    derivedBodies.get(descriptor.entity)?.bodyType ??
    rigidBodyTypeFromF32(descriptor.rigidBody.type);
  return bodyType === 'static';
}

const positiveDimension = (value: number): boolean => Number.isFinite(value) && value > 0;

/** Pure preflight shared by ordinary creation and static residency, before native allocation. */
export function validAuthoredColliderDimensions(
  transform: PhysicsTransform3D,
  collider: ColliderSnapshot,
  allowCollapsedScale = false,
): boolean {
  const scale = transform.scale;
  if (!Number.isFinite(scale.x) || !Number.isFinite(scale.y) || !Number.isFinite(scale.z))
    return false;
  if (!allowCollapsedScale && hasZeroColliderScale(scale)) return false;
  switch (collider.shape) {
    case ColliderShapeValue.cuboid:
      return collider.halfExtents.every(positiveDimension);
    case ColliderShapeValue.sphere:
      return positiveDimension(collider.radius);
    default:
      return collider.shape <= ColliderShapeValue.cone
        ? positiveDimension(collider.radius) && positiveDimension(collider.halfHeight)
        : true;
  }
}

/** Prepare shape data before changing an existing body. Native ownership stays with the caller. */
export function authoredColliderDescription(
  rapier: Rapier3DModule,
  transform: PhysicsTransform3D,
  collider: ColliderSnapshot,
  bodyType: RigidBodyType,
  meshGeometry: (collider: ColliderSnapshot) => number,
  failure: (reason: string) => never,
): ColliderDesc | undefined {
  const x = Math.abs(transform.scale.x),
    y = Math.abs(transform.scale.y),
    z = Math.abs(transform.scale.z);
  if (!validAuthoredColliderDimensions(transform, collider, bodyType === 'static'))
    return failure('collider dimensions and world scale must be finite and positive');
  // Collapsed static bodies retain their native body for later scale restoration.
  if (hasZeroColliderScale(transform.scale)) return undefined;
  const shapeKind = colliderShapeFromF32(collider.shape);
  let desc: ColliderDesc;
  switch (shapeKind) {
    case 'cuboid':
      desc = rapier.ColliderDesc.cuboid(
        collider.halfExtents[0] * x,
        collider.halfExtents[1] * y,
        collider.halfExtents[2] * z,
      );
      break;
    case 'sphere':
      desc = rapier.ColliderDesc.ball(collider.radius * Math.max(x, y, z));
      break;
    case 'capsule':
    case 'cylinder':
    case 'cone':
      desc = rapier.ColliderDesc[shapeKind](
        collider.halfHeight * y,
        collider.radius * Math.max(x, z),
      );
      break;
    case 'convexHull':
    case 'trimesh':
      if (collider.shape === ColliderShapeValue.trimesh && bodyType === 'dynamic')
        return failure(
          'concave trimesh is static/kinematic only; use convexHull for dynamic bodies',
        );
      desc = new rapier.ColliderDesc({
        type: 'shared',
        geometry: meshGeometry(collider),
        scale: { x, y, z },
      });
      break;
  }
  return desc
    .setFriction(collider.friction)
    .setRestitution(collider.restitution)
    .setDensity(collider.density)
    .setCollisionGroups(collider.collisionGroups)
    .setSolverGroups(collider.solverGroups)
    .setSensor(Boolean(collider.isSensor))
    .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS)
    .setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL);
}

function invalidOption(field: string, value: unknown, expected: string, hint?: string): never {
  throw PhysicsError.fromDetail(expected, { code: 'invalid-body-config', field, value }, hint);
}

/** Borrow the existing per-entity sync receipt without accepting the global cursor. */
export function characterSynchronizationSource(
  entity: number,
  character: CharacterSynchronization,
  body: RapierRigidBody | undefined,
  state: PhysicsSyncState | undefined,
  rapier: Rapier3DModule,
) {
  if (!body)
    throw PhysicsError.fromDetail('a registered character body', {
      code: 'body-not-found',
      entity,
    });
  if (!isFiniteVec3(character.position) || typeof character.grounded !== 'boolean')
    invalidOption('character', character, 'a finite character center and boolean grounded state');
  const handle = entity as EntityHandle;
  const row = findSyncQueryRow(state, handle);
  if (!state || !row?.has(state.transformComponent) || !row.has(CharacterController))
    invalidOption(
      'CharacterController',
      entity,
      'a live CharacterController registered with physics systems',
    );
  if (!row.has(Collider))
    throw PhysicsError.fromDetail('an authored character Collider', {
      code: 'collider-not-found',
      entity,
    });
  const index = unpackSlot(entity),
    accepted = state.accepted.get(index),
    previous = accepted?.entity === handle ? accepted : undefined;
  const current = readPhysicsSyncDescriptor(row, state, previous);
  if (
    body.bodyType() !== rapier.RigidBodyType.KinematicPositionBased ||
    current?.rigidBody.type !== RigidBodyTypeValue.kinematic
  )
    throw PhysicsError.fromDetail('an authored kinematic character', {
      code: 'controller-requires-kinematic',
      entity,
      bodyType: rapierBodyTypeToString(rapier, body.bodyType()),
    });
  return { state, handle, index, previous };
}

/** Validate call policy before any native preparation or character mutation. */
export function characterMovementDeltaTime(
  options: MoveAndSlideOptions | undefined,
): number | undefined {
  const mode = options?.bodyMotion,
    impulses = options?.applyImpulsesToDynamicBodies,
    deltaTime = options?.deltaTime;
  if (mode !== undefined && mode !== 'live' && mode !== 'frozen')
    invalidOption(
      'bodyMotion',
      mode,
      "bodyMotion is 'live', 'frozen', or omitted",
      'Select the live or frozen character movement policy.',
    );
  if (mode === 'frozen' && impulses === true)
    invalidOption(
      'applyImpulsesToDynamicBodies',
      true,
      'frozen character movement does not apply dynamic-body impulses',
      'Omit applyImpulsesToDynamicBodies or set it to false for frozen movement.',
    );
  if (
    deltaTime !== undefined &&
    (mode === 'frozen' || !Number.isFinite(deltaTime) || deltaTime <= 0)
  )
    invalidOption(
      'deltaTime',
      deltaTime,
      'a positive finite live movement interval, or no interval for frozen movement',
      'Supply producer deltaTime in seconds for live movement; omit it for frozen movement.',
    );
  return mode === 'frozen' ? 0 : deltaTime;
}

/** Validate and normalize optional per-call local up direction before any mutation. */
export function characterMovementUp(options: MoveAndSlideOptions | undefined): CharacterUpVector {
  const up = options?.up;
  if (up === undefined) return DEFAULT_CHARACTER_UP;
  if (
    (!Array.isArray(up) && !(ArrayBuffer.isView(up) && !(up instanceof DataView))) ||
    up.length !== 3
  )
    invalidOption(
      'up',
      up,
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const x = up[0];
  const y = up[1];
  const z = up[2];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  )
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const length = Math.hypot(x, y, z);
  if (!Number.isFinite(length) || length <= 1e-6)
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const nx = x / length;
  const ny = y / length;
  const nz = z / length;
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz))
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  return { x: nx, y: ny, z: nz };
}

/** Validate all per-call 3D character movement options before native preparation or mutation. */
export function characterMovementOptions(options: MoveAndSlideOptions | undefined): {
  readonly deltaTime: number | undefined;
  readonly up: CharacterUpVector;
} {
  return {
    deltaTime: characterMovementDeltaTime(options),
    up: characterMovementUp(options),
  };
}
