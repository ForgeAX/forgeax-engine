import '@forgeax/modeling-kernel/wasm/auto';

export {
  type FeatureConstraint,
  type FeatureDeviation,
  type IntegerEdgeOffset,
  type IntegerFlowOptions,
  type IntegerFlowReport,
  type IntegerFlowResult,
  type QuadFaceProvenance,
  type QuadQuality,
  type QuadRemeshOptions,
  type QuadRemeshReport,
  type QuadRemeshResult,
  quadRemesh,
  solveIntegerOffsets,
} from './remesh';
