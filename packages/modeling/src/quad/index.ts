import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { enableModelingKernelAutoInit } from '@forgeax/modeling-kernel/wasm/auto';

enableModelingKernelAutoInit();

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

/** Descriptor plugin for quad remeshing and integer-flow offset solvers. */
export function modelingQuadPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.modeling.quad',
      displayName: 'Modeling Quad Remesh',
      realm: 'shared',
      dependsOn: ['forgeax.modeling.core'],
      origin: 'engine',
      summary: 'Feature-constrained quad remeshing and integer edge-flow solver.',
    },
    {
      name: 'modeling-quad',
      apply() {
        enableModelingKernelAutoInit();
      },
    },
  );
}
