import { defineComponent } from '@forgeax/engine-ecs';

/**
 * Per-entity GPU instancing data aligned with UE 5.9 `UInstancedStaticMeshComponent`:
 * - `transforms`: contiguous 4×4 column-major local matrices (`16 * instanceCount`).
 * - `colors`: optional linear RGB per-instance tint (`3 * instanceCount`), multiplying
 *   `baseColor` in built-in Standard / TwoSidedFoliage materials and exposed via
 *   `SurfaceInput.instanceColor`.
 * - `numCustomDataFloats` / `customData`: UE 5.9 `NumCustomDataFloats` + sequential
 *   `PerInstanceSMCustomData` (`numCustomDataFloats * instanceCount`), read in WGSL via
 *   `surfaceInstanceCustomData(input, index, defaultValue)`.
 * - `randomSeed`: UE 5.9 `InstancingRandomSeed` for deterministic `SurfaceInput.instanceRandom`
 *   in `[0, 1)` (`0` derives a stable seed from the entity handle).
 */
export const Instances = defineComponent('Instances', {
  transforms: { type: 'array<f32>' },
  colors: { type: 'array<f32>' },
  numCustomDataFloats: { type: 'u32', default: 0 },
  customData: { type: 'array<f32>' },
  randomSeed: { type: 'u32', default: 0 },
});
export type InstancesData = {
  readonly transforms: Float32Array;
  readonly colors?: Float32Array;
  readonly numCustomDataFloats?: number;
  readonly customData?: Float32Array;
  readonly randomSeed?: number;
};
