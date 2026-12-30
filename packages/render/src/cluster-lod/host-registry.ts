import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import type { EcsClusterLodStreamingController } from '../kernel/ecs-cluster-lod-streaming';

export type ClusterLodStreamingFactory = (
  kernelSource: KernelSceneSource,
) => EcsClusterLodStreamingController;

const CLUSTER_LOD_STREAMING_KEY = Symbol.for('forgeax.render.clusterLodStreamingFactory');

/** Register the optional `clusterLodStreamingPlugin` controller factory (zero static imports in core). */
export function registerClusterLodStreamingFactory(
  factory: ClusterLodStreamingFactory | undefined,
): void {
  (globalThis as Record<symbol, ClusterLodStreamingFactory | undefined>)[
    CLUSTER_LOD_STREAMING_KEY
  ] = factory;
}

export function getClusterLodStreamingFactory(): ClusterLodStreamingFactory | undefined {
  return (globalThis as Record<symbol, ClusterLodStreamingFactory | undefined>)[
    CLUSTER_LOD_STREAMING_KEY
  ];
}
