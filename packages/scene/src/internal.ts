// Engine owner capabilities; ordinary game code uses the public Scene entry.
export { mobilityFromRow, readInheritedMobility } from './components/mobility';
export { compileKeyedSceneAssetSteps } from './instances/keyed';
export * from './instances/preparation';
export * from './instances/retirement';
export * from './instances/roster-participation';
export {
  type SceneInstantiationContext,
  worldInstantiateSceneSteps,
} from './instances/scene-instances';
export { captureSceneSourceGuard, type SceneSourceGuard } from './instances/source-guard';
export * from './instances/source-references';
export { createLocalPoseWriter } from './local-pose-writer';
export {
  collectPresentationTransformSpans,
  createPresentationMatrixReader,
  type PresentationSpan,
} from './presentation';
export { SynchronousTransform } from './synchronous-transform';
