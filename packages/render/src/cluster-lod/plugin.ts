import { type DescribedPlugin, definePlugin } from '@forgeax/engine-plugin/core';
import { EcsClusterLodStreamingController } from '../kernel/ecs-cluster-lod-streaming';
import { registerClusterLodStreamingFactory } from './host-registry';

export interface ClusterLodStreamingPluginHandle {
  readonly name: string;
  install(): void;
  apply(ctx?: { effect?(cleanup: () => void, label?: string): void }): void;
}

let activeClusterLodStreamingMounts = 0;

/**
 * Pure-ESM Cordis plugin installing the ECS Cluster LOD streaming controller without forcing
 * streaming residency, publisher, or `@forgeax/engine-shader/feature-cluster-lod` into minimal builds.
 */
export const clusterLodStreamingPlugin: DescribedPlugin<ClusterLodStreamingPluginHandle> =
  /*#__PURE__*/ definePlugin(
    {
      origin: 'engine',
      id: 'forgeax.render.cluster-lod-streaming',
      displayName: 'Cluster LOD Streaming Host',
      realm: 'render',
      tier: 'domain',
      capabilities: ['webgpu', 'compute'],
    },
    {
      name: 'forgeax.render.cluster-lod-streaming',
      install() {
        registerClusterLodStreamingFactory(
          (kernelSource) => new EcsClusterLodStreamingController(kernelSource),
        );
      },
      apply(ctx) {
        activeClusterLodStreamingMounts++;
        if (activeClusterLodStreamingMounts === 1) this.install();
        let disposed = false;
        ctx?.effect?.(() => {
          if (disposed) return;
          disposed = true;
          activeClusterLodStreamingMounts = Math.max(0, activeClusterLodStreamingMounts - 1);
          if (activeClusterLodStreamingMounts === 0) {
            registerClusterLodStreamingFactory(undefined);
          }
        }, 'render/cluster-lod-streaming');
      },
    },
  );
