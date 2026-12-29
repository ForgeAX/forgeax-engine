import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { enableModelingKernelAutoInit } from '@forgeax/modeling-kernel/wasm/auto';

enableModelingKernelAutoInit();

export {
  type BlendOptions,
  type BlendResult,
  blendSurfaces,
  type SurfaceBlend,
  type SurfaceCorner,
} from '../blend';
export {
  checkEdgeFlow,
  type Distribution,
  type EdgeFlowCode,
  type EdgeFlowOptions,
  type EdgeFlowReport,
  type FeatureLoop,
  faceAspect,
} from '../edge-flow';
export {
  checkLayout,
  type LayoutCheckOptions,
  type LayoutCode,
  type LayoutEdge,
  type LayoutFit,
  type LayoutPatch,
  type LayoutSide,
  type LayoutState,
  type PatchRole,
  type ResolvedLayout,
  resolveLayout,
  type SideRef,
} from '../layout';
export type {
  BirailOptions,
  BirailResult,
  ExtendOptions,
  FairSurfaceOptions,
  FillBoundary,
  FillResidual,
  FitSurfaceOptions,
  FitSurfaceResult,
  MatchLevel,
  MatchOptions,
  MatchResult,
  OffsetSurfaceOptions,
  OffsetSurfaceResult,
  RailSweepOptions,
  RailSweepResult,
  SurfaceDirection,
} from '../nurbs';
export {
  type InterpolateOptions,
  type NetworkOptions,
  type NurbsCurve,
  type NurbsSurface,
  nurbs,
  type Parametrization,
  type SurfaceCurvature,
} from '../nurbs';
export {
  type DraftClass,
  type DraftFace,
  type DraftOptions,
  type DraftReport,
  draft,
  SHELL_WALL_ROLES,
  type SurfacePoint,
  SurfaceQuery,
} from '../shell';
export { subdivisionLimit } from '../subd-limit';
export {
  type SplitAlongOptions,
  type SplitAlongResult,
  type SplitCut,
  splitAlong,
} from '../surface';
export {
  type CombOptions,
  type Continuity,
  type ContinuityEdge,
  type CurvatureComb,
  type CurvatureKind,
  type CurvatureShadingOptions,
  type CurveFairness,
  type CurvePlace,
  checkSurfaceQuality,
  curvatureComb,
  curvatureShading,
  curveFairness,
  D09_CLASSES,
  divergingColor,
  type EdgeClass,
  type EdgeLimits,
  type EdgeResidual,
  type FairnessOptions,
  type HighlightLine,
  type HighlightOptions,
  highlightLines,
  isoparm,
  measureEdge,
  type PatchSide,
  type PatchTransition,
  type SurfaceDensity,
  type SurfaceField,
  type SurfaceFieldOptions,
  type SurfaceQualityCode,
  type SurfaceQualityInput,
  type SurfaceQualityOptions,
  type SurfaceQualityReport,
  surfaceField,
  type Worst,
  type ZebraOptions,
  zebraStripes,
} from '../surface-analysis';
export { SURFACE_CHECKS } from '../surface-contract';
export { lookupSurfaceDomain } from '../tessellate';

/** Descriptor plugin for NURBS, subdivision limit, and surface continuity tools. */
export function modelingSurfacePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.modeling.surface',
      displayName: 'Modeling Surface',
      realm: 'shared',
      dependsOn: ['forgeax.modeling.core'],
      origin: 'engine',
      summary: 'NURBS surfaces, blending, edge-flow checks, and curvature diagnostics.',
    },
    {
      name: 'modeling-surface',
      apply() {
        enableModelingKernelAutoInit();
      },
    },
  );
}
