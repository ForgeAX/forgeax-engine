import type {
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
  ProjectedDecalKernelFeatureHandle,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelRenderFeature } from '../graph/types.js';
import type { KernelStandardGraphTopology } from './standard-graph.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';

export function activeForwardDecals(
  features: readonly (KernelRenderFeature<KernelStandardPipelineFrame> & {
    getProjectedDecalHandle?: () => ProjectedDecalKernelFeatureHandle;
  })[],
  topology?: KernelStandardGraphTopology,
) {
  if (topology && topology.forwardScreenRoute !== 'route-b') return undefined;
  for (let i = 0; i < features.length; i++) {
    const feature = features[i];
    if (feature !== undefined && feature.enabled !== false && feature.getProjectedDecalHandle) {
      return feature.getProjectedDecalHandle();
    }
  }
  return undefined;
}

// Automatic admission runs on topology memo misses. Explicit routes take precedence.
export function resolveDecalRoute(
  host: Pick<StandardRendererPassHost, 'supportsScene4Bgl' | 'rgba16floatRenderable'>,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  route: KernelStandardGraphTopology['forwardScreenRoute'],
  directOutput: boolean,
  screenShadow: boolean,
) {
  if (
    route !== undefined ||
    directOutput ||
    screenShadow ||
    input.deferredPath === true ||
    input.forwardPrepass === false ||
    !host.supportsScene4Bgl ||
    !host.rgba16floatRenderable
  )
    return route;
  return activeForwardDecals(features)?.supported ? 'route-b' : undefined;
}
