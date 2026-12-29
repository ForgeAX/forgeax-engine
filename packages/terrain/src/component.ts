import { defineComponent } from '@forgeax/engine-ecs';

/** Terrain pose is supplied by the ordinary Scene Transform. */
export const Terrain = defineComponent('Terrain', {
  asset: { type: 'asset<terrain>' },
  /**
   * Dimensionless projected screen-diameter threshold at which a section uses LOD 0 (default `1`).
   * Smaller values keep LOD 0 farther (e.g. `0.5` doubles LOD 0 range); larger values coarsen sooner.
   * Not a world-space distance in metres — omit unless tuning LOD aggressiveness.
   */
  lod0Diameter: { type: 'f32', default: 1 },
  /** Negative selects from camera distance; nonnegative freezes an integer section LOD. */
  forcedLod: { type: 'f32', default: -1 },
});
