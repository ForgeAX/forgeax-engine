import type { KernelBindGroupLayoutEntry } from '@forgeax/engine-render-kernel';
import type { BindGroupLayoutEntry } from '@forgeax/engine-types';

/**
 * A declared bind group layout as the kernel takes it. `stages: 'declared'` keeps each entry's
 * visibility; `'program'` makes every entry visible to all stages of the program.
 */
export function kernelBindGroupLayout(
  entries: readonly BindGroupLayoutEntry[],
  stages: 'declared' | 'program',
): KernelBindGroupLayoutEntry[] {
  return entries.map((entry) => ({
    binding: entry.binding,
    ...(stages === 'declared' ? { visibility: entry.visibility } : {}),
    ...(entry.buffer == null
      ? {}
      : {
          buffer: {
            ...(entry.buffer.type == null ? {} : { type: entry.buffer.type }),
            ...(entry.buffer.minBindingSize == null
              ? {}
              : { minBindingSize: Number(entry.buffer.minBindingSize) }),
          },
        }),
    ...(entry.sampler == null
      ? {}
      : { sampler: entry.sampler.type == null ? {} : { type: entry.sampler.type } }),
    ...(entry.texture == null
      ? {}
      : {
          texture: {
            ...(entry.texture.sampleType == null ? {} : { sampleType: entry.texture.sampleType }),
            ...(entry.texture.viewDimension == null
              ? {}
              : { viewDimension: entry.texture.viewDimension }),
            ...(entry.texture.multisampled == null
              ? {}
              : { multisampled: entry.texture.multisampled }),
          },
        }),
    ...(entry.storageTexture == null
      ? {}
      : {
          storageTexture: {
            format: entry.storageTexture.format,
            ...(entry.storageTexture.access == null ? {} : { access: entry.storageTexture.access }),
            ...(entry.storageTexture.viewDimension == null
              ? {}
              : { viewDimension: entry.storageTexture.viewDimension }),
          },
        }),
  }));
}
