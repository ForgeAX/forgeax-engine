// The render World a publication receiver keeps: a replica of the source World's render
// components whose cameras render into this side's copies of the published targets.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { createWorldReplica, type WorldReplica } from '@forgeax/engine-ecs/replica';
import { err, ok, type Result } from '@forgeax/engine-types';
import { Camera } from '../components/camera';
import { CubeCamera } from '../components/cube-camera';
import { setLightFunctionAtlasSettings } from '../components/light-function';
import { MeshRenderer } from '../components/mesh-renderer';
import { PlanarReflection } from '../components/planar-reflection';
import { setReplicaMaterialSlotResolver } from '../kernel/ecs-material-admission';
import { TransparentSort } from '../systems/transparent-sort-config';
import type { RenderTarget } from '../targets/contracts';
import { type RenderPublication, RenderPublicationError } from './contract';
import { getReceivedAssetTableForOwner } from './received-asset-table';
import { applyReceivedActiveCamera } from './received-assets';
import { RENDER_WORLD_COMPONENTS } from './render-world-components';

/** Systems a package runs on a received render World. */
export interface ReceivedWorldSystems {
  /** Brings the systems up to date with the rows the receiver just applied. */
  reconcile(): void;
  dispose(): Promise<void> | undefined;
}

/**
 * Installs a package's systems on a received render World and its registry. A receiver
 * installs each once, before its first publication, and calls `reconcile` after every
 * publication it applies.
 */
export type InstallReceivedWorldSystems = (
  world: World,
  assets: AssetRegistry,
) => ReceivedWorldSystems;

/** This side's target for each source entity whose component names one. */
export interface ReceivedCameraTargets {
  readonly camera: Map<number, RenderTarget>;
  readonly planarReflection: Map<number, RenderTarget>;
  readonly cubeCamera: Map<number, RenderTarget>;
}

export function createReceivedCameraTargets(): ReceivedCameraTargets {
  return { camera: new Map(), planarReflection: new Map(), cubeCamera: new Map() };
}

export function clearReceivedCameraTargets(targets: ReceivedCameraTargets): void {
  targets.camera.clear();
  targets.planarReflection.clear();
  targets.cubeCamera.clear();
}

/**
 * A camera, planar reflection, or cube camera names its output by the publisher's target;
 * `local` gives this side's copy of it.
 */
export function bindReceivedCameraTargets(
  targets: ReceivedCameraTargets,
  packet: RenderPublication,
  local: (published: RenderTarget) => RenderTarget | undefined,
): void {
  if (packet.targets.length > 0 || packet.baseline) clearReceivedCameraTargets(targets);
  for (const camera of [...packet.metadata.cameras, ...(packet.metadata.auxiliaryCameras ?? [])]) {
    const key = camera.entityKey;
    if (key === undefined) continue;
    const byRole =
      camera.planarReflection !== undefined ? targets.planarReflection : targets.camera;
    const target = camera.target === undefined ? undefined : local(camera.target);
    if (camera.target === undefined) byRole.delete(key);
    else if (target !== undefined) byRole.set(key, target);
  }
  for (const cube of packet.metadata.cubeCameras ?? []) {
    const key = cube.entityKey;
    if (key === undefined) continue;
    const target = local(cube.target);
    if (target !== undefined) targets.cubeCamera.set(key, target);
  }
}

/** The replica of the source World's render components in a receiver World. */
export function createReceivedReplica(
  world: World,
  targets: ReceivedCameraTargets,
  localAsset: (sourceHandle: number) => number | undefined,
): WorldReplica {
  const replica = createWorldReplica(world, RENDER_WORLD_COMPONENTS, {
    remapAsset: (handle) => localAsset(handle) ?? 0,
    bindLocal: (component, source) => {
      let target: RenderTarget | undefined;
      if (component === (Camera as unknown)) target = targets.camera.get(source);
      else if (component === (PlanarReflection as unknown)) {
        target = targets.planarReflection.get(source);
      } else if (component === (CubeCamera as unknown)) {
        target = targets.cubeCamera.get(source);
      }
      return target === undefined
        ? undefined
        : { target: world.internSharedRef('RenderTarget', target) };
    },
  });
  setReplicaMaterialSlotResolver(world, (localEntity, slotIndex) => {
    const entityHandle = localEntity as EntityHandle;
    const sourceEntity = replica.source(entityHandle);
    const unresolved = replica.unresolvedAsset?.(
      entityHandle,
      MeshRenderer,
      'materials',
      slotIndex,
    );
    const received = getReceivedAssetTableForOwner(world.assets);
    const resolveSourceHandle =
      received === undefined ? undefined : (localHandle: number) => received.sourceOf(localHandle);
    if (unresolved === undefined) {
      return sourceEntity === undefined && resolveSourceHandle === undefined
        ? undefined
        : { sourceEntity, resolveSourceHandle };
    }
    const refused = received?.refused().find((r) => r.sourceHandle === unresolved);
    return {
      sourceEntity,
      resolveSourceHandle,
      unresolvedSourceHandle: unresolved,
      refused,
    };
  });
  return replica;
}

/**
 * Apply a packet's render World delta and the World settings it carries. `referencesChanged`
 * is asked once the delta is applied: whether a source handle gained this side's handle since
 * the rows that name it arrived.
 */
export function applyReceivedScene(
  world: World,
  replica: WorldReplica,
  packet: RenderPublication,
  referencesChanged: () => boolean,
): Result<void, RenderPublicationError> {
  const shape = (subject: string) => err(new RenderPublicationError({ reason: 'shape', subject }));
  if (packet.replica === undefined) return shape('publication carries no render World delta');
  const applied = replica.apply(packet.replica);
  if (!applied.ok) return shape(applied.error.message);
  if (referencesChanged()) {
    const resolved = replica.resolveReferences();
    if (!resolved.ok) return shape(resolved.error.message);
  }
  if (packet.metadata.lightFunctionAtlasSettings !== undefined) {
    setLightFunctionAtlasSettings(world, packet.metadata.lightFunctionAtlasSettings);
  }
  if (packet.transparentSort !== undefined)
    TransparentSort.configure(world, packet.transparentSort);
  applyReceivedActiveCamera(world, packet.metadata.activeCamera, (source) =>
    replica.entity(source),
  );
  return ok(undefined);
}
