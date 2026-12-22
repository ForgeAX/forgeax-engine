export { terrainDerivedClosureFailure, terrainDerivedClosureValid } from './closure.js';
export { Terrain } from './component.js';
export * from './height-atlas.js';
export {
  terrainAxisEndpoint,
  terrainHeightBounds,
  terrainTranslationValid,
} from './height-bounds.js';
export {
  createTerrainLayerPlan,
  type TerrainMaterialChannels,
} from './layer-plan.js';
export { terrainLod, terrainVertexCoordinates } from './lod.js';
export { terrainHeight, terrainHeightfield, terrainSampleHeight } from './query.js';
export * from './submitted-surface.js';
export { terrainDerivedLayoutValid, validateTerrain } from './validation.js';
export {
  type TerrainSlopeHeightRule,
  type TerrainSlopeHeightWeightsInput,
  terrainWeightsFromSlopeHeight,
} from './weights.js';
