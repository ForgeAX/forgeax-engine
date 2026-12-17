import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createCylinderGeometry,
  createPlaneGeometry,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { MeshFilter } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { App } from './types';
import { requireWorkspaceCapability } from './workspace';

export type MaterialPreviewMesh = 'sphere' | 'cylinder' | 'plane' | 'cube';
export interface MaterialPreviewState {
  readonly mesh: MaterialPreviewMesh;
  readonly rotation: readonly number[];
  readonly center: readonly number[];
  readonly radius: number;
}
export interface MaterialPreviewControl {
  get(): MaterialPreviewState | Promise<MaterialPreviewState>;
  set(mesh: MaterialPreviewMesh): MaterialPreviewState | Promise<MaterialPreviewState>;
  rotate(input: {
    readonly yaw: number;
    readonly pitch: number;
  }): MaterialPreviewState | Promise<MaterialPreviewState>;
  reset(): MaterialPreviewState | Promise<MaterialPreviewState>;
}

function geometry(mesh: MaterialPreviewMesh) {
  switch (mesh) {
    case 'sphere':
      return createSphereGeometry(1, 32, 24).unwrap();
    case 'cylinder':
      return createCylinderGeometry(Math.SQRT1_2, Math.SQRT1_2, Math.SQRT2, 32, 1).unwrap();
    case 'plane':
      return createPlaneGeometry(Math.SQRT2, Math.SQRT2).unwrap();
    case 'cube':
      return createBoxGeometry(2 / Math.sqrt(3), 2 / Math.sqrt(3), 2 / Math.sqrt(3)).unwrap();
    default:
      throw new TypeError('Material preview mesh must be sphere, cylinder, plane or cube');
  }
}

export async function createWorkspaceMaterialPreview(
  app: Pick<App, 'world' | 'assets'>,
  entity: EntityHandle,
  initialMesh: MaterialPreviewMesh = 'sphere',
  companionEntities: readonly EntityHandle[] = [],
) {
  const { world, assets } = app;
  if (!assets) throw new TypeError('Material preview requires the runtime asset owner');
  const companions = companionEntities.filter((other) => other !== entity);
  const originalFilter = { ...world.get(entity, MeshFilter).unwrap() };
  const originalCompanionFilters = companions.map((other) => ({
    entity: other,
    filter: { ...world.get(other, MeshFilter).unwrap() },
  }));
  const original = Array.from(world.get(entity, Transform).unwrap().quat);
  const center = Array.from(world.get(entity, Transform).unwrap().pos);
  const handle = assets.create(geometry(initialMesh)).unwrap();
  assets.retain(originalFilter.assetHandle, 'mesh').unwrap();
  for (const entry of originalCompanionFilters)
    assets.retain(entry.filter.assetHandle, 'mesh').unwrap();
  let available = true;
  let mesh: MaterialPreviewMesh = initialMesh;
  world.set(entity, MeshFilter, { assetHandle: handle }).unwrap();
  for (const other of companions) world.set(other, MeshFilter, { assetHandle: handle }).unwrap();
  const get = (): MaterialPreviewState => {
    requireWorkspaceCapability(available, 'A live material preview');
    return {
      mesh,
      rotation: Array.from(world.get(entity, Transform).unwrap().quat),
      center: [...center],
      radius: 1,
    };
  };
  const setRotation = (nextQuat: readonly number[]) => {
    world.set(entity, Transform, { quat: nextQuat }).unwrap();
    for (const other of companions) {
      if (world.get(other, Transform).ok) world.set(other, Transform, { quat: nextQuat }).unwrap();
    }
  };
  const material: MaterialPreviewControl = {
    get,
    set(next) {
      get();
      if (next !== mesh) {
        assets.replace(handle, geometry(next)).unwrap();
        mesh = next;
      }
      return get();
    },
    rotate({ yaw, pitch }) {
      const current = get();
      if (![yaw, pitch].every((value) => typeof value === 'number' && Number.isFinite(value)))
        throw new TypeError('Material rotation requires finite yaw and pitch in radians');
      const rotation = quat.rotateAxis(quat.create(), current.rotation, [0, 1, 0], yaw);
      quat.rotateAxis(rotation, rotation, [1, 0, 0], pitch);
      setRotation(Array.from(rotation));
      return get();
    },
    reset() {
      get();
      setRotation(original);
      return get();
    },
  };
  return {
    material,
    async close() {
      if (!available) return;
      available = false;
      if (world.get(entity, MeshFilter).ok) world.set(entity, MeshFilter, originalFilter).unwrap();
      if (world.get(entity, Transform).ok)
        world.set(entity, Transform, { quat: original }).unwrap();
      for (const entry of originalCompanionFilters) {
        if (world.get(entry.entity, MeshFilter).ok)
          world.set(entry.entity, MeshFilter, entry.filter).unwrap();
        if (world.get(entry.entity, Transform).ok)
          world.set(entry.entity, Transform, { quat: original }).unwrap();
      }
      assets.release(handle).unwrap();
      assets.release(originalFilter.assetHandle).unwrap();
      for (const entry of originalCompanionFilters)
        assets.release(entry.filter.assetHandle).unwrap();
    },
  };
}
