import { defineComponent, type EntityHandle, type World } from '@forgeax/engine-ecs';
import {
  type FroxelVolumetricMediumInput,
  type VolumetricFogAuthoring as KernelVolumetricFogAuthoring,
  type VolumeError,
  VolumetricFogSamplingValue,
  validateVolumetricFog as validateKernelVolumetricFog,
} from '@forgeax/engine-render-kernel';
import type { Result } from '@forgeax/engine-types';

export {
  MAX_VOLUMETRIC_FOG_OWNERS,
  type VolumeBounds,
  type VolumeDensityBinding,
  type VolumetricFogSampling,
  VolumetricFogSamplingValue,
} from '@forgeax/engine-render-kernel';

export type VolumetricFogAuthoring = KernelVolumetricFogAuthoring<EntityHandle>;
export type ValidatedVolumetricFog = VolumetricFogAuthoring;

export const VolumetricFog = defineComponent('VolumetricFog', {
  light: { type: 'entity' },
  spotLight: { type: 'entity' },
  density: { type: 'asset<texture>', simulationTransient: true },
  generatedDensity: { type: 'asset<gpu-texture>', simulationTransient: true },
  boundsMin: { type: 'array<f32, 3>' },
  boundsMax: { type: 'array<f32, 3>' },
  extinction: { type: 'array<f32, 3>' },
  albedo: { type: 'array<f32, 3>' },
  emission: { type: 'array<f32, 3>' },
  anisotropy: { type: 'f32', default: 0 },
  maxDistance: { type: 'f32', default: 100 },
  heightFalloff: { type: 'f32', default: 0 },
  baseHeight: { type: 'f32', default: 0 },
  sampling: { type: 'enum', labels: VolumetricFogSamplingValue, default: 0 },
});

export function validateVolumetricFog(
  input: VolumetricFogAuthoring,
): Result<ValidatedVolumetricFog, VolumeError> {
  return validateKernelVolumetricFog<EntityHandle>(input);
}

export function extractVolumetricFogMediaFromWorld(
  world: World,
  sun?: {
    readonly rawDir: readonly [number, number, number];
    readonly color: readonly [number, number, number];
    readonly intensity: number;
  },
) {
  const vfC =
    (world.components.resolve(VolumetricFog.name) as typeof VolumetricFog | undefined) ??
    VolumetricFog;
  const fogQ = world.query({ read: [vfC] });
  if (!fogQ.ok) return undefined;
  const [lightDirection, lightColor, lightIntensity] = [
    sun?.rawDir ?? ([0, -1, 0] as const),
    sun?.color ?? ([1, 1, 1] as const),
    sun?.intensity ?? 1,
  ];
  const v3 = (
    a: ArrayLike<number> | undefined,
    x: number,
    y: number,
    z: number,
  ): readonly [number, number, number] => [a?.[0] ?? x, a?.[1] ?? y, a?.[2] ?? z];
  const media: FroxelVolumetricMediumInput[] = [];
  fogQ.value.forEach((r) => {
    const vf = r.get(vfC);
    const [ex0, bMin, bMax] = [vf.extinction?.[0] ?? 0.02, vf.boundsMin, vf.boundsMax];
    const hb =
      bMin &&
      bMax &&
      (bMax[0] ?? 0) > (bMin[0] ?? 0) &&
      (bMax[1] ?? 0) > (bMin[1] ?? 0) &&
      (bMax[2] ?? 0) > (bMin[2] ?? 0);
    media.push({
      ...(hb ? { boundsMin: v3(bMin, 0, 0, 0), boundsMax: v3(bMax, 0, 0, 0) } : {}),
      ...(!hb && vf.sampling === VolumetricFogSamplingValue.uniform
        ? {
            globalFogEntity: Number(r.entity),
            heightFalloff: vf.heightFalloff,
            baseHeight: vf.baseHeight,
          }
        : {}),
      extinction: v3(vf.extinction, ex0, ex0, ex0),
      albedo: v3(vf.albedo, 0.8, 0.8, 0.8),
      emission: v3(vf.emission, 0, 0, 0),
      anisotropy: vf.anisotropy ?? 0,
      maxDistance: vf.maxDistance ?? 64,
      primaryLightUnits: 'photometric',
      lightKind: 'directional',
      lightDirection,
      lightColor,
      lightIntensity,
    });
  });
  return media.length > 0 ? media : undefined;
}
