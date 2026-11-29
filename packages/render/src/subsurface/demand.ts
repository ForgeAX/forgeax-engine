import { type RhiDevice, RhiError } from '@forgeax/engine-rhi';
import type { StandardProfile } from '../pipeline/standard-profile';
import type { RenderPipelineTopology } from '../render-pipeline';
import type { SubsurfaceDemand } from './selection';

/** Validate the fixed selection result before allocating view resources. */
export function subsurfaceDemand(demand: SubsurfaceDemand): boolean {
  if (demand === 'missing-material')
    throw new RhiError({
      code: 'rhi-descriptor-invalid',
      expected: 'an accepted material version for every selected surface',
      hint: 'prepare the material frame and scene selection from the same publication',
    });
  if (demand === 'invalid-values')
    throw new RhiError({
      code: 'rhi-descriptor-invalid',
      expected: 'profileShapeMm RGB in [0,12] millimetres and mask in [0,1]',
      hint: 'repair the ordinary MaterialAsset values and re-cook the same GUID',
    });
  if (demand === 'invalid-surface')
    throw new RhiError({
      code: 'rhi-descriptor-invalid',
      expected: 'opaque Deferred Standard subsurface surface',
      hint: 'use an opaque Standard root with a Deferred pass',
    });
  if (demand !== 0 && demand.length > 16)
    throw new RhiError({
      code: 'rhi-descriptor-invalid',
      expected: 'at most 16 active subsurface RGB profiles per view',
      hint: 'reduce the distinct radius tuples in the ordinary material roster',
    });
  return demand !== 0;
}

export interface SubsurfaceView extends NonNullable<RenderPipelineTopology['subsurface']> {
  readonly compactProfiles?: readonly number[];
}

/** Admit one view's diffusion lane before allocating its graph resources. */
export function subsurfaceTopology(
  demand: SubsurfaceDemand,
  profile: StandardProfile | undefined,
  _device: RhiDevice,
  unsupportedView: boolean,
): SubsurfaceView | undefined {
  if (!subsurfaceDemand(demand) || typeof demand !== 'object') return undefined;
  if (
    profile?.renderPath !== 'deferred' ||
    (profile.gbufferFormat !== 'default' && profile.diffuseGi !== undefined) ||
    unsupportedView
  ) {
    throw new RhiError({
      code: 'rhi-descriptor-invalid',
      expected:
        'single-sample Deferred subsurface display/target view (GI requires the Default GBuffer)',
      hint: 'select the supported Standard profile and remove the unsupported combination',
    });
  }
  return {
    quality: profile.subsurfaceQuality ?? 'high',
    ...(profile.gbufferFormat === 'default' ? { compactProfiles: demand } : {}),
  };
}
