import type { World } from '@forgeax/engine-ecs';
import type { EcsFeatureSyncer } from '../../bridge/ecs-scene-bridge';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { type CloudSyncHostAdapter, EcsCloudSync } from './cloud-sync';

export * from './cloud-sync';
export * from './medium-frame-sync';

function hasRows(q: { forEach(fn: () => void): void }): boolean {
  let any = false;
  q.forEach(() => {
    any = true;
  });
  return any;
}
export function createCloudFeatureSyncer(
  _host: CloudSyncHostAdapter,
  onSync?: (sync: EcsCloudSync, world: World) => void,
): EcsFeatureSyncer<World> & { readonly cloudSync: EcsCloudSync } {
  const cloudSync = new EcsCloudSync();
  let wasActive = false;
  return {
    id: 'render.cloud',
    order: 450,
    cloudSync,
    hasComponents(world: World): boolean {
      const comp =
        (world.components.resolve(VolumetricCloudLayer.name) as
          | typeof VolumetricCloudLayer
          | undefined) ?? VolumetricCloudLayer;
      const q = world.query({ with: [comp] });
      const has = q.ok && hasRows(q.value);
      if (!has && wasActive) {
        wasActive = false;
        return true;
      }
      if (has) wasActive = true;
      return has;
    },
    sync(ctx) {
      if (onSync) onSync(cloudSync, ctx.world);
    },
    dispose() {
      (cloudSync as { clear?: () => void }).clear?.();
    },
  };
}
