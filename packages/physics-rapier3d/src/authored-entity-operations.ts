import { ColliderShapeValue, rigidBodyTypeFromF32 } from '@forgeax/engine-physics';
import type { DerivedBodyRecord } from './derived-candidate-records.js';
import {
  hasZeroColliderScale,
  type PhysicsSyncDescriptor,
  sameColliderScale,
  samePhysicsValue,
} from './physics-sync-descriptor.js';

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
  if (
    collider.shape === ColliderShapeValue.convexHull ||
    collider.shape === ColliderShapeValue.trimesh
  )
    return !sameColliderScale(previousScale, scale);
  // Entering or leaving zero scale changes a static primitive's presence.
  if (hasZeroColliderScale(previousScale) === hasZeroColliderScale(scale)) return false;
  const bodyType =
    derivedBodies.get(descriptor.entity)?.bodyType ??
    rigidBodyTypeFromF32(descriptor.rigidBody.type);
  return bodyType === 'static';
}
