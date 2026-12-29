import type { EcsError, EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { quat, type Vec3Like } from '@forgeax/engine-math';
import { ok, type Result } from '@forgeax/engine-types';
import { Transform } from './components/transform';

const WORLD_UP: Vec3Like = [0, 1, 0];
const stored = new Float32Array(7);
const storedPos = stored.subarray(0, 3);
const rotation = quat.create();

function writeLookAtPos(world: World, entity: EntityHandle, eye: Vec3Like): Result<void, EcsError> {
  if (eye.length === 3) return world.setArrayRange(entity, Transform, 'pos', 0, eye);
  storedPos[0] = eye[0] as number;
  storedPos[1] = eye[1] as number;
  storedPos[2] = eye[2] as number;
  return world.setArrayRange(entity, Transform, 'pos', 0, storedPos);
}

/**
 * Place `entity` at `eye` and aim its -Z at `target` (three.js `position.copy` +
 * `lookAt`). Writes Transform only when the stored f32 pose differs, so a camera
 * calling it every frame publishes a change only when it actually moves.
 * Returns whether it wrote.
 *
 * @example
 * ```ts
 * setTransformLookAt(world, camera, eye, look).unwrap();
 * ```
 */
export function setTransformLookAt(
  world: World,
  entity: EntityHandle,
  eye: Vec3Like,
  target: Vec3Like,
  up: Vec3Like = WORLD_UP,
): Result<boolean, EcsError> {
  const read = world[worldRead];
  if (read.copyArray(entity, Transform, 'pos', stored) !== 3) {
    const current = world.get(entity, Transform);
    return current.ok ? ok(false) : current;
  }
  stored[4] = eye[0] as number;
  stored[5] = eye[1] as number;
  stored[6] = eye[2] as number;
  const posChanged = stored[0] !== stored[4] || stored[1] !== stored[5] || stored[2] !== stored[6];
  quat.fromLookAt(rotation, eye, target, up);
  if (read.copyArray(entity, Transform, 'quat', stored) !== 4) {
    const current = world.get(entity, Transform);
    return current.ok ? ok(false) : current;
  }
  const quatChanged =
    stored[0] !== rotation[0] ||
    stored[1] !== rotation[1] ||
    stored[2] !== rotation[2] ||
    stored[3] !== rotation[3];
  if (!posChanged && !quatChanged) return ok(false);
  if (posChanged) {
    const written = writeLookAtPos(world, entity, eye);
    if (!written.ok) return written;
  }
  if (quatChanged) {
    const written = world.setArrayRange(entity, Transform, 'quat', 0, rotation);
    if (!written.ok) return written;
  }
  return ok(true);
}
