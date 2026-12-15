export { waterBodyReferences } from './asset-payload.js';
export { type WaterDependencyMeshView, waterDependencyMeshView } from './dependency-mesh.js';
export { buildWaterGpuMeshZone, type WaterGpuMeshZone } from './gpu-mesh-source.js';
export { createWaterRenderSource } from './render-source.js';
export { requireWaterValue } from './required-value.js';
export {
  acceptWaterMeshViewForRenderer,
  buildWaterZoneMeshViewForRenderer,
  waterMeshCandidateViewsForRenderer,
  waterZoneMeshViewForRenderer,
} from './system-internal.js';
export { waterMeshFlatFarBoundaryMask } from './water-mesh.js';
export * from './water-mesh-abi.js';
export { isWaterBakedSourceAvailable } from './waves.js';
