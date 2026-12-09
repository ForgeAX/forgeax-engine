import type { CompiledKernelGraphInfo } from '@forgeax/engine-render-kernel';
import { MAX_VOLUMETRIC_FOG_OWNERS } from './component';

export const VOLUME_FROXEL_FORMAT = 'rgba8unorm' as const;
export const VOLUME_HISTORY_FORMAT = 'rgba16float' as const;
export const VOLUME_RESOLVED_FORMAT = 'rgba16float' as const;

export const VOLUME_PACKING_Z = 4;
/** Renderer-owned parameter allocation shared by staging and inspection. */
export const VOLUMETRIC_FOG_MEMBER_WORDS = 9 * 4;
export const VOLUMETRIC_FOG_PARAMS_BYTES =
  (1 + MAX_VOLUMETRIC_FOG_OWNERS) * VOLUMETRIC_FOG_MEMBER_WORDS * Float32Array.BYTES_PER_ELEMENT;

export interface VolumetricFogExtent {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

/** Derive the renderer's high profile grid from the actual surface descriptor. */
export function deriveVolumetricFogExtent(
  surface: { readonly width: number; readonly height: number },
  depth = 64,
  tileSize = 4,
): VolumetricFogExtent {
  // The profile tile describes the source-resolution quality lane. Packed
  // visibility stores two source pixels per physical tile in each dimension.
  const physicalTileSize = Math.max(2, Math.floor(tileSize / 2));
  return {
    width: Math.max(1, Math.ceil(surface.width / physicalTileSize)),
    height: Math.max(1, Math.ceil(surface.height / physicalTileSize)),
    depth: Math.max(1, depth),
  };
}

/** Derive the 2D resolve extent from the same profile tile without a second profile. */
export function deriveVolumetricFogResolvedExtent(
  surface: { readonly width: number; readonly height: number },
  froxelTileSize = 4,
): VolumetricFogExtent {
  // Three's high-quality volume lane resolves at resolution=.25. The packed
  // high profile uses a physical froxel tile of two source pixels, so its
  // resolve needs the next coarser four-pixel lane. Keep the low profile's
  // existing eight-pixel resolve so its quality/budget contract is stable.
  const resolveTileSize = froxelTileSize === 4 ? 8 : Math.max(1, froxelTileSize);
  return deriveVolumetricFogExtent(surface, 1, resolveTileSize);
}

export interface VolumetricFogResourceFacts {
  readonly generation: number;
  readonly liveResourceCount: number;
  readonly currentBytes: number;
  readonly historyBytes: number;
  readonly scratchBytes: number;
  readonly bufferBytes: number;
  readonly totalBytes: number;
  readonly physicalResourceCount: number;
  readonly sampleCount: number;
  readonly resolvedPixelCount: number;
}

export function withVolumetricFogParameterBuffers(
  textures: VolumetricFogResourceFacts,
  count: number,
): VolumetricFogResourceFacts {
  if (count === 0) return textures;
  const bufferBytes = count * VOLUMETRIC_FOG_PARAMS_BYTES;
  return Object.freeze({
    ...textures,
    bufferBytes,
    liveResourceCount: textures.liveResourceCount + count,
    physicalResourceCount: textures.physicalResourceCount + count,
    totalBytes: textures.totalBytes + bufferBytes,
  });
}

/** Inspect real compiled `KernelRenderGraph` allocations for canonical volumetric fog textures. */
export function inspectVolumetricFogResources(
  graph: Pick<CompiledKernelGraphInfo, 'resources'> & { readonly generation?: number | undefined },
  options?: { readonly parameterBufferCount?: number | undefined },
): VolumetricFogResourceFacts {
  let currentBytes = 0;
  let historyBytes = 0;
  let scratchBytes = 0;
  let sampleCount = 0;
  let resolvedPixelCount = 0;
  let textureCount = 0;
  const allocations = new Set<string>();
  for (const resource of graph.resources) {
    switch (resource.name) {
      case 'volume-froxel': {
        const layers = Math.max(1, resource.arrayLayerCount);
        scratchBytes +=
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * layers * 4;
        sampleCount = resource.width * resource.height * layers * VOLUME_PACKING_Z;
        break;
      }
      case 'volume-resolved-current':
        currentBytes +=
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * 8;
        resolvedPixelCount = resource.width * resource.height;
        break;
      case 'volume-history':
      case 'volume-temporal':
        historyBytes +=
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * 8;
        break;
      default:
        continue;
    }
    textureCount += 1;
    allocations.add(resource.name);
  }
  const textures: VolumetricFogResourceFacts = Object.freeze({
    generation: graph.generation ?? 0,
    liveResourceCount: textureCount,
    currentBytes,
    historyBytes,
    scratchBytes,
    bufferBytes: 0,
    totalBytes: currentBytes + historyBytes + scratchBytes,
    physicalResourceCount: allocations.size,
    sampleCount,
    resolvedPixelCount,
  });
  return withVolumetricFogParameterBuffers(
    textures,
    Math.max(0, Math.floor(options?.parameterBufferCount ?? 0)),
  );
}
