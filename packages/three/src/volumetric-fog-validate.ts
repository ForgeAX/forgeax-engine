import type { VolumetricFogAuthoring } from '@forgeax/engine-render';
import type { DirectionalLight, PointLight, SpotLight } from 'three/src/Three.Core.js';
import { invalid } from './errors';

// Portable WebGPU provides 16 sampled textures per stage. Integration also
// samples froxels, scene depth, a projector, cloud shadow, and atmosphere.
export const MAX_THREE_VOLUMETRIC_FOG_OWNERS = 16 - 5;

/** A world-space native uniform medium lit by one source Three light. */
export interface ThreeVolumetricFogOptions
  extends Omit<VolumetricFogAuthoring, 'light' | 'spotLight' | 'density' | 'sampling'> {
  readonly light: DirectionalLight | PointLight | SpotLight;
}

function finiteVector(value: readonly [number, number, number]): boolean {
  return value.every(Number.isFinite);
}

function validBounds(bounds: ThreeVolumetricFogOptions['bounds']): boolean {
  if (!finiteVector(bounds.min) || !finiteVector(bounds.max)) return false;
  return bounds.max.every((value, index) => value > (bounds.min[index] ?? value));
}

function validRange(
  value: readonly [number, number, number],
  min: number,
  max = Infinity,
): boolean {
  return value.every((entry) => Number.isFinite(entry) && entry >= min && entry <= max);
}

/** Validates and defensively copies Three volumetric fog media for either execution path. */
export function copyAndValidateThreeVolumetricFog(
  settings: readonly ThreeVolumetricFogOptions[],
): readonly ThreeVolumetricFogOptions[] {
  if (settings.length > MAX_THREE_VOLUMETRIC_FOG_OWNERS)
    invalid(`Volumetric fog supports up to ${MAX_THREE_VOLUMETRIC_FOG_OWNERS} owners`).unwrap();
  const copied = settings.map(
    (entry): ThreeVolumetricFogOptions => ({
      ...entry,
      bounds: { min: [...entry.bounds.min], max: [...entry.bounds.max] },
      extinction: [...entry.extinction],
      albedo: [...entry.albedo],
      emission: [...entry.emission],
    }),
  );
  for (const entry of copied) {
    if (!validBounds(entry.bounds))
      invalid('Volumetric fog bounds must satisfy min < max').unwrap();
    if (
      !validRange(entry.extinction, 0) ||
      !validRange(entry.albedo, 0, 1) ||
      !validRange(entry.emission, 0) ||
      !Number.isFinite(entry.anisotropy) ||
      entry.anisotropy <= -1 ||
      entry.anisotropy >= 1 ||
      !Number.isFinite(entry.maxDistance) ||
      entry.maxDistance <= 0
    ) {
      invalid('Volumetric fog parameters out of valid range').unwrap();
    }
  }
  return copied;
}
