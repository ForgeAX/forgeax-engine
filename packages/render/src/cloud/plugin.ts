import { type DescribedPlugin, definePlugin } from '@forgeax/engine-plugin/core';
import { registerMediumSurfaceCompiler } from '../bridge/medium-surface-registry';
import { registerCloudHostDriver } from './host-registry';
import { CloudHostDriver, resolveCloudSkyRadiance } from './syncer/host-driver';
import {
  compileSingleLayerMedium4BglShader,
  registerCompiledSurfaceArtifactInCloud,
} from './syncer/medium-surface-wgsl';

export {
  CloudHostDriver,
  type CloudHostHooks,
  resolveCloudSkyRadiance,
} from './syncer/host-driver';
export {
  EcsCloudSync,
  EcsMediumFrameSync,
  type SurfaceDynamicInputStats,
} from './syncer/index';
export {
  compileSingleLayerMedium4BglShader,
  isSingleLayerMediumMaterialAsset,
  MEDIUM_EXTRA_GROUP1_LAYOUT,
  readSingleLayerMediumModuleName,
  registerCompiledSurfaceArtifactInCloud,
} from './syncer/medium-surface-wgsl';

export interface CloudSyncPluginHandle {
  readonly name: string;
  install(): void;
  apply(ctx?: { effect?(cleanup: () => void, label?: string): void }): void;
}

let activeCloudSyncMounts = 0;

/**
 * Pure-ESM Cordis plugin installing volumetric cloud host syncing and single-layer medium shader
 * compilation without forcing cloud WGSL or syncers into minimal core builds.
 */
export const cloudSyncPlugin: DescribedPlugin<CloudSyncPluginHandle> = /*#__PURE__*/ definePlugin(
  {
    origin: 'engine',
    id: 'forgeax.render.cloud-sync',
    displayName: 'Volumetric Cloud & Medium Surface Sync',
    realm: 'render',
    tier: 'domain',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.cloud-sync',
    install() {
      registerCloudHostDriver({
        createDriver: (hooks) => new CloudHostDriver(hooks) as never,
        resolveSkyRadiance: resolveCloudSkyRadiance,
      });
      registerMediumSurfaceCompiler({
        compileSingleLayerMedium: compileSingleLayerMedium4BglShader,
        registerCompiledSurfaceArtifact: registerCompiledSurfaceArtifactInCloud,
      });
    },
    apply(ctx) {
      activeCloudSyncMounts++;
      if (activeCloudSyncMounts === 1) this.install();
      let disposed = false;
      ctx?.effect?.(() => {
        if (disposed) return;
        disposed = true;
        activeCloudSyncMounts = Math.max(0, activeCloudSyncMounts - 1);
        if (activeCloudSyncMounts === 0) {
          registerCloudHostDriver(undefined);
          registerMediumSurfaceCompiler(undefined);
        }
      }, 'render/cloud-sync');
    },
  },
);
