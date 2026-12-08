import type { RhiDevice } from '@forgeax/engine-rhi';
import { STANDARD_CLUSTER_TEXTURE_WIDTH } from '../pipeline/standard-lighting/texture';
import type { StandardProfile } from '../pipeline/standard-profile';
import type { LightRoster } from '../render-system-extract';
import { shadowWindings } from './shadow-culling';

export function visibleSurfacePipelineDemand(profile: StandardProfile | undefined): boolean {
  return profile?.visibleSurface === true;
}

/**
 * Whether the view keeps the GPU-driven raster. A Forward pass that may carry the
 * reflection fallback attachment is recorded by the direct producer. An admitted inline
 * trace declares no such attachment, so it keeps the lane.
 */
export function gpuDrivenPipelineLane(
  renderPath: 'forward' | 'deferred',
  ssr: { readonly reflectionFallbackCandidate: boolean; readonly forwardInline: boolean },
): boolean {
  return renderPath === 'deferred' || !ssr.reflectionFallbackCandidate || ssr.forwardInline;
}

export function hasShadowPipelineDemand(
  lights: Pick<LightRoster, 'pointShadow' | 'spot'>,
  directionalViews: number,
): boolean {
  return (
    directionalViews > 0 ||
    lights.pointShadow.length > 0 ||
    lights.spot.some((spot) => spot.lightViewProj !== undefined)
  );
}

/** The Standard shader lane does not retain the frame's light buffers or matrices. */
export function standardLightingPipelineDemand(
  camera: boolean,
  lights: Pick<LightRoster, 'point' | 'spot' | 'rect' | 'additionalDirectional'>,
  needsScreenTransport: boolean,
  device: Pick<RhiDevice, 'caps' | 'limits'>,
  pbrPipelineLayout: unknown,
  hasClusterAbi: boolean,
): { readonly lightingKind: 'clustered' | 'no-local-lights'; readonly hasLocalLights: boolean } {
  const hasLocalLights =
    lights.point.length +
      lights.spot.length +
      lights.rect.length +
      (lights.additionalDirectional?.length ?? 0) >
    0;
  return {
    lightingKind:
      camera &&
      ((pbrPipelineLayout !== null &&
        (device.caps.storageBuffer ||
          (hasClusterAbi &&
            pbrPipelineLayout !== undefined &&
            (device.limits.maxTextureDimension2D ?? 0) >= STANDARD_CLUSTER_TEXTURE_WIDTH))) ||
        hasLocalLights ||
        needsScreenTransport)
        ? 'clustered'
        : 'no-local-lights',
    hasLocalLights: camera && hasLocalLights,
  };
}

/** Actual shadow kinds select two raster specializations: point faces and all other views. */
export function shadowPipelineReflections(
  lights: Pick<LightRoster, 'pointShadow' | 'spot'>,
  directionalViews: number,
): readonly boolean[] {
  return shadowWindings(
    lights.pointShadow.length > 0,
    directionalViews > 0 || lights.spot.some((spot) => spot.lightViewProj !== undefined),
  );
}
