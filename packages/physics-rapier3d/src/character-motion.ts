import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  CharacterController,
  type CharacterSynchronization,
  Collider,
  type MoveAndSlideOptions,
  PhysicsError,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { unpackSlot } from '@forgeax/engine-types';
import { rapierBodyTypeToString } from './body-type.js';
import type { RapierRigidBody } from './physics-entity-records.js';
import {
  type PhysicsSyncQueryRow,
  type PhysicsSyncState,
  readPhysicsSyncDescriptor,
} from './physics-sync-descriptor.js';
import type { Rapier3DModule } from './wasm-loader.js';

/** Preserve moveAndSlide's fail-fast order before touching ECS state. */
export function requireCharacterBody(
  entity: number,
  body: RapierRigidBody | undefined,
  rapier: Rapier3DModule,
): RapierRigidBody {
  if (!body)
    throw PhysicsError.fromDetail('a registered Rapier body for this entity', {
      code: 'body-not-found',
      entity,
    });
  if (body.numColliders() === 0)
    throw PhysicsError.fromDetail('a Collider attached to this entity body', {
      code: 'collider-not-found',
      entity,
    });
  if (body.bodyType() !== rapier.RigidBodyType.KinematicPositionBased)
    throw PhysicsError.fromDetail("RigidBody.type === 'kinematic'", {
      code: 'controller-requires-kinematic',
      entity,
      bodyType: rapierBodyTypeToString(rapier, body.bodyType()),
    });
  return body;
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
  if (
    character.position.length !== 3 ||
    !Array.from(character.position).every(Number.isFinite) ||
    typeof character.grounded !== 'boolean'
  )
    throw PhysicsError.fromDetail('a finite character center and boolean grounded state', {
      code: 'invalid-body-config',
      field: 'character',
      value: character,
    });
  const handle = entity as EntityHandle;
  let row: PhysicsSyncQueryRow | undefined;
  if (state)
    for (const query of state.queries) {
      row = query.at(handle);
      if (row) break;
    }
  if (!state || !row?.has(state.transformComponent) || !row.has(CharacterController))
    throw PhysicsError.fromDetail('a live CharacterController registered with physics systems', {
      code: 'invalid-body-config',
      field: 'CharacterController',
      value: entity,
    });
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
    throw PhysicsError.fromDetail(
      "bodyMotion is 'live', 'frozen', or omitted",
      { code: 'invalid-body-config', field: 'bodyMotion', value: mode },
      'Select the live or frozen character movement policy.',
    );
  if (mode === 'frozen' && impulses === true)
    throw PhysicsError.fromDetail(
      'frozen character movement does not apply dynamic-body impulses',
      { code: 'invalid-body-config', field: 'applyImpulsesToDynamicBodies', value: true },
      'Omit applyImpulsesToDynamicBodies or set it to false for frozen movement.',
    );
  if (
    deltaTime !== undefined &&
    (mode === 'frozen' || !Number.isFinite(deltaTime) || deltaTime <= 0)
  )
    throw PhysicsError.fromDetail(
      'a positive finite live movement interval, or no interval for frozen movement',
      { code: 'invalid-body-config', field: 'deltaTime', value: deltaTime },
      'Supply producer deltaTime in seconds for live movement; omit it for frozen movement.',
    );
  return mode === 'frozen' ? 0 : deltaTime;
}
