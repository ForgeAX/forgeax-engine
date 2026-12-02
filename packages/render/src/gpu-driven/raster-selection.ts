import { isStandardPbrMaterialShader } from '../pbr-pipeline';
import type { RenderPipelineGpuDrivenFilter } from '../render-pipeline';
import type { StockTemporalRaster } from './prepared-draw';

/** CPU exclusion and GPU recording must use the same accepted raster facts. */
export function gpuTemporalEligible(
  material: string | undefined,
  deformation: 'rigid' | 'skin' | undefined,
  lodLevels: number,
  filter?: RenderPipelineGpuDrivenFilter,
  /** The program's own proof of the stock temporal rasters. */
  stock?: StockTemporalRaster,
): boolean {
  if (deformation !== 'rigid') return false;
  if (filter === 'opaque-depth-velocity')
    return (
      isStandardPbrMaterialShader(material) ||
      material === 'forgeax::default-unlit' ||
      stock?.depthVelocity === true
    );
  // Scene data follows the GPU lane only where a CPU draw could not match the
  // colour pass's per-instance LOD selection.
  return (isStandardPbrMaterialShader(material) || stock?.sceneData === true) && lodLevels > 1;
}

export function gpuRasterFilterMatches(
  filter: RenderPipelineGpuDrivenFilter | undefined,
  materialPass: 'deferred' | 'forward-only' | undefined,
  medium: boolean,
): boolean {
  return !(
    (filter === 'single-layer-medium' && !medium) ||
    ((filter === 'opaque' ||
      filter === 'opaque-depth-velocity' ||
      filter === 'deferred-opaque' ||
      filter === 'forward-only-opaque') &&
      medium) ||
    (filter === 'deferred-opaque' && materialPass !== 'deferred') ||
    (filter === 'forward-only-opaque' && materialPass === 'deferred')
  );
}

export function isVelocityRasterEntry(entry: string | undefined): boolean {
  return entry === 'fs_temporal' || isDepthVelocityEntry(entry);
}

export function isDepthVelocityEntry(entry: string | undefined): boolean {
  return entry === 'fs_temporal_depth' || entry === 'fs_scene_velocity';
}
