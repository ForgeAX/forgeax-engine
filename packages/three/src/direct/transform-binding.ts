// Explicit, unidirectional TransformBinding between Native ECS entities and Three.js Object3Ds.
// Synchronizes ONLY explicitly bound dynamic objects (zero Proxy observers, zero full-scene mirroring,
// zero material/geometry translation, zero steady-state JS heap allocations).

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  type InstancedMesh,
  Matrix4,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three/src/Three.Core.js';

export type TransformBindingAuthority = 'ecs-to-three' | 'three-to-ecs';

export interface TransformBinding {
  readonly entity: EntityHandle;
  readonly object: Object3D;
  /** Which side owns the authoritative pose for this binding. */
  readonly authority: TransformBindingAuthority;
  /**
   * Optional instance slot index when `object` is a `THREE.InstancedMesh` and
   * `authority === 'ecs-to-three'`.
   */
  readonly instanceIndex?: number | undefined;
}

const scratchMat4 = new Matrix4();
const scratchPos = new Vector3();
const scratchQuat = new Quaternion();
const scratchScale = new Vector3();
const scratchWorld16 = new Float32Array(16);
const scratchPos3 = new Float32Array(3);
const scratchQuat4 = new Float32Array(4);
const scratchScale3 = new Float32Array(3);

function isIdentity16(m: ArrayLike<number>): boolean {
  return (
    m[0] === 1 &&
    m[5] === 1 &&
    m[10] === 1 &&
    m[15] === 1 &&
    m[12] === 0 &&
    m[13] === 0 &&
    m[14] === 0 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0
  );
}

function readEcsMatrixIntoScratch(world: World, entity: EntityHandle): boolean {
  const gtRes = world.get(entity, GlobalTransform);
  if (gtRes.ok && !isIdentity16(gtRes.value.world)) {
    const src = gtRes.value.world;
    const dst = scratchMat4.elements;
    for (let i = 0; i < 16; i++) dst[i] = src[i] ?? 0;
    return true;
  }
  const tRes = world.get(entity, Transform);
  if (tRes.ok) {
    const t = tRes.value;
    scratchPos.set(t.pos[0] ?? 0, t.pos[1] ?? 0, t.pos[2] ?? 0);
    scratchQuat.set(t.quat[0] ?? 0, t.quat[1] ?? 0, t.quat[2] ?? 0, t.quat[3] ?? 1);
    scratchScale.set(t.scale[0] ?? 1, t.scale[1] ?? 1, t.scale[2] ?? 1);
    scratchMat4.compose(scratchPos, scratchQuat, scratchScale);
    return true;
  }
  if (gtRes.ok) {
    const src = gtRes.value.world;
    const dst = scratchMat4.elements;
    for (let i = 0; i < 16; i++) dst[i] = src[i] ?? 0;
    return true;
  }
  return false;
}

function applyEcsToThree(world: World, binding: TransformBinding): boolean {
  if (!readEcsMatrixIntoScratch(world, binding.entity)) return false;
  if (binding.instanceIndex !== undefined) {
    const inst = binding.object as InstancedMesh;
    if (typeof inst.setMatrixAt === 'function') {
      inst.setMatrixAt(binding.instanceIndex, scratchMat4);
      if (inst.instanceMatrix !== undefined) {
        inst.instanceMatrix.needsUpdate = true;
      }
      return true;
    }
  }
  scratchMat4.decompose(binding.object.position, binding.object.quaternion, binding.object.scale);
  binding.object.matrixAutoUpdate = false;
  binding.object.matrix.copy(scratchMat4);
  binding.object.matrixWorld.copy(scratchMat4);
  return true;
}

function applyThreeToEcs(world: World, binding: TransformBinding): boolean {
  binding.object.updateMatrixWorld(true);
  const src = binding.object.matrixWorld.elements;
  scratchMat4.fromArray(src);
  scratchMat4.decompose(scratchPos, scratchQuat, scratchScale);
  let wrote = false;
  if (world.hasComponent(binding.entity, GlobalTransform)) {
    for (let i = 0; i < 16; i++) scratchWorld16[i] = src[i] ?? 0;
    const gt = world.set(binding.entity, GlobalTransform, { world: scratchWorld16 });
    if (gt.ok) wrote = true;
  }
  if (world.hasComponent(binding.entity, Transform)) {
    scratchPos3[0] = scratchPos.x;
    scratchPos3[1] = scratchPos.y;
    scratchPos3[2] = scratchPos.z;
    scratchQuat4[0] = scratchQuat.x;
    scratchQuat4[1] = scratchQuat.y;
    scratchQuat4[2] = scratchQuat.z;
    scratchQuat4[3] = scratchQuat.w;
    scratchScale3[0] = scratchScale.x;
    scratchScale3[1] = scratchScale.y;
    scratchScale3[2] = scratchScale.z;
    const tr = world.set(binding.entity, Transform, {
      pos: scratchPos3,
      quat: scratchQuat4,
      scale: scratchScale3,
    });
    if (tr.ok) wrote = true;
  }
  return wrote;
}

/**
 * Synchronizes all explicitly declared `TransformBinding` entries in a single pass.
 * Returns the count of bindings updated.
 */
export function syncTransformBindings(world: World, bindings: readonly TransformBinding[]): number {
  let synced = 0;
  for (let i = 0; i < bindings.length; i++) {
    const binding = bindings[i] as TransformBinding;
    const ok =
      binding.authority === 'ecs-to-three'
        ? applyEcsToThree(world, binding)
        : applyThreeToEcs(world, binding);
    if (ok) synced += 1;
  }
  return synced;
}
