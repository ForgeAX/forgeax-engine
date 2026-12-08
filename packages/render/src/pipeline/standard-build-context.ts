import type {
  GraphAccess,
  GraphTextureView,
  RenderGraphBuilder,
} from '@forgeax/engine-render-graph';
import { RenderGraphError } from '@forgeax/engine-render-graph';
import type { TextureFormat } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { GraphAtmosphere } from '../environment/luts';
import type {
  RenderPipelineBuildContext,
  RenderPipelineBuildError,
  RenderPipelineFeatureTarget,
  RenderPipelineFrame,
  RenderPipelineGpuDrivenProjection,
  RenderPipelineTarget,
  RenderPipelineTopology,
} from '../render-pipeline';
import {
  addTargetCoveragePass,
  type TargetCoverageAttachment,
} from '../temporal/target-coverage-attachment';
import { addReflectionFallbackObservationPass } from '../typed-render-graph-primitives';
import {
  addTypedShadowPasses,
  type CurrentShadowViews,
  type TypedShadowTargets,
} from '../typed-shadow-passes';
import type { ViewportOutputExtension } from '../viewport-output-contract';
import { addWaterFluidGraph } from '../water/fluid-graph';
import { addTranslucencyVolumetricFogPasses } from './analytic-fog-pass';
import type { StandardForwardOutput } from './standard-forward-output';
import {
  type StandardForwardReceiverInputs,
  standardForwardReceiverFeatureAccesses,
} from './standard-forward-receiver';
import type { StandardClusterGraphBuffers } from './standard-lighting/graph';
import { contributeStandardSceneFeatures } from './standard-post';
import {
  addCurrentStandardTranslucency,
  addStandardMaterialTranslucency,
  type StandardMediumInputs,
  type StandardTransparencyInput,
} from './standard-transparency';

const WATER_INFO_FEATURE_IDS = [
  'water-info-producer',
  'water-gpu-mesh',
  'water-advanced-producer',
] as const;

/** Standard-only graph input; custom pipeline consumers never see coverage. */
export type StandardPipelineBuildContext = RenderPipelineBuildContext<RenderPipelineFrame> & {
  readonly targetCoverage?: TargetCoverageAttachment;
  /** Presence selects the stock shadow kernels; true admits the current camera's receiver depth. */
  readonly currentShadowReceiverDepth?: boolean;
  readonly currentMaterialDepth?: true;
  readonly currentTransparency?: true;
  readonly currentTransmission?: true;
  /** The surface itself may be the only encoded output when no debug target is declared. */
  readonly directFinalColor?: true;
  readonly currentShadowViews?: CurrentShadowViews | undefined;
  readonly forwardOutput?: StandardForwardOutput;
  /** Internal conformance override; never populated from game-authored pipeline assets. */
  readonly gtaoExecutionOverride?: 'fragment' | 'compute';
  /** Optional tree-shakeable viewport debug-visualization extension. */
  readonly viewportOutput?: ViewportOutputExtension | undefined;
};

export type WaterInfoGraphTargets = ReadonlyMap<
  string,
  Readonly<{ view: GraphTextureView; format: TextureFormat }>
>;

export function viewWaterInfoTargets(context: StandardPipelineBuildContext): WaterInfoGraphTargets {
  return standardWaterInfoGraphTargets(context, context.viewIdentity ?? 'camera:0');
}

export function standardWaterInfoGraphTargets(
  context: StandardPipelineBuildContext,
  viewIdentity: string,
): WaterInfoGraphTargets {
  const dynamic = context.getFeatureGraphTextureBindings?.('water-info-array-', viewIdentity);
  const materialSources = context.getFeatureGraphTextureBindings?.('', viewIdentity, true);
  if (dynamic !== undefined) return new Map([...dynamic, ...(materialSources ?? [])]);
  const targets = new Map<string, Readonly<{ view: GraphTextureView; format: TextureFormat }>>();
  for (const targetName of ['water-info-array-rgba16float', 'water-info-array-rgba32float']) {
    const target = context.getFeatureGraphTextureBinding?.(targetName, viewIdentity);
    if (target !== undefined) targets.set(targetName, target);
  }
  return targets;
}

export function contributeStandardEnvironmentFeatures(context: StandardPipelineBuildContext) {
  return context.contributeFeatures({
    targets: [],
    namedTargets: {},
    passNames: [],
    placement: 'environment',
  });
}

export function contributeStandardWaterInfoFeatures(
  context: StandardPipelineBuildContext,
  targets: readonly RenderPipelineFeatureTarget[] = [],
) {
  return context.contributeFeatures({
    placement: 'scene',
    targets,
    include: WATER_INFO_FEATURE_IDS,
  });
}

export function addStandardTargetCoverage(
  context: StandardPipelineBuildContext,
  gpuDriven: RenderPipelineGpuDrivenProjection | undefined,
  waterInfoTargets: WaterInfoGraphTargets,
): Result<void, RenderGraphError> {
  return context.targetCoverage === undefined
    ? ok(undefined)
    : addTargetCoveragePass(context.graph, context.targetCoverage, gpuDriven, waterInfoTargets);
}

export function addStandardVolumetricFog(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
  color: RenderPipelineTarget,
  depth: RenderPipelineTarget,
  shadows: TypedShadowTargets,
  clusterBuffers: StandardClusterGraphBuffers | null,
  cloudShadow?: GraphTextureView,
  atmosphere?: GraphAtmosphere,
): Result<void, RenderGraphError> {
  return addTranslucencyVolumetricFogPasses(graph, {
    topology,
    ...(atmosphere === undefined ? {} : { atmosphere }),
    color,
    depth,
    directionalShadow: shadows.directional?.view,
    spotShadow: shadows.spot?.view,
    clusterBuffers,
    cloudShadow,
  });
}

export function addStandardSceneObservations(
  context: StandardPipelineBuildContext,
  targets: {
    readonly color: RenderPipelineTarget;
    readonly colorResolve: GraphTextureView | undefined;
    readonly depth: RenderPipelineTarget;
  },
  receiver: StandardForwardReceiverInputs,
  atmosphere: GraphAtmosphere | undefined,
  sceneDataTargets: readonly RenderPipelineTarget[],
  reflectionFallback: RenderPipelineTarget | undefined,
): Result<void, RenderPipelineBuildError> {
  const features = contributeStandardSceneFeatures(
    context,
    targets,
    standardForwardReceiverFeatureAccesses(receiver),
    atmosphere,
    sceneDataTargets,
  );
  if (!features.ok) return features;
  return reflectionFallback?.sampleCount === 1
    ? addReflectionFallbackObservationPass(context.graph, reflectionFallback)
    : ok(undefined);
}

export function addStandardTranslucency(
  context: StandardPipelineBuildContext,
  topology: RenderPipelineTopology,
  input: StandardTransparencyInput,
  medium: StandardMediumInputs,
  resolve?: RenderPipelineTarget,
): Result<void, RenderGraphError> {
  if (context.currentTransmission) return addCurrentStandardTranslucency(context.graph, input);
  return addStandardMaterialTranslucency(
    context,
    topology,
    resolve === undefined ? input : { ...input, resolve },
    medium,
  );
}

/** Standard scene shadows include feature contributors and the current camera's Water inputs. */
export function addStandardShadows(
  context: StandardPipelineBuildContext,
  topology: RenderPipelineTopology,
  reuseAdjacentShadow: boolean,
  cameraPyramid?: GraphTextureView,
) {
  const featureShadows = context.contributeShadowFeatures?.();
  if (featureShadows !== undefined && !featureShadows.ok) return featureShadows;
  const fluid = topology.water === true ? addWaterFluidGraph(context) : undefined;
  if (fluid !== undefined && !fluid.ok) return fluid;
  return addTypedShadowPasses(context.graph, topology, {
    currentViews: context.currentShadowViews,
    currentReceiverDepth: context.currentShadowReceiverDepth,
    waterInfoTargets: viewWaterInfoTargets(context),
    ...(fluid?.ok === true ? { surfaceFluidSimulation: fluid.value } : {}),
    projectGpuDrivenShadow: context.projectGpuDrivenShadow,
    shadowFeatures: featureShadows?.value,
    cameraPyramid,
    staticLayers: context.gpuDrivenShadowDepthLayers,
    depthLayers: context.shadowDepthLayers,
    reuseAdjacentShadow,
  });
}

export function prepareStandardWaterView(
  context: StandardPipelineBuildContext,
  topology: RenderPipelineTopology,
) {
  if (topology.water !== true) return ok(undefined);
  const info = contributeStandardWaterInfoFeatures(context);
  if (!info.ok) return info;
  const targets = viewWaterInfoTargets(context);
  const fluid = addWaterFluidGraph(context);
  return fluid.ok ? ok({ targets, fluid: fluid.value }) : fluid;
}

/** Unused helper marker removed; keep exports cleanly typed. */
export type StandardReceiverExtraAccesses = readonly GraphAccess[];

/** The actual main opaque surface, before any Water depth/color consumer. */
export function contributeStandardAfterDepthFeatures(
  context: StandardPipelineBuildContext,
  color: RenderPipelineTarget,
  depth: RenderPipelineTarget,
) {
  return context.contributeFeatures({
    placement: 'after-depth',
    targets: [
      { ...color, kind: 'scene-color' },
      { ...depth, name: 'opaque-depth', kind: 'scene-depth' },
    ],
  });
}

/** Internal acceptance selection; only GTAO on a compute-capable lane may select this entry. */
export function resolveStandardGtaoExecution(
  algorithm: 'ssao' | 'gtao',
  computeAvailable: boolean,
  override: StandardPipelineBuildContext['gtaoExecutionOverride'],
): Result<'fragment' | 'compute', RenderGraphError> {
  if (override === 'fragment') return ok('fragment');
  if (override === undefined)
    return ok(algorithm === 'gtao' && computeAvailable ? 'compute' : 'fragment');
  if (algorithm !== 'gtao') {
    return err(
      new RenderGraphError({
        code: 'resource-descriptor-invalid',
        expected: 'the compute acceptance override selects only GTAO raw evaluation',
        hint: 'retain the SSAO raster path',
        detail: {
          resourceLabel: 'standard-gtao',
          field: 'algorithm',
          expected: 'gtao',
          actual: algorithm,
        },
      }),
    );
  }
  if (!computeAvailable) {
    return err(
      new RenderGraphError({
        code: 'capability-missing',
        expected: 'the selected lane supports the GTAO compute entry and output usage',
        hint: 'use the admitted fragment path or select a device with compute support',
        detail: { capability: 'compute', passName: 'gtao-calc-compute' },
      }),
    );
  }
  return ok('compute');
}
