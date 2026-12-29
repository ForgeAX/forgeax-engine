import type {
  CloudCapabilities,
  CloudRasterReason,
  RenderQualityBudgets,
} from '@forgeax/engine-render-kernel';
import { CLOUD_SCALABILITY_TIERS } from '@forgeax/engine-render-kernel';
import type { CloudLayerSettings, CloudRenderSettings } from '../component';
import type { CloudViewLayout } from './view';

// VolumetricCloudRendering.cpp:1782 uses a one-centimeter minimum denominator.
function sampleDistance(
  requested: number,
  inherited: number = CLOUD_SCALABILITY_TIERS[3].distanceToMaxSamplesMeters,
) {
  return requested === -1 ? inherited : Math.max(0.01, requested);
}

// Resolve once for the submitted view. The same values feed the shader and inspection.
// VolumetricCloudRendering.cpp:388,1076-1086 and VolumetricCloud.usf:809-815.
export function cloudTraceControls(
  policy: CloudRenderSettings,
  layout: CloudViewLayout | undefined,
  emptySpace: boolean,
  elapsedSeconds: number | undefined,
) {
  return {
    volumetricRenderTarget: layout !== undefined && layout.mode !== 'direct',
    scale: layout?.scale ?? 1,
    applyFogLate: layout?.reconstruct !== undefined && policy.applyFogLate,
    timeSeconds: policy.timeSeconds < 0 ? (elapsedSeconds ?? 0) : policy.timeSeconds,
    distanceToMaxSamplesMeters: sampleDistance(policy.distanceToMaxSamplesMeters),
    emptySpaceSkipping: emptySpace,
    stepSizeOnZeroConservativeDensity: emptySpace ? 1 : policy.stepSizeOnZeroConservativeDensity,
    emptySpaceSkippingVolumeDepthMeters: Math.max(1000, policy.emptySpaceSkippingVolumeDepthMeters),
  };
}

/** Device quality limits apply before the UE shader parameter conversion. */
export function resolveCloudQuality(
  rendering: CloudRenderSettings,
  quality: RenderQualityBudgets | undefined,
): CloudRenderSettings {
  const tier = CLOUD_SCALABILITY_TIERS[quality?.cloudTier ?? 3];
  const shadowLimit = quality?.cloudShadowSamples;
  const distance = sampleDistance(
    rendering.distanceToMaxSamplesMeters,
    tier.distanceToMaxSamplesMeters,
  );
  const shadow = shadowLimit
    ? Math.min(shadowLimit, rendering.shadowViewRaySampleMaxCount)
    : rendering.shadowViewRaySampleMaxCount;
  if (
    distance === rendering.distanceToMaxSamplesMeters &&
    shadow === rendering.shadowViewRaySampleMaxCount
  )
    return rendering;
  return {
    ...rendering,
    distanceToMaxSamplesMeters: distance,
    shadowViewRaySampleMaxCount: shadow,
  };
}

// VolumetricCloudRendering.cpp:1777-1783 and 2362-2367. Evaluate the component multiplier
// as a float. Only the final assignments to the int32 shader fields (.h:40,42) truncate.
export function cloudRayBudget(
  layer: Pick<
    CloudLayerSettings,
    | 'viewSampleCountScale'
    | 'reflectionViewSampleCountScale'
    | 'shadowViewSampleCountScale'
    | 'shadowReflectionViewSampleCountScale'
  >,
  renderer: Pick<
    CloudRenderSettings,
    | 'viewRaySampleMaxCount'
    | 'reflectionRaySampleMaxCount'
    | 'shadowViewRaySampleMaxCount'
    | 'shadowReflectionRaySampleMaxCount'
  >,
  reflection: boolean,
) {
  const view = reflection ? layer.reflectionViewSampleCountScale : layer.viewSampleCountScale;
  const shadow = reflection
    ? layer.shadowReflectionViewSampleCountScale
    : layer.shadowViewSampleCountScale;
  const viewCap = reflection
    ? renderer.reflectionRaySampleMaxCount
    : renderer.viewRaySampleMaxCount;
  const shadowCap = reflection
    ? renderer.shadowReflectionRaySampleMaxCount
    : renderer.shadowViewRaySampleMaxCount;
  return {
    sampleCountMax: Math.trunc(Math.max(2, Math.min(Math.fround(96 * Math.fround(view)), viewCap))),
    shadowSampleCountMax: Math.trunc(
      Math.max(2, Math.min(Math.fround(10 * Math.fround(shadow)), shadowCap)),
    ),
  };
}

/** VolumetricCloudRendering.cpp:288-304. Sampling a texture does not imply typed storage loads. */
export function cloudRasterReason(
  caps: CloudCapabilities,
  disableCompute: boolean,
  sampleCount: number,
  directComposite: boolean,
): CloudRasterReason | undefined {
  if (disableCompute) return 'disabled-compute';
  if (!caps.compute || !caps.storageTexture) return 'no-compute';
  if (!caps.rgba16floatStorageLoad) return 'no-rgba16float-storage-load';
  if (!caps.rg16floatStorageLoad || !caps.rg16floatRenderable) return 'no-rg16float-storage-load';
  if (sampleCount !== 1) return 'msaa';
  // A direct pass targets the scene attachment. Kernel targets do not promise an in-place UAV.
  return directComposite ? 'direct-composite' : undefined;
}
