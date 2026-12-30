export {
  terrainAxisEndpoint,
  terrainHeightBounds,
  terrainTranslationValid,
} from '@forgeax/engine-types/internal/terrain-bounds';

/** Actual author extrema, independent of the exact f32 height storage. */
export function terrainSourceHeightRange(heights: Float32Array) {
  let min = Infinity,
    max = -Infinity;
  for (const height of heights) {
    min = Math.min(min, height);
    max = Math.max(max, height);
  }
  return { min, max };
}
